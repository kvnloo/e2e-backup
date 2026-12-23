//! One open simulator: every operation of the driver, made of the parts beside this file.

use super::ax::{Accessibility, App};
use super::device::{Build, Device, Family, LocaleSetting, Simulators, bundle_info, bundle_of_process, is_running, process_name};
use super::hid::{self, Hid, us_key};
use super::pasteboard::Pasteboard;
use super::screen::Screen;
use super::tree::{self, Element};
use super::video::{Recording, Touches};
use super::worker::Worker;
use crate::call::{Call, CancelToken};
use crate::driver::{MobileSession, OpenedSession};
use crate::settle;
use crate::types::*;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::time::{Duration, Instant};

const LOCK_STATE: &str = "com.apple.springboard.lockstate";
const SCREEN_OFF: &str = "com.apple.springboard.hasBlankedScreen";

/// Between two looks at something that changes in its own time.
const POLL: Duration = Duration::from_millis(40);

/// A screen nothing was drawn on for this long has nothing in motion.
const AT_REST: Duration = Duration::from_millis(100);

/// How long an aimed touch waits for motion on the screen to end, when the element itself holds still.
const MOTION_LIMIT: u32 = 400;

/// Text this long is pasted, since a field takes about 8 ms for each key.
const PASTE_FROM: usize = 300;

const DEFAULT_QUALITY: u8 = 80;

pub fn boot(udid: &str, call: &Call) -> Outcome<DeviceInfo> {
    let device = Simulators::connect()?.find(udid)?;
    // Input has to be claimed before another tool does, and works as soon as the simulator takes connections.
    device.boot(call, |device| drop(Hid::connect(device, Arc::default(), call)))?;
    Ok(device.info())
}

pub fn open(udid: &str, call: &Call) -> Outcome<OpenedSession> {
    let touched = Arc::new(AtomicBool::new(false));
    let (id, flag) = (udid.to_owned(), touched.clone());
    let worker = Worker::start(format!("ios-sim-{udid}"), touched, call, move |call| {
        let device = Simulators::connect()?.find(&id)?;
        if !device.is_booted() {
            return Err(DriverFailure::invalid_config(format!("{} is not booted", device.name())).with_hint(format!("boot it with `xcrun simctl boot {id}`")));
        }
        State::connect(device, flag, call)
    })?;
    let (device, scale) = worker.read(call, |state, _| Ok((state.device.info(), state.scale)))?;
    Ok(OpenedSession { device, unit: CoordinateUnit::Pt, scale, session: Box::new(Session(worker)) })
}

struct Session(Worker<State>);

struct State {
    device: Device,
    boot: Option<i64>,
    /// The screen held upright, in points.
    size: ViewportSize,
    scale: f64,
    tv: bool,
    touched: Arc<AtomicBool>,
    hid: Hid,
    accessibility: Accessibility,
    screen: Arc<Screen>,
    pasteboard: Option<Pasteboard>,
    video: Option<Recording>,
    /// The locale the device had before the first change, and the tag that change answered for it.
    first_locale: Option<(Option<String>, LocaleSetting)>,
    /// The app that was last seen in front.
    app: Option<(i32, ForegroundAppInfo)>,
}

/// Where a touch goes: as the user sees the screen, and on the screen held upright.
struct Aim {
    seen: Point,
    upright: Point,
    /// What was on the screen then, when a target was looked up.
    elements: Option<Vec<Element>>,
}

impl State {
    fn connect(device: Device, touched: Arc<AtomicBool>, call: &Call) -> Outcome<Self> {
        // A boot that still runs, started by someone else.
        device.boot(call, |device| drop(Hid::connect(device, Arc::default(), call)))?;
        let (size, scale) = device.screen()?;
        let tv = device.family() == Some(Family::Tv);
        let hid = Hid::connect(&device, touched.clone(), call)?;
        let screen = Arc::new(Screen::connect(&device, call)?);
        if !tv {
            device.set_hardware_keyboard(false)?;
            device.set_literal_typing(call)?;
        }
        let accessibility = Accessibility::connect(&device)?;
        let boot = device.boot_id();
        let mut state =
            Self { device, boot, size, scale, tv, touched, hid, accessibility, screen, pasteboard: None, video: None, first_locale: None, app: None };
        state.test_input(call)?;
        Ok(state)
    }

    /// Before each operation: the simulator is still up, and what is connected to it belongs to this boot.
    fn ready(&mut self, call: &Call) -> Outcome<()> {
        if !self.device.is_booted() {
            return Err(DriverFailure::engine(format!("{} shut down", self.device.name())).with_hint("boot it, and open the session again"));
        }
        if self.device.boot_id() != self.boot {
            let first_locale = self.first_locale.take();
            *self = Self { first_locale, ..Self::connect(self.device.clone(), self.touched.clone(), call)? };
        }
        Ok(())
    }

    /// When input may be dead, moves a finger where it does no harm and turns the volume down and up again, and looks for
    /// the screen to react to each. Touches and buttons can die apart from one another.
    fn test_input(&mut self, call: &Call) -> Outcome<()> {
        if !self.hid.is_suspect() || self.tv {
            return Ok(());
        }
        let middle = self.size.width / 2.0;
        let (from, to) = (Point { x: middle, y: self.size.height - 1.0 }, Point { x: middle, y: self.size.height - 40.0 });
        let reacts = |state: &mut Self, act: &dyn Fn(&Self) -> Outcome<()>| {
            let before = state.screen.frames();
            act(state)?;
            // Two frames, since a clock or a caret draws one now and then.
            state.until(Duration::from_secs(1), call, |state, _| Ok(state.screen.frames() > before + 1))
        };
        let touches = reacts(self, &|state| state.hid.drag(from, to, Duration::ZERO, Duration::from_millis(200), Duration::from_millis(200), call))?;
        let buttons = touches && reacts(self, &|state| state.hid.click(hid::VOLUME_DOWN, call).and_then(|()| state.hid.click(hid::VOLUME_UP, call)))?;
        if !buttons {
            return Err(hid::taken_over(&self.device));
        }
        self.hid.confirm();
        Ok(())
    }

    fn touch_screen_only(&self, what: &str) -> Outcome<()> {
        if self.tv {
            Err(DriverFailure::unsupported(format!("an Apple TV has no {what}")).with_hint("move the focus with context.pressRemote"))
        } else {
            Ok(())
        }
    }

