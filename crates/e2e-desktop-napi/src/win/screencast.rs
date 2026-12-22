//! One window's live frames on Windows: a thread of the stream's own has the
//! window draw itself (`system::capture`, as a screenshot does) at the asked
//! rate, and encodes each capture to a JPEG through the Windows Imaging
//! Component. A capture that fails, as while the window is minimized or not
//! responding, is skipped, and the next tick tries again.

use super::{hang, system};
use crate::failure::{Failure, Outcome, codes};
use crate::frames::{Bounds, Frame, Sink, fitted, now_ms};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::HGLOBAL;
use windows::Win32::Graphics::Imaging::{
    CLSID_WICImagingFactory, GUID_ContainerFormatJpeg, GUID_WICPixelFormat24bppBGR, GUID_WICPixelFormat32bppRGBA, IWICBitmapSource, IWICImagingFactory,
    IWICPalette, WICBitmapDitherTypeNone, WICBitmapEncoderNoCache, WICBitmapInterpolationModeFant, WICBitmapPaletteTypeCustom,
};
use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance, STREAM_SEEK_CUR, STREAM_SEEK_SET};
use windows::core::Interface;

/// The rate when none is asked: a window drawing itself costs the app a repaint each time.
const DEFAULT_FPS: f64 = 10.0;
/// The most frames a second a window is asked to draw.
const MAX_FPS: f64 = 30.0;
/// How long one capture may wait for the window to draw itself.
const CAPTURE_MS: u64 = 1_000;

/// A running stream: the thread that captures, and how to stop it.
pub struct Stream {
    /// Wakes the thread at once, however long it has left to wait; dropping it stops the thread too.
    stop: mpsc::Sender<()>,
    done: mpsc::Receiver<()>,
}

impl Stream {
    /// Captures the window once, which reports a window that cannot be captured, then goes on capturing on a thread.
    pub fn start(window: u32, bounds: Bounds, sink: Arc<Sink>, deadline: Instant) -> Outcome<Stream> {
        let first = frame(&imaging()?, window, bounds, deadline)?;
        let (stop, stopped) = mpsc::channel::<()>();
        let (finished, done) = mpsc::channel();
        // `Bounds` holds no rate under one an hour, so this is always a duration.
        let interval = Duration::from_secs_f64(1.0 / bounds.max_fps.unwrap_or(DEFAULT_FPS).min(MAX_FPS));
        let thread_sink = sink.clone();
        std::thread::Builder::new()
            .name("e2e-desktop-frames".to_owned())
            .spawn(move || {
                let apartment = super::own_thread();
                // A factory of the thread's own: COM interfaces in `windows` are not `Send`, so the caller's stays there.
                match imaging() {
                    Err(failure) => thread_sink.fail(format!("the frame stream stopped: {}", failure.message)),
                    Ok(factory) => {
                        let mut next = Instant::now() + interval;
                        while !thread_sink.closed() {
                            match stopped.recv_timeout(next.saturating_duration_since(Instant::now())) {
                                Err(mpsc::RecvTimeoutError::Timeout) => {}
                                Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                            }
                            next = (next + interval).max(Instant::now());
                            if let Ok(frame) = frame(&factory, window, bounds, Instant::now() + Duration::from_millis(CAPTURE_MS)) {
                                thread_sink.push(frame);
                            }
                        }
                    }
                }
                // The factory is gone by now; the apartment is left before the stop is answered.
                drop(apartment);
                let _ = finished.send(());
            })
            .map_err(|error| Failure::refused(codes::INTERNAL, format!("the frame stream's thread could not start: {error}")))?;
        sink.push(first);
        Ok(Stream { stop, done })
    }

    /// Stops the thread and waits for it to finish its capture, until `deadline`.
    pub fn stop(self, deadline: Instant) -> Outcome<()> {
        let _ = self.stop.send(());
        match self.done.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => Ok(()),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(Failure::timeout("stopping the frame stream")),
        }
    }

    /// Stops the thread without waiting for it, as the environment that started it closes.
    pub fn abandon(self) {
        let _ = self.stop.send(());
    }
}

fn imaging() -> Outcome<IWICImagingFactory> {
    unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER) }
        .map_err(|error| Failure::refused(codes::INTERNAL, format!("the Windows Imaging Component is not available: {}", error.message())))
}

/// One capture of the window, as a JPEG that fits `bounds`.
fn frame(factory: &IWICImagingFactory, window: u32, bounds: Bounds, deadline: Instant) -> Outcome<Frame> {
    // A stream's own key: a screenshot taken meanwhile never finds a stream's capture holding the window.
    let (width, height, rgba) = system::capture(window, deadline, hang::Kind::Stream)?;
    let timestamp = now_ms();
    let (fit_width, fit_height) = fitted(f64::from(width), f64::from(height), bounds.max_long_side);
    let jpeg = unsafe { encode(factory, width, height, &rgba, fit_width, fit_height) }
        .map_err(|error| Failure::refused(codes::INTERNAL, format!("the frame could not be encoded: {}", error.message())))?;
    // Physical pixels throughout, as a screenshot measures them, so the scale is what fitting the long side left: read
    // from the long side, which rounding changes least.
    let scale = f64::from(fit_width.max(fit_height)) / f64::from(width.max(height));
    Ok(Frame { jpeg, width: fit_width, height: fit_height, scale, timestamp })
}

/// Encodes RGBA pixels as a JPEG of `fit_width` by `fit_height`.
unsafe fn encode(factory: &IWICImagingFactory, width: u32, height: u32, rgba: &[u8], fit_width: u32, fit_height: u32) -> windows::core::Result<Vec<u8>> {
    unsafe {
        let bitmap = factory.CreateBitmapFromMemory(width, height, &GUID_WICPixelFormat32bppRGBA, width * 4, rgba)?;
        let mut source: IWICBitmapSource = bitmap.cast()?;
        if (fit_width, fit_height) != (width, height) {
            let scaler = factory.CreateBitmapScaler()?;
            scaler.Initialize(&source, fit_width, fit_height, WICBitmapInterpolationModeFant)?;
            source = scaler.cast()?;
        }
        let converter = factory.CreateFormatConverter()?;
        converter.Initialize(&source, &GUID_WICPixelFormat24bppBGR, WICBitmapDitherTypeNone, None::<&IWICPalette>, 0.0, WICBitmapPaletteTypeCustom)?;
        let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
        let encoder = factory.CreateEncoder(&GUID_ContainerFormatJpeg, std::ptr::null())?;
        encoder.Initialize(&stream, WICBitmapEncoderNoCache)?;
        let mut frame = None;
        let mut options = None;
        encoder.CreateNewFrame(&mut frame, &mut options)?;
        let frame = frame.ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_FAIL))?;
        frame.Initialize(options.as_ref())?;
        frame.SetSize(fit_width, fit_height)?;
        let mut format = GUID_WICPixelFormat24bppBGR;
        frame.SetPixelFormat(&mut format)?;
        frame.WriteSource(&converter, std::ptr::null())?;
        frame.Commit()?;
        encoder.Commit()?;
        let mut length = 0u64;
        stream.Seek(0, STREAM_SEEK_CUR, Some(&mut length))?;
        stream.Seek(0, STREAM_SEEK_SET, None)?;
        let mut jpeg = vec![0u8; length as usize];
        let mut read = 0u32;
        stream.Read(jpeg.as_mut_ptr().cast(), length as u32, Some(&mut read)).ok()?;
        jpeg.truncate(read as usize);
        Ok(jpeg)
    }
}
