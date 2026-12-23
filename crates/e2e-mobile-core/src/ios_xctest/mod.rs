//! iPhones and iPads, and simulators on request, driven through a persistent XCTest runner.

use crate::call::Call;
use crate::driver::{MobileBackend, OpenedSession};
use crate::types::{DeviceInfo, DeviceSessionConfig, DoctorCheck, DriverFailure, Outcome};

#[derive(Default)]
pub struct IosXctest {}

fn missing<T>() -> Outcome<T> {
    Err(DriverFailure::unsupported("the XCTest driver is not built yet"))
}

impl MobileBackend for IosXctest {
    fn list_devices(&self, _call: &Call) -> Outcome<Vec<DeviceInfo>> {
        missing()
    }

    fn boot(&self, _device_id: &str, _call: &Call) -> Outcome<DeviceInfo> {
        missing()
    }

    fn open(&self, _config: &DeviceSessionConfig, _call: &Call) -> Outcome<OpenedSession> {
        missing()
    }

    fn doctor(&self, _device_id: Option<&str>, _call: &Call) -> Outcome<Vec<DoctorCheck>> {
        missing()
    }
}
