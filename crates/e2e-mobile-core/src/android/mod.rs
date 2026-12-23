//! Android emulators and phones, driven through the ADB server and a small server on the device.

use crate::call::Call;
use crate::driver::{MobileBackend, OpenedSession};
use crate::types::{DeviceInfo, DeviceSessionConfig, DoctorCheck, DriverFailure, Outcome};

#[derive(Default)]
pub struct Android {}

fn missing<T>() -> Outcome<T> {
    Err(DriverFailure::unsupported("the Android driver is not built yet"))
}

impl MobileBackend for Android {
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
