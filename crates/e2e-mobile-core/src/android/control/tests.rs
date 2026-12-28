use super::*;

#[test]
fn a_permission_covers_what_old_and_new_apps_declare() {
    let photos = android_permissions(Permission::Photos).unwrap();
    assert!(photos.contains(&"android.permission.READ_MEDIA_IMAGES") && photos.contains(&"android.permission.READ_EXTERNAL_STORAGE"));
    assert_eq!(android_permissions(Permission::Reminders), android_permissions(Permission::Calendar));
    assert_eq!(android_permissions(Permission::Siri), None);
}

/// What Android 16 prints.
#[test]
fn a_command_that_failed_is_told_from_one_that_worked() {
    for complaint in [
        "Security exception: Permission android.permission.CAMERA requested by dev.app is not a changeable permission type",
        "\nException occurred while executing 'grant':\njava.lang.IllegalArgumentException: Unknown package: no.such.app",
        "Unknown command: set-wifi",
        "Error: Unknown package",
        "cmd: Can't find service: fingerprint",
    ] {
        assert!(is_complaint(complaint), "{complaint}");
    }
    for fine in ["", "Night mode: yes", "Success", "No errors"] {
        assert!(!is_complaint(fine), "{fine}");
    }
}

#[test]
fn the_app_that_opened_is_read_from_what_start_activity_prints() {
    let opened = "Starting: Intent { act=android.intent.action.VIEW dat=https://example.com/... }\nStatus: ok\nLaunchState: COLD\n\
                  Activity: com.android.chrome/com.google.android.apps.chrome.Main\nTotalTime: 312\nComplete";
    assert_eq!(started_package(opened), Ok(Some("com.android.chrome")));
    assert_eq!(started_package("Starting: Intent { dat=error://x }\nStatus: ok\nComplete"), Ok(None));
    let named = "Starting: Intent { cmp=dev.app/.ExceptionListActivity }\nStatus: ok\nActivity: dev.app/.ExceptionListActivity\nComplete";
    assert_eq!(started_package(named), Ok(Some("dev.app")));
    let refused =
        "Starting: Intent { act=android.intent.action.VIEW }\nError: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW }";
    assert_eq!(started_package(refused), Err("Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW }".into()));
}

#[test]
fn a_posture_is_found_by_its_whole_name() {
    let states = "Supported states: [\n  DeviceState{identifier=0, name='CLOSED', app_accessible=true},\n  DeviceState{identifier=1, name='HALF_OPENED'},\n  DeviceState{identifier=2, name='OPENED'},\n]";
    assert_eq!(
        ["CLOSED", "HALF_OPENED", "OPENED", "DEFAULT"].map(|name| device_state(states, name)),
        [Some("0".into()), Some("1".into()), Some("2".into()), None]
    );
}
