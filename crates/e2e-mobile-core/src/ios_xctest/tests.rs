//! The client and the session against a runner that a test scripts.

use super::client::{Client, Effect, Link, Route};
use super::protocol::{HttpHead, http_head, reply_frame};
use super::session::Session;
use super::*;
use crate::call::CancelToken;
use crate::driver::MobileSession;
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{Receiver, Sender, channel};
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
        assert_eq!(request.as_object_mut().unwrap().remove("token"), Some(TOKEN.into()));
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
    json!({ "protocol": 1, "scale": 3.0, "osVersion": "27.0", "name": "iPhone", "simulator": false, "fast": ["touch"] })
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
    let taken = Runner::start(|_, _| Answer::Refuse("BUSY", false));
    let failure = taken.client().send(Effect::Act, tap(), &call(150)).err().unwrap();
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Timeout, false));
    assert!(failure.message.contains("another client"));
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
        newer["protocol"] = 2.into();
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
    let mut opened = IosXctest::default().open(&remote(runner.port, |_| {}), &call(5000)).unwrap();
    assert_eq!((opened.device.id.as_str(), opened.device.kind, opened.scale), ("cloud-phone", DeviceKind::Device, 3.0));
    let install = AppInstallParams { path: "/tmp/a.ipa".into(), bundle_id: None, reinstall: false };
    assert_eq!(opened.session.install_app(&install, &call(5000)).unwrap_err().code, DriverErrorCode::UnsupportedCapability);
}

#[test]
fn a_runner_address_that_could_not_work_is_refused_before_it_is_tried() {
    let refused = |change: fn(&mut DeviceSessionConfig)| match IosXctest::default().open(&remote(4711, change), &call(5000)) {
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
fn typing(value: &'static str, focused: bool, caret: Option<usize>) -> Runner {
    let (mut text, mut focused, mut caret, mut selected) = (value.to_owned(), focused, caret, false);
    Runner::start(move |request, _| {
        match request["op"].as_str().unwrap() {
            "snapshot" => return Answer::Json(screen("com.example.shop", vec![field(if text.is_empty() { "you@example.com" } else { &text }, focused)])),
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
    })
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
