//! What signs the runner for a phone, and what Xcode's many refusals mean.
//!
//! Nothing here changes an Apple account. Xcode does so only when a session allows provisioning updates.

use crate::types::{DriverErrorCode, DriverFailure, Outcome};
use plist::Value;
use std::path::Path;
use std::time::SystemTime;

/// How a runner for a phone is signed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Signing {
    pub team: String,
    /// The start of the runner's bundle ids. One team alone can own an id, so each team needs its own.
    pub bundle_prefix: String,
    pub update_profiles: bool,
}

impl Signing {
    pub fn new(team: &str, bundle_prefix: Option<&str>, update_profiles: bool) -> Outcome<Self> {
        if team.len() != 10 || !team.chars().all(|char| char.is_ascii_uppercase() || char.is_ascii_digit()) {
            return Err(DriverFailure::invalid_config(format!("signingTeam \"{team}\" is not an Apple team id, which is 10 capital letters and digits"))
                .with_hint("find it under Membership details at developer.apple.com/account"));
        }
        let bundle_prefix = match bundle_prefix {
            Some(prefix) => valid_prefix(prefix)?.to_owned(),
            None => format!("dev.e2e.{}", team.to_lowercase()),
        };
        Ok(Self { team: team.into(), bundle_prefix, update_profiles })
    }
}

/// The prefix becomes a build setting and part of a bundle id, so nothing else may be in it.
pub fn valid_prefix(prefix: &str) -> Outcome<&str> {
    let part = |part: &str| !part.is_empty() && part.chars().all(|char| char.is_ascii_alphanumeric() || char == '-');
    if prefix.contains('.') && prefix.len() <= 120 && prefix.split('.').all(part) {
        return Ok(prefix);
    }
    Err(DriverFailure::invalid_config(format!("bundlePrefix \"{prefix}\" is not the start of a bundle id, such as com.example.e2e")))
}

#[derive(Clone, Debug, PartialEq)]
pub struct Profile {
    pub name: String,
    pub team: String,
    pub team_name: String,
    /// The app ids it covers, without the team: `dev.e2e.*`, or `*`.
    app_id: String,
    pub expires: SystemTime,
    /// The phones it covers; `None` for every phone.
    devices: Option<Vec<String>>,
}

impl Profile {
    /// Reads the property list inside the profile's signature.
    fn parse(bytes: &[u8]) -> Option<Self> {
        let find = |needle: &[u8]| bytes.windows(needle.len()).position(|window| window == needle);
        let (start, end) = (find(b"<?xml")?, find(b"</plist>")? + b"</plist>".len());
        let plist = Value::from_reader_xml(bytes.get(start..end)?).ok()?.into_dictionary()?;
        let text = |key: &str| plist.get(key).and_then(Value::as_string).map(str::to_owned);
        let texts = |value: &Value| value.as_array().map(|all| all.iter().filter_map(|one| Some(one.as_string()?.to_owned())).collect::<Vec<_>>());
        let team = texts(plist.get("TeamIdentifier")?)?.into_iter().next()?;
        let app = plist.get("Entitlements")?.as_dictionary()?.get("application-identifier")?.as_string()?;
        Some(Self {
            name: text("Name").unwrap_or_default(),
            team_name: text("TeamName").unwrap_or_default(),
            app_id: app.split_once('.')?.1.to_owned(),
            team,
            expires: plist.get("ExpirationDate")?.as_date()?.into(),
            devices: plist.get("ProvisionedDevices").and_then(texts),
        })
    }

    pub fn read(path: &Path) -> Option<Self> {
        Self::parse(&std::fs::read(path).ok()?)
    }

    pub fn covers_app(&self, bundle_id: &str) -> bool {
        self.app_id.strip_suffix('*').map_or(self.app_id == bundle_id, |start| bundle_id.starts_with(start))
    }

    pub fn covers_device(&self, udid: &str) -> bool {
        self.devices.as_ref().is_none_or(|devices| devices.iter().any(|device| device.eq_ignore_ascii_case(udid)))
    }

    pub fn has_expired(&self) -> bool {
        self.expires <= SystemTime::now()
    }
}

/// The profiles that Xcode keeps on this machine.
pub fn local_profiles() -> Vec<Profile> {
    let home = std::env::home_dir().unwrap_or_default();
    ["Library/Developer/Xcode/UserData/Provisioning Profiles", "Library/MobileDevice/Provisioning Profiles"]
        .iter()
        .filter_map(|dir| std::fs::read_dir(home.join(dir)).ok())
        .flat_map(|entries| entries.flatten())
        .filter(|entry| entry.path().extension().is_some_and(|extension| extension == "mobileprovision"))
        .filter_map(|entry| Profile::read(&entry.path()))
        .collect()
}

