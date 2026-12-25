//! The client and the session against a runner that a test scripts.

use super::client::{Client, Effect, Link, Route};
use super::protocol::{HttpHead, http_head, prove, reply_frame};
use super::session::Session;
use super::*;
use crate::call::CancelToken;
use crate::driver::MobileSession;
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const TOKEN: &str = "0123456789abcdef";

enum Answer {
    Json(Value),
    Bytes(Vec<u8>),
    Refuse(&'static str, bool),
    /// Closes the connection with no answer.
    Hang,
    /// Leaves the request without an answer, and the connection open.
    Silence,
}

struct Runner {
    port: u16,
    seen: Receiver<Value>,
}

impl Runner {
    /// Serves one client after another. `answer` gets each request and how many came before it.
    fn start(mut answer: impl FnMut(&Value, usize) -> Answer + Send + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (sender, seen) = channel();
        std::thread::spawn(move || {
            let mut count = 0;
            for stream in listener.incoming().flatten() {
                serve(stream, &sender, &mut count, &mut answer);
            }
        });
        Self { port, seen }
    }

    fn link(&self) -> Link {
        Link { route: Route::Tcp { host: "127.0.0.1".into(), port: self.port }, token: TOKEN.into() }
    }

    fn client(&self) -> Client {
        Client::new(self.link(), None)
    }

    fn session(&self) -> Session {
        Session::new(self.link(), None)
    }

    /// The requests so far, without their token.
    fn requests(&self) -> Vec<Value> {
        self.seen.try_iter().collect()
    }

    fn ops(&self) -> Vec<String> {
        self.requests().iter().map(|request| request["op"].as_str().unwrap_or_default().to_owned()).collect()
    }
}

fn serve(mut stream: TcpStream, seen: &Sender<Value>, count: &mut usize, answer: &mut impl FnMut(&Value, usize) -> Answer) {
    let mut first = [0; 4];
    while stream.read_exact(&mut first).is_ok() {
        let http = &first == b"POST";
        if http {
            let mut head = first.to_vec();
            while !head.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                stream.read_exact(&mut byte).unwrap();
                head.push(byte[0]);
            }
            assert!(String::from_utf8(head).unwrap().contains(&format!("Authorization: Bearer {TOKEN}\r\n")));
            stream.read_exact(&mut first).unwrap();
        }
        let mut body = vec![0; u32::from_be_bytes(first) as usize];
        stream.read_exact(&mut body).unwrap();
        let mut request: Value = serde_json::from_slice(&body).unwrap();
        let token = request.as_object_mut().unwrap().remove("token");
        if request["op"] == "hello" {
            assert_eq!(token, None);
            let proof = json!({ "proof": prove(TOKEN, request["nonce"].as_str().unwrap()) });
            stream.write_all(&reply_frame(true, &proof.to_string(), b"")).unwrap();
            continue;
        }
        assert_eq!(token, Some(TOKEN.into()));
        let _ = seen.send(request.clone());
        let frame = match answer(&request, *count) {
            Answer::Json(value) => reply_frame(true, &value.to_string(), b""),
            Answer::Bytes(bytes) => reply_frame(true, "null", &bytes),
            Answer::Refuse(code, delivered) => reply_frame(false, &json!({ "code": code, "message": "no", "delivered": delivered }).to_string(), b""),
            Answer::Hang => {
                *count += 1;
                return;
            }
            Answer::Silence => {
                *count += 1;
                continue;
            }
        };
        *count += 1;
        if http {
            stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", frame.len()).as_bytes()).unwrap();
        }
        stream.write_all(&frame).unwrap();
        if http {
            return;
        }
    }
}

fn call(timeout: u64) -> Call {
    Call::new("tap", Duration::from_millis(timeout), CancelToken::default())
}

fn ping() -> Value {
    json!({ "protocol": 2, "scale": 3.0, "osVersion": "27.0", "name": "iPhone", "simulator": false, "fast": ["touch"] })
}

fn tap() -> Value {
    json!({ "op": "tap", "x": 1, "y": 2 })
}

#[test]
fn a_read_whose_answer_was_lost_is_asked_again() {
    let runner = Runner::start(|_, count| if count == 0 { Answer::Hang } else { Answer::Json(json!(true)) });
    assert!(runner.client().send(Effect::Read, json!({ "op": "idle_check" }), &call(5000)).unwrap().read::<bool>().unwrap());
    assert_eq!(runner.ops(), ["idle_check", "idle_check"]);
}

#[test]
fn input_whose_answer_was_lost_is_delivered_and_never_sent_twice() {
    let runner = Runner::start(|_, _| Answer::Hang);
    let failure = runner.client().send(Effect::Act, tap(), &call(5000)).err().unwrap();
    assert_eq!((failure.code, failure.delivered, failure.retryable), (DriverErrorCode::EngineFailure, true, false));
    assert_eq!(runner.ops(), ["tap"]);
}

