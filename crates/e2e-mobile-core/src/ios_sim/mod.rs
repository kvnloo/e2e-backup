//! iOS simulators, driven in process through CoreSimulator.

use crate::call::Call;
use crate::driver::{MobileBackend, OpenedSession};
use crate::types::{DeviceInfo, DeviceSessionConfig, DoctorCheck, DriverFailure, Outcome};

#[derive(Default)]
pub struct IosSim {}

fn missing<T>() -> Outcome<T> {
    Err(DriverFailure::unsupported("the iOS simulator driver is not built yet"))
}

impl MobileBackend for IosSim {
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
