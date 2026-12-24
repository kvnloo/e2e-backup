//! iPhones and iPads, and simulators on request, driven through a persistent XCTest runner.
//!
//! The runner, `ios-runner/`, is a small server inside an XCTest bundle. It carries out one request at a time and decides
//! nothing. On a Mac this module builds, signs, starts, and finds it: a simulator's is on loopback, and a phone's is
//! behind `usbmuxd` or in CoreDevice's tunnel. A runner that already runs elsewhere needs only an address and a token, from
//! any system.

mod client;
mod protocol;
mod session;
mod tree;

#[cfg(target_os = "macos")]
mod build;
#[cfg(target_os = "macos")]
mod devicectl;
#[cfg(target_os = "macos")]
mod doctor;
#[cfg(target_os = "macos")]
mod launch;
#[cfg(target_os = "macos")]
mod signing;
#[cfg(target_os = "macos")]
mod simctl;
#[cfg(target_os = "macos")]
mod tool;
#[cfg(target_os = "macos")]
mod usbmuxd;

use crate::call::Call;
use crate::driver::{Claim, MobileBackend, OpenedSession};
use crate::types::*;
use client::{Greeting, Link, Route};
use session::Session;

#[derive(Default)]
pub struct IosXctest {
    #[cfg(target_os = "macos")]
    launcher: launch::Launcher,
}

#[cfg(not(target_os = "macos"))]
fn needs_mac<T>() -> Outcome<T> {
    Err(DriverFailure::unsupported("Xcode runs on a Mac alone, so this machine reaches no iPhone of its own")
        .with_hint("set runner to the address of an XCTest runner that already runs"))
}

/// Connects to a runner that another machine started.
fn open_remote(config: &DeviceSessionConfig, endpoint: &RunnerEndpoint, call: &Call) -> Outcome<OpenedSession> {
    let RunnerEndpoint { host, port, token, http } = endpoint;
    if host.is_empty() || host.contains(['/', '@', ' ', '\r', '\n']) || *port == 0 {
        return Err(DriverFailure::invalid_config("runner needs a host name or an IP address with no scheme, and a port"));
    }
    if token.is_empty() || !token.chars().all(|char| char.is_ascii_graphic()) {
        return Err(DriverFailure::invalid_config("runner.token must be the secret the runner was started with"));
    }
    if config.signing_team.is_some() || config.bundle_prefix.is_some() || config.allow_provisioning_updates.is_some() {
        return Err(DriverFailure::invalid_config(
            "a runner that already runs is already signed: leave out signingTeam, bundlePrefix, and allowProvisioningUpdates",
        ));
    }
    let (host, port) = (host.trim_start_matches('[').trim_end_matches(']').to_owned(), *port);
    let route = if *http == Some(true) { Route::Http { host, port } } else { Route::Tcp { host, port } };
    let mut session = Session::new(Link { route, token: token.clone() }, None);
    let greeting = session.greet(call)?;
    let device = DeviceInfo {
        id: config.device_id.clone(),
        name: greeting.name.clone(),
        platform: Platform::Ios,
        kind: if greeting.simulator { DeviceKind::Simulator } else { DeviceKind::Device },
        backend: DeviceBackend::IosXctest,
        os_version: Some(greeting.os_version.clone()),
        booted: true,
    };
    Ok(opened(device, &greeting, session))
}

fn opened(device: DeviceInfo, greeting: &Greeting, session: Session) -> OpenedSession {
    OpenedSession { device, unit: CoordinateUnit::Pt, scale: greeting.scale, session: Box::new(session) }
}

#[cfg(target_os = "macos")]
impl MobileBackend for IosXctest {
    /// Phones alone: `ios_sim` lists the simulators, which this backend drives when a session names it.
    fn list_devices(&self, call: &Call) -> Outcome<Vec<DeviceInfo>> {
        Ok(devicectl::list(call)?.iter().map(devicectl::Phone::info).collect())
    }

    fn boot(&self, device_id: &str, call: &Call) -> Outcome<DeviceInfo> {
        if simctl::is_simulator(device_id) {
            return simctl::boot(device_id, call);
        }
        let phone = devicectl::find(device_id, call)?;
        phone.obstacle().map_or(Ok(phone.info()), Err)
    }

    fn open(&self, config: &DeviceSessionConfig, _claim: &Claim, call: &Call) -> Outcome<OpenedSession> {
        if let Some(endpoint) = &config.runner {
            return open_remote(config, endpoint, call);
        }
        let place = launch::Place::new(config, &signing::ThisMac(call))?;
        let running = self.launcher.open(&place, call)?;
        let host: std::sync::Arc<dyn session::Host> = if place.is_phone() {
            std::sync::Arc::new(devicectl::Devicectl { udid: place.udid.clone() })
        } else {
            std::sync::Arc::new(simctl::Simctl { udid: place.udid.clone() })
        };
        let launcher = self.launcher.clone();
        let start = Box::new(move |call: &Call| Ok(launcher.open(&place, call)?.link));
        let session = Session::new(running.link, Some((host, start)));
        Ok(opened(running.device, &running.greeting, session))
    }

    fn doctor(&self, device_id: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
        doctor::check(self.launcher.cache(), device_id, call)
    }
}

#[cfg(not(target_os = "macos"))]
impl MobileBackend for IosXctest {
    fn list_devices(&self, _call: &Call) -> Outcome<Vec<DeviceInfo>> {
        needs_mac()
    }

    fn boot(&self, _device_id: &str, _call: &Call) -> Outcome<DeviceInfo> {
        needs_mac()
    }

    fn open(&self, config: &DeviceSessionConfig, _claim: &Claim, call: &Call) -> Outcome<OpenedSession> {
        match &config.runner {
            Some(endpoint) => open_remote(config, endpoint, call),
            None => needs_mac(),
        }
    }

    fn doctor(&self, _device_id: Option<&str>, _call: &Call) -> Outcome<Vec<DoctorCheck>> {
        Ok(vec![DoctorCheck {
            name: "XCTest".into(),
            status: DoctorStatus::Warn,
            detail: "this machine is no Mac, so it drives only iPhones whose runner already runs elsewhere".into(),
            hint: Some("set runner to the address of an XCTest runner".into()),
        }])
    }
}

#[cfg(test)]
mod tests;