#[test]
fn input_still_out_when_the_time_ends_is_delivered_and_a_read_is_not() {
    let runner = Runner::start(|_, _| Answer::Silence);
    let failure = |effect| runner.client().send(effect, tap(), &call(120)).err().unwrap();
    let (act, read) = (failure(Effect::Act), failure(Effect::Read));
    assert_eq!((act.code, act.delivered), (DriverErrorCode::Timeout, true));
    assert_eq!((read.code, read.delivered), (DriverErrorCode::Timeout, false));
}

#[test]
fn a_cancel_ends_a_request_that_is_still_out() {
    let runner = Runner::start(|_, _| Answer::Silence);
    let token = CancelToken::default();
    let cancelled = Call::new("tap", Duration::from_secs(60), token.clone());
    let mut client = runner.client();
    let started = Instant::now();
    let sending = std::thread::spawn(move || client.send(Effect::Act, tap(), &cancelled).err().unwrap());
    runner.seen.recv().unwrap();
    token.cancel();
    let failure = sending.join().unwrap();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Cancelled, true));
    assert!(started.elapsed() < Duration::from_secs(30));
}

#[test]
fn a_busy_runner_is_waited_for_and_then_gets_the_input_once() {
    let runner = Runner::start(|_, count| if count < 3 { Answer::Refuse("BUSY", false) } else { Answer::Json(Value::Null) });
    runner.client().send(Effect::Act, tap(), &call(5000)).unwrap();
    assert_eq!(runner.ops().len(), 4);

    // The first request finds it busy, and from then on nothing answers, so the time ends before the input is sent again.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let link = Link { route: Route::Tcp { host: "127.0.0.1".into(), port: listener.local_addr().unwrap().port() }, token: TOKEN.into() };
    let (sender, seen) = channel();
    let taken = std::thread::spawn(move || {
        serve(listener.accept().unwrap().0, &sender, &mut 0, &mut |_, _| Answer::Refuse("BUSY", false));
        listener
    });
    let failure = Client::new(link, None).send(Effect::Act, tap(), &call(1500)).err().unwrap();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Timeout, false));
    assert!(failure.message.contains("another client"));
    assert_eq!(seen.iter().count(), 1);
    drop(taken.join().unwrap());
}

#[test]
fn a_runner_that_is_gone_is_started_again_before_the_input() {
    let gone = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let runner = Runner::start(|_, _| Answer::Json(Value::Null));
    let link = Link { route: Route::Tcp { host: "127.0.0.1".into(), port: gone }, token: TOKEN.into() };
    let failure = Client::new(link.clone(), None).send(Effect::Act, tap(), &call(5000)).err().unwrap();
    assert_eq!((failure.delivered, failure.retryable), (false, true));
    let started = runner.link();
    Client::new(link, Some(Box::new(move |_| Ok(started.clone())))).send(Effect::Act, tap(), &call(5000)).unwrap();
    assert_eq!(runner.ops(), ["tap"]);
}

#[test]
fn http_carries_the_same_frames_one_to_a_connection() {
    let runner = Runner::start(|request, _| if request["op"] == "ping" { Answer::Json(ping()) } else { Answer::Bytes(vec![7; 300_000]) });
    let mut client = Client::new(Link { route: Route::Http { host: "127.0.0.1".into(), port: runner.port }, token: TOKEN.into() }, None);
    assert_eq!(client.greet(&call(5000)).unwrap().os_version, "27.0");
    assert_eq!(client.send(Effect::Read, json!({ "op": "screenshot" }), &call(5000)).unwrap().blob, vec![7; 300_000]);
    assert_eq!(http_head(b"HTTP/1.1 502 Bad Gateway\r\n\r\n"), Some(HttpHead::Complete { status: 502, body: 28 }));
}

#[test]
fn a_runner_of_another_version_is_refused() {
    let runner = Runner::start(|_, _| {
        let mut newer = ping();
        newer["protocol"] = 3.into();
        Answer::Json(newer)
    });
    assert_eq!(runner.client().greet(&call(5000)).unwrap_err().code, DriverErrorCode::InvalidConfig);
}

fn remote(port: u16, change: impl FnOnce(&mut DeviceSessionConfig)) -> DeviceSessionConfig {
    let mut config = DeviceSessionConfig {
        platform: Platform::Ios,
        device_id: "cloud-phone".into(),
        backend: None,
        coordinates: None,
        adb_host: None,
        adb_port: None,
        signing_team: None,
        bundle_prefix: None,
        allow_provisioning_updates: None,
        runner: Some(RunnerEndpoint { host: "127.0.0.1".into(), port, token: TOKEN.into(), http: None }),
    };
    change(&mut config);
    config
}

#[test]
fn a_runner_that_already_runs_is_opened_with_no_xcode() {
    let runner = Runner::start(|_, _| Answer::Json(ping()));
    let mut opened = IosXctest::default().open(&remote(runner.port, |_| {}), &Claim::on_nothing(), &call(5000)).unwrap();
    assert_eq!((opened.device.id.as_str(), opened.device.kind, opened.scale), ("cloud-phone", DeviceKind::Device, 3.0));
    let install = AppInstallParams { path: "/tmp/a.ipa".into(), bundle_id: None, reinstall: false };
    assert_eq!(opened.session.install_app(&install, &call(5000)).unwrap_err().code, DriverErrorCode::UnsupportedCapability);
}

