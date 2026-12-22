//! Live JPEG frames of one window, pushed to JavaScript as the window
//! changes: through ScreenCaptureKit on macOS (`screencast`), and on Windows
//! by a thread that has the window draw itself at the asked rate
//! (`win::screencast`). The capture never waits on JavaScript: it keeps only
//! the newest frame JavaScript has not taken, and asks for one call at a time,
//! so a busy event loop skips frames instead of queueing them.

use crate::failure::{Failure, codes};
use napi::Status;
use napi::bindgen_prelude::{Buffer, Either, Function};
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Instant;

#[cfg(target_os = "macos")]
use crate::screencast;
#[cfg(windows)]
use crate::win::screencast;

/// One encoded frame, before it reaches JavaScript.
pub struct Frame {
    pub jpeg: Vec<u8>,
    pub width: u32,
    pub height: u32,
    /// Image pixels per point of the window (per physical pixel on Windows).
    pub scale: f64,
    /// Milliseconds since the Unix epoch when the window showed the frame.
    pub timestamp: f64,
}

/// What a capture is asked for.
#[derive(Clone, Copy, Debug)]
pub struct Bounds {
    /// The most frames a second; `None` leaves the rate to the capture.
    pub max_fps: Option<f64>,
    /// The longest side in pixels an image may have; never scaled up to it.
    pub max_long_side: Option<u32>,
}

/// The fewest frames a second a stream is asked for: one an hour, so the time between two frames is always a duration.
const MIN_FPS: f64 = 1.0 / 3_600.0;

/// One live frame, as `onFrame` gets it.
#[napi(object)]
pub struct StreamFrame {
    /// The JPEG.
    pub data: Buffer,
    pub width: u32,
    pub height: u32,
    /// Image pixels per point of the window (per physical pixel on Windows).
    pub scale: f64,
    /// Milliseconds since the Unix epoch when the window showed the frame.
    pub timestamp: f64,
}

/// Why a stream stopped on its own, as `onFrame` gets it: no frame follows.
#[napi(object)]
pub struct StreamFailure {
    pub error: String,
}

/// The newest frame JavaScript has not taken.
struct Slot {
    pending: Mutex<Pending>,
    /// The stream stopped: no frame is kept or handed out from then on.
    closed: AtomicBool,
}

#[derive(Default)]
struct Pending {
    newest: Option<Frame>,
    /// Why the stream stopped on its own; handed to JavaScript once, in place of a frame.
    failure: Option<String>,
    /// A call to JavaScript is queued, and takes whatever frame is newest when it runs.
    scheduled: bool,
}

type Wake = ThreadsafeFunction<(), (), Option<Either<StreamFrame, StreamFailure>>, Status, false, true>;

/// Where a capture hands its frames.
pub struct Sink {
    slot: Arc<Slot>,
    wake: Wake,
}

impl Sink {
    /// Keeps `frame` as the newest, and queues a call to JavaScript unless one is queued already. Never blocks.
    pub fn push(&self, frame: Frame) {
        if self.closed() {
            return;
        }
        let mut pending = self.slot.pending.lock().unwrap_or_else(PoisonError::into_inner);
        pending.newest = Some(frame);
        // A non-blocking call only queues: the callback takes the lock on the JavaScript thread later.
        if !pending.scheduled {
            // A call that fails means the environment is going away; the next frame tries again, and finds it gone too.
            pending.scheduled = self.wake.call((), ThreadsafeFunctionCallMode::NonBlocking) == Status::Ok;
        }
    }

    /// Whether the stream stopped, so a capture can skip encoding a frame no one takes.
    pub fn closed(&self) -> bool {
        self.slot.closed.load(Ordering::Acquire)
    }

    /// Stops the stream on its own, as when the capture fails: JavaScript is told why once, and gets no frame after.
    /// A stream already stopped stays silent.
    pub fn fail(&self, error: String) {
        let mut pending = self.slot.pending.lock().unwrap_or_else(PoisonError::into_inner);
        // Under the lock `close` takes: a stop that ran first is never followed by a failure.
        if self.closed() {
            return;
        }
        self.slot.closed.store(true, Ordering::Release);
        pending.newest = None;
        pending.failure = Some(error);
        if !pending.scheduled {
            pending.scheduled = self.wake.call((), ThreadsafeFunctionCallMode::NonBlocking) == Status::Ok;
        }
    }

