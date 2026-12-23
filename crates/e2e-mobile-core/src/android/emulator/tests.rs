use super::*;
#[cfg(unix)]
use std::process::Command;

#[test]
fn virtual_devices_are_the_ini_files_of_the_avd_directory() {
    let home = std::env::temp_dir().join(format!("e2e-avds-{}", std::process::id()));
    let config = |name: &str, text: &str| {
        let directory = home.join(format!("{name}.avd"));
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(directory.join("config.ini"), text).unwrap();
        std::fs::write(home.join(format!("{name}.ini")), format!("avd.ini.encoding=UTF-8\npath={}\ntarget=android-36\n", directory.display())).unwrap();
    };
    config("Pixel_9", "avd.ini.displayname=Pixel 9 Pro\ntag.id = google_apis\n");
    config("Living_Room", "tag.id=android-tv\n");
    let read: Vec<_> = avds_in(&home).iter().map(Avd::info).map(|info| (info.id, info.name, info.kind, info.booted)).collect();
    std::fs::remove_dir_all(&home).unwrap();
    assert_eq!(
        read,
        [("Living_Room".into(), "Living Room".into(), DeviceKind::Tv, false), ("Pixel_9".into(), "Pixel 9 Pro".into(), DeviceKind::Emulator, false)]
    );
    assert!(avds_in(&home).is_empty(), "a machine without a directory has none");
}

#[cfg(unix)]
#[test]
fn an_emulator_runs_on_after_its_boot_and_is_waited_for_when_it_ends() {
    let mut child = Command::new("/bin/cat").stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).spawn().unwrap();
    let (input, pid) = (child.stdin.take(), child.id() as libc::pid_t);
    let waiter = reap(child).unwrap();
    assert!(!waiter.is_finished(), "it still runs");
    drop(input);
    waiter.join().unwrap();
    // SAFETY: a signal of 0 is not sent, and only asks whether the process is there. A zombie would be.
    assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
}
