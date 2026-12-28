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

    /// Looks until there is an answer, for `limit` at most and with `gap` between two looks. `None` when none came. It always
    /// looks once, and a call that ends first is a failure.
    pub fn until<T>(&self, limit: Duration, gap: Duration, mut look: impl FnMut() -> Outcome<Option<T>>) -> Outcome<Option<T>> {
        let started = Instant::now();
        loop {
            if let Some(answer) = look()? {
                return Ok(Some(answer));
            }
            if started.elapsed() >= limit {
                return Ok(None);
            }
            self.wait(gap.min(limit.saturating_sub(started.elapsed())))?;
        }
    }

    /// A call of its own to clean up after this one, which may be cancelled or have no time left.
    pub fn cleanup(&self, limit: Duration) -> Self {
        Self::new(self.label, limit, CancelToken::default())
    }

    /// The same call with `limit` at most of the time it has left.
    pub fn capped(&self, limit: Duration) -> Self {
        Self::new(self.label, self.remaining().min(limit), self.token.clone())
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

    #[test]
    fn a_look_is_taken_once_with_no_time_and_again_until_it_answers() {
        let call = Call::new("home", Duration::from_secs(60), CancelToken::default());
        let mut looks = 0;
        let mut look = |answers_at: usize| {
            looks += 1;
            Ok((looks >= answers_at).then_some(looks))
        };
        assert_eq!(call.until(Duration::ZERO, Duration::from_secs(60), || look(2)), Ok(None));
        assert_eq!(call.until(Duration::from_secs(60), Duration::ZERO, || look(4)), Ok(Some(4)));
        let failed = call.until(Duration::from_secs(60), Duration::ZERO, || Err::<Option<()>, _>(DriverFailure::engine("lost")));
        assert_eq!(failed.unwrap_err().message, "lost");
    }

    #[test]
    fn a_gap_longer_than_the_limit_ends_with_it_and_a_last_look() {
        let call = Call::new("home", Duration::from_secs(60), CancelToken::default());
        let (started, mut looks) = (Instant::now(), 0);
        let mut look = || {
            looks += 1;
            Ok((looks == 2).then_some(()))
        };
        assert_eq!(call.until(Duration::from_millis(20), Duration::from_secs(60), &mut look), Ok(Some(())));
        assert!(started.elapsed() < Duration::from_secs(30));
    }

    #[test]
    fn cleaning_up_outlives_a_cancel_and_a_shorter_call_does_not() {
        let call = Call::new("home", Duration::from_secs(60), CancelToken::default());
        let (cleanup, capped) = (call.cleanup(Duration::from_secs(5)), call.capped(Duration::from_secs(5)));
        assert!(capped.remaining() <= Duration::from_secs(5) && call.capped(Duration::from_secs(600)).remaining() <= Duration::from_secs(60));
        call.token().cancel();
        assert!(cleanup.check().is_ok());
        assert_eq!(capped.check().unwrap_err().code, DriverErrorCode::Cancelled);
    }
}
