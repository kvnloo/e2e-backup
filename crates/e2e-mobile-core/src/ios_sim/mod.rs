//! iOS simulators, driven in process through CoreSimulator.
//!
//! Nothing is installed on the simulator and no other process runs: input goes to the port the simulator reads it from,
//! the screen is memory this process maps, and the accessibility tree comes from the bridge that Xcode itself uses.

use crate::call::Call;
use crate::driver::{Claim, MobileBackend, OpenedSession};
use crate::types::{DeviceInfo, DeviceSessionConfig, DoctorCheck, Outcome};

#[cfg(target_os = "macos")]
mod ax;
#[cfg(target_os = "macos")]
mod device;
#[cfg(target_os = "macos")]
mod field;
#[cfg(target_os = "macos")]
mod hid;
#[cfg(target_os = "macos")]
mod objc;
#[cfg(target_os = "macos")]
mod pasteboard;
#[cfg(target_os = "macos")]
mod probe;
#[cfg(target_os = "macos")]
mod pulse;
#[cfg(target_os = "macos")]
mod screen;
#[cfg(target_os = "macos")]
mod session;
#[cfg(target_os = "macos")]
mod tree;
#[cfg(target_os = "macos")]
mod video;
#[cfg(target_os = "macos")]
mod worker;

#[derive(Default)]
pub struct IosSim {}

#[cfg(target_os = "macos")]
impl MobileBackend for IosSim {
    fn list_devices(&self, call: &Call) -> Outcome<Vec<DeviceInfo>> {
        worker::apart(call, |_| Ok(device::Simulators::connect()?.devices()?.iter().map(device::Device::info).collect()))
    }

    fn boot(&self, device_id: &str, call: &Call) -> Outcome<DeviceInfo> {
        let udid = device_id.to_owned();
        worker::apart(call, move |call| session::boot(&udid, call))
    }

    fn open(&self, config: &DeviceSessionConfig, claim: &Claim, call: &Call) -> Outcome<OpenedSession> {
        session::open(&config.device_id, claim.clone(), call)
    }

    fn doctor(&self, device_id: Option<&str>, call: &Call) -> Outcome<Vec<DoctorCheck>> {
        let udid = device_id.map(str::to_owned);
        worker::apart(call, move |call| probe::run(udid.as_deref(), call))
    }
}

#[cfg(not(target_os = "macos"))]
fn elsewhere<T>() -> Outcome<T> {
    Err(crate::types::DriverFailure::unsupported("iOS simulators run on a Mac only"))
}

#[cfg(not(target_os = "macos"))]
impl MobileBackend for IosSim {
    fn list_devices(&self, _call: &Call) -> Outcome<Vec<DeviceInfo>> {
        elsewhere()
    }

    fn boot(&self, _device_id: &str, _call: &Call) -> Outcome<DeviceInfo> {
        elsewhere()
    }

    fn open(&self, _config: &DeviceSessionConfig, _claim: &Claim, _call: &Call) -> Outcome<OpenedSession> {
        elsewhere()
    }

    fn doctor(&self, _device_id: Option<&str>, _call: &Call) -> Outcome<Vec<DoctorCheck>> {
        elsewhere()
    }
}
