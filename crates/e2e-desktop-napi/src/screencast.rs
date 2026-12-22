//! One window's live frames through ScreenCaptureKit: a stream filtered to the
//! window alone (`initWithDesktopIndependentWindow:`), so a window over it is
//! never in a frame, without the pointer, at most the asked rate and size.
//! Each frame the window server marks complete is encoded to a JPEG on the
//! stream's own serial queue, straight from the frame's pixel buffer, and
//! handed to the sink; an unchanged window sends none after its first.

use crate::failure::{Failure, Outcome, codes};
use crate::frames::{Bounds, Frame, Sink, fitted, now_ms};
use crate::{system, windows};
use block2::RcBlock;
use core_foundation_sys::array::{CFArrayGetCount, CFArrayGetValueAtIndex, CFArrayRef};
use core_foundation_sys::base::{CFRelease, CFTypeRef};
use core_foundation_sys::data::{CFDataCreateMutable, CFDataGetBytePtr, CFDataGetLength, CFMutableDataRef};
use core_foundation_sys::dictionary::{
    CFDictionaryCreate, CFDictionaryGetValue, CFDictionaryRef, kCFTypeDictionaryKeyCallBacks, kCFTypeDictionaryValueCallBacks,
};
use core_foundation_sys::number::{CFNumberCreate, CFNumberGetValue, CFNumberRef, CFNumberType, kCFNumberFloat64Type, kCFNumberSInt64Type};
use core_foundation_sys::string::CFStringRef;
use objc2::encode::{Encode, Encoding};
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, AnyProtocol, Bool, ClassBuilder, MessageReceiver, Sel};
use objc2::{class, msg_send, sel};
use objc2_foundation::NSError;
use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::atomic::{AtomicPtr, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock, PoisonError, Weak};
use std::time::Instant;

#[repr(C)]
#[derive(Clone, Copy)]
struct CMTime {
    value: i64,
    timescale: i32,
    flags: u32,
    epoch: i64,
}

// SAFETY: the layout and encoding of CoreMedia's `CMTime`.
unsafe impl Encode for CMTime {
    const ENCODING: Encoding = Encoding::Struct("?", &[Encoding::LongLong, Encoding::Int, Encoding::UInt, Encoding::LongLong]);
}

/// `kCMTimeFlags_Valid`.
const TIME_VALID: u32 = 1;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct CGRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// `SCStreamOutputTypeScreen`.
const OUTPUT_SCREEN: isize = 0;
/// `SCFrameStatusComplete`: a frame with new pixels. An idle frame repeats the last one, and has no image.
const FRAME_COMPLETE: i64 = 0;
/// `kCVPixelFormatType_32BGRA`.
const PIXEL_BGRA: u32 = u32::from_be_bytes(*b"BGRA");
/// `kCVPixelBufferLock_ReadOnly`.
const LOCK_READ_ONLY: u64 = 1;
/// `kCGBitmapByteOrder32Little | kCGImageAlphaNoneSkipFirst`: the pixel buffer's BGRA, its alpha ignored.
const BGRX: u32 = (2 << 12) | 6;
/// How many frames the window server may have in flight before it skips one.
const QUEUE_DEPTH: isize = 3;
/// How long a stream whose start ran out of time gets to stop.
const STOP_AFTER_TIMEOUT_MS: f64 = 2_000.0;
/// The JPEG quality, from 0 to 1.
const JPEG_QUALITY: f64 = 0.8;

#[link(name = "ScreenCaptureKit", kind = "framework")]
unsafe extern "C" {
    static SCStreamFrameInfoStatus: CFStringRef;
    static SCStreamFrameInfoContentRect: CFStringRef;
    static SCStreamFrameInfoContentScale: CFStringRef;
    static SCStreamFrameInfoScaleFactor: CFStringRef;
}

#[link(name = "CoreMedia", kind = "framework")]
unsafe extern "C" {
    fn CMSampleBufferGetImageBuffer(buffer: *mut c_void) -> *mut c_void;
    fn CMSampleBufferGetSampleAttachmentsArray(buffer: *mut c_void, create: u8) -> CFArrayRef;
    fn CMSampleBufferGetPresentationTimeStamp(buffer: *mut c_void) -> CMTime;
    fn CMClockGetHostTimeClock() -> *const c_void;
    fn CMClockGetTime(clock: *const c_void) -> CMTime;
    fn CMTimeGetSeconds(time: CMTime) -> f64;
}