/// The refusal of a phone's session that names no team, with the teams this machine could sign for.
pub fn no_team(profiles: &[Profile]) -> DriverFailure {
    let mut teams: Vec<String> =
        profiles.iter().filter(|profile| !profile.has_expired()).map(|profile| format!("{} ({})", profile.team, profile.team_name)).collect();
    teams.sort();
    teams.dedup();
    let hint = match teams.as_slice() {
        [] => "sign in to an Apple account in Xcode's settings, and set signingTeam to its team id".to_owned(),
        teams => format!("set signingTeam; this Mac has profiles of {}", teams.join(", ")),
    };
    DriverFailure::invalid_config("an iPhone runs only signed code, and signingTeam is not set").with_hint(hint)
}

/// Says what a refusal of `xcodebuild` or `devicectl` means and what to do about it; `None` when it is not one of these.
pub fn explain(log: &str, signing: &Signing) -> Option<DriverFailure> {
    let log = log.to_lowercase().replace('\u{2019}', "'");
    let says = |any: &[&str]| any.iter().any(|text| log.contains(text));
    let Signing { team, bundle_prefix, update_profiles } = signing;
    let device = |message: &str, hint: &str| Some(DriverFailure::engine(message).with_hint(hint));
    let config = |message: String, hint: &str| Some(DriverFailure::invalid_config(message).with_hint(hint));

    if says(&["errsecinternalcomponent", "user interaction is not allowed"]) {
        return device("the keychain is locked, so the runner cannot be signed", "unlock it: security unlock-keychain ~/Library/Keychains/login.keychain-db");
    }
    if says(&["cannot be registered to your development team", "failed registering bundle identifier", "is not available. please enter a different string"]) {
        return config(format!("another Apple team owns the bundle id {bundle_prefix}.runner"), "set bundlePrefix to one that your team owns");
    }
    if says(&["requires a development team"]) {
        return config("the runner has no team to sign it".into(), "set signingTeam");
    }
    if says(&["no signing certificate", "no signing identity", "no certificate for team"]) {
        return config(
            format!("this Mac has no development certificate of the team {team}"),
            "create one in Xcode: Settings, Accounts, Manage Certificates, Apple Development",
        );
    }
    if says(&["doesn't include the currently selected device", "doesn't include the device", "not registered in your account", "device is not registered"]) {
        return config(
            format!("no profile of the team {team} includes this device"),
            "register it at developer.apple.com, or set allowProvisioningUpdates to let Xcode do so",
        );
    }
    if says(&["profile has expired", "provisioning profile is expired", "has expired"]) && says(&["profile"]) {
        return config(format!("the team {team}'s profile has expired"), "renew it in Xcode, or set allowProvisioningUpdates to let Xcode do so");
    }
    if says(&["no profiles for", "requires a provisioning profile", "no provisioning profile"]) {
        let hint = if *update_profiles {
            "check that the account in Xcode's settings belongs to the team and may create profiles"
        } else {
            "set allowProvisioningUpdates to let Xcode create one in the Apple account, or set bundlePrefix to an app id that a profile covers"
        };
        return config(format!("this Mac has no profile of the team {team} for {bundle_prefix}.runner.xctrunner"), hint);
    }
    if says(&["no account for team", "no accounts:", "unable to log in with account"]) {
        return config(format!("Xcode has no account of the team {team}"), "sign in under Xcode's Settings, Accounts");
    }
    if says(&["not been explicitly trusted", "certificate is not trusted", "untrusted developer"]) {
        return device(
            "the device does not trust the developer who signed the runner",
            "on the device: Settings, General, VPN & Device Management, then trust the developer",
        );
    }
    if says(&["developer mode disabled", "developer mode is disabled", "developer mode is not enabled", "enable developer mode"]) {
        return device("Developer Mode is off on the device", "on the device: Settings, Privacy & Security, Developer Mode, then restart it");
    }
    if says(&["enabling automation mode", "ui automation is not enabled"]) {
        return device("the device did not allow UI automation", "on the device: Settings, Developer, Enable UI Automation, and keep it unlocked");
    }
    if says(&["developer disk image", "ddiservices", "failed to prepare device for development"]) {
        return device("the device has no developer disk image for its iOS version", "open Xcode's Devices window with the device connected, or update Xcode");
    }
    if says(&[
        "device is locked",
        "because the device was not, or could not be, unlocked",
        "unlock iphone",
        "unlock ipad",
        "kamdmobileimagemounterdevicelocked",
    ]) {
        return Some(DriverFailure::new(DriverErrorCode::EngineFailure, "the device is locked").with_hint("unlock it, and turn Auto-Lock off").retryable());
    }
    if says(&["unable to find a destination", "timed out waiting for all destinations", "device is not connected"]) {
        return Some(DriverFailure::engine("the device cannot be reached").with_hint("connect it with a cable, unlock it, and trust this Mac").retryable());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn signing() -> Signing {
        Signing::new("ABCDE12345", None, false).unwrap()
    }

    fn profile(app: &str, expires: &str) -> Vec<u8> {
        let plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Name</key><string>iOS Team Profile</string>
            <key>TeamName</key><string>Example</string><key>TeamIdentifier</key><array><string>ABCDE12345</string></array>
            <key>ExpirationDate</key><date>{expires}</date><key>ProvisionedDevices</key><array><string>00008150-00AB12CD</string></array>
            <key>Entitlements</key><dict><key>application-identifier</key><string>ABCDE12345.{app}</string></dict></dict></plist>"#
        );
        [b"0\x82\x30signed\0".as_slice(), plist.as_bytes(), b"\0\xffsignature"].concat()
    }

    #[test]
    fn a_profile_is_read_from_inside_its_signature() {
        let wildcard = Profile::parse(&profile("*", "2099-01-01T00:00:00Z")).unwrap();
        assert_eq!((wildcard.team.as_str(), wildcard.name.as_str()), ("ABCDE12345", "iOS Team Profile"));
        assert!(wildcard.covers_app("dev.e2e.abcde12345.runner.xctrunner") && !wildcard.has_expired());
        assert!(wildcard.covers_device("00008150-00AB12CD") && !wildcard.covers_device("00008150-00FFFFFF"));
        let old = Profile::parse(&profile("com.example.app", "2020-01-01T00:00:00Z")).unwrap();
        assert!(old.has_expired() && old.covers_app("com.example.app") && !old.covers_app("com.example.app.two"));
        assert_eq!(old.expires, SystemTime::UNIX_EPOCH + Duration::from_secs(1_577_836_800));
        assert_eq!(Profile::parse(b"not a profile"), None);
    }

    #[test]
    fn the_team_makes_the_bundle_prefix_and_neither_can_carry_a_build_setting() {
        assert_eq!(signing().bundle_prefix, "dev.e2e.abcde12345");
        assert_eq!(Signing::new("ABCDE12345", Some("com.example.e2e"), false).unwrap().bundle_prefix, "com.example.e2e");
        for (team, prefix) in [("abc", None), ("ABCDE12345", Some("e2e")), ("ABCDE12345", Some("com.example OTHER=1")), ("ABCDE12345", Some("com..x"))] {
            assert_eq!(Signing::new(team, prefix, false).unwrap_err().code, DriverErrorCode::InvalidConfig);
        }
    }

    #[test]
    fn a_missing_team_names_those_this_mac_can_sign_for() {
        let live = Profile::parse(&profile("*", "2099-01-01T00:00:00Z")).unwrap();
        let expired = Profile { team: "OLD0000000".into(), expires: SystemTime::UNIX_EPOCH, ..live.clone() };
        let hint = no_team(&[live.clone(), expired, live]).hint.unwrap();
        assert_eq!(hint, "set signingTeam; this Mac has profiles of ABCDE12345 (Example)");
    }

    #[test]
    fn what_xcode_refuses_is_explained() {
        let cases = [
            ("error: Signing for \"E2EMobileRunner\" requires a development team. Select a development team", "no team to sign"),
            (
                "error: No signing certificate \"iOS Development\" found: No \"iOS Development\" signing certificate matching team ID",
                "no development certificate",
            ),
            (
                "error: Failed Registering Bundle Identifier: The app identifier \"dev.e2e.runner\" cannot be registered to your development team because it is not available.",
                "another Apple team owns",
            ),
            (
                "error: No profiles for 'dev.e2e.runner.xctrunner' were found: Xcode couldn\u{2019}t find any iOS App Development provisioning profiles",
                "no profile",
            ),
            ("error: No Account for Team \"ABCDE12345\". Add a new account in Accounts settings", "no account of the team"),
            ("error: Provisioning profile \"iOS Team\" doesn't include the currently selected device \"Phone\"", "includes this device"),
            ("error: Provisioning profile \"iOS Team\" has expired.", "has expired"),
            ("The application could not be launched because the Developer App Certificate is not trusted.", "does not trust"),
            ("The operation failed because Developer Mode is disabled.", "Developer Mode is off"),
            ("The developer disk image could not be mounted on this device.", "developer disk image"),
            ("Runner encountered an error (Timed out while enabling automation mode.)", "UI automation"),
            ("Unlock iPhone to Continue", "device is locked"),
            ("xcodebuild: error: Unable to find a destination matching the provided destination specifier", "cannot be reached"),
            ("Runner.app: errSecInternalComponent", "keychain is locked"),
        ];
        for (log, means) in cases {
            let failure = explain(log, &signing()).unwrap_or_else(|| panic!("not explained: {log}"));
            assert!(failure.message.contains(means), "{log}: {}", failure.message);
            assert!(failure.hint.is_some(), "{log}");
        }
        assert_eq!(explain("error: cannot find 'foo' in scope", &signing()), None);
    }

    #[test]
    fn only_a_session_that_may_change_the_account_is_told_to_check_it() {
        let hint = |update| explain("No profiles for 'x' were found", &Signing { update_profiles: update, ..signing() }).unwrap().hint.unwrap();
        assert!(hint(false).starts_with("set allowProvisioningUpdates"));
        assert!(hint(true).starts_with("check that the account"));
    }
}