#[test]
fn a_runner_address_that_could_not_work_is_refused_before_it_is_tried() {
    let refused = |change: fn(&mut DeviceSessionConfig)| match IosXctest::default().open(&remote(4711, change), &Claim::on_nothing(), &call(5000)) {
        Err(failure) => failure.code,
        Ok(_) => panic!("it opened"),
    };
    for change in [
        (|config: &mut DeviceSessionConfig| config.runner.as_mut().unwrap().host = "http://phone".into()) as fn(&mut DeviceSessionConfig),
        |config| config.runner.as_mut().unwrap().port = 0,
        |config| config.runner.as_mut().unwrap().token = "a\r\nX-Header: b".into(),
        |config| config.signing_team = Some("ABCDE12345".into()),
    ] {
        assert_eq!(refused(change), DriverErrorCode::InvalidConfig);
    }
}

/// A screen of one window with these rows in it.
fn screen(app: &str, rows: Vec<Value>) -> Value {
    let mut nodes = vec![json!([0, 2, 0, 0, 0, 400, 800, "", "Shop"]), json!([1, 4, 0, 0, 0, 400, 800])];
    nodes.extend(rows);
    json!({ "app": app, "orientation": 1, "scale": 3.0, "screen": [400, 800], "truncated": false, "nodes": nodes })
}

fn field(value: &str, focused: bool) -> Value {
    json!([2, 49, if focused { 4 } else { 0 }, 20, 100, 360, 40, "email", "", value, "you@example.com"])
}

fn fill(text: &str) -> FillParams {
    FillParams { point: Point { x: 200.0, y: 120.0 }, target: None, text: text.into(), sensitive: false, key_delay_ms: None }
}

/// A field that a tap focuses and that takes keys at its end, or after `caret` characters.
fn typing(value: &str, focused: bool, caret: Option<usize>) -> Runner {
    let row = |text: &str, focused| field(if text.is_empty() { "you@example.com" } else { text }, focused);
    typing_into(row, value, focused, caret).0
}

/// The same for a password field, with what is really in it.
fn typing_a_secret(value: &str, caret: Option<usize>) -> (Runner, Arc<Mutex<String>>) {
    let row = |text: &str, focused| {
        let shown = if text.is_empty() { "Password".to_owned() } else { "\u{2022}".repeat(text.len()) };
        json!([2, 50, if focused { 4 } else { 0 }, 20, 100, 360, 40, "password", "", shown, "Password"])
    };
    typing_into(row, value, false, caret)
}

fn typing_into(row: impl Fn(&str, bool) -> Value + Send + 'static, value: &str, mut focused: bool, mut caret: Option<usize>) -> (Runner, Arc<Mutex<String>>) {
    let content = Arc::new(Mutex::new(value.to_owned()));
    let shared = Arc::clone(&content);
    let mut selected = false;
    let runner = Runner::start(move |request, _| {
        let mut text = shared.lock().unwrap();
        match request["op"].as_str().unwrap() {
            "snapshot" => return Answer::Json(screen("com.example.shop", vec![row(&text, focused)])),
            "tap" => focused = true,
            "multi_tap" => selected = true,
            "type_text" => {
                for key in request["text"].as_str().unwrap().chars() {
                    if std::mem::take(&mut selected) {
                        text.clear();
                        caret = None;
                        if key == '\u{8}' {
                            continue;
                        }
                    }
                    let at = caret.unwrap_or(text.len());
                    if key == '\u{8}' {
                        if at > 0 {
                            text.remove(at - 1);
                            caret = caret.map(|at| at - 1);
                        }
                    } else {
                        text.insert(at, key);
                        caret = caret.map(|at| at + 1);
                    }
                }
            }
            _ => {}
        }
        Answer::Json(Value::Null)
    });
    (runner, content)
}

fn value_after(runner: &Runner, session: &mut Session) -> (Option<String>, Vec<String>) {
    let ops = runner.ops().into_iter().filter(|op| op != "snapshot").collect();
    let snapshot = session.snapshot(&SnapshotParams { interactive_only: false, max_depth: None, max_children: None }, &call(5000)).unwrap();
    let field = snapshot.nodes.into_iter().find(|node| node.role == "TextField").unwrap();
    (field.value.filter(|_| !field.hint_showing), ops)
}

#[test]
fn a_fill_replaces_what_the_field_holds() {
    let runner = typing("old", false, None);
    let mut session = runner.session();
    session.fill(&fill("new"), &call(5000)).unwrap();
    assert_eq!(value_after(&runner, &mut session), (Some("new".into()), vec!["tap".into(), "type_text".into()]));
    // It has the focus now, and a tap would only move the caret.
    session.fill(&fill(""), &call(5000)).unwrap();
    assert_eq!(value_after(&runner, &mut session), (None, vec!["type_text".into()]));
}

