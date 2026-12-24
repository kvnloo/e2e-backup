//! Touches, keys, and text.

use super::secrets::kind_in;
use super::session::ApksimSession;
use super::tree::{Field, Limits, Views};
use crate::android::input::{DOUBLE_TAP_MS, FOCUS, REST_BEFORE_DROP_MS, Screen};
use crate::android::protocol::bits;
use crate::android::{cleaning, within};
use crate::call::Call;
use crate::types::*;
use crate::typing::{Kept, kept};
use std::time::{Duration, Instant};

/// How far apart a finger tells where it is: once per frame at 60 Hz.
const STEP: Duration = Duration::from_millis(16);

/// How long a field may take to show what it was given.
const SHOWS: Duration = Duration::from_secs(1);

/// How long a field may take to show that it was emptied. What is typed next replaces what is left, so this waits for little.
const EMPTIES: Duration = Duration::from_millis(100);

const POLL: Duration = Duration::from_millis(8);

/// More than any field holds, and little enough to add to a position in it.
const ALL: u32 = 1_000_000;

/// How many fields and buttons the focus may pass until the keyboard is no longer wanted.
const MOST_TABS: usize = 2;

/// `InputType` of text that has lines, in which a tab is a character.
const MULTI_LINE: u32 = 0x2_0000;

/// The names `KeyEvent.keyCodeFromString` takes.
fn key_name(key: Key) -> &'static str {
    match key {
        Key::Enter => "ENTER",
        Key::Backspace => "DEL",
        Key::Delete => "FORWARD_DEL",
        Key::Tab => "TAB",
        Key::Escape => "ESCAPE",
        Key::ArrowUp => "DPAD_UP",
        Key::ArrowDown => "DPAD_DOWN",
        Key::ArrowLeft => "DPAD_LEFT",
        Key::ArrowRight => "DPAD_RIGHT",
    }
}

/// The pieces of a text that go out one by one, `None` for a line's end. A field of one line refuses a text with one in it,
/// and takes the key.
fn pieces(text: &str, one_by_one: bool) -> Vec<Option<String>> {
    let mut pieces = Vec::new();
    let text = text.replace("\r\n", "\n");
    for (at, line) in text.split(['\n', '\r']).enumerate() {
        if at > 0 {
            pieces.push(None);
        }
        if one_by_one {
            pieces.extend(line.chars().map(|char| Some(char.into())));
        } else if !line.is_empty() {
            pieces.push(Some(line.to_owned()));
        }
    }
    pieces
}

/// The field with the focus and the text it shows, which may be a password.
struct Focused {
    field: Field,
    text: String,
}

fn focused(views: &Views) -> Option<Focused> {
    let node = |field: &Field| &views.tree.windows[field.window].nodes[field.node];
    let field = views.fields.iter().rev().find(|field| node(field).has(bits::FOCUSED))?;
    Some(Focused { field: field.clone(), text: node(field).text.clone().unwrap_or_default() })
}

/// What a field made of a text. The text is a password as often as not, so this says nothing of it.
fn is_whole(shown: &str, text: &str) -> bool {
    if shown.is_empty() {
        return text.is_empty();
    }
    let is_mask = shown.chars().all(|char| char == '•') && !text.contains('•');
    if is_mask { shown.chars().count() == text.chars().count() } else { matches!(kept(shown, "", text), Kept::Whole | Kept::Unsure) }
}

impl ApksimSession {
    fn aim(&mut self, point: Point, target: Option<&NodeTarget>, call: &Call) -> Outcome<Point> {
        match target {
            Some(target) => self.aim_at(target, call),
            None => Ok(self.geometry.pixels(point)),
        }
    }

    fn finger(&mut self, phase: &str, at: Point, call: &Call) -> Outcome<()> {
        self.control.act(&format!("input {phase} {} {}", at.x as i32, at.y as i32), call).map(drop)
    }

    pub(super) fn tap_at(&mut self, params: &TapParams, call: &Call) -> Outcome<()> {
        let at = self.aim(params.point, params.target.as_ref(), call)?;
        self.finger("tap", at, call)
    }