    fn close(&self) {
        let mut pending = self.slot.pending.lock().unwrap_or_else(PoisonError::into_inner);
        self.slot.closed.store(true, Ordering::Release);
        pending.newest = None;
        pending.failure = None;
    }
}

/// A running stream: its capture, the sink it pushes to, and the environment that started it.
struct Running {
    capture: screencast::Stream,
    sink: Arc<Sink>,
    env: u64,
}

impl Running {
    /// Stops the stream without waiting for it.
    fn abandon(self) {
        self.sink.close();
        self.capture.abandon();
    }
}

/// The streams that run, and the environments that may start one.
#[derive(Default)]
struct Registry {
    streams: HashMap<u32, Running>,
    /// Each environment that registered its cleanup hook and has not closed, by its address: the token its streams carry.
    envs: HashMap<usize, u64>,
}

static NEXT_ID: AtomicU32 = AtomicU32::new(1);

/// Tokens of environments, never reused: an environment that closed may leave its address to a new one.
static NEXT_ENV: AtomicU64 = AtomicU64::new(1);

static STREAMS: Mutex<Option<Registry>> = Mutex::new(None);

fn registry<T>(work: impl FnOnce(&mut Registry) -> T) -> T {
    let mut guard = STREAMS.lock().unwrap_or_else(PoisonError::into_inner);
    work(guard.get_or_insert_with(Registry::default))
}

/// The token of `env`, whose cleanup hook stops the streams it leaves running. The hook is registered once per
/// environment.
fn env_token(env: &napi::Env) -> napi::Result<u64> {
    let address = env.raw() as usize;
    let (token, fresh) = registry(|registry| match registry.envs.get(&address) {
        Some(token) => (*token, false),
        None => {
            let token = NEXT_ENV.fetch_add(1, Ordering::Relaxed);
            registry.envs.insert(address, token);
            (token, true)
        }
    });
    if fresh && let Err(error) = env.add_env_cleanup_hook((address, token), env_closed) {
        registry(|registry| registry.envs.remove(&address));
        return Err(error);
    }
    Ok(token)
}

/// Stops the streams an environment left running, without waiting: the environment is closing. A start that answers
/// after this finds its environment gone, and stops its stream at once.
fn env_closed((address, token): (usize, u64)) {
    let left = registry(|registry| {
        if registry.envs.get(&address) == Some(&token) {
            registry.envs.remove(&address);
        }
        let ids: Vec<u32> = registry.streams.iter().filter(|(_, running)| running.env == token).map(|(id, _)| *id).collect();
        ids.into_iter().filter_map(|id| registry.streams.remove(&id)).collect::<Vec<_>>()
    });
    for running in left {
        running.abandon();
    }
}

#[napi(object)]
pub struct FrameStreamOptions {
    /// The window to stream, as `listWindows` names it.
    pub window_id: String,
    pub max_fps: Option<f64>,
    pub max_long_side: Option<u32>,
    pub timeout_ms: f64,
}