#[link(name = "CoreVideo", kind = "framework")]
unsafe extern "C" {
    fn CVPixelBufferLockBaseAddress(buffer: *mut c_void, flags: u64) -> i32;
    fn CVPixelBufferUnlockBaseAddress(buffer: *mut c_void, flags: u64) -> i32;
    fn CVPixelBufferGetBaseAddress(buffer: *mut c_void) -> *mut c_void;
    fn CVPixelBufferGetBytesPerRow(buffer: *mut c_void) -> usize;
    fn CVPixelBufferGetWidth(buffer: *mut c_void) -> usize;
    fn CVPixelBufferGetHeight(buffer: *mut c_void) -> usize;
    fn CVPixelBufferGetPixelFormatType(buffer: *mut c_void) -> u32;
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    static kCGColorSpaceSRGB: CFStringRef;
    fn CGMainDisplayID() -> u32;
    fn CGColorSpaceCreateWithName(name: CFStringRef) -> *mut c_void;
    fn CGDataProviderCreateWithData(info: *mut c_void, data: *const c_void, size: usize, release: *const c_void) -> *mut c_void;
    fn CGImageCreate(
        width: usize,
        height: usize,
        bits_per_component: usize,
        bits_per_pixel: usize,
        bytes_per_row: usize,
        space: *mut c_void,
        info: u32,
        provider: *mut c_void,
        decode: *const f64,
        interpolate: bool,
        intent: i32,
    ) -> *mut c_void;
    fn CGImageCreateWithImageInRect(image: *mut c_void, rect: CGRect) -> *mut c_void;
    fn CGRectMakeWithDictionaryRepresentation(dictionary: CFDictionaryRef, rect: *mut CGRect) -> bool;
}

#[link(name = "ImageIO", kind = "framework")]
unsafe extern "C" {
    static kCGImageDestinationLossyCompressionQuality: CFStringRef;
    fn CGImageDestinationCreateWithData(data: CFMutableDataRef, kind: CFStringRef, count: usize, options: CFDictionaryRef) -> *mut c_void;
    fn CGImageDestinationAddImage(destination: *mut c_void, image: *mut c_void, properties: CFDictionaryRef);
    fn CGImageDestinationFinalize(destination: *mut c_void) -> bool;
}

unsafe extern "C" {
    fn dispatch_queue_create(label: *const std::ffi::c_char, attributes: *const c_void) -> *mut AnyObject;
    fn dispatch_async_f(queue: *mut AnyObject, context: *mut c_void, work: extern "C" fn(*mut c_void));
    fn dispatch_release(object: *mut AnyObject);
}

/// A Core Foundation object this code created, released when dropped.
struct Owned(*mut c_void);

impl Drop for Owned {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CFRelease(self.0 as CFTypeRef) };
        }
    }
}

/// What a stream's output reads its frames into: the sink, and the frame encoder's sRGB color space.
struct Pipe {
    sink: Arc<Sink>,
    space: Owned,
}

// SAFETY: the color space is immutable, and Core Graphics objects may be used from any thread.
unsafe impl Send for Pipe {}
unsafe impl Sync for Pipe {}

/// An Objective-C object handed across threads: ScreenCaptureKit's objects may be used from any thread.
struct Shared(Retained<AnyObject>);

// SAFETY: see above; each is only messaged, never mutated through Rust.
unsafe impl Send for Shared {}

/// A running ScreenCaptureKit stream of one window. Dropping it detaches its output, and lets the pipe go once the
/// queue finished the frame it reads, whether or not the capture stopped.
pub struct Stream {
    stream: Shared,
    output: Shared,
    queue: QueueHandle,
    /// Read on the queue through the output's ivar; handed to the queue to drop when the stream is.
    pipe: Option<Arc<Pipe>>,
}

/// A serial dispatch queue this code created, never null, released when dropped.
struct QueueHandle(*mut AnyObject);

// SAFETY: dispatch queues are thread safe.
unsafe impl Send for QueueHandle {}