    fn viewport(&self, orientation: Orientation) -> ViewportSize {
        let ViewportSize { width, height } = self.size;
        match orientation {
            Orientation::Portrait | Orientation::PortraitUpsideDown => self.size,
            Orientation::LandscapeLeft | Orientation::LandscapeRight => ViewportSize { width: height, height: width },
        }
    }

    /// The app in front and all its elements. An app that is busy gets until the end of the call.
    fn elements(&mut self, max_children: Option<u32>, call: &Call) -> Outcome<(App, super::ax::Elements)> {
        loop {
            let app = self.accessibility.front(call)?;
            let elements = self.accessibility.elements(&app, max_children, call).and_then(|elements| match elements {
                None => call.wait(POLL).map(|()| None),
                elements => Ok(elements),
            });
            match elements {
                Ok(Some(elements)) => return Ok((app, elements)),
                Ok(None) => {}
                Err(failure) if failure.code == DriverErrorCode::Timeout => {
                    return Err(DriverFailure { message: format!("{}: the app in front does not answer", failure.message), ..failure }
                        .with_hint("its main thread may be blocked; relaunch the app"));
                }
                Err(failure) => return Err(failure),
            }
        }
    }

    fn list(&mut self, call: &Call) -> Outcome<Vec<Element>> {
        Ok(self.elements(None, call)?.1.list)
    }

    /// What an app is called, by its process.
    fn describe(&mut self, pid: i32) -> Option<ForegroundAppInfo> {
        if let Some((known, info)) = &self.app
            && *known == pid
        {
            return Some(info.clone());
        }
        let info = bundle_info(&bundle_of_process(pid)?)?;
        let info = ForegroundAppInfo { bundle_id: info.bundle_id, name: info.name, pid: u32::try_from(pid).ok() };
        if !is_home(pid) {
            self.app = Some((pid, info.clone()));
        }
        Some(info)
    }

    // Reading.

    fn snapshot(&mut self, params: &SnapshotParams, call: &Call) -> Outcome<RawSnapshot> {
        let started = Instant::now();
        let (app, elements, orientation) = loop {
            let before = self.screen.orientation();
            let (app, elements) = self.elements(params.max_children, call)?;
            // Read while the device turned, frames and viewport would not belong together.
            if self.screen.orientation() == before {
                break (app, elements, before);
            }
            call.wait(POLL)?;
        };
        let viewport = self.viewport(orientation);
        let tree = tree::read(&elements.list, viewport, params);
        let info = self.describe(app.pid);
        let truncated = elements.truncated || tree.truncated;
        let keyboard = if truncated && tree.keyboard == KeyboardInfo::Absent { KeyboardInfo::Unknown } else { tree.keyboard };
        Ok(RawSnapshot {
            nodes: tree.nodes,
            viewport,
            scale: self.scale,
            unit: CoordinateUnit::Pt,
            orientation,
            app_name: info.as_ref().and_then(|info| info.name.clone()),
            app_bundle_id: info.map(|info| info.bundle_id),
            keyboard,
            truncated,
            warnings: Vec::new(),
            capture_ms: started.elapsed().as_secs_f64() * 1000.0,
        })
    }

    fn screenshot(&mut self, params: &ScreenshotParams, call: &Call) -> Outcome<ScreenshotResult> {
        let frame = if params.normalize_status_bar && !self.tv {
            let before = self.screen.frames();
            self.device.set_status_bar()?;
            let shown = self.until(Duration::from_millis(500), call, |state, _| Ok(state.screen.frames() > before && state.screen.quiet_for() > POLL));
            let frame = shown.and_then(|_| self.screen.frame());
            self.device.clear_status_bar()?;
            frame?
        } else {
            self.screen.frame()?
        };
        call.check()?;
        let frame = frame.turned(self.screen.orientation());
        let data = match params.format {
            ImageFormat::Png => frame.png()?,
            ImageFormat::Jpeg => frame.jpeg(params.quality.unwrap_or(DEFAULT_QUALITY))?,
        };
        Ok(ScreenshotResult { data, width: frame.width as u32, height: frame.height as u32, scale: self.scale, format: params.format })
    }

    /// Looks until `done`, or for `limit`, and answers which of them ended it.
    fn until(&mut self, limit: Duration, call: &Call, mut done: impl FnMut(&mut Self, &Call) -> Outcome<bool>) -> Outcome<bool> {
        let started = Instant::now();
        loop {
            if done(self, call)? {
                return Ok(true);
            }
            if started.elapsed() >= limit {
                return Ok(false);
            }
            call.wait(POLL)?;
        }
    }

    // Touching.

    /// Finds where a touch goes. With a target it waits until the element is there and holds still; UIKit reports where a
    /// moving element will end up, so the screen has to be still too.
    fn aim(&mut self, point: Point, target: Option<&NodeTarget>, call: &Call) -> Outcome<Aim> {
        self.touch_screen_only("touch screen")?;
        let orientation = self.screen.orientation();
        let viewport = self.viewport(orientation);
        let (seen, elements) = match target {
            Some(target) => {
                let (rect, elements) = self.locate(target, viewport, call)?;
                (rect.center(), Some(elements))
            }
            None if viewport.contains(point) => (point, None),
            None => {
                return Err(DriverFailure::invalid_argument(format!(
                    "({}, {}) is outside the screen of {}x{} points",
                    point.x, point.y, viewport.width, viewport.height
                )));
            }
        };
        Ok(Aim { seen, upright: hid::upright(seen, orientation, self.size), elements })
    }

    fn locate(&mut self, target: &NodeTarget, viewport: ViewportSize, call: &Call) -> Outcome<(Rect, Vec<Element>)> {
        const ALL: SnapshotParams = SnapshotParams { interactive_only: false, max_depth: None, max_children: None };
        let mut elements = Vec::new();
        let mut read = |state: &mut Self| {
            elements = state.list(call)?;
            Ok(target.find(&tree::read(&elements, viewport, &ALL).nodes).map(|node| node.rect))
        };
        let still = self.screen.quiet_for() >= AT_REST || {
            let params = SettleParams { quiet_ms: 50, timeout_ms: MOTION_LIMIT };
            self.screen.settle(&params, call)?.settled
        };
        let first = if still { read(self)? } else { None };
        let rect = match first.filter(|rect| !rect.is_empty() && viewport.contains(rect.center())) {
            Some(rect) => rect,
            None => settle::wait_until_in_place(viewport, call, || read(self))?,
        };
        Ok((rect, elements))
    }