/// Starts streaming a window's frames to `onFrame`, which gets the newest frame it has not had, or `null` when a frame
/// it was called for was already taken or the stream stopped. A stream that stops on its own, as when the window
/// server ends it, calls `onFrame` once with why, and no frame after; it still takes a `stopFrameStream`. Resolves
/// with the id `stopFrameStream` takes once the capture runs; a stream that fails to start, or starts after its
/// deadline, is stopped before the call answers. One still running when the environment closes is stopped then.
#[napi(ts_return_type = "Promise<Envelope<{ readonly stream_id: number }>>")]
pub fn start_frame_stream<'env>(
    env: &'env napi::Env,
    options: FrameStreamOptions,
    #[napi(ts_arg_type = "(frame: StreamFrame | StreamFailure | null) => void")] on_frame: Function<'env, Option<Either<StreamFrame, StreamFailure>>, ()>,
) -> napi::Result<napi::bindgen_prelude::PromiseRaw<'env, serde_json::Value>> {
    let slot = Arc::new(Slot { pending: Mutex::new(Pending::default()), closed: AtomicBool::new(false) });
    let taken = slot.clone();
    let wake: Wake = on_frame.build_threadsafe_function::<()>().callee_handled::<false>().weak::<true>().build_callback(move |_| {
        let mut pending = taken.pending.lock().unwrap_or_else(PoisonError::into_inner);
        // Cleared as the frame is taken: a frame pushed after it queues a call of its own.
        pending.scheduled = false;
        if let Some(error) = pending.failure.take() {
            return Ok(Some(Either::B(StreamFailure { error })));
        }
        let frame = if taken.closed.load(Ordering::Acquire) { None } else { pending.newest.take() };
        drop(pending);
        Ok(frame.map(|frame| {
            Either::A(StreamFrame { data: frame.jpeg.into(), width: frame.width, height: frame.height, scale: frame.scale, timestamp: frame.timestamp })
        }))
    })?;
    let sink = Arc::new(Sink { slot, wake });
    let stream_id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let env_token = env_token(env)?;
    let deadline = crate::deadline(options.timeout_ms);
    let bounds = Bounds {
        max_fps: options.max_fps.filter(|fps| fps.is_finite() && *fps > 0.0).map(|fps| fps.max(MIN_FPS)),
        max_long_side: options.max_long_side.filter(|side| *side > 0),
    };
    env.spawn_future(async move {
        Ok(crate::blocking(move || {
            let window = crate::window_id(&options.window_id)?;
            let capture = screencast::Stream::start(window, bounds, sink.clone(), deadline)?;
            if Instant::now() >= deadline {
                sink.close();
                let _ = capture.stop(crate::deadline(STOP_LATE_MS));
                return Err(Failure::timeout("starting the frame stream"));
            }
            let running = Running { capture, sink, env: env_token };
            // Checked under the lock the cleanup hook takes: a stream that started after its environment closed is stopped.
            let orphan = registry(|registry| {
                if registry.envs.values().any(|token| *token == env_token) {
                    registry.streams.insert(stream_id, running);
                    None
                } else {
                    Some(running)
                }
            });
            if let Some(running) = orphan {
                running.abandon();
                return Err(Failure::refused(codes::INTERNAL, "the environment that started the frame stream closed"));
            }
            Ok(serde_json::json!({ "stream_id": stream_id }))
        })
        .await)
    })
}

/// How long a stream that started past its deadline gets to stop.
const STOP_LATE_MS: f64 = 2_000.0;

/// Stops a stream `startFrameStream` started: no frame reaches `onFrame` once it answers. A stream that is not running
/// is left alone.
#[napi(ts_return_type = "Promise<Envelope<unknown>>")]
pub async fn stop_frame_stream(stream_id: u32, timeout_ms: f64) -> serde_json::Value {
    let deadline = crate::deadline(timeout_ms);
    crate::blocking(move || {
        let Some(Running { capture, sink, .. }) = registry(|registry| registry.streams.remove(&stream_id)) else {
            return Ok(serde_json::json!({}));
        };
        sink.close();
        capture.stop(deadline)?;
        Ok(serde_json::json!({}))
    })
    .await
}

/// The size of a capture of `width` by `height` pixels that fits `max_long_side`, never larger than the capture.
pub fn fitted(width: f64, height: f64, max_long_side: Option<u32>) -> (u32, u32) {
    let long = width.max(height);
    let factor = match max_long_side {
        Some(side) if long > f64::from(side) => f64::from(side) / long,
        _ => 1.0,
    };
    (((width * factor).round() as u32).max(1), ((height * factor).round() as u32).max(1))
}

/// Milliseconds since the Unix epoch, now.
pub fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |elapsed| elapsed.as_secs_f64() * 1_000.0)
}

#[cfg(test)]
mod tests {
    use super::fitted;

    #[test]
    fn fits_the_long_side_without_scaling_up() {
        assert_eq!(fitted(2000.0, 1000.0, Some(800)), (800, 400));
        assert_eq!(fitted(1000.0, 2000.0, Some(800)), (400, 800));
        assert_eq!(fitted(600.0, 300.0, Some(800)), (600, 300));
        assert_eq!(fitted(600.0, 300.0, None), (600, 300));
    }
}
