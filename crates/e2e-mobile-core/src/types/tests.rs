use super::*;
use serde_json::json;
use std::path::Path;
use ts_rs::Config;

const HEADER: &str = "// Written by `WRITE_WIRE=1 cargo test -p e2e-mobile-core wire_ts` from crates/e2e-mobile-core/src/types.rs. Do not edit.

export type Envelope<T> = { ok: true; value: T } | { ok: false; error: DriverFailure };
";

/// Every named type in `types.rs` that crosses as JSON, in the file's order.
fn wire_ts() -> String {
    let config = Config::default();
    let mut text = HEADER.to_owned();
    macro_rules! declare {
        ($($name:ident)*) => {
            $(
                text.push('\n');
                if let Some(docs) = <$name as TS>::docs() {
                    text.push_str(&docs);
                }
                text.push_str(&format!("export {}\n", <$name as TS>::decl(&config)));
            )*
        };
    }
    declare! {
        Platform DeviceKind DeviceBackend DeviceInfo DeviceList AndroidCoordinates DeviceSessionConfig RunnerEndpoint SessionInfo
        Rect Point ViewportSize Orientation CoordinateUnit KeyboardInfo Checked Mixed RawNode RawSnapshot
        AppOpenParams AppInstallParams InstalledAppInfo ForegroundAppInfo SnapshotParams ImageFormat ScreenshotParams
        NodeTarget TapParams MultiTapParams LongPressParams SwipeParams DragParams FillParams TypeParams Key PressKeyParams
        SettleParams SettleResult Permission PermissionState PermissionParams LocationParams BiometricSensor BiometricMatch
        BiometricParams EnrollBiometricParams Appearance LocaleChange FoldPose HardwareButton RemoteKey AlertAction
        VideoStartParams VideoStopResult DoctorStatus DoctorCheck DoctorReport DriverErrorCode DriverFailure
    }
    // ts-rs leaves a space before some line breaks.
    text.lines().map(|line| format!("{}\n", line.trim_end())).collect()
}

#[test]
fn wire_ts_is_what_these_types_say() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/mobile-experimental/src/wire.ts");
    let current = wire_ts();
    if std::env::var_os("WRITE_WIRE").is_some() {
        std::fs::write(&path, &current).expect("wire.ts is written");
    }
    // A Windows checkout may carry CRLF.
    let committed = std::fs::read_to_string(&path).unwrap_or_default().replace("\r\n", "\n");
    assert!(committed == current, "packages/mobile-experimental/src/wire.ts is stale: run `WRITE_WIRE=1 cargo test -p e2e-mobile-core wire_ts`");
}

#[test]
fn an_envelope_has_a_value_or_an_error_and_never_both() {
    let done: Envelope<()> = Outcome::Ok(()).into();
    assert_eq!(serde_json::to_value(done).unwrap(), json!({ "ok": true, "value": null }));
    let failed: Envelope<bool> = Outcome::Err(DriverFailure::engine("adb went away").retryable().delivered()).into();
    assert_eq!(
        serde_json::to_value(failed).unwrap(),
        json!({ "ok": false, "error": { "code": "ENGINE_FAILURE", "message": "adb went away", "delivered": true, "retryable": false } })
    );
}

#[test]
fn a_secret_stays_out_of_debug_output() {
    let point = Point::default();
    let fill = FillParams { point, target: None, text: "hunter2".into(), sensitive: true, key_delay_ms: None };
    let typed = TypeParams { text: "hunter2".into(), sensitive: true, key_delay_ms: None };
    assert!(!format!("{fill:?} {typed:?}").contains("hunter2"));
}

#[test]
fn a_target_is_found_again_as_the_nearest_of_the_rows_that_look_like_it() {
    let row = |index: u32, label: &str, y: f64| RawNode {
        label: Some(label.into()),
        rect: Rect { x: 0.0, y, width: 100.0, height: 40.0 },
        ..RawNode::new(index, 1, "Cell")
    };
    let nodes = [row(0, "Delete", 0.0), row(1, "Delete", 200.0), row(2, "Edit", 90.0)];
    let target = |label: &str, y: f64| NodeTarget {
        role: "Cell".into(),
        identifier: None,
        label: Some(label.into()),
        rect: Rect { x: 0.0, y, width: 100.0, height: 40.0 },
    };
    assert_eq!(target("Delete", 170.0).find(&nodes).map(|node| node.index), Some(1));
    assert_eq!(target("Share", 0.0).find(&nodes), None);
}

#[test]
fn rectangles_meet_only_where_they_share_some_area() {
    let rect = |x: f64, y: f64, width: f64, height: f64| Rect { x, y, width, height };
    let screen = ViewportSize { width: 100.0, height: 200.0 }.rect();
    let half_out = rect(-20.0, 150.0, 60.0, 100.0);
    assert_eq!(half_out.clip(&screen), rect(0.0, 150.0, 40.0, 50.0));
    assert_eq!(half_out.union(&screen), rect(-20.0, 0.0, 120.0, 250.0));
    let beside = rect(100.0, 0.0, 10.0, 10.0);
    assert!(half_out.overlaps(&screen) && !beside.overlaps(&screen), "a shared edge is no area");
    assert_eq!((screen.area(), beside.clip(&screen).area()), (20_000.0, 0.0));
    assert!(screen.contains(Point { x: 0.0, y: 199.0 }) && !screen.contains(Point { x: 100.0, y: 0.0 }));
}