    fn swipe(&mut self, params: &SwipeParams, call: &Call) -> Outcome<()> {
        let (from, to) = (self.aim(params.from, None, call)?, self.aim_within(params.to)?);
        self.hid.drag(from.upright, to, Duration::ZERO, ms(params.duration_ms), Duration::ZERO, call)
    }

    fn drag(&mut self, params: &DragParams, call: &Call) -> Outcome<()> {
        const REST: Duration = Duration::from_millis(100);
        let from = self.aim(params.from, params.target.as_ref(), call)?;
        let to = self.aim_within(params.to)?;
        self.hid.drag(from.upright, to, ms(params.hold_ms), ms(params.duration_ms), REST, call)
    }

    /// Where a finger that is down ends up. It may go no further than the edge of the screen.
    fn aim_within(&self, point: Point) -> Outcome<Point> {
        if !(point.x.is_finite() && point.y.is_finite()) {
            return Err(DriverFailure::invalid_argument("a gesture cannot end nowhere"));
        }
        let orientation = self.screen.orientation();
        let viewport = self.viewport(orientation);
        let within = Point { x: point.x.clamp(0.0, viewport.width - 1.0), y: point.y.clamp(0.0, viewport.height - 1.0) };
        Ok(hid::upright(within, orientation, self.size))
    }

    // Typing.

    fn fill(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        let text = params.text.replace("\r\n", "\n");
        check_typeable(&text, params.sensitive)?;
        let aim = self.aim(params.point, params.target.as_ref(), call)?;
        let elements = match aim.elements {
            Some(elements) => elements,
            None => self.list(call)?,
        };
        let (field, newly) = self.focus(&elements, aim.seen, aim.upright, call)?;
        let pastes = needs_paste(&text, params);
        // Unless it is known to be empty.
        if field.as_ref().is_none_or(Element::is_filled) {
            self.hid.select_all(call)?;
            if text.is_empty() || pastes || field.as_ref().is_none_or(|field| field.kind == tree::kind::SECURE_TEXT_FIELD) {
                self.clear(call)?;
            }
        }
        if pastes {
            return self.paste(&text, call);
        }
        let pace = ms(params.key_delay_ms.unwrap_or(0));
        // While the keyboard slides in, the app is busy, and one that sets the field's text on each key, as React Native
        // does, can lose some.
        let busy_until = Instant::now() + if newly { Duration::from_millis(600) } else { Duration::ZERO };
        let mut keys = text.chars().peekable();
        while keys.peek().is_some() && Instant::now() < busy_until {
            self.hid.type_keys(keys.by_ref().take(4), pace.max(BUSY_PACE), call)?;
        }
        self.hid.type_keys(keys, pace, call)?;
        if field.is_none() || text.is_empty() {
            return Ok(());
        }
        if self.wait_for_text(&text, call)? == Typed::Garbled {
            self.hid.select_all(call)?;
            self.clear(call)?;
            self.hid.type_keys(text.chars(), pace.max(SLOW_PACE), call)?;
            self.wait_for_text(&text, call)?;
        }
        Ok(())
    }

    /// Taps the field at a point unless it has the focus, and answers it once it does, and whether it needed the tap. `None` for a field that hides from
    /// accessibility, and shows only by its keyboard that it has the focus.
    fn focus(&mut self, elements: &[Element], seen: Point, upright: Point, call: &Call) -> Outcome<(Option<Element>, bool)> {
        let is_here = |field: &Element| {
            let Rect { x, y, width, height } = field.frame;
            (x - 1.0..=x + width + 1.0).contains(&seen.x) && (y - 1.0..=y + height + 1.0).contains(&seen.y)
        };
        let earlier = focused(elements);
        if let Some(field) = earlier.filter(|field| is_here(field)) {
            return Ok((Some(field.clone()), false));
        }
        let keyboard_was = has_keyboard(elements, self.size);
        self.hid.press(upright, TAP, call)?;
        let (mut field, mut keyboard_is) = (None, false);
        self.until(Duration::from_secs(2), call, |state, call| {
            let elements = state.list(call)?;
            keyboard_is = has_keyboard(&elements, state.size);
            // A tap on a field's label may focus a field that is beside the point.
            let is_new = |field: &Element| {
                earlier.is_none_or(|earlier| (&field.identifier, &field.label, field.frame) != (&earlier.identifier, &earlier.label, earlier.frame))
            };
            field = focused(&elements).filter(|field| is_here(field) || is_new(field)).cloned();
            Ok(field.is_some())
        })?;
        if field.is_none() && (keyboard_was || !keyboard_is) {
            return Err(DriverFailure::new(DriverErrorCode::ElementNotActionable, "a tap on the element did not focus a text field")
                .with_hint("check that the element is an enabled text field"));
        }
        Ok((field, true))
    }

    /// Deletes what is selected, and waits until the field is empty.
    fn clear(&mut self, call: &Call) -> Outcome<()> {
        self.hid.press_key(Key::Backspace, call)?;
        let empty = |state: &mut Self, call: &Call| Ok(focused(&state.list(call)?).is_none_or(|field| !field.is_filled()));
        if self.until(Duration::from_secs(1), call, empty)? { Ok(()) } else { Err(DriverFailure::engine("the field did not clear")) }
    }

    /// Waits until the field holds what was typed, or no longer changes.
    fn wait_for_text(&mut self, text: &str, call: &Call) -> Outcome<Typed> {
        const UNCHANGED: Duration = Duration::from_millis(300);
        const EMPTY: Duration = Duration::from_millis(1000);
        let mut last: Option<(String, Instant)> = None;
        let mut typed = Typed::Garbled;
        self.until(Duration::from_secs(5), call, |state, call| {
            let elements = state.list(call)?;
            // The app moved on: it took the focus away, or gave it to the next field.
            let Some(field) = focused(&elements) else {
                typed = Typed::Whole;
                return Ok(true);
            };
            typed = compare(text, field);
            let since = match &last {
                Some((value, since)) if *value == field.value => *since,
                _ => Instant::now(),
            };
            last = Some((field.value.clone(), since));
            Ok(typed == Typed::Whole || since.elapsed() >= if typed == Typed::Nothing { EMPTY } else { UNCHANGED })
        })?;
        if typed == Typed::Nothing { Err(DriverFailure::engine("the field did not take the text")) } else { Ok(typed) }
    }

