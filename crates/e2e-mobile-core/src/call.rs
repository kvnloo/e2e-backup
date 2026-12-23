//! The budget and cancellation of one call from the engine.

use crate::types::{DriverErrorCode, DriverFailure, Outcome};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::{Duration, Instant};

/// Cancels a call from another thread, and wakes it if it waits.
#[derive(Clone, Debug, Default)]
pub struct CancelToken(Arc<(Mutex<bool>, Condvar)>);

impl CancelToken {
    pub fn cancel(&self) {
        *self.0.0.lock().unwrap_or_else(PoisonError::into_inner) = true;
        self.0.1.notify_all();
    }

    pub fn is_cancelled(&self) -> bool {
        *self.0.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Whether both are the same call's.
    pub(crate) fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }

    /// Waits `duration`, or less when the call is cancelled.
    fn wait(&self, duration: Duration) {
        let cancelled = self.0.0.lock().unwrap_or_else(PoisonError::into_inner);
        drop(self.0.1.wait_timeout_while(cancelled, duration, |cancelled| !*cancelled));
    }
}

/// One call: what it is, when it must end, and whether the engine still wants it.
///
/// A backend runs on a blocking thread and keeps to it: it calls `check` before every input it sends and between the steps
/// of a long read, pauses with `wait` and never `thread::sleep`, and gives no socket or request more than `remaining`.
#[derive(Clone, Debug)]
pub struct Call {
    label: &'static str,
    deadline: Instant,
    token: CancelToken,
}

impl Call {
    pub fn new(label: &'static str, timeout: Duration, token: CancelToken) -> Self {
        Self { label, deadline: Instant::now() + timeout, token }
    }

    /// What a failure calls it, such as `tap`.
    pub fn label(&self) -> &'static str {
        self.label
    }

    pub fn deadline(&self) -> Instant {
        self.deadline
    }

    pub fn remaining(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }

    pub fn token(&self) -> &CancelToken {
        &self.token
    }

    /// Fails once the call was cancelled or ran out of time. Mark the failure `delivered` when input already went out.
    pub fn check(&self) -> Outcome<()> {
        if self.token.is_cancelled() {
            return Err(DriverFailure::new(DriverErrorCode::Cancelled, format!("{} was cancelled", self.label)));
        }
        if self.remaining().is_zero() {
            return Err(DriverFailure::new(DriverErrorCode::Timeout, format!("{} ran out of time", self.label)));
        }
        Ok(())
    }

    /// Pauses, then checks. A cancel or the deadline ends the pause early.
    pub fn wait(&self, duration: Duration) -> Outcome<()> {
        self.token.wait(duration.min(self.remaining()));
        self.check()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cancel_ends_a_wait_long_before_its_time() {
        let token = CancelToken::default();
        let call = Call::new("tap", Duration::from_secs(60), token.clone());
        let waiting = std::thread::spawn(move || {
            let started = Instant::now();
            (call.wait(Duration::from_secs(60)), started.elapsed())
        });
        token.cancel();
        let (outcome, took) = waiting.join().expect("the wait returned");
        assert_eq!(outcome.expect_err("it was cancelled").code, DriverErrorCode::Cancelled);
        assert!(took < Duration::from_secs(30));
    }

    #[test]
    fn a_wait_past_the_deadline_is_a_timeout_that_delivered_nothing() {
        let failure = Call::new("snapshot", Duration::ZERO, CancelToken::default()).wait(Duration::from_secs(60)).expect_err("no time left");
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Timeout, false));
        assert_eq!(failure.message, "snapshot ran out of time");
    }
}
