//! What this Mac, and the phone when one is named, lack for a session.

use super::build::{self, SIMULATOR_PREFIX};
use super::devicectl::{self, Phone};
use super::signing::{Profile, local_profiles};
use super::simctl;
use super::tool;
use crate::call::Call;
use crate::types::*;
use std::path::Path;
use std::time::SystemTime;

const RENEW_DAYS: u64 = 14;

fn check_of(name: &str, status: DoctorStatus, detail: impl Into<String>, hint: Option<&str>) -> DoctorCheck {
    DoctorCheck { name: name.into(), status, detail: detail.into(), hint: hint.map(Into::into) }
}

fn problem(name: &str, failure: DriverFailure) -> DoctorCheck {
    DoctorCheck { name: name.into(), status: DoctorStatus::Fail, detail: failure.message, hint: failure.hint }
}

pub fn check(cache: &Path, device_id: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
    let mut checks = Vec::new();
    match tool::xcode_version() {
        Ok((version, build)) => checks.push(check_of("Xcode", DoctorStatus::Pass, format!("Xcode {version} ({build})"), None)),
        // Nothing below can be asked without it.
        Err(failure) => return Ok(vec![problem("Xcode", failure)]),
    }
    checks.push(match build::cached(cache, None, None) {
        Ok(Some(_)) => check_of("XCTest runner", DoctorStatus::Pass, "built for simulators", None),
        Ok(None) => check_of("XCTest runner", DoctorStatus::Pass, format!("the first session builds it, as {SIMULATOR_PREFIX} on simulators"), None),
        Err(failure) => problem("XCTest runner", failure),
    });
    let named_phone = match device_id {
        Some(id) if simctl::is_simulator(id) => return Ok(checks),
        named => named,
    };
    match devicectl::list(call) {
        Ok(phones) => {
            checks.push(check_of(
                "devicectl",
                DoctorStatus::Pass,
                format!("{} of {} known devices can be reached", phones.iter().filter(|phone| phone.reachable()).count(), phones.len()),
                None,
            ));
            checks.push(signing(&local_profiles(), named_phone));
            match named_phone {
                Some(udid) => match phones.iter().find(|phone| phone.udid.eq_ignore_ascii_case(udid)) {
                    Some(phone) => checks.extend(state_of(phone, call)?),
                    None => checks.push(check_of(
                        "device",
                        DoctorStatus::Fail,
                        format!("this Mac knows no iPhone or iPad {udid}"),
                        Some("connect it with a cable and trust this Mac"),
                    )),
                },
                None => checks.extend(phones.iter().filter(|phone| phone.reachable()).filter_map(Phone::obstacle).map(|failure| warning("device", failure))),
            }
        }
        Err(failure) => {
            call.check()?;
            checks.push(if named_phone.is_some() { problem("devicectl", failure) } else { warning("devicectl", failure) });
        }
    }
    Ok(checks)
}

/// A phone that nobody asked about does not fail the machine.
fn warning(name: &str, failure: DriverFailure) -> DoctorCheck {
    DoctorCheck { status: DoctorStatus::Warn, ..problem(name, failure) }
}

fn state_of(phone: &Phone, call: &Call) -> Outcome<Vec<DoctorCheck>> {
    let name = format!("{} ({}, iOS {})", phone.name, phone.model, phone.os_version.as_deref().unwrap_or("unknown"));
    if let Some(obstacle) = phone.obstacle() {
        return Ok(vec![problem("device", obstacle)]);
    }
    let mut checks = vec![check_of("device", DoctorStatus::Pass, format!("{name} is paired and in Developer Mode"), None)];
    if phone.developer_services == Some(false) {
        checks.push(check_of(
            "developer disk image",
            DoctorStatus::Warn,
            "its services do not run yet; the first session starts them",
            Some("if that fails, open Xcode's Devices window with the device connected, or update Xcode"),
        ));
    }
    match devicectl::is_locked(&phone.udid, call) {
        Ok(true) => checks.push(check_of("lock", DoctorStatus::Fail, "the device is locked", Some("unlock it, and turn Auto-Lock off"))),
        Ok(false) => checks.push(check_of("lock", DoctorStatus::Pass, "the device is unlocked", None)),
        Err(failure) => {
            call.check()?;
            checks.push(warning("lock", failure));
        }
    }
    Ok(checks)
}

/// Whether some profile can sign the runner, and for how long.
fn signing(profiles: &[Profile], udid: Option<&str>) -> DoctorCheck {
    const NAME: &str = "signing";
    const RENEW: &str = "renew it in Xcode, or set allowProvisioningUpdates to let Xcode do so";
    let usable = |profile: &&Profile| profile.covers_app(&format!("dev.e2e.{}.runner.xctrunner", profile.team.to_lowercase()));
    let covers = |profile: &&Profile| udid.is_none_or(|udid| profile.covers_device(udid));
    // Only a session on a phone needs one, and it may name a bundlePrefix that another profile covers.
    let missing = if udid.is_some() { DoctorStatus::Fail } else { DoctorStatus::Warn };
    let Some(best) = profiles.iter().filter(usable).filter(covers).max_by_key(|profile| profile.expires) else {
        let which = if udid.is_some() { "for the XCTest runner that includes this device" } else { "for the XCTest runner on an iPhone" };
        return check_of(
            NAME,
            missing,
            format!("this Mac has no profile {which}"),
            Some(
                "sign in to an Apple account in Xcode's settings, and set allowProvisioningUpdates to let Xcode create one, or set bundlePrefix to an app id that a profile covers",
            ),
        );
    };
    let days = best.expires.duration_since(SystemTime::now()).map_or(0, |left| left.as_secs() / 86_400);
    let profile = format!("\"{}\" of the team {} ({})", best.name, best.team, best.team_name);
    if best.has_expired() {
        return check_of(NAME, missing, format!("{profile} has expired"), Some(RENEW));
    }
    let (status, hint) = if days < RENEW_DAYS { (DoctorStatus::Warn, Some(RENEW)) } else { (DoctorStatus::Pass, None) };
    check_of(NAME, status, format!("{profile} is good for {days} more days"), hint)
}