    pub(super) fn tap_times(&mut self, params: &MultiTapParams, call: &Call) -> Outcome<()> {
        let at = self.aim(params.point, params.target.as_ref(), call)?;
        let pause = Duration::from_millis(params.interval_ms.unwrap_or(DOUBLE_TAP_MS).into());
        for tap in 0..params.count {
            if tap > 0 {
                call.wait(pause).map_err(DriverFailure::delivered)?;
            }
            self.finger("tap", at, call).map_err(|failure| if tap > 0 { failure.delivered() } else { failure })?;
        }
        Ok(())
    }

    /// Puts a finger down, and lifts it where `path` leaves it. One that cannot finish is taken back, so the app sees no press
    /// that never ends.
    fn with_finger(&mut self, at: Point, call: &Call, path: impl FnOnce(&mut Self) -> Outcome<Point>) -> Outcome<()> {
        let pressed = self.finger("down", at, call);
        if pressed.as_ref().is_err_and(|failure| !failure.delivered) {
            return pressed;
        }
        let done = pressed.and_then(|()| path(self)).and_then(|end| self.finger("up", end, call));
        done.map_err(|failure| {
            let _ = self.finger("cancel", at, &cleaning(call));
            failure.delivered()
        })
    }

    pub(super) fn press_at(&mut self, params: &LongPressParams, call: &Call) -> Outcome<()> {
        let at = self.aim(params.point, params.target.as_ref(), call)?;
        self.with_finger(at, call, |_| call.wait(Duration::from_millis(params.duration_ms.into())).map(|()| at))
    }

    /// Carries the finger in steps of its own: `input swipe` keeps the engine's socket until it is over.
    fn move_finger(&mut self, from: Point, to: Point, [hold, duration, rest]: [u32; 3], call: &Call) -> Outcome<()> {
        let [hold, duration, rest] = [hold, duration, rest].map(|ms| Duration::from_millis(ms.into()));
        let to = self.geometry.pixels(to);
        self.with_finger(from, call, |session| {
            call.wait(hold)?;
            let started = Instant::now();
            loop {
                let elapsed = started.elapsed();
                let part = if elapsed >= duration { 1.0 } else { elapsed.as_secs_f64() / duration.as_secs_f64() };
                session.finger("move", Point { x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part }, call)?;
                if part >= 1.0 {
                    break;
                }
                call.wait(STEP.saturating_sub(started.elapsed() - elapsed).min(duration.saturating_sub(started.elapsed())))?;
            }
            call.wait(rest).map(|()| to)
        })
    }

    pub(super) fn swipe_between(&mut self, params: &SwipeParams, call: &Call) -> Outcome<()> {
        let from = self.geometry.pixels(params.from);
        self.move_finger(from, params.to, [0, params.duration_ms, 0], call)
    }

    pub(super) fn drag_between(&mut self, params: &DragParams, call: &Call) -> Outcome<()> {
        let from = self.aim(params.from, params.target.as_ref(), call)?;
        self.move_finger(from, params.to, [params.hold_ms, params.duration_ms, REST_BEFORE_DROP_MS], call)
    }

    pub(super) fn fill_field(&mut self, params: &FillParams, call: &Call) -> Outcome<()> {
        refuse_secret(params.sensitive, call)?;
        let at = self.aim(params.point, params.target.as_ref(), call)?;
        let before = self.look(Limits::default(), call)?;
        let starts = self.ime(call)?.starts;
        self.finger("tap", at, call)?;
        // The tap may have changed the app from here on.
        self.replace_text(params, focused(&before).map(|was| was.field), at, starts, call).map_err(DriverFailure::delivered)
    }

