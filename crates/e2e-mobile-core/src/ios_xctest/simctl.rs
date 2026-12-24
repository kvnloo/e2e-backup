//! A simulator's side of a session: what `simctl` does faster than the runner, or what the runner cannot do at all.

use super::session::Host;
use super::tool::{self, Output};
use crate::call::Call;
use crate::types::*;
use plist::Value;
use std::path::{Path, PathBuf};
use std::process::Command;

pub fn simctl(arguments: &[&str]) -> Outcome<Command> {
    let mut command = tool::xcode_tool("simctl")?;
    command.args(arguments);
    Ok(command)
}

fn complain(call: &Call, output: &Output) -> DriverFailure {
    DriverFailure::engine(format!("{}: {}", call.label(), output.complaint()))
}

fn read(arguments: &[&str], call: &Call) -> Outcome<Output> {
    let output = tool::run(&mut simctl(arguments)?, call)?;
    if output.ok { Ok(output) } else { Err(complain(call, &output)) }
}

fn act(arguments: &[&str], call: &Call) -> Outcome<Output> {
    let output = tool::act(&mut simctl(arguments)?, call)?;
    if output.ok { Ok(output) } else { Err(complain(call, &output)) }
}

/// A simulator's id is a UUID, and a phone's never is.
pub fn is_simulator(udid: &str) -> bool {
    let parts: Vec<usize> = udid.split('-').map(str::len).collect();
    parts == [8, 4, 4, 4, 12] && udid.chars().all(|char| char.is_ascii_hexdigit() || char == '-')
}

pub fn find(udid: &str, call: &Call) -> Outcome<DeviceInfo> {
    let listed = read(&["list", "devices", "--json"], call)?;
    let listed = serde_json::from_slice(&listed.stdout).map_err(|error| DriverFailure::engine(format!("simctl's list could not be read: {error}")))?;
    find_in(&listed, udid).ok_or_else(|| {
        DriverFailure::invalid_config(format!("this Mac has no simulator {udid}")).with_hint("list them with: xcrun simctl list devices available")
    })
}

fn find_in(listed: &serde_json::Value, udid: &str) -> Option<DeviceInfo> {
    listed.get("devices")?.as_object()?.iter().find_map(|(runtime, devices)| {
        let device = devices.as_array()?.iter().find(|device| device["udid"].as_str().is_some_and(|id| id.eq_ignore_ascii_case(udid)))?;
        // `com.apple.CoreSimulator.SimRuntime.iOS-27-0`
        let version = runtime.rsplit('.').next().and_then(|runtime| runtime.split_once('-')).map(|(_, version)| version.replace('-', "."));
        Some(DeviceInfo {
            id: device["udid"].as_str()?.to_owned(),
            name: device["name"].as_str()?.to_owned(),
            platform: Platform::Ios,
            kind: DeviceKind::Simulator,
            backend: DeviceBackend::IosXctest,
            os_version: version,
            booted: device["state"] == "Booted",
        })
    })
}

/// Boots a simulator, and returns once it can start apps.
pub fn boot(udid: &str, call: &Call) -> Outcome<DeviceInfo> {
    let device = find(udid, call)?;
    if !device.booted {
        act(&["bootstatus", udid, "-b"], call)?;
    }
    Ok(DeviceInfo { booted: true, ..device })
}

/// The folder an app is installed in, or keeps its data in; `None` when it is not installed.
pub fn container(udid: &str, bundle_id: &str, kind: &str, call: &Call) -> Outcome<Option<PathBuf>> {
    let output = tool::run(&mut simctl(&["get_app_container", udid, bundle_id, kind])?, call)?;
    Ok(output.ok.then(|| output.text().into()))
}

pub struct Simctl {
    pub udid: String,
}

impl Simctl {
    fn app_dir(&self, bundle_id: &str, call: &Call) -> Outcome<PathBuf> {
        container(&self.udid, bundle_id, "app", call)?.ok_or_else(|| not_installed(bundle_id, call))
    }