#[test]
fn a_fill_with_the_caret_inside_the_old_text_leaves_none_of_it() {
    let runner = typing("old text", false, Some(3));
    let mut session = runner.session();
    session.fill(&fill("new"), &call(5000)).unwrap();
    assert_eq!(value_after(&runner, &mut session), (Some("new".into()), ["tap", "type_text", "multi_tap", "type_text", "type_text"].map(Into::into).into()));
}

#[test]
fn text_that_lost_a_key_is_typed_again_slowly() {
    for secret in [false, true] {
        let content = Arc::new(Mutex::new(String::new()));
        let (shared, mut typed) = (Arc::clone(&content), 0);
        let runner = Runner::start(move |request, _| {
            let mut text = shared.lock().unwrap();
            match request["op"].as_str().unwrap() {
                "snapshot" if secret => {
                    let row = json!([2, 50, 4, 20, 100, 360, 40, "password", "", "\u{2022}".repeat(text.len()), "Password"]);
                    return Answer::Json(screen("com.example.shop", vec![row]));
                }
                "snapshot" => return Answer::Json(screen("com.example.shop", vec![field(if text.is_empty() { "you@example.com" } else { &text }, true)])),
                "type_text" => {
                    let keys = request["text"].as_str().unwrap();
                    if keys.starts_with('\u{8}') {
                        text.clear();
                    } else {
                        typed += 1;
                        text.push_str(&if typed == 1 { keys.replacen('e', "", 1) } else { keys.to_owned() });
                    }
                }
                _ => {}
            }
            Answer::Json(Value::Null)
        });
        runner.session().fill(&fill("tester"), &call(5000)).unwrap();
        assert_eq!(*content.lock().unwrap(), "tester");
        let rates: Vec<_> =
            runner.requests().into_iter().filter(|request| request["text"] == "tester").map(|request| request["rate"].as_u64().unwrap()).collect();
        assert!(rates.len() == 2 && rates[1] < rates[0], "{rates:?}");
    }
}

/// What a form holds, and which of its fields has the focus.
struct Form {
    kind: u32,
    values: Vec<String>,
    focused: usize,
}

/// A form of unnamed fields, one below the other, that hands each request's keys to `takes`. A backspace erases a character.
fn form(kind: u32, values: &[&str], mut takes: impl FnMut(&mut Form, &str) + Send + 'static) -> (Runner, Arc<Mutex<Form>>) {
    let form = Arc::new(Mutex::new(Form { kind, values: values.iter().map(|value| (*value).to_owned()).collect(), focused: 0 }));
    let shared = Arc::clone(&form);
    let runner = Runner::start(move |request, _| {
        let mut form = shared.lock().unwrap();
        match request["op"].as_str().unwrap() {
            "snapshot" => {
                let row =
                    |(at, value): (usize, &String)| json!([2, form.kind, if form.focused == at { 4 } else { 0 }, 20, 100 + 100 * at, 360, 40, "", "", value]);
                return Answer::Json(screen("com.example.shop", form.values.iter().enumerate().map(row).collect()));
            }
            "type_text" => {
                let keys = request["text"].as_str().unwrap();
                let text = keys.trim_start_matches('\u{8}');
                let at = form.focused;
                for _ in 0..keys.len() - text.len() {
                    form.values[at].pop();
                }
                if !text.is_empty() {
                    takes(&mut form, text);
                }
            }
            _ => {}
        }
        Answer::Json(Value::Null)
    });
    (runner, form)
}

/// The texts that went out, each without the backspaces before it.
fn typed_into(runner: &Runner) -> Vec<String> {
    let texts = runner.requests().into_iter().filter(|request| request["op"] == "type_text");
    texts.map(|request| request["text"].as_str().unwrap().trim_start_matches('\u{8}').to_owned()).filter(|text| !text.is_empty()).collect()
}

#[test]
fn a_field_that_the_app_moves_on_to_is_neither_erased_nor_typed_into() {
    // A code that goes on after its last digit, and a line break that goes on to the next field.
    for (kind, text, next) in [(49, "1234", "1"), (49, "anna\n", "ann"), (50, "1234", "1")] {
        let (runner, form) = form(kind, &["", next], |form, keys| {
            form.values[0].push_str(keys.trim_end());
            form.focused = 1;
        });
        runner.session().fill(&fill(text), &call(20_000)).unwrap();
        assert_eq!(form.lock().unwrap().values, [text.trim_end(), next]);
        assert_eq!(typed_into(&runner), [text]);
    }
}

#[test]
fn a_full_field_keeps_what_it_has_and_one_that_lost_its_last_keys_gets_them() {
    for kind in [49, 50] {
        let (runner, form) = form(kind, &[""], |form, keys| {
            form.values[0].push_str(keys);
            form.values[0].truncate(4);
        });
        runner.session().fill(&fill("123456"), &call(20_000)).unwrap();
        assert_eq!(form.lock().unwrap().values, ["1234"]);
        assert_eq!(typed_into(&runner), ["123456", "5"], "the text is not typed twice");
    }
    let mut first = true;
    let (runner, form) = form(49, &[""], move |form, keys| form.values[0].push_str(if std::mem::take(&mut first) { "1234" } else { keys }));
    runner.session().fill(&fill("123456"), &call(20_000)).unwrap();
    assert_eq!(form.lock().unwrap().values, ["123456"]);
    assert_eq!(typed_into(&runner), ["123456", "5", "6"]);
}