    fn type_text(&mut self, params: &TypeParams, call: &Call) -> Outcome<()> {
        let text = params.text.replace("\r\n", "\n");
        check_typeable(&text, params.sensitive)?;
        if needs_paste(&text, params) {
            self.paste(&text, call)
        } else {
            self.hid.type_keys(text.chars(), ms(params.key_delay_ms.unwrap_or(0)).max(BLIND_PACE), call)
        }
    }

    /// Pastes the text, and puts back what the clipboard held. Command+V works only while a hardware keyboard is attached.
    fn paste(&mut self, text: &str, call: &Call) -> Outcome<()> {
        let value = |elements: Vec<Element>| focused(&elements).map(|field| field.value.clone());
        let before = value(self.list(call)?);
        let clipboard = self.pasteboard()?.read(call)?;
        let pasted = self.pasteboard()?.write(text, call).and_then(|()| {
            self.device.set_hardware_keyboard(true)?;
            // The software keyboard leaves once the app knows about the other one, and takes the keys from then on.
            self.until(Duration::from_millis(600), call, |state, call| Ok(!has_keyboard(&state.list(call)?, state.size)))?;
            self.hid.paste(call)?;
            let read_by = Instant::now() + Duration::from_millis(400);
            // The app reads the clipboard when it handles the keys, so it has to hold the text until then.
            let landed = self.until(Duration::from_secs(2), call, |state, call| {
                let now = value(state.list(call)?);
                Ok(if now.is_some() { now != before } else { Instant::now() > read_by })
            })?;
            if landed { Ok(()) } else { Err(DriverFailure::engine("the field did not take the text")) }
        });
        // Also after a cancel, for which the call has no time left.
        let after = Call::new(call.label(), Duration::from_secs(2), CancelToken::default());
        let detached = self.device.set_hardware_keyboard(false);
        let restored = self.pasteboard()?.write(clipboard.as_deref().unwrap_or_default(), &after);
        pasted?;
        detached.and(restored)
    }

    fn pasteboard(&mut self) -> Outcome<&Pasteboard> {
        if self.pasteboard.is_none() {
            self.pasteboard = Some(Pasteboard::connect(&self.device)?);
        }
        self.pasteboard.as_ref().ok_or_else(|| DriverFailure::engine("the simulator has no clipboard"))
    }

    fn dismiss_keyboard(&mut self, call: &Call) -> Outcome<()> {
        let size = self.size;
        if self.tv || !has_keyboard(&self.list(call)?, size) {
            return Ok(());
        }
        // The key toggles, and in a web page the first press can go to a keyboard that counts as hidden.
        for _ in 0..3 {
            self.hid.click(hid::TOGGLE_KEYBOARD, call)?;
            if self.until(Duration::from_millis(800), call, |state, call| Ok(!has_keyboard(&state.list(call)?, size)))? {
                return Ok(());
            }
        }
        Err(DriverFailure::engine("the keyboard did not go away"))
    }

    // Going places.

    fn back(&mut self, call: &Call) -> Outcome<()> {
        if self.tv {
            return self.press_remote(RemoteKey::Menu, call);
        }
        let orientation = self.screen.orientation();
        let elements = self.list(call)?;
        let button = elements.iter().rfind(|element| element.kind == tree::kind::BUTTON && element.identifier == "BackButton" && !element.frame.is_empty());
        if let Some(button) = button {
            return self.hid.press(hid::upright(button.frame.center(), orientation, self.size), TAP, call);
        }
        let ViewportSize { width, height } = self.viewport(orientation);
        let at = |x: f64| hid::upright(Point { x, y: height / 2.0 }, orientation, self.size);
        self.hid.drag(at(1.0), at(width * 0.8), Duration::ZERO, Duration::from_millis(200), Duration::ZERO, call)
    }

    fn home(&mut self, call: &Call) -> Outcome<()> {
        self.hid.click(hid::HOME, call)?;
        let home = self.until(Duration::from_secs(3), call, |state, call| Ok(state.accessibility.frontmost(call)?.is_some_and(|app| is_home(app.pid))))?;
        if home { Ok(()) } else { Err(DriverFailure::engine("the home screen did not show")) }
    }

    fn press_remote(&mut self, key: RemoteKey, call: &Call) -> Outcome<()> {
        if !self.tv {
            return Err(DriverFailure::unsupported(format!("{} has no remote", self.device.name())));
        }
        let usage = hid::remote_usage(key).ok_or_else(|| DriverFailure::unsupported("the Siri Remote has no such button").with_hint("use play-pause"))?;
        self.hid.click(usage, call)
    }

    fn alert(&mut self, action: AlertAction, call: &Call) -> Outcome<()> {
        let mut button = None;
        let shown = self.until(Duration::from_secs(2), call, |state, call| {
            button = tree::alert_button(&state.list(call)?, action);
            Ok(button.is_some())
        })?;
        let Some(button) = button.filter(|_| shown) else {
            return Err(DriverFailure::new(DriverErrorCode::ElementNotFound, "no alert is on the screen").retryable());
        };
        self.answer(&button, action, call)
    }

    fn answer(&mut self, button: &Element, action: AlertAction, call: &Call) -> Outcome<()> {
        // It takes no touch while it still grows into place.
        self.screen.settle(&SettleParams { quiet_ms: 50, timeout_ms: 600 }, call)?;
        self.hid.press(hid::upright(button.frame.center(), self.screen.orientation(), self.size), TAP, call)?;
        let gone = self.until(Duration::from_secs(3), call, |state, call| {
            let next = tree::alert_button(&state.list(call)?, action);
            // Another alert may have waited behind it.
            Ok(next.is_none_or(|next| next.label != button.label || next.frame != button.frame))
        })?;
        if !gone {
            return Err(DriverFailure::engine(format!("the alert stayed after a tap on \"{}\"", button.label)));
        }
        // The app behind a system alert takes the front again a moment later, unless that was the home screen.
        if self.app.as_ref().is_some_and(|(pid, _)| is_running(*pid)) {
            let settled = |state: &mut Self, call: &Call| {
                let Some(front) = state.accessibility.frontmost(call)? else { return Ok(false) };
                Ok(!is_home(front.pid) || state.shows_alert(&front, call)?)
            };
            self.until(Duration::from_secs(1), call, settled)?;
        }
        Ok(())
    }