    fn act(&self, arguments: &[&str], call: &Call) -> Outcome<()> {
        act(arguments, call).map(drop)
    }
}

pub fn not_installed(bundle_id: &str, call: &Call) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::AppNotInstalled, format!("{}: {bundle_id} is not installed", call.label()))
}

/// What an app's `Info.plist` says about it.
pub fn describe(info: &Value, system: bool) -> Option<InstalledAppInfo> {
    let info = info.as_dictionary()?;
    let text = |key: &str| info.get(key).and_then(Value::as_string).filter(|text| !text.is_empty()).map(str::to_owned);
    Some(InstalledAppInfo {
        bundle_id: text("CFBundleIdentifier")?,
        name: text("CFBundleDisplayName").or_else(|| text("CFBundleName")),
        version: text("CFBundleShortVersionString").or_else(|| text("CFBundleVersion")),
        system,
    })
}

/// Reads what an `.app` or `.ipa` says it is.
pub fn inspect(path: &str, call: &Call) -> Outcome<InstalledAppInfo> {
    let refused = |why: &str| DriverFailure::invalid_argument(format!("{}: {path} {why}", call.label()));
    let file = Path::new(path);
    if !file.is_absolute() || !file.exists() {
        return Err(refused("does not exist, or is not an absolute path"));
    }
    let info = if file.is_dir() {
        Value::from_file(file.join("Info.plist")).ok()
    } else {
        let output = tool::run(Command::new("/usr/bin/unzip").args(["-p", path, "Payload/*.app/Info.plist"]), call)?;
        Value::from_reader(std::io::Cursor::new(output.stdout)).ok()
    };
    info.and_then(|info| describe(&info, false)).ok_or_else(|| refused("is not an iOS app: it has no Info.plist that names one"))
}

/// The names simctl knows a permission by. Its own `all` is one more grant of its own, which iOS 27 does not go by.
fn services(permission: Permission) -> &'static [&'static str] {
    match permission {
        Permission::All => {
            &["camera", "microphone", "photos", "photos-add", "contacts", "calendar", "reminders", "motion", "siri", "media-library", "location-always"]
        }
        Permission::Camera => &["camera"],
        Permission::Microphone => &["microphone"],
        Permission::Photos => &["photos", "photos-add"],
        Permission::Contacts => &["contacts"],
        Permission::Calendar => &["calendar"],
        Permission::Location => &["location"],
        Permission::Reminders => &["reminders"],
        Permission::Motion => &["motion"],
        Permission::Siri => &["siri"],
        Permission::MediaLibrary => &["media-library"],
        Permission::Notifications => &[],
    }
}

/// Changes one service after another. Once one is changed, the failure of a later one comes after a change of the device.
///
/// Not every simctl knows the camera, and one that refuses it still sets the rest of `all`.
fn change_each(services: &[&str], all: bool, mut change: impl FnMut(&str) -> Outcome<()>) -> Outcome<()> {
    let mut changed = false;
    for service in services {
        match change(service) {
            Ok(()) => changed = true,
            // simctl ran to its end and said no.
            Err(failure) if all && *service == "camera" && failure.code == DriverErrorCode::EngineFailure && !failure.delivered => {}
            Err(failure) => return Err(if changed { failure.delivered() } else { failure }),
        }
    }
    Ok(())
}

impl Host for Simctl {
    fn launch(&self, params: &AppOpenParams, bundle_id: &str, call: &Call) -> Outcome<Option<u32>> {
        let mut command = simctl(&["launch"])?;
        if params.relaunch {
            command.arg("--terminate-running-process");
        }
        command.args([&self.udid, bundle_id]).args(&params.arguments);
        for (name, value) in &params.environment {
            command.env(format!("SIMCTL_CHILD_{name}"), value);
        }
        let output = tool::act(&mut command, call)?;
        if output.ok {
            // `com.apple.Preferences: 4242`
            return Ok(output.text().rsplit(": ").next().and_then(|pid| pid.trim().parse().ok()));
        }
        if container(&self.udid, bundle_id, "app", call).map_err(DriverFailure::delivered)?.is_none() {
            return Err(not_installed(bundle_id, call));
        }
        Err(complain(call, &output).delivered())
    }