#[test]
fn text_that_loses_a_key_twice_is_a_failure_and_not_typed_a_third_time() {
    for kind in [49, 50] {
        let (runner, _) = form(kind, &[""], |form, keys| form.values[0].push_str(&keys.replacen('2', "", 1)));
        let failure = runner.session().fill(&fill("1234"), &call(20_000)).unwrap_err();
        assert!(failure.delivered && !failure.message.contains("124"), "{}", failure.message);
        assert_eq!(typed_into(&runner).iter().filter(|text| *text == "1234").count(), 2);
    }
}

#[test]
fn a_fill_of_something_that_takes_no_focus_fails_and_types_nothing() {
    let runner = Runner::start(|request, _| match request["op"].as_str() {
        Some("snapshot") => Answer::Json(screen("com.example.shop", vec![json!([2, 9, 0, 20, 100, 360, 40, "", "Buy"])])),
        _ => Answer::Json(Value::Null),
    });
    let failure = runner.session().fill(&fill("new"), &call(20_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, true));
    assert!(!runner.ops().contains(&"type_text".into()));
}

#[test]
fn text_is_typed_only_into_something_that_has_the_focus() {
    let runner = typing("", false, None);
    let mut session = runner.session();
    let hello = TypeParams { text: "hello".into(), sensitive: true, key_delay_ms: None };
    assert_eq!(session.type_text(&hello, &call(5000)).unwrap_err().code, DriverErrorCode::ElementNotActionable);
    session.tap(&TapParams { point: Point { x: 200.0, y: 120.0 }, target: None }, &call(5000)).unwrap();
    runner.requests();
    session.type_text(&hello, &call(5000)).unwrap();
    let typed = runner.requests().pop().unwrap();
    assert_eq!((&typed["op"], &typed["text"], &typed["sensitive"]), (&json!("type_text"), &json!("hello"), &json!(true)));
}

/// The home screen's own icons are in SpringBoard's tree behind its alert.
fn prompt() -> Vec<Value> {
    vec![
        json!([2, 44, 0, 20, 500, 60, 60, "", "Maps"]),
        json!([2, 7, 0, 60, 300, 280, 180, "", "Allow \u{201c}Shop\u{201d} to use the microphone?"]),
        json!([3, 9, 0, 70, 430, 120, 40, "", "Don\u{2019}t Allow"]),
        json!([3, 9, 0, 210, 430, 120, 40, "", "Allow"]),
    ]
}

#[test]
fn a_system_alert_is_shown_over_the_app_and_answered_by_its_labels() {
    let mut up = true;
    let runner = Runner::start(move |request, _| {
        let app = vec![json!([2, 9, 0, 20, 100, 360, 40, "", "Record"])];
        match request["op"].as_str().unwrap() {
            "snapshot" if up && request["app"].is_null() => Answer::Json(screen("com.apple.springboard", prompt())),
            "snapshot" => Answer::Json(screen("com.example.shop", app)),
            "foreground_app" if up && request["app"].is_null() => Answer::Json(json!({ "bundleId": "com.apple.springboard", "pid": 1 })),
            "foreground_app" => Answer::Json(json!({ "bundleId": "com.example.shop", "pid": 42 })),
            "tap" => {
                // The left button refuses.
                assert!(request["x"].as_f64().unwrap() < 200.0);
                up = false;
                Answer::Json(Value::Null)
            }
            _ => Answer::Json(Value::Null),
        }
    });
    let mut session = runner.session();
    let open = AppOpenParams { bundle_id: Some("com.example.shop".into()), url: None, relaunch: false, arguments: vec![], environment: Default::default() };
    assert_eq!(session.open_app(&open, &call(10_000)).unwrap().pid, Some(42));
    let shown = session.snapshot(&SnapshotParams { interactive_only: false, max_depth: None, max_children: None }, &call(5000)).unwrap();
    assert_eq!(shown.app_bundle_id.as_deref(), Some("com.example.shop"));
    let hittable: Vec<_> = shown.nodes.iter().filter(|node| node.hittable).map(|node| (node.role.as_str(), node.bundle_id.as_deref())).collect();
    assert_eq!(hittable, [("Alert", Some("com.apple.springboard")), ("Button", Some("com.apple.springboard")), ("Button", Some("com.apple.springboard"))]);
    assert!(!shown.nodes.iter().any(|node| node.label.as_deref() == Some("Maps")));
    assert_eq!(session.foreground_app(&call(5000)).unwrap().unwrap().bundle_id, "com.example.shop");
    session.alert(AlertAction::Dismiss, &call(5000)).unwrap();
    assert_eq!(session.alert(AlertAction::Accept, &call(5000)).unwrap_err().code, DriverErrorCode::ElementNotFound);
}