impl Drop for QueueHandle {
    fn drop(&mut self) {
        // Work queued on it keeps it alive until that work ran.
        unsafe { dispatch_release(self.0) };
    }
}

/// The sink of each running stream's output, by the output's address, for `stream:didStopWithError:`: ScreenCaptureKit
/// may call it on a queue of its own, where the pipe can be let go meanwhile. A stream's entry goes before its output.
static STOPPED_SINKS: Mutex<Option<HashMap<usize, Weak<Sink>>>> = Mutex::new(None);

fn stopped_sinks<T>(work: impl FnOnce(&mut HashMap<usize, Weak<Sink>>) -> T) -> T {
    let mut guard = STOPPED_SINKS.lock().unwrap_or_else(PoisonError::into_inner);
    work(guard.get_or_insert_with(HashMap::new))
}

/// The output class, registered once: an `NSObject` that conforms to `SCStreamOutput` and keeps its pipe in an ivar,
/// and to `SCStreamDelegate`, so a stream the window server stops tells its sink.
fn output_class() -> &'static AnyClass {
    static CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
    CLASS.get_or_init(|| {
        let mut builder = ClassBuilder::new(c"E2EDesktopFrameOutput", class!(NSObject)).expect("the frame output class is registered once");
        builder.add_ivar::<*mut c_void>(c"pipe");
        for name in [c"SCStreamOutput", c"SCStreamDelegate"] {
            if let Some(protocol) = AnyProtocol::get(name) {
                builder.add_protocol(protocol);
            }
        }
        unsafe {
            builder.add_method(sel!(stream:didOutputSampleBuffer:ofType:), did_output as extern "C-unwind" fn(_, _, _, _, _));
            builder.add_method(sel!(stream:didStopWithError:), did_stop as extern "C-unwind" fn(_, _, _, _));
        }
        builder.register()
    })
}

extern "C-unwind" fn did_output(this: &AnyObject, _cmd: Sel, _stream: *mut AnyObject, sample: *mut c_void, kind: isize) {
    if kind != OUTPUT_SCREEN || sample.is_null() {
        return;
    }
    let pipe = unsafe { pipe_of(this) }.load(Ordering::Acquire) as *const Pipe;
    if pipe.is_null() {
        return;
    }
    // The pipe outlives this call: dropping the stream clears it, then drops it on this queue, after this call.
    let pipe = unsafe { &*pipe };
    if pipe.sink.closed() {
        return;
    }
    // A panic must not unwind into ScreenCaptureKit; the frame is dropped.
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        objc2::rc::autoreleasepool(|_| {
            if let Some(frame) = unsafe { encode(sample, pipe) } {
                pipe.sink.push(frame);
            }
        })
    }));
}

/// The window server stopped the stream, as when the window closed or Screen Recording was taken away: the sink is
/// told why, unless the stream was stopped already.
extern "C-unwind" fn did_stop(this: &AnyObject, _cmd: Sel, _stream: *mut AnyObject, error: *mut AnyObject) {
    let address = this as *const AnyObject as usize;
    let Some(sink) = stopped_sinks(|sinks| sinks.get(&address).and_then(Weak::upgrade)) else {
        return;
    };
    if sink.closed() {
        return;
    }
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let said = objc2::rc::autoreleasepool(|_| describe(error));
        sink.fail(format!("the window server stopped the frame stream: {said}"));
    }));
}

/// A number in a frame's attachments.
unsafe fn number<T: Default>(attachments: CFDictionaryRef, key: CFStringRef, kind: CFNumberType) -> Option<T> {
    let value = unsafe { CFDictionaryGetValue(attachments, key as *const c_void) } as CFNumberRef;
    if value.is_null() {
        return None;
    }
    let mut out = T::default();
    unsafe { CFNumberGetValue(value, kind, (&mut out as *mut T).cast()) }.then_some(out)
}