    fn terminate(&self, bundle_id: &str, call: &Call) -> Outcome<()> {
        let output = tool::act(&mut simctl(&["terminate", &self.udid, bundle_id])?, call)?;
        if output.ok || output.stderr.contains("found nothing to terminate") {
            return Ok(());
        }
        self.app_dir(bundle_id, call)?;
        Err(complain(call, &output).delivered())
    }

    fn install(&self, params: &AppInstallParams, call: &Call) -> Outcome<InstalledAppInfo> {
        let app = inspect(&params.path, call)?;
        let old = params.bundle_id.as_deref().unwrap_or(&app.bundle_id);
        tool::reinstall(|| Ok(params.reinstall && self.uninstall(old, call)?), || self.act(&["install", &self.udid, &params.path], call))?;
        Ok(app)
    }

    fn uninstall(&self, bundle_id: &str, call: &Call) -> Outcome<bool> {
        if container(&self.udid, bundle_id, "app", call)?.is_none() {
            return Ok(false);
        }
        self.act(&["uninstall", &self.udid, bundle_id], call)?;
        Ok(true)
    }

    fn list_apps(&self, call: &Call) -> Outcome<Vec<InstalledAppInfo>> {
        let output = read(&["listapps", &self.udid], call)?;
        let unreadable = || DriverFailure::engine(format!("{}: simctl's list of apps could not be read", call.label()));
        let apps = Value::from_reader(std::io::Cursor::new(output.stdout)).map_err(|_| unreadable())?.into_dictionary().ok_or_else(unreadable)?;
        let system = |app: &Value| app.as_dictionary().and_then(|app| app.get("ApplicationType")?.as_string()) != Some("User");
        Ok(apps.values().filter_map(|app| describe(app, system(app))).collect())
    }

    /// Reinstalls the app from a copy of itself: the system alone knows every place an app keeps data.
    fn clear_app_data(&self, bundle_id: &str, call: &Call) -> Outcome<()> {
        let installed = self.app_dir(bundle_id, call)?;
        if !installed.components().any(|part| part.as_os_str() == "Containers") {
            return Err(DriverFailure::unsupported(format!("{}: {bundle_id} belongs to the system, and cannot be reinstalled", call.label())));
        }
        let name = installed.file_name().unwrap_or_default();
        let copy = std::env::temp_dir().join(format!("e2e-app-{}-{}", self.udid, std::process::id()));
        let _ = std::fs::remove_dir_all(&copy);
        let failed = |error: std::io::Error| DriverFailure::engine(format!("{}: the app could not be copied: {error}", call.label()));
        std::fs::create_dir_all(&copy).map_err(failed)?;
        let app = copy.join(name);
        let cleared = (|| {
            let copied = tool::run(Command::new("/bin/cp").arg("-Rc").arg(&installed).arg(&app), call)?;
            if !copied.ok {
                return Err(complain(call, &copied));
            }
            self.act(&["uninstall", &self.udid, bundle_id], call)?;
            // The app is gone now, so a cancel must not keep it from coming back.
            let restore = Call::new(call.label(), std::time::Duration::from_secs(60), Default::default());
            self.act(&["install", &self.udid, &app.to_string_lossy()], &restore).map_err(DriverFailure::delivered)
        })();
        let _ = std::fs::remove_dir_all(&copy);
        cleared
    }

    fn set_permission(&self, params: &PermissionParams, call: &Call) -> Outcome<()> {
        let services = services(params.permission);
        if services.is_empty() {
            return Err(DriverFailure::unsupported(format!("{}: simctl cannot set this permission on a simulator", call.label()))
                .with_hint("answer the app's own prompt"));
        }
        let action = match params.state {
            PermissionState::Grant => "grant",
            PermissionState::Deny => "revoke",
            PermissionState::Reset => "reset",
        };
        self.app_dir(&params.bundle_id, call)?;
        let change = |service: &str| self.act(&["privacy", &self.udid, action, service, &params.bundle_id], call);
        change_each(services, params.permission == Permission::All, change)
    }