#[test]
fn a_tap_goes_where_the_element_is_once_it_holds_still() {
    let runner = Runner::start(|request, count| match request["op"].as_str() {
        // It slides up for the first reads.
        Some("snapshot") => Answer::Json(screen("com.example.shop", vec![json!([2, 9, 0, 0, 700 - 100 * count.min(4), 400, 40, "buy", "Buy"])])),
        _ => Answer::Json(Value::Null),
    });
    let target = NodeTarget {
        role: "Button".into(),
        identifier: Some("buy".into()),
        label: Some("Buy".into()),
        rect: Rect { x: 0.0, y: 700.0, width: 400.0, height: 40.0 },
    };
    runner.session().tap(&TapParams { point: Point { x: 200.0, y: 720.0 }, target: Some(target) }, &call(5000)).unwrap();
    assert_eq!(runner.requests().pop().unwrap(), json!({ "op": "tap", "x": 200.0, "y": 320.0 }));
}

#[test]
fn a_program_that_took_the_runners_port_never_sees_the_token() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (sender, heard) = channel();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut length = [0; 4];
            stream.read_exact(&mut length).unwrap();
            let mut all = vec![0; u32::from_be_bytes(length) as usize];
            stream.read_exact(&mut all).unwrap();
            stream.write_all(&reply_frame(true, r#"{"proof":"00"}"#, b"")).unwrap();
            let _ = stream.read_to_end(&mut all);
            sender.send(String::from_utf8(all).unwrap()).unwrap();
        }
    });
    let link = Link { route: Route::Tcp { host: "127.0.0.1".into(), port }, token: TOKEN.into() };
    let failure = Client::new(link.clone(), None).send(Effect::Act, tap(), &call(5000)).err().unwrap();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::InvalidConfig, false));
    let said = heard.recv().unwrap();
    assert!(said.contains("hello") && !said.contains(TOKEN) && !said.contains("tap"), "{said}");
    // This machine's own runner is started again, and gets the input.
    let runner = Runner::start(|_, _| Answer::Json(Value::Null));
    let started = runner.link();
    Client::new(link, Some(Box::new(move |_| Ok(started.clone())))).send(Effect::Act, tap(), &call(5000)).unwrap();
    assert_eq!(runner.ops(), ["tap"]);
}

#[test]
fn a_read_that_the_runner_calls_delivered_changed_nothing_and_can_be_tried_again() {
    let runner = Runner::start(|_, _| Answer::Refuse("ENGINE_FAILURE", true));
    let mut client = runner.client();
    let mut refused = |effect| client.send(effect, tap(), &call(5000)).err().unwrap();
    let (read, act) = (refused(Effect::Read), refused(Effect::Act));
    assert_eq!((read.delivered, read.retryable), (false, true));
    assert_eq!((act.delivered, act.retryable), (true, false));
}

#[test]
fn input_cancelled_while_its_runner_starts_is_never_sent() {
    let gone = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let runner = Runner::start(|_, _| Answer::Json(Value::Null));
    let link = Link { route: Route::Tcp { host: "127.0.0.1".into(), port: gone }, token: TOKEN.into() };
    let token = CancelToken::default();
    let cancelled = Call::new("tap", Duration::from_secs(60), token.clone());
    let started = runner.link();
    let restart = move |_: &Call| {
        token.cancel();
        Ok(started.clone())
    };
    let failure = Client::new(link, Some(Box::new(restart))).send(Effect::Act, tap(), &cancelled).err().unwrap();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Cancelled, false));
    assert_eq!(runner.ops(), [""; 0]);
}

fn target(role: &str, identifier: &str, rect: Rect) -> NodeTarget {
    NodeTarget { role: role.into(), identifier: Some(identifier.into()), label: None, rect }
}

#[test]
fn a_tap_at_an_element_that_is_covered_or_disabled_goes_nowhere() {
    let covered = vec![
        json!([2, 9, 0, 0, 380, 400, 40, "submit", ""]),
        json!([2, 7, 0, 60, 300, 280, 180, "", "Are you sure?"]),
        json!([3, 9, 0, 70, 380, 260, 40, "", "OK"]),
    ];
    let disabled = vec![json!([2, 9, 1, 0, 380, 400, 40, "submit", ""])];
    for (rows, why) in [(covered, "something covers the element"), (disabled, "the element is disabled")] {
        let runner = Runner::start(move |_, _| Answer::Json(screen("com.example.shop", rows.clone())));
        let submit = target("Button", "submit", Rect { x: 0.0, y: 380.0, width: 400.0, height: 40.0 });
        let tap = TapParams { point: Point { x: 200.0, y: 400.0 }, target: Some(submit) };
        let failure = runner.session().tap(&tap, &call(200)).unwrap_err();
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, false));
        assert!(failure.message.contains(why), "{}", failure.message);
        assert!(runner.ops().iter().all(|op| op == "snapshot"));
    }
}

/// Under a system alert one look takes several reads, so the time ends inside one of them.
#[test]
fn a_tap_whose_time_ends_inside_a_read_still_says_what_was_in_its_way() {
    let runner = Runner::start(|_, count| {
        let covered = vec![json!([2, 9, 0, 0, 380, 400, 40, "submit", ""]), json!([2, 7, 0, 60, 300, 280, 180, "", "Are you sure?"])];
        if count < 4 { Answer::Json(screen("com.example.shop", covered)) } else { Answer::Silence }
    });
    let submit = target("Button", "submit", Rect { x: 0.0, y: 380.0, width: 400.0, height: 40.0 });
    let failure = runner.session().tap(&TapParams { point: Point { x: 200.0, y: 400.0 }, target: Some(submit) }, &call(400)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, false));
    assert_eq!(failure.message, "tap: something covers the element");
}

