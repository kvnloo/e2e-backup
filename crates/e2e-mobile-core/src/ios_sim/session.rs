//! One open simulator: every operation of the driver, made of the parts beside this file.

use super::ax::{Accessibility, App};
use super::device::{Build, Device, Family, LinkPrompt, LocaleSetting, Simulators, bundle_info, bundle_of_process, is_running, privacy_services, process_name};
use super::hid::{self, Ending, Hid, us_key};
use super::pasteboard::Pasteboard;
use super::screen::Screen;
use super::tree::{self, Element};
use super::video::{Recording, Touches};
use super::worker::{Worker, change};
use crate::call::{Call, CancelToken};
use crate::driver::{Claim, MobileSession, OpenedSession};
use crate::settle::{self, BoundsTracker, Placement, Seen};
use crate::types::*;
use crate::typing::{Kept, incomplete, kept};
use std::cmp::Ordering;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

const LOCK_STATE: &str = "com.apple.springboard.lockstate";
const SCREEN_OFF: &str = "com.apple.springboard.hasBlankedScreen";

/// Between two looks at something that changes in its own time.
const POLL: Duration = Duration::from_millis(40);

/// A screen nothing was drawn on for this long has nothing in motion.
const AT_REST: Duration = Duration::from_millis(100);

/// How long an aimed touch waits for motion on the screen to end, when the element itself holds still.
const MOTION_LIMIT: Duration = Duration::from_millis(400);

/// How long a list may coast on after a fling. A touch meanwhile only stops it, and WebKit reports where its elements are
/// too seldom to tell from that whether they move.
const COAST: Duration = Duration::from_millis(3000);

/// How old a snapshot may be for a touch to rely on it. An element can go without anything being drawn.
const FRESH: Duration = Duration::from_millis(500);

/// How old the last read may be for a snapshot to be made of it, when nothing was drawn since. A caller that finds an element
/// and then acts on it takes two in a row.
const SAME_MOMENT: Duration = Duration::from_millis(60);

/// How long after an input an app may show what it did without a frame that tells.
const REACTION: Duration = Duration::from_millis(100);

/// How long an element may be missing before it counts as gone. A screen that comes in can drop its elements for a moment.
const GONE: Duration = Duration::from_secs(1);

/// How long an app that just started may leave its first tree unanswered.
const FIRST_ANSWER: Duration = Duration::from_secs(8);

/// Text this long is pasted, since a field takes about 8 ms for each key.
const PASTE_FROM: usize = 300;

const DEFAULT_QUALITY: u8 = 80;

pub fn boot(udid: &str, call: &Call) -> Outcome<DeviceInfo> {
    let device = Simulators::connect()?.find(udid)?;
    // Input has to be claimed before another tool does, and works as soon as the simulator takes connections.
    device.boot(call, |device| drop(Hid::connect(device, Arc::default(), call)))?;
    Ok(device.info())
}