    fn clear_keychain(&self, call: &Call) -> Outcome<()> {
        self.act(&["keychain", &self.udid, "reset"], call)
    }

    fn fix_status_bar(&self, fixed: bool, call: &Call) -> Outcome<()> {
        if !fixed {
            return self.act(&["status_bar", &self.udid, "clear"], call);
        }
        let shown =
            "--time 9:41 --dataNetwork wifi --wifiMode active --wifiBars 3 --cellularMode active --cellularBars 4 --batteryState charged --batteryLevel 100";
        let mut arguments = vec!["status_bar", self.udid.as_str(), "override"];
        arguments.extend(shown.split(' '));
        self.act(&arguments, call)
    }

    /// The runner would have to ask iOS for text that another app copied.
    fn read_clipboard(&self, call: &Call) -> Option<Outcome<String>> {
        let read = || {
            let output = tool::run(simctl(&["pbpaste", &self.udid])?.env("LC_ALL", "en_US.UTF-8"), call)?;
            if output.ok { Ok(String::from_utf8_lossy(&output.stdout).into_owned()) } else { Err(complain(call, &output)) }
        };
        Some(read())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_simulator_and_a_phone_are_told_apart_by_their_ids() {
        assert!(is_simulator("8A1B2C3D-0000-4000-8000-00000000000F"));
        for phone in ["00008150-001A2B3C4D5E6F70", "a1b2c3d4e5f60718293a4b5c6d7e8f9001122334", "my-phone"] {
            assert!(!is_simulator(phone));
        }
    }

    #[test]
    fn a_simulator_is_found_under_its_runtime() {
        let listed = json!({ "devices": {
            "com.apple.CoreSimulator.SimRuntime.iOS-26-2": [],
            "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [{ "udid": "AA", "name": "iPhone 18 Pro", "state": "Booted", "isAvailable": true }],
        } });
        let found = find_in(&listed, "aa").unwrap();
        assert_eq!((found.name.as_str(), found.os_version.as_deref(), found.booted), ("iPhone 18 Pro", Some("27.0"), true));
        assert_eq!(find_in(&listed, "BB"), None);
    }

    #[test]
    fn a_permission_that_fails_after_another_was_set_is_delivered() {
        let failing = |at: &'static str, failure: DriverFailure| move |service: &str| if service == at { Err(failure.clone()) } else { Ok(()) };
        let refused = || DriverFailure::engine("Invalid service");
        let stopped = || DriverFailure::new(DriverErrorCode::Cancelled, "cancelled");
        let photos = services(Permission::Photos);
        for failure in [refused(), stopped()] {
            assert!(change_each(photos, false, failing("photos-add", failure.clone())).unwrap_err().delivered);
            assert!(!change_each(photos, false, failing("photos", failure)).unwrap_err().delivered);
        }
    }

    #[test]
    fn all_permissions_do_without_a_camera_that_simctl_does_not_know() {
        let mut asked = Vec::new();
        let mut refuse = |failure: DriverFailure, permission| {
            asked.clear();
            let outcome = change_each(services(permission), permission == Permission::All, |service| {
                asked.push(service.to_owned());
                if service == "camera" { Err(failure.clone()) } else { Ok(()) }
            });
            (outcome.map_err(|failure| failure.code), asked.len())
        };
        let refused = DriverFailure::engine("Invalid service");
        assert_eq!(refuse(refused.clone(), Permission::All), (Ok(()), services(Permission::All).len()));
        assert_eq!(refuse(refused.clone(), Permission::Camera), (Err(DriverErrorCode::EngineFailure), 1));
        assert_eq!(refuse(refused.delivered(), Permission::All).1, 1, "simctl did not run to its end");
        assert_eq!(refuse(DriverFailure::new(DriverErrorCode::Timeout, "no time"), Permission::All).1, 1);
    }
}