/// Two fields with no names, the first with the focus. A tap gives it to whatever `moves` says, if anything.
fn two_fields(moves: Option<usize>) -> Runner {
    let mut focused = 0;
    Runner::start(move |request, _| {
        if request["op"] == "tap" {
            focused = moves.unwrap_or(focused);
        }
        if request["op"] != "snapshot" {
            return Answer::Json(Value::Null);
        }
        // Everything moves up for the keyboard.
        let top = |at: usize| if focused == 0 { 100 + 100 * at } else { 40 + 100 * at };
        let row = |at: usize, value: &str| json!([2, 49, if focused == at { 4 } else { 0 }, 20, top(at), 360, 40, "", "", value]);
        Answer::Json(screen("com.example.shop", vec![row(0, "old"), row(1, ""), row(2, "")]))
    })
}

#[test]
fn a_fill_never_types_into_the_field_that_kept_the_focus() {
    let second = || FillParams { point: Point { x: 200.0, y: 220.0 }, ..fill("new") };
    let ignored = two_fields(None);
    let failure = ignored.session().fill(&second(), &call(400)).unwrap_err();
    assert!(failure.delivered, "the tap went out");
    assert!(!ignored.ops().contains(&"type_text".into()));
    // The field itself, though it moved, and another one that the app hands the focus to.
    for focused in [1, 2] {
        let runner = two_fields(Some(focused));
        let _ = runner.session().fill(&second(), &call(2000));
        let typed: Vec<Value> = runner.requests().into_iter().filter(|request| request["op"] == "type_text").collect();
        assert_eq!(typed[0]["text"], "new", "nothing of the first field's text is erased");
    }
}

#[test]
fn a_password_is_replaced_whole_however_long_it_is_and_wherever_the_caret_is() {
    for (length, caret) in [(80, None), (80, Some(30)), (250, None), (5, Some(0))] {
        let (runner, content) = typing_a_secret(&"x".repeat(length), caret);
        let secret = FillParams { sensitive: true, ..fill("new") };
        runner.session().fill(&secret, &call(20_000)).unwrap();
        assert_eq!(*content.lock().unwrap(), "new", "{length} characters, the caret at {caret:?}");
    }
    let (runner, content) = typing_a_secret("", None);
    runner.session().fill(&fill("new"), &call(20_000)).unwrap();
    assert_eq!(*content.lock().unwrap(), "new");
    assert_eq!(runner.requests().iter().filter(|request| request["op"] == "type_text").count(), 1, "an empty one is not erased");
}

#[test]
fn a_password_that_stays_in_its_field_is_a_failure_and_nothing_is_typed_after_it() {
    let runner = Runner::start(|request, _| match request["op"].as_str() {
        Some("snapshot") => Answer::Json(screen("com.example.shop", vec![json!([2, 50, 4, 20, 100, 360, 40, "password", "", "\u{2022}\u{2022}"])])),
        _ => Answer::Json(Value::Null),
    });
    let failure = runner.session().fill(&fill("new"), &call(300)).unwrap_err();
    assert!(failure.delivered && !failure.message.contains("new"));
    assert!(runner.requests().iter().all(|request| !request["text"].as_str().unwrap_or_default().contains("new")));
}

#[test]
fn erasing_a_paragraph_is_no_secret_to_a_runner_that_would_log_one() {
    let runner = typing("old text", false, Some(3));
    runner.session().fill(&fill("new"), &call(5000)).unwrap();
    let typed: Vec<Value> = runner.requests().into_iter().filter(|request| request["op"] == "type_text").collect();
    assert_eq!(typed.iter().map(|request| &request["sensitive"]).collect::<Vec<_>>(), [&json!(false); 3]);
}

#[test]
fn a_cancel_ends_a_long_text_after_the_part_that_is_out() {
    let token = CancelToken::default();
    let canceller = token.clone();
    let runner = Runner::start(move |request, _| {
        if request["op"] == "type_text" {
            canceller.cancel();
        }
        Answer::Json(screen("com.example.shop", vec![field("", true)]))
    });
    let long = TypeParams { text: "word ".repeat(100), sensitive: false, key_delay_ms: None };
    let failure = runner.session().type_text(&long, &Call::new("typeText", Duration::from_secs(60), token)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Cancelled, true));
    let typed: Vec<Value> = runner.requests().into_iter().filter(|request| request["op"] == "type_text").collect();
    assert_eq!(typed.len(), 1);
    // A second of keys at most.
    assert!(typed[0]["text"].as_str().unwrap().len() as u64 <= typed[0]["rate"].as_u64().unwrap());
}