    // The lock.

    fn is_locked(&self) -> Outcome<bool> {
        Ok(self.device.notify_state(LOCK_STATE)? != 0)
    }

    fn lock(&mut self, call: &Call) -> Outcome<()> {
        self.touch_screen_only("lock")?;
        if self.is_locked()? {
            return Ok(());
        }
        self.hid.click(hid::LOCK, call)?;
        if self.until(Duration::from_secs(3), call, |state, _| state.is_locked())? { Ok(()) } else { Err(DriverFailure::engine("the device did not lock")) }
    }

    fn unlock(&mut self, call: &Call) -> Outcome<()> {
        self.touch_screen_only("lock")?;
        for _ in 0..3 {
            if self.device.notify_state(SCREEN_OFF)? != 0 {
                self.hid.click(hid::HOME, call)?;
                self.until(Duration::from_secs(2), call, |state, _| Ok(state.device.notify_state(SCREEN_OFF)? == 0))?;
                self.screen.settle(&SettleParams { quiet_ms: 100, timeout_ms: 1000 }, call)?;
            }
            if !self.is_locked()? {
                return Ok(());
            }
            // The lock screen of an iPad turns with the device.
            let orientation = self.screen.orientation();
            let ViewportSize { width, height } = self.viewport(orientation);
            let at = |y: f64| hid::upright(Point { x: width / 2.0, y }, orientation, self.size);
            self.hid.drag(at(height - 1.0), at(height * 0.35), Duration::ZERO, Duration::from_millis(150), Duration::ZERO, call)?;
            if self.until(Duration::from_secs(2), call, |state, _| Ok(!state.is_locked()?))? {
                return Ok(());
            }
        }
        Err(DriverFailure::engine("the device did not unlock").with_hint("a passcode on the simulator has to be removed in its settings"))
    }

    // Apps.

    fn open_app(&mut self, params: &AppOpenParams, call: &Call) -> Outcome<ForegroundAppInfo> {
        let Some(bundle_id) = &params.bundle_id else {
            let url = params.url.as_deref().ok_or_else(|| DriverFailure::invalid_argument("openApp takes an app, a url, or both"))?;
            let before = self.accessibility.front(call)?.pid;
            self.open_url(url, call)?;
            // The app that is in front may handle the link itself, so no change is an answer too.
            self.until(Duration::from_secs(2), call, |state, call| Ok(state.accessibility.frontmost(call)?.is_some_and(|front| front.pid != before)))?;
            return self.foreground_app(call)?.ok_or_else(|| {
                DriverFailure::engine("no app opened the url").delivered().with_hint("install an app that handles it, or name the app to open")
            });
        };
        let app = self.device.app(bundle_id)?;
        // The app may be up already, and then needs no time to start.
        let warm =
            !params.relaunch && self.accessibility.frontmost(call)?.and_then(|app| self.describe(app.pid)).is_some_and(|app| app.bundle_id == *bundle_id);
        let pid = self.device.launch(bundle_id, &params.arguments, &params.environment, params.relaunch)?;
        self.touched.store(true, SeqCst);
        let info = ForegroundAppInfo { bundle_id: bundle_id.clone(), name: app.info.name, pid: u32::try_from(pid).ok() };
        if !warm {
            self.wait_for_launch(pid, bundle_id, call)?;
        }
        self.app = Some((pid, info.clone()));
        if let Some(url) = &params.url {
            self.open_url(url, call)?;
        }
        Ok(info)
    }

    /// Waits until the app is in front and draws. A request it gets before that may stay without an answer for good.
    fn wait_for_launch(&mut self, pid: i32, bundle_id: &str, call: &Call) -> Outcome<()> {
        call.wait(Duration::from_millis(300))?;
        loop {
            if !is_running(pid) {
                return Err(DriverFailure::engine(format!("{bundle_id} quit while it started")).with_hint("look for its crash report in Console"));
            }
            if let Some(front) = self.accessibility.frontmost(call)? {
                if front.pid == pid && self.accessibility.answers(pid, call)? {
                    return Ok(());
                }
                // The app may ask for a permission before its first frame.
                if is_home(front.pid) && self.shows_alert(&front, call)? {
                    return Ok(());
                }
            }
            call.wait(POLL).map_err(|failure| match failure.code {
                DriverErrorCode::Timeout => {
                    DriverFailure { message: format!("{}: {bundle_id} started and did not come to the front", failure.message), ..failure }
                }
                _ => failure,
            })?;
        }
    }

    fn shows_alert(&self, app: &App, call: &Call) -> Outcome<bool> {
        let elements = self.accessibility.elements(app, None, call)?;
        Ok(elements.is_some_and(|elements| elements.list.iter().any(|element| element.kind == tree::kind::ALERT)))
    }

    /// Opens a link, and answers the question whether to leave the app in front for the one that handles it.
    fn open_url(&mut self, url: &str, call: &Call) -> Outcome<()> {
        // What another prompt that came up just then says; those are the test's to answer.
        const OTHER_PROMPTS: [&str; 4] = ["Allow", "OK", "Allow While Using App", "Continue"];
        self.device.open_url(url)?;
        self.touched.store(true, SeqCst);
        if url.starts_with("https:") || url.starts_with("http:") {
            return Ok(());
        }
        let mut button = None;
        self.until(Duration::from_millis(1200), call, |state, call| {
            let Some(front) = state.accessibility.frontmost(call)?.filter(|front| is_home(front.pid)) else { return Ok(false) };
            let elements = state.accessibility.elements(&front, None, call)?.map(|elements| elements.list).unwrap_or_default();
            button = tree::alert_button(&elements, AlertAction::Accept);
            Ok(button.is_some())
        })?;
        match button.filter(|button| !OTHER_PROMPTS.contains(&button.label.as_str())) {
            Some(button) => self.answer(&button, AlertAction::Accept, call),
            None => Ok(()),
        }
    }

    fn foreground_app(&mut self, call: &Call) -> Outcome<Option<ForegroundAppInfo>> {
        let front = self.accessibility.front(call)?;
        if !is_home(front.pid) {
            return Ok(self.describe(front.pid));
        }
        // A system alert belongs to SpringBoard, and the app behind it is still the one that is open.
        match self.app.clone() {
            Some((pid, info)) if is_running(pid) && self.shows_alert(&front, call)? => Ok(Some(info)),
            _ => Ok(None),
        }
    }