    /// Waits until the tap gave a field the focus, and the keyboard its side of it. The one that had the focus before keeps it
    /// for some frames.
    fn wait_for_focus(&mut self, was: Option<Field>, at: Point, starts: u64, call: &Call) -> Outcome<Focused> {
        let asked = Instant::now();
        let (x, y) = (at.x as i32, at.y as i32);
        loop {
            let views = self.look(Limits::default(), call)?;
            let ime = self.ime(call)?;
            if let Some(focused) = focused(&views).filter(|_| ime.kind != 0) {
                let bounds = views.tree.windows[focused.field.window].nodes[focused.field.node].bounds;
                let is_under = (bounds.left..bounds.right).contains(&x) && (bounds.top..bounds.bottom).contains(&y);
                let is_same = was.as_ref().is_some_and(|was| was == &focused.field || (was.key.is_some() && was.key == focused.field.key));
                if (is_same && is_under) || (!is_same && ime.starts > starts) {
                    return Ok(focused);
                }
            }
            if asked.elapsed() >= FOCUS {
                return Err(DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: no text field took the focus", call.label())));
            }
            call.wait(POLL)?;
        }
    }

    fn replace_text(&mut self, params: &FillParams, was: Option<Field>, at: Point, starts: u64, call: &Call) -> Outcome<()> {
        let field = self.wait_for_focus(was, at, starts, call)?;
        if !field.text.is_empty() {
            self.control.deliver(&format!("input delete {ALL} {ALL}"), || refused(call), call)?;
            // That spares a selection, which is a word after a second tap, and all of the text in a field that selects it.
            if let Some((_, false)) = self.shown(EMPTIES, call, |text| text.is_empty())? {
                self.press(Key::Backspace, call)?;
                // A field that keeps a sign of its own is never empty.
                self.shown(EMPTIES, call, |text| text.is_empty())?;
            }
        }
        let kind = self.send_text(&params.text, params.key_delay_ms, call)?;
        let Some((after, whole)) = self.shown(SHOWS, call, |text| is_whole(text, &params.text))? else {
            // The app moved on by itself, as one does when a code is complete.
            return Ok(());
        };
        if after.field.key != field.field.key {
            return Ok(());
        }
        if let (Some(key), Some(kind)) = (&after.field.key, kind.filter(|_| !after.text.is_empty())) {
            self.secrets.learn(key, kind);
        }
        if whole {
            return Ok(());
        }
        Err(DriverFailure::engine(format!("{}: the field kept only a part of the text, or shows its old one", call.label()))
            .with_hint("check what the field accepts, and fill it with that"))
    }

    /// Waits until the field with the focus shows what `fits`, and answers with the field and whether it does.
    fn shown(&mut self, limit: Duration, call: &Call, fits: impl Fn(&str) -> bool) -> Outcome<Option<(Focused, bool)>> {
        let asked = Instant::now();
        loop {
            let views = match self.look(Limits::default(), call) {
                Err(failure) if failure.code == DriverErrorCode::AppNotOpen => return Ok(None),
                views => views?,
            };
            let Some(focused) = focused(&views) else { return Ok(None) };
            let fits = fits(&focused.text);
            if fits || asked.elapsed() >= limit {
                return Ok(Some((focused, fits)));
            }
            call.wait(POLL)?;
        }
    }

    /// Hands a text to the field with the focus as a keyboard does, and answers with the type of the field that took it.
    fn send_text(&mut self, text: &str, delay_ms: Option<u32>, call: &Call) -> Outcome<Option<u32>> {
        let mut kind = None;
        for (at, piece) in pieces(text, delay_ms.is_some()).into_iter().enumerate() {
            let sent = match delay_ms {
                Some(delay) if at > 0 => call.wait(Duration::from_millis(delay.into())),
                _ => Ok(()),
            };
            let sent = sent.and_then(|()| match piece {
                Some(piece) => {
                    let answer = self.control.deliver(&format!("input text {}", serde_json::Value::from(piece)), || refused(call), call)?;
                    kind = kind_in(&answer);
                    Ok(())
                }
                None => self.press(Key::Enter, call),
            });
            sent.map_err(|failure| if at > 0 { failure.delivered() } else { failure })?;
        }
        Ok(kind)
    }

    pub(super) fn type_into_focus(&mut self, params: &TypeParams, call: &Call) -> Outcome<()> {
        refuse_secret(params.sensitive, call)?;
        let before = focused(&self.look(Limits::default(), call)?);
        if self.ime(call)?.kind == 0 {
            return Err(refused(call));
        }
        let kind = self.send_text(&params.text, params.key_delay_ms, call)?;
        let (Some(before), Some(kind)) = (before, kind) else { return Ok(()) };
        // The field that shows more than it did is the one whose type came back.
        let after = self.shown(SHOWS, &within(call, SHOWS), |text| text != before.text);
        call.check().map_err(DriverFailure::delivered)?;
        if let Ok(Some((after, true))) = after
            && after.field.key == before.field.key
            && let Some(key) = &after.field.key
        {
            self.secrets.learn(key, kind);
        }
        Ok(())
    }

    pub(super) fn press(&mut self, key: Key, call: &Call) -> Outcome<()> {
        self.key(key_name(key), call)
    }

    fn key(&mut self, name: &str, call: &Call) -> Outcome<()> {
        self.control.act(&format!("input key {name}"), call).map(drop)
    }

    pub(super) fn press_hardware(&mut self, button: HardwareButton, call: &Call) -> Outcome<()> {
        match button {
            HardwareButton::VolumeUp => self.key("VOLUME_UP", call),
            HardwareButton::VolumeDown => self.key("VOLUME_DOWN", call),
            HardwareButton::Power => Err(DriverFailure::unsupported(format!("{}: apksim has no power button", call.label()))),
        }
    }

    /// Moves the focus on until no field wants a keyboard. Nothing is drawn for one, and going back would leave the screen.
    pub(super) fn close_keyboard(&mut self, call: &Call) -> Outcome<()> {
        for tab in 0..MOST_TABS {
            let ime = self.ime(call).map_err(|failure| if tab > 0 { failure.delivered() } else { failure })?;
            if !ime.requested || ime.kind == 0 || ime.kind & MULTI_LINE != 0 {
                break;
            }
            self.key("TAB", call).map_err(|failure| if tab > 0 { failure.delivered() } else { failure })?;
        }
        Ok(())
    }

    /// An app ends when it goes back from its first screen, sometimes before it answered.
    pub(super) fn go_back(&mut self, call: &Call) -> Outcome<()> {
        match self.control.act("back", call) {
            Err(failure) if failure.delivered && failure.code == DriverErrorCode::AppNotOpen => Ok(()),
            answer => answer.map(drop),
        }
    }

    pub(super) fn answer_alert(&mut self, action: AlertAction, call: &Call) -> Outcome<()> {
        let at = self.aim_at_alert(action, call)?;
        self.finger("tap", at, call)
    }
}

/// The engine keeps a log of what is typed and writes it to the disk when the app crashes, whoever started the app. Nothing turns
/// that off.
fn refuse_secret(sensitive: bool, call: &Call) -> Outcome<()> {
    if !sensitive {
        return Ok(());
    }
    Err(DriverFailure::unsupported(format!("{}: apksim writes typed text to its crash reports, so it gets no sensitive text", call.label())).with_hint(
        "use an Android emulator for sensitive fields; a field that is no password can count as one until it had the focus, so tap it and try again",
    ))
}

fn refused(call: &Call) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: no field with the focus takes the text", call.label()))
        .with_hint("tap a text field first, or fill it")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_end_is_a_key_and_a_slow_text_goes_out_by_characters() {
        let shown = |text: &str, slow| pieces(text, slow).into_iter().map(|piece| piece.unwrap_or_else(|| "<enter>".into())).collect::<Vec<_>>();
        assert_eq!(shown("a b\r\nc\n", false), ["a b", "<enter>", "c", "<enter>"]);
        assert_eq!(shown("zż👋", true), ["z", "ż", "👋"]);
        assert!(pieces("", false).is_empty());
    }

    #[test]
    fn a_masked_field_is_whole_when_it_has_as_many_signs() {
        assert!(is_whole("•••", "abc") && is_whole("abc", "abc"));
        assert!(!is_whole("••", "abc") && !is_whole("", "abc") && !is_whole("ab", "abc"));
    }
}
