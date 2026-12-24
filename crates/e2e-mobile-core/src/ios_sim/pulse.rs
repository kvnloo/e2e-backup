//! Whether `backboardd`, the process of the simulator that passes on touches and draws the screen, goes on.
//!
//! On a busy Mac it can be held up while the app is not. The touches of that time then reach the app all at once, and a
//! screen that nothing is drawn on looks as if it were at rest.

use super::device::{Device, TICK};
use super::hid::{SendRight, mach_msg, mach_task_self_, send_mach};
use crate::call::Call;
use crate::types::*;
use std::cell::RefCell;
use std::time::Duration;

/// Served by `backboardd`, with a Mach interface that refuses a request it does not know right away.
const SERVICE: &str = "com.apple.iohideventsystem";

const RECEIVE: u32 = 1;

unsafe extern "C" {
    fn mach_port_allocate(task: u32, right: u32, name: *mut u32) -> i32;
    fn mach_port_mod_refs(task: u32, name: u32, right: u32, change: i32) -> i32;
}

/// A port of this process that takes one answer.
struct Inbox(u32);

impl Inbox {
    fn new() -> Outcome<Self> {
        let mut name = 0;
        match unsafe { mach_port_allocate(mach_task_self_, RECEIVE, &mut name) } {
            0 => Ok(Self(name)),
            code => Err(DriverFailure::engine(format!("no Mach port to be answered on: {code:#x}"))),
        }
    }
}

impl Drop for Inbox {
    fn drop(&mut self) {
        unsafe { mach_port_mod_refs(mach_task_self_, self.0, RECEIVE, -1) };
    }
}

pub struct Pulse {
    device: Device,
    /// `None` when the service cannot be asked, and then it counts as going on.
    service: RefCell<Option<SendRight>>,
}

impl Pulse {
    pub fn connect(device: &Device, call: &Call) -> Outcome<Self> {
        let pulse = Self { device: device.clone(), service: RefCell::new(device.lookup(SERVICE).ok()) };
        // Another version of iOS may leave the request unanswered for good.
        if pulse.wait(&call.capped(Duration::from_secs(1))).is_err() {
            call.check()?;
            pulse.service.replace(None);
        }
        Ok(pulse)
    }

    /// Waits until the process answers, which takes far less than a millisecond unless it is held up.
    pub fn wait(&self, call: &Call) -> Outcome<()> {
        let asked = match &*self.service.borrow() {
            Some(service) => ask(service.name(), call)?,
            None => return Ok(()),
        };
        if !asked {
            // It started again, under another port.
            self.service.replace(self.device.lookup(SERVICE).ok());
        }
        Ok(())
    }
}

/// Sends a request that no service knows, and waits for any answer. False when it could not be sent.
fn ask(port: u32, call: &Call) -> Outcome<bool> {
    const COPY_SEND: u32 = 19;
    const MAKE_SEND_ONCE: u32 = 21;
    const UNKNOWN: u32 = 1;
    const RECEIVE_MESSAGE: i32 = 2;
    const RECEIVE_TIMEOUT: i32 = 0x100;
    const TIMED_OUT: i32 = 0x1000_4003;
    call.check()?;
    let inbox = Inbox::new()?;
    let size = size_of::<[u32; 8]>() as u32;
    let mut request = [COPY_SEND | MAKE_SEND_ONCE << 8, size, port, inbox.0, 0, UNKNOWN, 0, 1];
    if send_mach(&mut request, size).is_err() {
        return Ok(false);
    }
    loop {
        let mut answer = [0u32; 128];
        let limit = TICK.min(call.remaining()).as_millis() as u32;
        let size = size_of_val(&answer) as u32;
        // A service that drops the request, or ends, has the system answer for it.
        if unsafe { mach_msg(answer.as_mut_ptr().cast(), RECEIVE_MESSAGE | RECEIVE_TIMEOUT, 0, size, inbox.0, limit, 0) } != TIMED_OUT {
            return Ok(true);
        }
        call.check()?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::CancelToken;

    #[test]
    fn a_service_that_is_held_up_is_waited_for_and_one_that_is_gone_is_not() {
        unsafe extern "C" {
            fn mach_port_insert_right(task: u32, name: u32, port: u32, kind: u32) -> i32;
        }
        const MAKE_SEND: u32 = 20;
        let call = |limit: u64| Call::new("tap", Duration::from_millis(limit), CancelToken::default());
        let service = Inbox::new().expect("a port");
        assert_eq!(unsafe { mach_port_insert_right(mach_task_self_, service.0, service.0, MAKE_SEND) }, 0);
        let port = SendRight::new(service.0);
        assert_eq!(ask(port.name(), &call(60)).expect_err("nobody reads the request").code, DriverErrorCode::Timeout);
        let name = port.name();
        let waiting = std::thread::spawn(move || ask(name, &call(60_000)));
        drop(service);
        assert!(waiting.join().expect("it returned").is_ok());
        assert_eq!(ask(port.name(), &call(60_000)), Ok(false));
    }
}