    fn install_app(&mut self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo> {
        let build = Build::open(&params.path, call)?;
        if params.reinstall {
            let old = params.bundle_id.as_ref().unwrap_or(&build.bundle_id);
            self.uninstall_app(old)?;
        }
        call.check()?;
        self.device.install(&build.bundle)?;
        self.touched.store(true, SeqCst);
        Ok(self.device.app(&build.bundle_id)?.info)
    }

    fn uninstall_app(&mut self, bundle_id: &str) -> Outcome<bool> {
        match self.device.app(bundle_id) {
            Err(failure) if failure.code == DriverErrorCode::AppNotInstalled => return Ok(false),
            found => found?,
        };
        self.device.uninstall(bundle_id)?;
        self.touched.store(true, SeqCst);
        Ok(true)
    }

    fn close_app(&mut self, bundle_id: &str) -> Outcome<()> {
        self.device.app(bundle_id)?;
        self.device.terminate(bundle_id)?;
        self.touched.store(true, SeqCst);
        Ok(())
    }

    fn clear_app_data(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        let app = self.device.app(bundle_id)?;
        self.close_app(bundle_id)?;
        self.device.clear_data(&app, call)
    }

    // Settings.

    fn set_locale(&mut self, locale: Option<&str>, call: &Call) -> Outcome<LocaleChange> {
        let before = self.device.locale(call)?;
        let previous = before.tag();
        // A tag cannot say all a device had set, such as a second language, so the first setting is put back as it was.
        let setting = match (&self.first_locale, locale) {
            (Some((tag, first)), locale) if tag.as_deref() == locale => first.clone(),
            (_, Some(tag)) => LocaleSetting::from_tag(tag)?,
            (_, None) => LocaleSetting::default(),
        };
        self.touched.store(true, SeqCst);
        self.device.set_locale(&setting, call)?;
        self.first_locale.get_or_insert((previous.clone(), before));
        Ok(LocaleChange { previous })
    }

    fn set_orientation(&mut self, orientation: Orientation, call: &Call) -> Outcome<()> {
        self.touch_screen_only("orientation")?;
        self.device.rotate(orientation)?;
        self.touched.store(true, SeqCst);
        // An app that allows only some orientations stays as it is, as it does on a real device.
        if self.until(Duration::from_millis(1000), call, |state, _| Ok(state.screen.orientation() == orientation))? {
            self.screen.settle(&SettleParams { quiet_ms: 60, timeout_ms: 1000 }, call)?;
        }
        Ok(())
    }

    fn check_sensor(&self, sensor: BiometricSensor) -> Outcome<&'static str> {
        let (capability, name, channel) = match sensor {
            BiometricSensor::FaceId => ("pearl-id", "Face ID", "pearl"),
            BiometricSensor::TouchId => ("touch-id", "Touch ID", "fingerTouch"),
            BiometricSensor::Fingerprint => return Err(DriverFailure::unsupported("an iOS device has faceid or touchid, not fingerprint")),
        };
        if self.device.has_capability(capability) == Some(false) {
            return Err(DriverFailure::unsupported(format!("{} has no {name}", self.device.name())));
        }
        Ok(channel)
    }

    fn start_video(&mut self, params: &VideoStartParams, call: &Call) -> Outcome<()> {
        if self.video.is_some() {
            return Err(DriverFailure::invalid_argument("a recording already runs").with_hint("stop it first"));
        }
        let touches = params.show_touches.then(|| Touches { finger: self.hid.finger(), scale: self.scale });
        self.video = Some(Recording::start(&params.path, self.screen.clone(), touches, call)?);
        Ok(())
    }
}

/// How long the finger of a tap rests.
const TAP: Duration = Duration::from_millis(30);

/// Between two keys that nothing checks afterwards. Slow enough for an app that handles each on another thread.
const BLIND_PACE: Duration = Duration::from_millis(16);

/// Between two keys while an app brings up the keyboard.
const BUSY_PACE: Duration = Duration::from_millis(20);

/// Between two keys for an app that lost some.
const SLOW_PACE: Duration = Duration::from_millis(40);

/// What a field holds, next to what was typed into it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Typed {
    /// All of it, or what the app made of it.
    Whole,
    /// Only some of it, or in another order.
    Garbled,
    Nothing,
}

fn compare(text: &str, field: &Element) -> Typed {
    // A line break at the end may have sent the text off.
    let expected = text.trim_end_matches('\n');
    let sent = expected.len() < text.len();
    if !field.is_filled() {
        return if expected.is_empty() || sent { Typed::Whole } else { Typed::Nothing };
    }
    let value = field.value.trim_end_matches('\n');
    let (typed, held) = (expected.chars().count(), value.chars().count());
    if field.kind == tree::kind::SECURE_TEXT_FIELD {
        return if held < typed { Typed::Garbled } else { Typed::Whole };
    }
    // A field with a longest length keeps the start of the text, and one that formats it has more than was typed.
    if expected.starts_with(value) && held == typed || held > typed {
        return Typed::Whole;
    }
    let mut rest: Vec<char> = expected.chars().collect();
    let all_typed = value.chars().all(|char| rest.iter().position(|typed| *typed == char).map(|at| rest.remove(at)).is_some());
    // Until it stops changing, the start of the text is all that has arrived so far.
    if all_typed { Typed::Garbled } else { Typed::Whole }
}

fn focused(elements: &[Element]) -> Option<&Element> {
    elements.iter().find(|element| element.is_field() && element.is_focused())
}

fn ms(duration: u32) -> Duration {
    Duration::from_millis(duration.into())
}

/// Whether the process is the one that draws the home screen.
fn is_home(pid: i32) -> bool {
    process_name(pid).is_some_and(|name| matches!(name.as_str(), "SpringBoard" | "PineBoard" | "HeadBoard"))
}

fn has_keyboard(elements: &[Element], size: ViewportSize) -> bool {
    // Turned or not, a keyboard that shows starts above the longer side.
    let screen = ViewportSize { width: size.width.max(size.height), height: size.height };
    let shown = |element: &Element| !element.frame.is_empty() && screen.contains(Point { x: element.frame.x.max(0.0), y: element.frame.y + 1.0 });
    elements.iter().any(|element| element.kind == tree::kind::KEYBOARD && shown(element))
}