/// The JPEG of a complete frame, cut to the part the window fills; `None` for an idle frame or one that cannot be read.
unsafe fn encode(sample: *mut c_void, pipe: &Pipe) -> Option<Frame> {
    let attachments = unsafe { CMSampleBufferGetSampleAttachmentsArray(sample, 0) };
    if attachments.is_null() || unsafe { CFArrayGetCount(attachments) } < 1 {
        return None;
    }
    let info = unsafe { CFArrayGetValueAtIndex(attachments, 0) } as CFDictionaryRef;
    if unsafe { number::<i64>(info, SCStreamFrameInfoStatus, kCFNumberSInt64Type) } != Some(FRAME_COMPLETE) {
        return None;
    }
    // Points of the frame, and points to pixels: the part of the buffer the window fills is the content rectangle times
    // the display's scale, and the window's points shrank by the content scale to fit the buffer.
    let scale_factor = unsafe { number::<f64>(info, SCStreamFrameInfoScaleFactor, kCFNumberFloat64Type) }.filter(|value| *value > 0.0).unwrap_or(1.0);
    let content_scale = unsafe { number::<f64>(info, SCStreamFrameInfoContentScale, kCFNumberFloat64Type) }.filter(|value| *value > 0.0).unwrap_or(1.0);
    let mut content = CGRect::default();
    let rect = unsafe { CFDictionaryGetValue(info, SCStreamFrameInfoContentRect as *const c_void) } as CFDictionaryRef;
    let has_rect = !rect.is_null() && unsafe { CGRectMakeWithDictionaryRepresentation(rect, &mut content) };

    let buffer = unsafe { CMSampleBufferGetImageBuffer(sample) };
    if buffer.is_null() || unsafe { CVPixelBufferGetPixelFormatType(buffer) } != PIXEL_BGRA {
        return None;
    }
    if unsafe { CVPixelBufferLockBaseAddress(buffer, LOCK_READ_ONLY) } != 0 {
        return None;
    }
    let jpeg = (|| {
        let base = unsafe { CVPixelBufferGetBaseAddress(buffer) };
        let (width, height, row) = unsafe { (CVPixelBufferGetWidth(buffer), CVPixelBufferGetHeight(buffer), CVPixelBufferGetBytesPerRow(buffer)) };
        if base.is_null() || width == 0 || height == 0 {
            return None;
        }
        // No copy: the image reads the locked buffer, and is encoded and released before the buffer is unlocked.
        let provider = Owned(unsafe { CGDataProviderCreateWithData(std::ptr::null_mut(), base, row * height, std::ptr::null()) });
        if provider.0.is_null() {
            return None;
        }
        let whole = Owned(unsafe { CGImageCreate(width, height, 8, 32, row, pipe.space.0, BGRX, provider.0, std::ptr::null(), false, 0) });
        if whole.0.is_null() {
            return None;
        }
        let crop = if has_rect {
            let x = (content.x * scale_factor).round().clamp(0.0, width as f64);
            let y = (content.y * scale_factor).round().clamp(0.0, height as f64);
            let right = ((content.x + content.width) * scale_factor).round().clamp(x, width as f64);
            let bottom = ((content.y + content.height) * scale_factor).round().clamp(y, height as f64);
            CGRect { x, y, width: right - x, height: bottom - y }
        } else {
            CGRect { x: 0.0, y: 0.0, width: width as f64, height: height as f64 }
        };
        if crop.width < 1.0 || crop.height < 1.0 {
            return None;
        }
        let cut = (crop.width as usize, crop.height as usize) != (width, height);
        let image = if cut { Owned(unsafe { CGImageCreateWithImageInRect(whole.0, crop) }) } else { Owned(std::ptr::null_mut()) };
        let source = if cut { image.0 } else { whole.0 };
        if source.is_null() {
            return None;
        }
        Some((jpeg_of(source)?, crop.width as u32, crop.height as u32))
    })();
    unsafe { CVPixelBufferUnlockBaseAddress(buffer, LOCK_READ_ONLY) };
    let (jpeg, width, height) = jpeg?;
    Some(Frame { jpeg, width, height, scale: scale_factor * content_scale, timestamp: shown_at(sample) })
}

/// When the window server showed the frame, in milliseconds since the Unix epoch: its presentation time is on the host
/// clock, which counts from boot.
fn shown_at(sample: *mut c_void) -> f64 {
    let now = now_ms();
    let shown = unsafe { CMSampleBufferGetPresentationTimeStamp(sample) };
    if shown.flags & TIME_VALID == 0 {
        return now;
    }
    let age = unsafe { CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock())) - CMTimeGetSeconds(shown) };
    if age.is_finite() && (0.0..60.0).contains(&age) { now - age * 1_000.0 } else { now }
}

