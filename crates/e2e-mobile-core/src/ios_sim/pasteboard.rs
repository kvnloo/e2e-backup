//! The simulator's clipboard, through a pasteboard of its own on this Mac, so the user's clipboard is never touched.

use super::device::Device;
use super::objc::*;
use super::worker::change;
use crate::call::Call;
use crate::types::*;
use objc2::msg_send;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyObject, Bool};
use objc2_foundation::NSString;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

const APP_KIT: &str = "/System/Library/Frameworks/AppKit.framework/AppKit";
const PLUS: &str = "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Frameworks/SimPasteboardPlus.framework/SimPasteboardPlus";
const TEXT: &str = "public.utf8-plain-text";

pub struct Pasteboard {
    local: Id,
    link: Id,
}

impl Pasteboard {
    pub fn connect(device: &Device) -> Outcome<Self> {
        load(APP_KIT)?;
        load(PLUS)?;
        let listener = class(c"SimPasteboardPlus.SimPasteboardInterfaceListener")?;
        let service: Option<Retained<NSString>> = guard("the clipboard service", || Ok(unsafe { msg_send![listener, machServiceName] }))?;
        let port = device.lookup(&service.map(|name| name.to_string()).unwrap_or_default())?.into_name();
        guard("connecting to the clipboard", || unsafe {
            let local: Id = msg_send![class(c"NSPasteboard")?, pasteboardWithUniqueName];
            let link: Allocated<AnyObject> = msg_send![class(c"SimPasteboardPlus.SimPasteboardInterface")?, alloc];
            let link: Option<Id> = msg_send![link, initWithConnectingToPort: port, managingPasteboard: &*local, delegate: NIL, delegateQueue: queue()];
            Ok(Self { local, link: link.ok_or_else(|| DriverFailure::engine("the simulator's clipboard refused the connection"))? })
        })
    }

    fn changes(&self) -> isize {
        guarded(|| unsafe { msg_send![&*self.local, changeCount] })
    }

    fn put(&self, text: &str) -> Outcome<()> {
        guard("writing the clipboard", || unsafe {
            let _: isize = msg_send![&*self.local, clearContents];
            let done: Bool = msg_send![&*self.local, setString: &*ns(text), forType: &*ns(TEXT)];
            if !done.as_bool() {
                return Err(DriverFailure::engine("this Mac refused the text for the clipboard"));
            }
            let _: () = msg_send![&*self.link, push];
            Ok(())
        })
    }

    /// Writes the text, and returns once the simulator has it.
    pub fn write(&self, text: &str, touched: &AtomicBool, call: &Call) -> Outcome<()> {
        // Without an answer from the simulator, what is read is what was put there just now.
        push_until_taken(touched, call, || self.put(text), || Ok(self.pull(call)? && self.text()?.unwrap_or_default() == text))
    }

    /// `None` when the clipboard holds no text.
    pub fn read(&self, call: &Call) -> Outcome<Option<String>> {
        self.pull(call)?;
        self.text()
    }

    /// Asks the simulator for its clipboard, and answers whether it came.
    fn pull(&self, call: &Call) -> Outcome<bool> {
        let before = self.changes();
        guard("reading the clipboard", || {
            let _: () = unsafe { msg_send![&*self.link, pull] };
            Ok(())
        })?;
        // An empty clipboard may bring no change to wait for.
        let limit = Instant::now() + Duration::from_secs(1);
        while self.changes() == before {
            if Instant::now() > limit {
                return Ok(false);
            }
            call.wait(Duration::from_millis(2))?;
        }
        Ok(true)
    }

    fn text(&self) -> Outcome<Option<String>> {
        guard("reading the clipboard", || {
            let text: Option<Retained<NSString>> = unsafe { msg_send![&*self.local, stringForType: &*ns(TEXT)] };
            Ok(text.map(|text| text.to_string()))
        })
    }
}

/// The simulator can have the text before a call learns that it has.
fn push_until_taken(touched: &AtomicBool, call: &Call, push: impl Fn() -> Outcome<()>, taken: impl Fn() -> Outcome<bool>) -> Outcome<()> {
    for _ in 0..3 {
        change(touched, call, &push)?;
        if taken()? {
            return Ok(());
        }
    }
    Err(DriverFailure::engine("the simulator's clipboard did not take the text"))
}

impl Drop for Pasteboard {
    fn drop(&mut self) {
        let _ = guard("letting go of the clipboard", || {
            let _: () = unsafe { msg_send![&*self.local, releaseGlobally] };
            Ok(())
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::CancelToken;
    use std::cell::Cell;
    use std::sync::atomic::Ordering::SeqCst;

    #[test]
    fn a_text_that_was_pushed_counts_although_reading_it_back_was_cancelled() {
        let (touched, token, pushed) = (AtomicBool::new(false), CancelToken::default(), Cell::new(0));
        let call = Call::new("writeClipboard", Duration::from_secs(60), token.clone());
        let push = || {
            pushed.set(pushed.get() + 1);
            Ok(())
        };
        let cancelled = push_until_taken(&touched, &call, push, || {
            token.cancel();
            Ok(false)
        });
        assert_eq!(cancelled.expect_err("the call was cancelled").code, DriverErrorCode::Cancelled);
        assert_eq!((touched.load(SeqCst), pushed.get()), (true, 1), "and it is not pushed again");
    }
}