/// The keys go to whoever has the focus, so what cannot be typed is refused before anything is touched.
fn check_typeable(text: &str, sensitive: bool) -> Outcome<()> {
    if sensitive && text.chars().any(|char| us_key(char).is_none()) {
        return Err(DriverFailure::unsupported("a sensitive text can hold only what a US keyboard types, since other characters go through the clipboard"));
    }
    Ok(())
}

trait Text {
    fn is_sensitive(&self) -> bool;
    fn delay(&self) -> Option<u32>;
}

impl Text for FillParams {
    fn is_sensitive(&self) -> bool {
        self.sensitive
    }

    fn delay(&self) -> Option<u32> {
        self.key_delay_ms
    }
}

impl Text for TypeParams {
    fn is_sensitive(&self) -> bool {
        self.sensitive
    }

    fn delay(&self) -> Option<u32> {
        self.key_delay_ms
    }
}

fn needs_paste(text: &str, params: &impl Text) -> bool {
    let mut length = 0;
    let typeable = text.chars().inspect(|_| length += 1).all(|char| us_key(char).is_some());
    !params.is_sensitive() && (!typeable || (params.delay().is_none() && length >= PASTE_FROM))
}

macro_rules! read {
    ($session:expr, $call:expr, |$state:ident, $budget:ident| $work:expr) => {
        $session.0.read($call, move |$state, $budget| {
            $state.ready($budget)?;
            $work
        })
    };
}

macro_rules! act {
    ($session:expr, $call:expr, |$state:ident, $budget:ident| $work:expr) => {
        $session.0.act($call, move |$state, $budget| {
            $state.ready($budget)?;
            $work
        })
    };
}

/// Runs a setting that is one call to the device.
macro_rules! set {
    ($session:expr, $call:expr, |$state:ident| $work:expr) => {
        act!($session, $call, |$state, _call| {
            $work?;
            $state.touched.store(true, SeqCst);
            Ok(())
        })
    };
}

impl MobileSession for Session {
    fn close(&mut self, call: &Call) -> Outcome<()> {
        // The recording needs a moment to finish its file.
        let closed = self.0.read(call, |state, call| state.video.take().map_or(Ok(()), |video| video.stop(call).map(drop)));
        self.0.stop(call.remaining().max(Duration::from_millis(500)));
        closed
    }

    fn open_app(&mut self, params: &AppOpenParams, call: &Call) -> Outcome<ForegroundAppInfo> {
        let params = params.clone();
        act!(self, call, |state, call| state.open_app(&params, call))
    }