pub fn open(udid: &str, claim: Claim, call: &Call) -> Outcome<OpenedSession> {
    let touched = Arc::new(AtomicBool::new(false));
    let (id, flag) = (udid.to_owned(), touched.clone());
    let worker = Worker::start(format!("ios-sim-{udid}"), touched, claim, call, move |call| {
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
    /// Whether the keyboard is set up for typing, which changes settings that outlive the session.
    types: bool,
    /// Whether the system ignores Shift while no hardware keyboard is attached.
    drops_shift: bool,
    /// Whether a hardware keyboard is attached right now, which hides the software one.
    attached: bool,
    /// The locale the device had before the first change, and the tag that change answered for it.
    first_locale: Option<(Option<String>, LocaleSetting)>,
    /// The app that was last seen in front.
    app: Option<(i32, ForegroundAppInfo)>,
    link_prompts: Option<Vec<LinkPrompt>>,
    /// When the last operation that acts on the device ended. What it set off may not have been drawn yet.
    acted: Instant,
    seen: Option<LastLook>,
    /// When a finger last let go at full speed, until a touch waited for what that set in motion.
    flung: Option<Instant>,
}

/// What the last snapshot read, when it began, and how many frames had been drawn before it.
struct LastLook {
    look: Look,
    at: Instant,
    frames: u64,
}

/// One read of the app in front. Its frames are where the user sees them, in the viewport and orientation beside them.
struct Look {
    app: App,
    list: Vec<Element>,
    truncated: bool,
    orientation: Orientation,
    viewport: ViewportSize,
}

impl Look {
    fn shows_keyboard(&self) -> bool {
        tree::shows_keyboard(&self.list, self.viewport)
    }
}

/// Where a touch goes: as the user sees the screen, and on the screen held upright.
struct Aim {
    seen: Point,
    orientation: Orientation,
    upright: Point,
    /// What was on the screen then, when a target was looked up.
    look: Option<Look>,
}

impl State {
    fn connect(device: Device, touched: Arc<AtomicBool>, call: &Call) -> Outcome<Self> {
        // A boot that still runs, started by someone else.
        device.boot(call, |device| drop(Hid::connect(device, Arc::default(), call)))?;
        let (size, scale) = device.screen()?;
        let tv = device.family() == Some(Family::Tv);
        let hid = Hid::connect(&device, touched.clone(), call)?;
        let screen = Arc::new(Screen::connect(&device, call)?);
        let accessibility = Accessibility::connect(&device)?;
        let boot = device.boot_id();
        let drops_shift = !tv && device.os_version().is_some_and(|version| drops_shift(&version));
        let mut state = Self {
            device,
            boot,
            size,
            scale,
            tv,
            touched,
            hid,
            accessibility,
            screen,
            pasteboard: None,
            video: None,
            types: tv,
            drops_shift,
            attached: false,
            first_locale: None,
            app: None,
            link_prompts: None,
            acted: Instant::now(),
            seen: None,
            flung: None,
        };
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
        let touches =
            reacts(self, &|state| state.hid.drag(from, to, Duration::ZERO, Duration::from_millis(200), Ending::Rested(Duration::from_millis(200)), call))?;
        let buttons = touches && reacts(self, &|state| state.hid.click(hid::VOLUME_DOWN, call).and_then(|()| state.hid.click(hid::VOLUME_UP, call)))?;
        if !buttons {
            return Err(hid::taken_over(&self.device));
        }
        self.hid.confirm();
        Ok(())
    }

    /// Runs an operation that acts on the device, after which nothing that was read before holds. Before the first one the
    /// device keeps its own settings, since a session may open only to see whether the device is free.
    fn acting<T>(&mut self, call: &Call, work: impl FnOnce(&mut Self) -> Outcome<T>) -> Outcome<T> {
        if !self.types {
            self.device.set_hardware_keyboard(false)?;
            self.device.set_literal_typing(call)?;
            self.types = true;
        }
        let outcome = work(self);
        self.acted = Instant::now();
        self.seen = None;
        outcome
    }

    fn settle(&self, params: &SettleParams, call: &Call) -> Outcome<SettleResult> {
        self.screen.settle(params, self.screen.quiet_for().min(self.acted.elapsed()), call)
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

    /// The app in front and all its elements, with the way the interface faced while they were read.
    fn look(&mut self, max_children: Option<u32>, call: &Call) -> Outcome<Look> {
        let screen = self.screen.clone();
        let (orientation, (app, mut elements)) = facing_one_way(call, || screen.orientation(), |_| self.elements(max_children, call).map(Some))?;
        if is_home(app.pid) {
            tree::face_user(&mut elements.list, orientation, self.size);
        }
        Ok(Look { app, list: elements.list, truncated: elements.truncated, orientation, viewport: self.viewport(orientation) })
    }

    /// An app that is busy gets until the end of the call.
    fn elements(&mut self, max_children: Option<u32>, call: &Call) -> Outcome<(App, super::ax::Elements)> {
        loop {
            let app = self.accessibility.front(call)?;
            let elements = self.accessibility.elements(&app, max_children, call).and_then(|elements| match elements {
                None => call.wait(POLL).map(|()| None),
                elements => Ok(elements),
            });
            match elements {
                Ok(Some(elements)) if is_home(app.pid) && tree::only_authenticates(&elements.list) => {
                    match self.app.as_ref().map(|(pid, _)| *pid).filter(|pid| is_running(*pid)) {
                        Some(pid) => {
                            if let Some(app) = self.accessibility.application(pid, call)?
                                && let Some(elements) = self.accessibility.elements(&app, max_children, call)?
                            {
                                return Ok((app, elements));
                            }
                            call.wait(POLL)?;
                        }
                        None => return Ok((app, elements)),
                    }
                }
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
        let frames = self.screen.frames();
        let holds = |seen: &LastLook| seen.frames == frames && seen.at.elapsed() < SAME_MOMENT && seen.at.saturating_duration_since(self.acted) >= REACTION;
        let known = self.seen.take().filter(|seen| params.max_children.is_none() && holds(seen));
        let (look, at) = match known {
            Some(seen) => (seen.look, seen.at),
            None => (self.look(params.max_children, call)?, started),
        };
        let Look { orientation, viewport, .. } = look;
        let tree = tree::read(&look.list, viewport, params);
        let info = self.describe(look.app.pid);
        let truncated = look.truncated || tree.truncated;
        self.seen = params.max_children.is_none().then_some(LastLook { look, at, frames });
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
            let shown = self
                .device
                .set_status_bar()
                .and_then(|()| self.until(Duration::from_millis(500), call, |state, _| Ok(state.screen.frames() > before && state.screen.quiet_for() > POLL)));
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
        let screen = self.screen.clone();
        let (orientation, (seen, look)) = facing_one_way(
            call,
            || screen.orientation(),
            |orientation| {
                let viewport = self.viewport(orientation);
                match target {
                    Some(target) => Ok(self.locate(target, orientation, call)?.map(|(rect, look)| (rect.center(), Some(look)))),
                    None if viewport.contains(point) => Ok(Some((point, None))),
                    None => Err(DriverFailure::invalid_argument(format!(
                        "({}, {}) is outside the screen of {}x{} points",
                        point.x, point.y, viewport.width, viewport.height
                    ))),
                }
            },
        )?;
        Ok(Aim { seen, orientation, upright: hid::upright(seen, orientation, self.size), look })
    }

    /// Where the target is, and the look that found it there. `None` once the interface no longer faces `orientation`.
    fn locate(&mut self, target: &NodeTarget, orientation: Orientation, call: &Call) -> Outcome<Option<(Rect, Look)>> {
        const ALL: SnapshotParams = SnapshotParams { interactive_only: false, max_depth: None, max_children: None };
        let viewport = self.viewport(orientation);
        let (mut last, mut turned) = (None, false);
        let mut missing: Option<Instant> = None;
        let rests = self.screen.quiet_for() >= AT_REST;
        let flung = self.flung.take();
        // Nothing was drawn since the last snapshot, so the element is where that one found it.
        let fresh = |seen: &LastLook| rests && seen.at.elapsed() < FRESH && seen.frames == self.screen.frames();
        let mut known = self.seen.take().filter(fresh).map(|seen| seen.look);
        let mut read = |state: &mut Self| {
            let look = match known.take() {
                Some(look) => look,
                None => state.look(None, call)?,
            };
            turned = look.orientation != orientation;
            if turned {
                return Err(DriverFailure::engine("the device turned"));
            }
            let seen = target.find(&tree::read(&look.list, viewport, &ALL).nodes).map(Seen::from);
            last = Some(look);
            if seen.is_some() {
                missing = None;
            } else if missing.get_or_insert_with(Instant::now).elapsed() >= GONE {
                return Err(DriverFailure::new(DriverErrorCode::ElementNotFound, format!("{}: the element is gone from the screen", call.label())));
            }
            Ok(seen)
        };
        let still = rests || {
            let coasts = COAST.saturating_sub(flung.map_or(COAST, |flung| flung.elapsed()));
            let quiet = if coasts.is_zero() { AT_REST / 2 } else { AT_REST };
            let params = SettleParams { quiet_ms: quiet.as_millis() as u32, timeout_ms: coasts.max(MOTION_LIMIT).as_millis() as u32 };
            self.screen.settle(&params, Duration::ZERO, call)?.settled
        };
        let first = if still { read(self) } else { Ok(None) };
        let rect = first.and_then(|first| match BoundsTracker::new(viewport).observe(first, Instant::now(), true) {
            Placement::Still(rect) => Ok(rect),
            _ => settle::wait_until_in_place(viewport, call, || read(self)),
        });
        if turned {
            return Ok(None);
        }
        Ok(Some(rect?).zip(last))
    }

    fn swipe(&mut self, params: &SwipeParams, call: &Call) -> Outcome<()> {
        let from = self.aim(params.from, None, call)?;
        let to = self.aim_within(params.to, from.orientation)?;
        let over = ms(params.duration_ms);
        let (over, ending) = match over.cmp(&STEP) {
            Ordering::Less => (over, Ending::Flung),
            Ordering::Equal => (STEP_PACE, Ending::Slowed),
            Ordering::Greater => (over, Ending::Slowed),
        };
        self.hid.drag(from.upright, to, Duration::ZERO, over, ending, call)?;
        self.flung = matches!(ending, Ending::Flung).then(Instant::now);
        Ok(())
    }

    fn drag(&mut self, params: &DragParams, call: &Call) -> Outcome<()> {
        const REST: Duration = Duration::from_millis(100);
        let from = self.aim(params.from, params.target.as_ref(), call)?;
        let to = self.aim_within(params.to, from.orientation)?;
        self.hid.drag(from.upright, to, ms(params.hold_ms), ms(params.duration_ms), Ending::Rested(REST), call)
    }

    /// Where a finger that is down ends up. It may go no further than the edge of the screen.
    fn aim_within(&self, point: Point, orientation: Orientation) -> Outcome<Point> {
        if !(point.x.is_finite() && point.y.is_finite()) {
            return Err(DriverFailure::invalid_argument("a gesture cannot end nowhere"));
        }
        let viewport = self.viewport(orientation);
        let within = Point { x: point.x.clamp(0.0, viewport.width - 1.0), y: point.y.clamp(0.0, viewport.height - 1.0) };
        Ok(hid::upright(within, orientation, self.size))
    }

    // Typing.

    fn fill(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        let text = params.text.replace("\r\n", "\n");
        check_typeable(&text, params.sensitive)?;
        let aim = self.aim(params.point, params.target.as_ref(), call)?;
        let look = match aim.look {
            Some(look) => look,
            None => self.look(None, call)?,
        };
        let (field, named, newly) = self.focus(&look, aim.seen, aim.upright, call)?;
        // A field that is not known to be empty gets all it holds selected, which takes Shift too.
        let shifts = needs_shift(&text) || field.as_ref().is_none_or(Element::is_filled);
        self.with_shift(shifts, call, |state| state.fill_focused(&text, params, field, named, newly, call))
    }

    fn fill_focused(&mut self, text: &str, params: &FillParams, field: Option<Element>, named: Option<Naming>, newly: bool, call: &Call) -> Outcome<()> {
        let pastes = needs_paste(text, params);
        if field.as_ref().is_none_or(Element::is_filled) {
            self.hid.select_all(call)?;
            if text.is_empty() || pastes || field.as_ref().is_none_or(|field| field.kind == tree::kind::SECURE_TEXT_FIELD) {
                self.clear(call)?;
            }
        }
        if pastes {
            return self.paste(text, call);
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
        let Some(named) = named.filter(|_| !text.is_empty()) else { return Ok(()) };
        let mut old = field.as_ref().filter(|field| field.is_filled()).map(|field| field.value.clone()).unwrap_or_default();
        let mut unsure = None;
        let mut slowly = false;
        loop {
            match self.wait_for_text(text, &old, &named, call)? {
                Typed::Whole => return Ok(()),
                // The app shows the same again, though Shift surely counted, so that is the form it gives the text.
                Typed::Unsure(now) if unsure.as_ref() == Some(&now) => return Ok(()),
                Typed::Unsure(now) if unsure.is_none() => {
                    unsure = Some(now);
                    slowly = true;
                    self.with_hardware_keyboard(call, |state| {
                        state.hid.select_all(call)?;
                        state.hid.type_keys(text.chars(), pace.max(SLOW_PACE), call)?;
                        call.wait(READ)
                    })?;
                    continue;
                }
                Typed::Start(rest) => {
                    let mut rest = rest.chars();
                    if !self.takes_more(rest.by_ref().take(1), &named, pace, call)? {
                        return Ok(());
                    }
                    // It had room for more, so it lost keys. A password does not tell which.
                    if named.kind != tree::kind::SECURE_TEXT_FIELD {
                        self.hid.type_keys(rest, pace.max(SLOW_PACE), call)?;
                        return if self.wait_for_text(text, "", &named, call)? == Typed::Whole { Ok(()) } else { Err(incomplete(call.label())) };
                    }
                }
                Typed::Garbled | Typed::Nothing | Typed::Unsure(_) => {}
            }
            if std::mem::replace(&mut slowly, true) {
                return Err(incomplete(call.label()));
            }
            old.clear();
            self.with_shift(true, call, |state| {
                state.hid.select_all(call)?;
                state.clear(call)?;
                state.hid.type_keys(text.chars(), pace.max(SLOW_PACE), call)
            })?;
        }
    }

    /// Runs `work`, whose keys need Shift if `shifts` says so, with what the system takes for Shift to count.
    fn with_shift<T>(&mut self, shifts: bool, call: &Call, work: impl FnOnce(&mut Self) -> Outcome<T>) -> Outcome<T> {
        if !shifts || !self.drops_shift || self.attached {
            return work(self);
        }
        self.with_hardware_keyboard(call, |state| {
            let done = work(state)?;
            call.wait(READ)?;
            Ok(done)
        })
    }

    /// Runs `work` with a hardware keyboard attached. The software one is hidden meanwhile, and iOS brings it back about a
    /// second after the other left. This waits for that, since it would cover what the next touch is aimed at.
    fn with_hardware_keyboard<T>(&mut self, call: &Call, work: impl FnOnce(&mut Self) -> Outcome<T>) -> Outcome<T> {
        if self.attached {
            return work(self);
        }
        let mut focus = false;
        // It may still be on its way in for a field that just got the focus.
        let shown = self.until(Duration::from_millis(300), call, |state, call| {
            let look = state.look(None, call)?;
            focus = focused(&look.list).is_some();
            Ok(look.shows_keyboard())
        })?;
        self.device.set_hardware_keyboard(true)?;
        self.attached = true;
        // The software keyboard leaves once the app knows about the other one, and takes its keys from then on.
        let known = self.until(Duration::from_millis(600), call, |state, call| Ok(!state.look(None, call)?.shows_keyboard()));
        let done = known.and_then(|_| work(self));
        self.attached = false;
        let detached = self.device.set_hardware_keyboard(false);
        let done = done?;
        detached?;
        if shown {
            self.until(Duration::from_secs(2), call, |state, call| {
                let look = state.look(None, call)?;
                Ok(look.shows_keyboard() || (focus && focused(&look.list).is_none()))
            })?;
        }
        Ok(done)
    }

    /// Types one more character, and answers whether the field took it. One that is full does not, nor does one that lost
    /// the focus.
    fn takes_more(&mut self, next: impl Iterator<Item = char>, field: &Naming, pace: Duration, call: &Call) -> Outcome<bool> {
        const FULL: Duration = Duration::from_millis(600);
        let value = |state: &mut Self, call: &Call| Ok(field.find(&state.look(None, call)?.list).map(|field| field.value.clone()));
        let before = value(self, call)?;
        if before.is_none() {
            return Ok(false);
        }
        self.hid.type_keys(next, pace, call)?;
        let mut now = None;
        let changed = self.until(FULL, call, |state, call| {
            now = value(state, call)?;
            Ok(now != before)
        })?;
        Ok(changed && now.is_some())
    }

    /// Taps the field at a point unless it has the focus, and answers it once it does, what tells it from other fields, and
    /// whether it needed the tap. `None` for a field that hides from accessibility, and shows only by its keyboard that it
    /// has the focus.
    fn focus(&mut self, look: &Look, seen: Point, upright: Point, call: &Call) -> Outcome<(Option<Element>, Option<Naming>, bool)> {
        let is_here = |field: &Element| {
            let Rect { x, y, width, height } = field.frame;
            (x - 1.0..=x + width + 1.0).contains(&seen.x) && (y - 1.0..=y + height + 1.0).contains(&seen.y)
        };
        let earlier = focused(&look.list);
        if let Some(field) = earlier.filter(|field| is_here(field)) {
            return Ok((Some(field.clone()), Naming::of_focused(&look.list), false));
        }
        let keyboard_was = look.shows_keyboard();
        self.hid.press(upright, TAP, call)?;
        let (mut field, mut named, mut keyboard_is) = (None, None, false);
        self.until(Duration::from_secs(2), call, |state, call| {
            let look = state.look(None, call)?;
            keyboard_is = look.shows_keyboard();
            // A tap on a field's label may focus a field that is beside the point.
            let is_new = |field: &Element| {
                earlier.is_none_or(|earlier| (&field.identifier, &field.label, field.frame) != (&earlier.identifier, &earlier.label, earlier.frame))
            };
            field = focused(&look.list).filter(|field| is_here(field) || is_new(field)).cloned();
            named = Naming::of_focused(&look.list);
            Ok(field.is_some())
        })?;
        if field.is_none() && (keyboard_was || !keyboard_is) {
            return Err(DriverFailure::new(DriverErrorCode::ElementNotActionable, "a tap on the element did not focus a text field")
                .with_hint("check that the element is an enabled text field"));
        }
        let named = named.filter(|_| field.is_some());
        Ok((field, named, true))
    }

    /// Deletes what is selected, and waits until the field is empty.
    fn clear(&mut self, call: &Call) -> Outcome<()> {
        self.hid.press_key(Key::Backspace, call)?;
        let empty = |state: &mut Self, call: &Call| Ok(focused(&state.look(None, call)?.list).is_none_or(|field| !field.is_filled()));
        if self.until(Duration::from_secs(1), call, empty)? { Ok(()) } else { Err(DriverFailure::engine("the field did not clear")) }
    }

    /// Waits until the field holds what was typed, or no longer changes.
    fn wait_for_text(&mut self, text: &str, old: &str, named: &Naming, call: &Call) -> Outcome<Typed> {
        const UNCHANGED: Duration = Duration::from_millis(300);
        const EMPTY: Duration = Duration::from_millis(1000);
        let mut last: Option<(String, Instant)> = None;
        let mut typed = Typed::Garbled;
        self.until(Duration::from_secs(5), call, |state, call| {
            let look = state.look(None, call)?;
            // The app moved on: it took the focus away, or gave it to the next field.
            let Some(field) = named.find(&look.list) else {
                typed = Typed::Whole;
                return Ok(true);
            };
            typed = compare(text, old, field);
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
            let pace = ms(params.key_delay_ms.unwrap_or(0)).max(BLIND_PACE);
            self.with_shift(needs_shift(&text), call, |state| state.hid.type_keys(text.chars(), pace, call))
        }
    }

    /// Pastes the text, and puts back what the clipboard held. Command+V works only while a hardware keyboard is attached.
    fn paste(&mut self, text: &str, call: &Call) -> Outcome<()> {
        let value = |look: Look| focused(&look.list).map(|field| field.value.clone());
        let before = value(self.look(None, call)?);
        let clipboard = self.pasteboard()?.read(call)?;
        let pasted = self.write_clipboard(text, call).and_then(|()| {
            self.with_hardware_keyboard(call, |state| {
                state.hid.paste(call)?;
                let read_by = Instant::now() + Duration::from_millis(400);
                // The app reads the clipboard when it handles the keys, so it has to hold the text until then.
                let landed = state.until(Duration::from_secs(2), call, |state, call| {
                    let now = value(state.look(None, call)?);
                    Ok(if now.is_some() { now != before } else { Instant::now() > read_by })
                })?;
                if landed { Ok(()) } else { Err(DriverFailure::engine("the field did not take the text")) }
            })
        });
        // Also after a cancel, for which the call has no time left.
        let after = Call::new(call.label(), Duration::from_secs(2), CancelToken::default());
        let restored = self.write_clipboard(clipboard.as_deref().unwrap_or_default(), &after);
        pasted.and(restored)
    }

    fn pasteboard(&mut self) -> Outcome<&Pasteboard> {
        if self.pasteboard.is_none() {
            self.pasteboard = Some(Pasteboard::connect(&self.device)?);
        }
        self.pasteboard.as_ref().ok_or_else(|| DriverFailure::engine("the simulator has no clipboard"))
    }

    fn write_clipboard(&mut self, text: &str, call: &Call) -> Outcome<()> {
        let touched = self.touched.clone();
        self.pasteboard()?.write(text, &touched, call)
    }

    fn dismiss_keyboard(&mut self, call: &Call) -> Outcome<()> {
        if self.tv || !self.look(None, call)?.shows_keyboard() {
            return Ok(());
        }
        if self.device.family() == Some(Family::Pad) && self.press_to_hide_keyboard(call)? {
            return Ok(());
        }
        // The key toggles, and in a web page the first press can go to a keyboard that counts as hidden.
        for _ in 0..3 {
            self.hid.click(hid::TOGGLE_KEYBOARD, call)?;
            if self.until(Duration::from_millis(800), call, |state, call| Ok(!state.look(None, call)?.shows_keyboard()))? {
                return Ok(());
            }
        }
        Err(DriverFailure::engine("the keyboard did not go away"))
    }

    /// Dismisses the keyboard of an iPad the way a person does, and answers whether it went. The button that toggles
    /// the keyboard leaves the focus and a bar of shortcuts there, so the app does not learn that the keyboard is gone, and
    /// the next touch is spent on it.
    fn press_to_hide_keyboard(&mut self, call: &Call) -> Outcome<bool> {
        // A key that still slides in is not where its frame says.
        self.screen.settle(&SettleParams { quiet_ms: 50, timeout_ms: 600 }, Duration::ZERO, call)?;
        let mut look = self.look(None, call)?;
        // The popover for numbers would leave the focus when it goes. A press on the field turns it into the keyboard.
        if let Some(field) = focused(&look.list).filter(|_| tree::shows_number_popover(&look.list, look.viewport)) {
            self.hid.press(hid::upright(field.frame.center(), look.orientation, self.size), TAP, call)?;
            self.until(Duration::from_millis(1000), call, |state, call| {
                let look = state.look(None, call)?;
                Ok(tree::hides_keyboard(&look.list, look.viewport).is_some())
            })?;
            self.screen.settle(&SettleParams { quiet_ms: 50, timeout_ms: 600 }, Duration::ZERO, call)?;
            look = self.look(None, call)?;
        }
        let Some(point) = tree::hides_keyboard(&look.list, look.viewport) else { return Ok(!look.shows_keyboard()) };
        self.hid.press(hid::upright(point, look.orientation, self.size), TAP, call)?;
        self.until(Duration::from_millis(1500), call, |state, call| Ok(!state.look(None, call)?.shows_keyboard()))
    }

    // Going places.

    fn back(&mut self, call: &Call) -> Outcome<()> {
        if self.tv {
            return self.press_remote(RemoteKey::Menu, call);
        }
        let Look { list, orientation, viewport: ViewportSize { width, height }, .. } = self.look(None, call)?;
        let button = list.iter().rfind(|element| element.kind == tree::kind::BUTTON && element.identifier == "BackButton" && !element.frame.is_empty());
        if let Some(button) = button {
            return self.hid.press(hid::upright(button.frame.center(), orientation, self.size), TAP, call);
        }
        let at = |x: f64| hid::upright(Point { x, y: height / 2.0 }, orientation, self.size);
        self.hid.drag(at(1.0), at(width * 0.8), Duration::ZERO, Duration::from_millis(200), Ending::Flung, call)
    }

    fn home(&mut self, call: &Call) -> Outcome<()> {
        self.hid.click(hid::HOME, call)?;
        // iOS takes no home press under a system alert, which puts SpringBoard in front as the home screen does.
        let home = self.until(Duration::from_secs(3), call, |state, call| {
            Ok(state.accessibility.frontmost(call)?.is_some_and(|app| is_home(app.pid)) && state.foreground_app(call)?.is_none())
        })?;
        if home { Ok(()) } else { Err(DriverFailure::engine("the home screen did not show").with_hint("answer the system alert first, if one is up")) }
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
            button = tree::alert_button(&state.look(None, call)?.list, action);
            Ok(button.is_some())
        })?;
        let Some(button) = button.filter(|_| shown) else {
            return Err(DriverFailure::new(DriverErrorCode::ElementNotFound, "no alert is on the screen").retryable());
        };
        self.answer(&button, call)
    }

    fn answer(&mut self, button: &Element, call: &Call) -> Outcome<()> {
        // It takes no touch while it still grows into place.
        self.screen.settle(&SettleParams { quiet_ms: 50, timeout_ms: 600 }, Duration::ZERO, call)?;
        let mut look = self.look(None, call)?;
        // The alert may have moved, or turned with the device, since it was found.
        if tree::same_button(&look.list, button).is_none() {
            return Err(DriverFailure::new(DriverErrorCode::ElementNotFound, format!("the alert went away before \"{}\" was tapped", button.label)).retryable());
        }
        // iOS drops a touch on a system alert that has just come up, so one that stayed as it was is tapped once more.
        let (asked, mut gone) = (look.list.clone(), false);
        for limit in [Duration::from_secs(1), Duration::from_secs(3)] {
            let Some(at) = tree::same_button(&look.list, button).map(|now| now.frame.center()) else { break };
            self.hid.press(hid::upright(at, look.orientation, self.size), TAP, call)?;
            gone = self.until(limit, call, |state, call| {
                look = state.look(None, call)?;
                // Another alert may have waited behind it.
                Ok(!tree::same_alert(&look.list, &asked))
            })?;
            if gone {
                break;
            }
        }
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
                self.screen.settle(&SettleParams { quiet_ms: 100, timeout_ms: 1000 }, Duration::ZERO, call)?;
            }
            if !self.is_locked()? {
                return Ok(());
            }
            // The lock screen of an iPad turns with the device.
            let orientation = self.screen.orientation();
            let ViewportSize { width, height } = self.viewport(orientation);
            let at = |y: f64| hid::upright(Point { x: width / 2.0, y }, orientation, self.size);
            self.hid.drag(at(height - 1.0), at(height * 0.35), Duration::ZERO, Duration::from_millis(150), Ending::Flung, call)?;
            if self.until(Duration::from_secs(2), call, |state, _| Ok(!state.is_locked()?))? {
                return Ok(());
            }
        }
        Err(DriverFailure::engine("the device did not unlock").with_hint("a passcode on the simulator has to be removed in its settings"))
    }

    // Apps.

    fn open_app(&mut self, params: &AppOpenParams, call: &Call) -> Outcome<ForegroundAppInfo> {
        self.device.keep_accessible(call)?;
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
        let launch = |state: &Self| change(&state.touched, call, || state.device.launch(bundle_id, &params.arguments, &params.environment, params.relaunch));
        let mut pid = launch(self)?;
        if !warm {
            self.wait_for_launch(pid, bundle_id, call)?;
            // On a busy Mac the request that found the app up can come too early for it, and then none gets an answer.
            if params.relaunch && self.never_answers(pid, call)? {
                pid = launch(self)?;
                self.wait_for_launch(pid, bundle_id, call)?;
            }
        }
        let info = ForegroundAppInfo { bundle_id: bundle_id.clone(), name: app.info.name, pid: u32::try_from(pid).ok() };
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
                if front.pid == pid && self.accessibility.application(pid, call)?.is_some() {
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

    /// Whether the app that just started has no answer to a request for its elements, however long it gets.
    fn never_answers(&self, pid: i32, call: &Call) -> Outcome<bool> {
        let patience = Call::new(call.label(), call.remaining().min(FIRST_ANSWER), call.token().clone());
        loop {
            let Some(app) = self.accessibility.frontmost(&patience).or_else(|failure| timed_out(failure, call))?.filter(|app| app.pid == pid) else {
                return Ok(false);
            };
            if self.accessibility.elements(&app, Some(1), &patience).or_else(|failure| timed_out(failure, call))?.is_some() {
                return Ok(false);
            }
            if patience.wait(POLL).is_err() {
                call.check()?;
                return Ok(is_running(pid));
            }
        }
    }

    fn shows_alert(&self, app: &App, call: &Call) -> Outcome<bool> {
        let elements = self.accessibility.elements(app, None, call)?;
        Ok(elements.is_some_and(|elements| elements.list.iter().any(|element| element.kind == tree::kind::ALERT)))
    }

    /// Opens a link, and answers the question whether to leave the app in front for the one that handles it.
    fn open_url(&mut self, url: &str, call: &Call) -> Outcome<()> {
        change(&self.touched, call, || self.device.open_url(url))?;
        if url.starts_with("https:") || url.starts_with("http:") {
            return Ok(());
        }
        let mut button = None;
        self.until(Duration::from_millis(1200), call, |state, call| {
            if state.accessibility.frontmost(call)?.is_none_or(|front| !is_home(front.pid)) {
                return Ok(false);
            }
            let list = state.look(None, call)?.list;
            // Another prompt that came up just then is the test's to answer.
            button = tree::link_button(&list, state.link_prompts());
            Ok(button.is_some())
        })?;
        match button {
            Some(button) => self.answer(&button, call),
            None => Ok(()),
        }
    }

    fn link_prompts(&mut self) -> &[LinkPrompt] {
        self.link_prompts.get_or_insert_with(|| self.device.link_prompts())
    }

    fn foreground_app(&mut self, call: &Call) -> Outcome<Option<ForegroundAppInfo>> {
        let front = self.accessibility.front(call)?;
        if !is_home(front.pid) {
            return Ok(self.describe(front.pid));
        }
        // A system alert and the sheet of Face ID belong to SpringBoard, and the app behind is still the one that is open.
        let Some((_, info)) = self.app.clone().filter(|(pid, _)| is_running(*pid)) else { return Ok(None) };
        let elements = self.accessibility.elements(&front, None, call)?;
        let covers = |list: &[Element]| list.iter().any(|element| element.kind == tree::kind::ALERT) || tree::only_authenticates(list);
        Ok(elements.is_some_and(|elements| covers(&elements.list)).then_some(info))
    }

    fn install_app(&mut self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo> {
        let build = Build::open(&params.path, call)?;
        if params.reinstall {
            let old = params.bundle_id.as_ref().unwrap_or(&build.bundle_id);
            self.uninstall_app(old, call)?;
        }
        change(&self.touched, call, || self.device.install(&build.bundle))?;
        Ok(self.device.app(&build.bundle_id)?.info)
    }

    fn uninstall_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<bool> {
        match self.device.app(bundle_id) {
            Err(failure) if failure.code == DriverErrorCode::AppNotInstalled => return Ok(false),
            found => found?,
        };
        change(&self.touched, call, || self.device.uninstall(bundle_id))?;
        Ok(true)
    }

    fn close_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        self.device.app(bundle_id)?;
        change(&self.touched, call, || self.device.terminate(bundle_id))
    }

    fn clear_app_data(&mut self, bundle_id: &str, call: &Call) -> Outcome<()> {
        let app = self.device.app(bundle_id)?;
        self.close_app(bundle_id, call)?;
        call.check()?;
        self.device.clear_data(&app, call)
    }

    // Settings.

    /// A permission can be several of the simulator's.
    fn set_permission(&mut self, params: &PermissionParams, call: &Call) -> Outcome<()> {
        let PermissionParams { bundle_id, permission, state } = params;
        self.device.app(bundle_id)?;
        privacy_services(*permission)?.iter().try_for_each(|service| change(&self.touched, call, || self.device.set_privacy(service, bundle_id, *state)))
    }

    fn set_locale(&mut self, locale: Option<&str>, call: &Call) -> Outcome<LocaleChange> {
        let before = self.device.locale(call)?;
        let previous = before.tag();
        // A tag cannot say all a device had set, such as a second language, so the first setting is put back as it was.
        let setting = match (&self.first_locale, locale) {
            (Some((tag, first)), locale) if tag.as_deref() == locale => first.clone(),
            (_, Some(tag)) => LocaleSetting::from_tag(tag)?,
            (_, None) => LocaleSetting::default(),
        };
        // A write that fails halfway has still changed something, which only this can put back.
        self.first_locale.get_or_insert_with(|| (previous.clone(), before.clone()));
        if let Err(failure) = change(&self.touched, call, || self.device.set_locale(&setting, call)) {
            let after = Call::new(call.label(), Duration::from_secs(5), CancelToken::default());
            let _ = self.device.set_locale(&before, &after);
            return Err(failure);
        }
        Ok(LocaleChange { previous })
    }

    fn set_orientation(&mut self, orientation: Orientation, call: &Call) -> Outcome<()> {
        self.touch_screen_only("orientation")?;
        let turns = self.screen.orientation() != orientation;
        change(&self.touched, call, || self.device.rotate(orientation))?;
        // An app that allows only some orientations stays as it is, as it does on a real device.
        if self.until(Duration::from_millis(1000), call, |state, _| Ok(state.screen.orientation() == orientation))? {
            if turns {
                // The system says that it turns up to a quarter of a second before it draws that, and a blinking caret draws a
                // frame of its own.
                let before = self.screen.frames();
                self.until(Duration::from_millis(500), call, |state, _| Ok(state.screen.frames() > before + 2))?;
            }
            self.screen.settle(&SettleParams { quiet_ms: 60, timeout_ms: 1000 }, Duration::ZERO, call)?;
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

/// Between two keys while an app brings up the keyboard. Right after a launch, a React Native app lost some at 8 ms.
const BUSY_PACE: Duration = Duration::from_millis(12);

/// Between two keys for an app that lost some.
const SLOW_PACE: Duration = Duration::from_millis(40);

/// How long an app may take to read the keys of a keyboard. The last ones are lost when it is gone before that.
const READ: Duration = Duration::from_millis(100);

/// What a field holds, next to what was typed into it.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Typed {
    /// All of it, or what the app made of it.
    Whole,
    /// The start of it, without this. Until it stops changing, that is all that has arrived so far.
    Start(String),
    /// Only some of it, or in another order.
    Garbled,
    /// This, which is either the form the app gives the text or what is left of it.
    Unsure(String),
    Nothing,
}

/// `old` is what the field held before.
fn compare(text: &str, old: &str, field: &Element) -> Typed {
    // A line break at the end may have sent the text off.
    let expected = text.trim_end_matches('\n');
    let sent = expected.len() < text.len();
    if !field.is_filled() {
        return if expected.is_empty() || sent { Typed::Whole } else { Typed::Nothing };
    }
    let value = field.value.trim_end_matches('\n');
    if field.kind == tree::kind::SECURE_TEXT_FIELD {
        let rest: String = expected.chars().skip(value.chars().count()).collect();
        return if rest.is_empty() { Typed::Whole } else { Typed::Start(rest) };
    }
    match kept(value, old, expected) {
        Kept::Whole => Typed::Whole,
        Kept::Unsure => Typed::Unsure(value.to_owned()),
        Kept::Start(rest) => Typed::Start(rest.to_owned()),
        Kept::Part => Typed::Garbled,
    }
}

/// What a field is called, which it keeps while it moves and its text changes.
#[derive(Debug, PartialEq)]
struct Naming {
    kind: u16,
    identifier: String,
    label: String,
    placeholder: String,
    /// Its place among the fields that are called the same.
    position: usize,
}

impl Naming {
    fn of_focused(elements: &[Element]) -> Option<Self> {
        let at = elements.iter().position(|element| element.is_field() && element.is_focused())?;
        let name = |element: &Element| (element.kind, element.identifier.clone(), element.label.clone(), element.placeholder.clone());
        let (kind, identifier, label, placeholder) = name(&elements[at]);
        let position = elements[..at].iter().filter(|element| name(element) == name(&elements[at])).count();
        Some(Self { kind, identifier, label, placeholder, position })
    }

    /// The field on a later screen, and `None` once another one has the focus, or none.
    fn find<'a>(&self, elements: &'a [Element]) -> Option<&'a Element> {
        focused(elements).filter(|_| Self::of_focused(elements).as_ref() == Some(self))
    }
}

fn focused(elements: &[Element]) -> Option<&Element> {
    elements.iter().find(|element| element.is_field() && element.is_focused())
}

/// From this long on a swipe is a step through a list, not a fling. A list that coasts goes further than the step, and a
/// row can go past between two of them.
const STEP: Duration = Duration::from_millis(800);

/// What a swipe of just that length takes, which is a step of `scrollUntilVisible` unless its caller chose another. The finger
/// goes as far and stops as softly, so the list rests where it would after the full time. From about 250 ms down it coasts.
const STEP_PACE: Duration = Duration::from_millis(400);

fn ms(duration: u32) -> Duration {
    Duration::from_millis(duration.into())
}

/// No answer, when it was only the shorter budget of one step that ran out, and not the call's.
fn timed_out<T>(failure: DriverFailure, call: &Call) -> Outcome<Option<T>> {
    call.check()?;
    if failure.code == DriverErrorCode::Timeout { Ok(None) } else { Err(failure) }
}

/// On iOS 26, a key pressed with Shift arrives without it unless a hardware keyboard is attached: `A` types `a`, and a
/// selection only moves the caret. Command arrives either way. iOS 27 needs no keyboard, and older systems count as iOS 26,
/// since attaching one does no harm.
fn drops_shift(os_version: &str) -> bool {
    os_version.split('.').next().and_then(|major| major.parse::<u32>().ok()).is_some_and(|major| major < 27)
}

fn needs_shift(text: &str) -> bool {
    text.chars().filter_map(us_key).any(|(_, shifted)| shifted)
}

/// Whether the process is the one that draws the home screen.
fn is_home(pid: i32) -> bool {
    process_name(pid).is_some_and(|name| matches!(name.as_str(), "SpringBoard" | "PineBoard" | "HeadBoard"))
}

/// Runs `read` until the interface faces the same way before and after it, since frames that were read while the device
/// turned belong to neither way. `read` answers `None` when it noticed the turn itself.
fn facing_one_way<T>(call: &Call, facing: impl Fn() -> Orientation, mut read: impl FnMut(Orientation) -> Outcome<Option<T>>) -> Outcome<(Orientation, T)> {
    loop {
        let before = facing();
        if let Some(answer) = read(before)?
            && facing() == before
        {
            return Ok((before, answer));
        }
        call.wait(POLL)?;
    }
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
            $state.acting($budget, |$state| $work)
        })
    };
}

/// Runs a setting that is one call to the device.
macro_rules! set {
    ($session:expr, $call:expr, |$state:ident| $work:expr) => {
        act!($session, $call, |$state, call| {
            let touched = $state.touched.clone();
            change(&touched, call, || $work)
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
        act!(self, call, |state, call| state.close_app(&bundle_id, call))
    }

    fn install_app(&mut self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo> {
        let params = params.clone();
        act!(self, call, |state, call| state.install_app(&params, call))
    }

    fn uninstall_app(&mut self, bundle_id: &str, call: &Call) -> Outcome<bool> {
        let bundle_id = bundle_id.to_owned();
        act!(self, call, |state, call| state.uninstall_app(&bundle_id, call))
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
        read!(self, call, |state, call| state.settle(&params, call))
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
        read!(self, call, |_state, _call| Err(refused_button(button)))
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
        act!(self, call, |state, call| state.set_permission(&params, call))
    }

    fn set_location(&mut self, params: &LocationParams, call: &Call) -> Outcome<()> {
        let params = *params;
        set!(self, call, |state| state.device.set_location(&params))
    }

    fn clear_location(&mut self, call: &Call) -> Outcome<()> {
        act!(self, call, |state, call| {
            let touched = state.touched.clone();
            change(&touched, call, || state.device.clear_location(call))
        })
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
        act!(self, call, |state, call| state.write_clipboard(&text, call))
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

/// The simulator does take these buttons, but nothing on its screen answers a volume button, so a test could not tell that
/// one worked. The lock has a verb of its own.
fn refused_button(button: HardwareButton) -> DriverFailure {
    let refused = DriverFailure::unsupported("an iOS simulator has no hardware buttons to press");
    match button {
        HardwareButton::Power => refused.with_hint("lock it with context.lock()"),
        HardwareButton::VolumeUp | HardwareButton::VolumeDown => refused,
    }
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
    fn shift_needs_a_hardware_keyboard_before_ios_27() {
        assert_eq!(["18.6", "26.2", "26.5.1", "27.0", "28"].map(drops_shift), [true, true, true, false, false]);
        assert_eq!(["jane.doe/1", "Jane", "a@b", "zażółć"].map(needs_shift), [false, true, true, false]);
    }

    #[test]
    fn a_device_that_turns_while_its_target_is_found_is_read_again() {
        use Orientation::{LandscapeRight, Portrait};
        let call = Call::new("tap", Duration::from_secs(60), CancelToken::default());
        // It turns once during a read that notices, and once during one that does not.
        let faces = std::cell::RefCell::new([LandscapeRight, LandscapeRight].into_iter());
        let mut read = Vec::new();
        let found = facing_one_way(
            &call,
            || faces.borrow_mut().next().unwrap_or(Portrait),
            |orientation| {
                read.push(orientation);
                // The point is on the screen either way, so only the orientation tells that it is stale.
                Ok((read.len() > 1).then_some(Point { x: 200.0, y: 300.0 }))
            },
        );
        assert_eq!(found, Ok((Portrait, Point { x: 200.0, y: 300.0 })));
        assert_eq!(read, [LandscapeRight, LandscapeRight, Portrait]);
    }

    #[test]
    fn a_field_is_told_from_the_one_the_app_moves_on_to() {
        const EDITING: u64 = 1 << 21;
        let screen = |focused: usize, top: f64| -> Vec<Element> {
            let digit = |at: usize| Element {
                kind: tree::kind::TEXT_FIELD,
                traits: if at == focused { EDITING } else { 0 },
                frame: Rect { x: 60.0 * at as f64, y: top, width: 50.0, height: 50.0 },
                value: (at + 1).to_string(),
                ..Default::default()
            };
            (0..3).map(digit).collect()
        };
        let named = Naming::of_focused(&screen(1, 400.0)).expect("a field has the focus");
        assert_eq!(named.find(&screen(1, 200.0)).map(|field| field.value.as_str()), Some("2"), "the keyboard moved it up");
        assert_eq!((named.find(&screen(2, 200.0)), named.find(&screen(9, 200.0))), (None, None));
    }

    #[test]
    fn only_text_that_lost_characters_is_typed_again() {
        let field = |kind, value: &str| Element { kind, value: value.into(), placeholder: "Name".into(), ..Default::default() };
        let read = |text: &str, value: &str| compare(text, "", &field(tree::kind::TEXT_FIELD, value));
        assert_eq!(read("q -- 42", "q -- 42"), Typed::Whole);
        assert_eq!(read("q -- 42", "q -- 2"), Typed::Garbled);
        assert_eq!(read("q -- 42", "q --42 "), Typed::Garbled);
        assert_eq!((read("q", ""), read("q", "Name")), (Typed::Nothing, Typed::Nothing));
        // What the app formats or changes, and what it sent off.
        assert_eq!(read("5551234", "555-1234"), Typed::Whole);
        assert_eq!(read("ab1", "AB1"), Typed::Whole);
        assert_eq!(read("hello\n", ""), Typed::Whole);
        assert_eq!(
            (read("Ada", "ada"), compare("Ada", "Bob", &field(tree::kind::TEXT_FIELD, "Bob"))),
            (Typed::Unsure("ada".into()), Typed::Unsure("Bob".into()))
        );
        // A field that is full, unless keys are still on their way.
        assert_eq!(read("123456", "1234"), Typed::Start("56".into()));
        let secret = |value: &str| compare("1234", "", &field(tree::kind::SECURE_TEXT_FIELD, value));
        assert_eq!((secret("••••"), secret("•••"), secret("")), (Typed::Whole, Typed::Start("4".into()), Typed::Nothing));
    }
}