/// The JPEG of a Core Graphics image.
fn jpeg_of(image: *mut c_void) -> Option<Vec<u8>> {
    let data = Owned(unsafe { CFDataCreateMutable(std::ptr::null(), 0) } as *mut c_void);
    if data.0.is_null() {
        return None;
    }
    let jpeg = objc2_foundation::NSString::from_str("public.jpeg");
    let destination =
        Owned(unsafe { CGImageDestinationCreateWithData(data.0 as CFMutableDataRef, Retained::as_ptr(&jpeg) as CFStringRef, 1, std::ptr::null()) });
    if destination.0.is_null() {
        return None;
    }
    let quality = Owned(unsafe { CFNumberCreate(std::ptr::null(), kCFNumberFloat64Type, (&JPEG_QUALITY as *const f64).cast()) } as *mut c_void);
    let keys = [unsafe { kCGImageDestinationLossyCompressionQuality } as *const c_void];
    let values = [quality.0 as *const c_void];
    let properties = Owned(unsafe {
        CFDictionaryCreate(std::ptr::null(), keys.as_ptr(), values.as_ptr(), 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks)
    } as *mut c_void);
    unsafe { CGImageDestinationAddImage(destination.0, image, properties.0 as CFDictionaryRef) };
    if !unsafe { CGImageDestinationFinalize(destination.0) } {
        return None;
    }
    let length = unsafe { CFDataGetLength(data.0 as CFMutableDataRef) } as usize;
    let bytes = unsafe { CFDataGetBytePtr(data.0 as CFMutableDataRef) };
    if bytes.is_null() || length == 0 {
        return None;
    }
    Some(unsafe { std::slice::from_raw_parts(bytes, length) }.to_vec())
}

/// The text of an `NSError` a completion handler gave, for a failure's message.
fn describe(error: *mut AnyObject) -> String {
    match unsafe { Retained::retain(error.cast::<NSError>()) } {
        Some(error) => error.localizedDescription().to_string(),
        None => "it gave no reason".to_owned(),
    }
}

/// Why a stream could not start: no Screen Recording permission, else what ScreenCaptureKit said.
fn start_failed(window: u32, said: String) -> Failure {
    if !system::screen_recording() {
        return Failure::refused(codes::PERM_DENIED, "the window's frames could not be streamed; streaming needs Screen Recording permission");
    }
    Failure::refused(codes::ACTION_FAILED, format!("the frames of window {window} could not be streamed: {said}"))
}

/// Waits for a completion handler's answer until `deadline`.
fn wait<T>(receiver: &mpsc::Receiver<T>, deadline: Instant, what: &str) -> Outcome<T> {
    receiver.recv_timeout(deadline.saturating_duration_since(Instant::now())).map_err(|_| Failure::timeout(what))
}

/// The window server's record of window `window`, which a content filter is made from.
fn shareable_window(window: u32, deadline: Instant) -> Outcome<Shared> {
    let (sender, receiver) = mpsc::channel::<Result<Option<Shared>, String>>();
    let handler = RcBlock::new(move |content: *mut AnyObject, error: *mut AnyObject| {
        if content.is_null() {
            let _ = sender.send(Err(describe(error)));
            return;
        }
        let found = objc2::rc::autoreleasepool(|_| unsafe {
            let windows: *mut AnyObject = msg_send![content, windows];
            let count: usize = if windows.is_null() { 0 } else { msg_send![windows, count] };
            (0..count).find_map(|index| {
                let candidate: *mut AnyObject = msg_send![windows, objectAtIndex: index];
                let id: u32 = msg_send![candidate, windowID];
                (id == window).then(|| Retained::retain(candidate)).flatten().map(Shared)
            })
        });
        let _ = sender.send(Ok(found));
    });
    unsafe {
        let _: () = msg_send![
            class!(SCShareableContent),
            getShareableContentExcludingDesktopWindows: Bool::YES,
            onScreenWindowsOnly: Bool::NO,
            completionHandler: &*handler
        ];
    }
    match wait(&receiver, deadline, "listing the windows to stream")? {
        Ok(Some(found)) => Ok(found),
        Ok(None) => Err(Failure::refused(codes::WINDOW_NOT_FOUND, format!("window {window} is not open"))),
        Err(said) => Err(start_failed(window, said)),
    }
}