    fn close_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        let bundle_id = bundle_id.to_owned();
        act!(self, call, |state, _call| state.close_app(&bundle_id))
    }

    fn install_app(&mut self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo> {
        let params = params.clone();
        act!(self, call, |state, call| state.install_app(&params, call))
    }

    fn uninstall_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<bool> {
        let bundle_id = bundle_id.to_owned();
        act!(self, call, |state, _call| state.uninstall_app(&bundle_id))
    }

    fn list_apps(&mut self, call: &Call) -> Outcome<Vec<InstalledAppInfo>> {
        read!(self, call, |state, _call| Ok(state.device.apps()?.into_iter().map(|app| app.info).collect()))
    }

    fn clear_app_data(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        let bundle_id = bundle_id.to_owned();
        act!(self, call, |state, call| state.clear_app_data(&bundle_id, call))
    }

    fn foreground_app(&mut self, call: &Call) -> Outcome<Option<ForegroundAppInfo>> {
        read!(self, call, |state, call| state.foreground_app(call))
    }

    fn snapshot(&mut self, params: &SnapshotParams, call: &Call) -> Outcome<RawSnapshot> {
        let params = params.clone();
        read!(self, call, |state, call| state.snapshot(&params, call))
    }

    fn screenshot(&mut self, params: &ScreenshotParams, call: &Call) -> Outcome<ScreenshotResult> {
        let params = params.clone();
        read!(self, call, |state, call| state.screenshot(&params, call))
    }

    fn settle(&mut self, params: &SettleParams, call: &Call) -> Outcome<SettleResult> {
        let params = params.clone();
        read!(self, call, |state, call| state.screen.settle(&params, call))
    }

    fn tap(&mut self, params: &TapParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        act!(self, call, |state, call| {
            let aim = state.aim(params.point, params.target.as_ref(), call)?;
            state.hid.press(aim.upright, TAP, call)
        })
    }

    fn multi_tap(&mut self, params: &MultiTapParams, call: &Call) -> Outcome<()> {
        const DOUBLE_TAP: u32 = 60;
        let params = params.clone();
        act!(self, call, |state, call| {
            let aim = state.aim(params.point, params.target.as_ref(), call)?;
            for tap in 0..params.count {
                if tap > 0 {
                    call.wait(ms(params.interval_ms.unwrap_or(DOUBLE_TAP)))?;
                }
                state.hid.press(aim.upright, TAP, call)?;
            }
            Ok(())
        })
    }

    fn long_press(&mut self, params: &LongPressParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        act!(self, call, |state, call| {
            let aim = state.aim(params.point, params.target.as_ref(), call)?;
            state.hid.press(aim.upright, ms(params.duration_ms), call)
        })
    }

    fn hover(&mut self, _point: Point, _call: &Call) -> Outcome<()> {
        Err(DriverFailure::unsupported("an iOS simulator has no pointer to hover with"))
    }

    fn swipe(&mut self, params: &SwipeParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        act!(self, call, |state, call| state.swipe(&params, call))
    }

    fn drag(&mut self, params: &DragParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        act!(self, call, |state, call| state.drag(&params, call))
    }

    fn fill(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        act!(self, call, |state, call| state.fill(&params, call))
    }

    fn type_text(&mut self, params: &TypeParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        act!(self, call, |state, call| state.type_text(&params, call))
    }

    fn press_key(&mut self, params: &PressKeyParams, call: &Call) -> Outcome<()> {
        let key = params.key;
        act!(self, call, |state, call| state.hid.press_key(key, call))
    }

    fn dismiss_keyboard(&mut self, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.dismiss_keyboard(call))
    }

    fn back(&mut self, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.back(call))
    }

    fn home(&mut self, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.home(call))
    }

    fn press_button(&mut self, button: HardwareButton, call: &Call) -> Outcome<()> {
        let usage = match button {
            HardwareButton::VolumeUp => hid::VOLUME_UP,
            HardwareButton::VolumeDown => hid::VOLUME_DOWN,
            HardwareButton::Power => hid::LOCK,
        };
        act!(self, call, |state, call| state.hid.click(usage, call))
    }

    fn press_remote(&mut self, key: RemoteKey, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.press_remote(key, call))
    }

    fn alert(&mut self, action: AlertAction, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.alert(action, call))
    }

    fn shake(&mut self, call: &Call) -> Outcome<()> {
        set!(self, call, |state| state.device.post("com.apple.UIKit.SimulatorShake"))
    }

    fn lock(&mut self, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.lock(call))
    }

    fn unlock(&mut self, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.unlock(call))
    }

    fn is_locked(&mut self, call: &Call) -> Outcome<bool> {
        read!(self, call, |state, _call| state.is_locked())
    }

    fn set_permission(&mut self, params: &PermissionParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        set!(self, call, |state| state.device.set_permission(&params))
    }

    fn set_location(&mut self, params: &LocationParams, call: &Call) -> Outcome<()> {
        let params = *params;
        set!(self, call, |state| state.device.set_location(&params))
    }

    fn clear_location(&mut self, call: &Call) -> Outcome<()> {
        set!(self, call, |state| state.device.clear_location())
    }

    fn set_appearance(&mut self, appearance: Appearance, call: &Call) -> Outcome<()> {
        set!(self, call, |state| state.device.set_appearance(appearance))
    }

    fn set_locale(&mut self, locale: Option<&str>, call: &Call) -> Outcome<LocaleChange> {
        let locale = locale.map(str::to_owned);
        act!(self, call, |state, call| state.set_locale(locale.as_deref(), call))
    }

    fn set_orientation(&mut self, orientation: Orientation, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| state.set_orientation(orientation, call))
    }

    fn set_wifi(&mut self, enabled: bool, _call: &Call) -> Outcome<()> {
        if enabled { Ok(()) } else { Err(shares_network()) }
    }

    fn set_airplane_mode(&mut self, enabled: bool, _call: &Call) -> Outcome<()> {
        if enabled { Err(shares_network()) } else { Ok(()) }
    }

    fn fold(&mut self, _pose: FoldPose, call: &Call) -> Outcome<()> {
        read!(self, call, |state, _call| Err(DriverFailure::unsupported(format!("{} does not fold", state.device.name()))))
    }

    fn biometric(&mut self, params: &BiometricParams, call: &Call) -> Outcome<()> {
        let BiometricParams { sensor, result } = *params;
        set!(self, call, |state| {
            let verdict = if result == BiometricMatch::Match { "match" } else { "nomatch" };
            state.check_sensor(sensor).and_then(|channel| state.device.post(&format!("com.apple.BiometricKit_Sim.{channel}.{verdict}")))
        })
    }

    fn enroll_biometric(&mut self, params: &EnrollBiometricParams, call: &Call) -> Outcome<()> {
        let EnrollBiometricParams { sensor, enrolled } = *params;
        set!(self, call, |state| state.check_sensor(sensor).and_then(|_| state.device.enroll_biometrics(enrolled)))
    }

    fn clear_keychain(&mut self, call: &Call) -> Outcome<()> {
        set!(self, call, |state| state.device.reset_keychain())
    }

    fn read_clipboard(&mut self, call: &Call) -> Outcome<String> {
        read!(self, call, |state, call| Ok(state.pasteboard()?.read(call)?.unwrap_or_default()))
    }

    fn write_clipboard(&mut self, text: &str, call: &Call) -> Outcome<()> {
        let text = text.to_owned();
        act!(self, call, |state, call| state.pasteboard()?.write(&text, call))
    }

    fn start_video(&mut self, params: &VideoStartParams, call: &Call) -> Outcome<()> {
        let params = params.clone();
        read!(self, call, |state, call| state.start_video(&params, call))
    }

    fn stop_video(&mut self, call: &Call) -> Outcome<VideoStopResult> {
        // Also after the simulator shut down, for what was recorded until then.
        self.0.read(call, |state, call| state.video.take().ok_or_else(|| DriverFailure::invalid_argument("no recording runs"))?.stop(call))
    }
}

fn shares_network() -> DriverFailure {
    DriverFailure::unsupported("an iOS simulator shares this Mac's network, which it cannot turn off")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_secret_never_goes_through_the_clipboard() {
        let typed = |text: &str, sensitive| TypeParams { text: text.into(), sensitive, key_delay_ms: None };
        let long = "a".repeat(PASTE_FROM);
        for (text, sensitive, pastes) in [("abc", false, false), ("zażółć", false, true), (&long, false, true), (&long, true, false)] {
            assert_eq!(needs_paste(text, &typed(text, sensitive)), pastes, "{} characters", text.len());
        }
        // One key at a time was asked for.
        assert!(!needs_paste(&long, &TypeParams { key_delay_ms: Some(20), ..typed(&long, false) }));
        let refused = check_typeable("hasło-ż", true).expect_err("it has characters no key types");
        assert_eq!(refused.code, DriverErrorCode::UnsupportedCapability);
        assert!(!refused.message.contains("has\u{142}o"));
        assert!(check_typeable("hasło-ż", false).is_ok());
    }

    #[test]
    fn only_text_that_lost_characters_is_typed_again() {
        let field = |kind, value: &str| Element { kind, value: value.into(), placeholder: "Name".into(), ..Default::default() };
        let read = |text: &str, value: &str| compare(text, &field(tree::kind::TEXT_FIELD, value));
        assert_eq!(read("q -- 42", "q -- 42"), Typed::Whole);
        assert_eq!(read("q -- 42", "q -- 2"), Typed::Garbled);
        assert_eq!(read("q -- 42", "q --42 "), Typed::Garbled);
        assert_eq!((read("q", ""), read("q", "Name")), (Typed::Nothing, Typed::Nothing));
        // What the app formats or changes, and what it sent off.
        assert_eq!(read("5551234", "555-1234"), Typed::Whole);
        assert_eq!(read("ab1", "AB1"), Typed::Whole);
        assert_eq!(read("hello\n", ""), Typed::Whole);
        let secret = |value: &str| compare("1234", &field(tree::kind::SECURE_TEXT_FIELD, value));
        assert_eq!((secret("••••"), secret("•••"), secret("")), (Typed::Whole, Typed::Garbled, Typed::Nothing));
    }
}
