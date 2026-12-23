use super::adb::tests::{FakeAdb, call, packet};
use super::*;
use std::io::Write;

#[test]
fn the_kind_of_a_device_comes_from_what_it_says_it_is() {
    let kinds = [("emulator-5554", "emulator", true), ("10.0.0.2:5555", "nosdcard", true), ("R58M123", "phone", false), ("emulator-5556", "tv,emulator", true)];
    assert_eq!(
        kinds.map(|(serial, characteristics, virtual_device)| kind_of(serial, characteristics, virtual_device)),
        [DeviceKind::Emulator, DeviceKind::Emulator, DeviceKind::Device, DeviceKind::Tv]
    );
}

#[test]
fn a_device_that_cannot_be_asked_keeps_the_name_adb_has() {
    let adb = FakeAdb::new(|_, stream| {
        let _ = stream.write_all(&[packet(1, b"=16\n=emulator\n=Pixel_9\n=1\n"), packet(3, &[0])].concat());
    });
    let listed = |state: &str| Listed { serial: "emulator-5554".into(), state: state.into(), model: Some("sdk gphone64".into()) };
    let ready = describe(&adb.server, &listed("device"), &call(5000));
    assert_eq!((ready.name.as_str(), ready.os_version.as_deref(), ready.booted), ("Pixel 9", Some("16"), true));
    let offline = describe(&adb.server, &listed("offline"), &call(5000));
    assert_eq!((offline.name.as_str(), offline.os_version, offline.booted), ("sdk gphone64", None, false));
}