/// Runs a stream's `startCapture` or `stopCapture` and waits for its completion handler until `deadline`.
fn capture_call(stream: &AnyObject, start: bool, deadline: Instant) -> Outcome<Result<(), String>> {
    let (sender, receiver) = mpsc::channel::<Result<(), String>>();
    let handler = RcBlock::new(move |error: *mut AnyObject| {
        let _ = sender.send(if error.is_null() { Ok(()) } else { Err(describe(error)) });
    });
    unsafe {
        if start {
            let _: () = msg_send![stream, startCaptureWithCompletionHandler: &*handler];
        } else {
            let _: () = msg_send![stream, stopCaptureWithCompletionHandler: &*handler];
        }
    }
    wait(&receiver, deadline, if start { "starting the frame stream" } else { "stopping the frame stream" })
}

impl Stream {
    /// Starts streaming window `window` into `sink`, sized to `bounds`, and waits until it runs.
    pub fn start(window: u32, bounds: Bounds, sink: Arc<Sink>, deadline: Instant) -> Outcome<Stream> {
        // ScreenCaptureKit asserts, ending the process, in one that has not connected to the window server yet.
        unsafe { CGMainDisplayID() };
        let frame = windows::server_bounds(window).ok_or_else(|| Failure::refused(codes::WINDOW_NOT_FOUND, format!("window {window} is not on screen")))?;
        let scale = system::scale_of(frame);
        let (width, height) = fitted(frame.width * scale, frame.height * scale, bounds.max_long_side);
        let target = shareable_window(window, deadline)?;
        let space = Owned(unsafe { CGColorSpaceCreateWithName(kCGColorSpaceSRGB) });
        if space.0.is_null() {
            return Err(Failure::refused(codes::INTERNAL, "the sRGB color space is missing"));
        }
        let pipe = Arc::new(Pipe { sink, space });
        let queue = unsafe { dispatch_queue_create(c"dev.e2e.desktop.frames".as_ptr(), std::ptr::null()) };
        if queue.is_null() {
            return Err(Failure::refused(codes::INTERNAL, "the frame stream's queue could not be made"));
        }
        let queue = QueueHandle(queue);
        let refused = |what: &str| start_failed(window, format!("ScreenCaptureKit made no {what}"));
        unsafe {
            let filter: Allocated<AnyObject> = msg_send![class!(SCContentFilter), alloc];
            let filter: Option<Retained<AnyObject>> = msg_send![filter, initWithDesktopIndependentWindow: &*target.0];
            let filter = filter.ok_or_else(|| refused("content filter"))?;
            let config: Option<Retained<AnyObject>> = msg_send![class!(SCStreamConfiguration), new];
            let config = config.ok_or_else(|| refused("stream configuration"))?;
            let _: () = msg_send![&*config, setWidth: width as usize];
            let _: () = msg_send![&*config, setHeight: height as usize];
            let _: () = msg_send![&*config, setScalesToFit: Bool::YES];
            let _: () = msg_send![&*config, setShowsCursor: Bool::NO];
            let _: () = msg_send![&*config, setQueueDepth: QUEUE_DEPTH];
            let _: () = msg_send![&*config, setPixelFormat: PIXEL_BGRA];
            let _: () = msg_send![&*config, setColorSpaceName: kCGColorSpaceSRGB as *const AnyObject];
            if let Some(fps) = bounds.max_fps {
                // Microseconds between frames; ScreenCaptureKit never sends more than 60 a second.
                let interval = CMTime { value: (1_000_000.0 / fps.min(1_000.0)).round().max(1.0) as i64, timescale: 1_000_000, flags: TIME_VALID, epoch: 0 };
                let _: () = msg_send![&*config, setMinimumFrameInterval: interval];
            }
            let output: Option<Retained<AnyObject>> = msg_send![output_class(), new];
            let output = output.ok_or_else(|| refused("stream output"))?;
            // The stream holds its delegate weakly: `Stream` keeps the output alive as long as the stream.
            let stream: Allocated<AnyObject> = msg_send![class!(SCStream), alloc];
            let stream: Option<Retained<AnyObject>> = msg_send![stream, initWithFilter: &*filter, configuration: &*config, delegate: &*output];
            let stream = stream.ok_or_else(|| refused("stream"))?;
            pipe_of(&output).store(Arc::as_ptr(&pipe).cast_mut().cast(), Ordering::Release);
            stopped_sinks(|sinks| sinks.insert(Retained::as_ptr(&output) as usize, Arc::downgrade(&pipe.sink)));
            // From here on, dropping `running` detaches the output and lets the pipe go safely, however this returns.
            let running = Stream { stream: Shared(stream), output: Shared(output), queue, pipe: Some(pipe) };
            let mut error: *mut AnyObject = std::ptr::null_mut();
            // `type:` is a Rust keyword, which `msg_send!` cannot name.
            let added: Bool = MessageReceiver::send_message(
                &*running.stream.0,
                Sel::register(c"addStreamOutput:type:sampleHandlerQueue:error:"),
                (&*running.output.0, OUTPUT_SCREEN, running.queue.0, &mut error as *mut *mut AnyObject),
            );
            if !added.as_bool() {
                return Err(start_failed(window, describe(error)));
            }
            match capture_call(&running.stream.0, true, deadline) {
                Ok(Ok(())) => Ok(running),
                Ok(Err(said)) => Err(start_failed(window, said)),
                Err(timeout) => {
                    // It may still start: stop it, in a time of its own.
                    let _ = running.stop(crate::deadline(STOP_AFTER_TIMEOUT_MS));
                    Err(timeout)
                }
            }
        }
    }