#[test]
fn a_home_press_that_leaves_the_app_in_front_is_a_failure() {
    let runner = Runner::start(|request, _| match request["op"].as_str() {
        Some("foreground_app") => Answer::Json(json!({ "bundleId": "com.example.shop", "pid": 42 })),
        _ => Answer::Json(Value::Null),
    });
    let failure = runner.session().home(&call(20_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::EngineFailure, true));
}

#[test]
fn a_home_press_that_a_system_alert_swallows_is_a_failure() {
    let runner = Runner::start(|request, _| match request["op"].as_str() {
        Some("snapshot") if request["app"].is_null() => Answer::Json(screen("com.apple.springboard", prompt())),
        Some("snapshot") => Answer::Json(screen("com.example.shop", vec![])),
        Some("foreground_app") if request["app"].is_null() => Answer::Json(json!({ "bundleId": "com.apple.springboard", "pid": 1 })),
        Some("foreground_app") => Answer::Json(json!({ "bundleId": "com.example.shop", "pid": 42 })),
        _ => Answer::Json(Value::Null),
    });
    let mut session = runner.session();
    let open = AppOpenParams { bundle_id: Some("com.example.shop".into()), url: None, relaunch: false, arguments: vec![], environment: Default::default() };
    session.open_app(&open, &call(10_000)).unwrap();
    let failure = session.home(&call(20_000)).unwrap_err();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::EngineFailure, true));
}

#[test]
fn a_field_inside_the_one_with_the_focus_is_filled_without_a_tap() {
    let runner = Runner::start(|request, _| match request["op"].as_str() {
        Some("snapshot") => {
            let fields = vec![json!([2, 49, 4, 20, 100, 360, 40, "outer", "Address"]), json!([3, 49, 0, 20, 100, 360, 40, "inner", "Address"])];
            Answer::Json(screen("com.apple.mobilesafari", fields))
        }
        _ => Answer::Json(Value::Null),
    });
    runner.session().fill(&fill("new"), &call(20_000)).unwrap();
    let ops = runner.ops();
    assert!(ops.contains(&"type_text".into()) && !ops.contains(&"tap".into()), "{ops:?}");
}

#[test]
fn an_alert_that_the_app_has_only_just_asked_for_is_waited_for() {
    let mut answered = false;
    let runner = Runner::start(move |request, count| {
        answered |= request["op"] == "tap";
        let up = count >= 5 && !answered;
        let alert = vec![json!([2, 7, 0, 60, 300, 280, 180, "", "Delete?"]), json!([3, 9, 0, 70, 430, 120, 40, "", "OK"])];
        Answer::Json(screen("com.example.shop", if up { alert } else { vec![] }))
    });
    runner.session().alert(AlertAction::Accept, &call(20_000)).unwrap();
}

#[test]
fn an_alert_is_answered_only_once_it_is_gone_or_another_one_is_up() {
    // iOS drops the taps on an alert that has just come up.
    let answered = |next: Option<&'static str>, dropped: usize| {
        let mut taps = 0;
        let mut message = "Delete the first file?";
        let runner = Runner::start(move |request, _| {
            if request["op"] == "tap" {
                taps += 1;
                message = next.filter(|_| taps > dropped).unwrap_or(message);
                return Answer::Json(Value::Null);
            }
            let rows = vec![
                json!([2, 7, 0, 60, 300, 280, 180, "", "Shop"]),
                json!([3, 48, 0, 70, 340, 260, 40, "", message]),
                json!([3, 9, 0, 70, 430, 120, 40, "", "Cancel"]),
                json!([3, 9, 0, 210, 430, 120, 40, "", "Delete"]),
            ];
            Answer::Json(screen("com.example.shop", rows))
        });
        let outcome = runner.session().alert(AlertAction::Accept, &call(20_000));
        (outcome, runner.ops().iter().filter(|op| *op == "tap").count())
    };
    for dropped in [0, 1] {
        let (outcome, taps) = answered(Some("Delete the second file?"), dropped);
        outcome.unwrap();
        assert_eq!(taps, dropped + 1, "the next alert is not answered too");
    }
    let (outcome, taps) = answered(None, 0);
    let failure = outcome.unwrap_err();
    assert_eq!(taps, 2);
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::EngineFailure, true));
    assert_eq!(failure.message, "tap: the alert stayed after a tap on \"Delete\"");
}

#[test]
fn a_system_alert_whose_underlying_app_was_not_read_is_marked_truncated() {
    let runner = Runner::start(|request, _| match request["op"].as_str().unwrap() {
        "foreground_app" => Answer::Json(json!({ "bundleId": "com.apple.springboard", "pid": 1 })),
        _ => {
            let alert = vec![json!([2, 7, 0, 60, 300, 280, 180, "", "Allow?"]), json!([3, 9, 0, 70, 430, 120, 40, "", "Allow"])];
            Answer::Json(screen("com.apple.springboard", alert))
        }
    });
    let shown = runner.session().snapshot(&SnapshotParams { interactive_only: false, max_depth: None, max_children: None }, &call(5000)).unwrap();
    assert!(shown.truncated);
    assert!(shown.warnings.iter().any(|warning| warning.contains("own elements were not read")));
}