    /// Stops the stream. A stream the window server already stopped, as when the window closed, stops all the same:
    /// ScreenCaptureKit then answers the stop with an error.
    pub fn stop(self, deadline: Instant) -> Outcome<()> {
        let stopped = capture_call(&self.stream.0, false, deadline);
        drop(self);
        stopped.map(|_| ())
    }

    /// Stops the stream without waiting for it, as the environment that started it closes.
    pub fn abandon(self) {
        let handler = RcBlock::new(|_error: *mut AnyObject| {});
        unsafe {
            let _: () = msg_send![&*self.stream.0, stopCaptureWithCompletionHandler: &*handler];
        }
    }
}

impl Drop for Stream {
    /// Detaches the output from its pipe, so a frame read after this finds none, and hands the pipe to the queue to
    /// drop after the frame it may be reading now. Never waits.
    fn drop(&mut self) {
        stopped_sinks(|sinks| sinks.remove(&(Retained::as_ptr(&self.output.0) as usize)));
        unsafe {
            pipe_of(&self.output.0).store(std::ptr::null_mut(), Ordering::Release);
            let mut error: *mut AnyObject = std::ptr::null_mut();
            let _: Bool = MessageReceiver::send_message(
                &*self.stream.0,
                Sel::register(c"removeStreamOutput:type:error:"),
                (&*self.output.0, OUTPUT_SCREEN, &mut error as *mut *mut AnyObject),
            );
            if let Some(pipe) = self.pipe.take() {
                extern "C" fn release(pipe: *mut c_void) {
                    drop(unsafe { Arc::from_raw(pipe.cast_const().cast::<Pipe>()) });
                }
                // The queue is serial: this runs after any frame it is reading, which holds the pipe until then.
                dispatch_async_f(self.queue.0, Arc::into_raw(pipe).cast_mut().cast(), release);
            }
        }
    }
}

/// The output's pipe: read on the stream's queue, and cleared from another thread when the stream stops.
unsafe fn pipe_of(output: &AnyObject) -> &AtomicPtr<c_void> {
    let ivar = output_class().instance_variable(c"pipe").expect("the frame output class has a pipe");
    // SAFETY: the ivar is a pointer, which has the layout of an `AtomicPtr`, and lives as long as the object.
    unsafe { &*ivar.load_ptr::<*mut c_void>(output).cast::<AtomicPtr<c_void>>() }
}
