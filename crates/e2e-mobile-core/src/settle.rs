//! Telling when the screen, or one element on it, has stopped moving.
//!
//! Frames are compared as small brightness maps, an eighth of the screen on each side, which one core reads in well under
//! a millisecond. A blinking caret or a spinner never stops, so a change that small does not count as motion.

use crate::call::Call;
use crate::types::{DriverErrorCode, DriverFailure, Outcome, RawNode, Rect, SettleParams, SettleResult, ViewportSize};
use jpeg_decoder::{Decoder, PixelFormat as JpegFormat};
use std::time::{Duration, Instant};

/// How many screen pixels each side of a thumbnail's cell covers.
pub const CELL: usize = 8;

/// How much brighter or darker a cell must get to count as changed, out of 255. JPEG noise stays under it.
const CELL_CHANGE: u8 = 12;

/// The share of cells that may change on a screen that holds still: a caret is about 0.03% of a phone's screen, and a
/// spinner 0.4%.
const STILL_SHARE: f64 = 0.005;

/// The mean change of a cell on a screen that holds still, out of 255. A spinner alone stays under it; a dim over the whole
/// screen passes it while each cell still changes little.
const STILL_MEAN: f64 = 2.0;

/// How long the loop waits between two frames: one at 60 Hz.
const FRAME: Duration = Duration::from_millis(16);

/// The least time between two reads of an element that prove it stopped: two frames at 60 Hz. Closer reads can see one frame twice.
pub const BOUNDS_GAP: Duration = Duration::from_millis(32);

/// How far an element may drift between two reads and still count as in place, in the session's unit.
const BOUNDS_DRIFT: f64 = 0.5;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PixelOrder {
    Bgra,
    Rgba,
}

/// The pixels of a screen, four bytes each. `stride` is the bytes from one row to the next, which a display often pads.
#[derive(Clone, Copy, Debug)]
pub struct Pixels<'a> {
    pub data: &'a [u8],
    pub width: usize,
    pub height: usize,
    pub stride: usize,
    pub order: PixelOrder,
}

/// A screen's brightness, one byte per cell.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Thumbnail {
    width: usize,
    height: usize,
    cells: Vec<u8>,
}

/// How two thumbnails of one size differ.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Difference {
    /// The share of cells that changed, from 0 to 1.
    pub changed: f64,
    /// The mean change of a cell, from 0 to 255.
    pub mean: f64,
}

impl Difference {
    /// Whether it is no more than a caret or a spinner.
    pub fn is_still(&self) -> bool {
        self.changed <= STILL_SHARE && self.mean <= STILL_MEAN
    }
}

fn brightness(red: u8, green: u8, blue: u8) -> u32 {
    (u32::from(red) * 77 + u32::from(green) * 150 + u32::from(blue) * 29) >> 8
}

impl Thumbnail {
    /// Averages four pixels of each cell, which sees a moving edge as well as all 64 do. A partial cell at the right or
    /// bottom edge is left out.
    pub fn from_pixels(pixels: Pixels<'_>) -> Outcome<Self> {
        let Pixels { data, width, height, stride, order } = pixels;
        let row_bytes = width.checked_mul(4).filter(|bytes| *bytes <= stride);
        let needed = row_bytes.and_then(|bytes| stride.checked_mul(height.checked_sub(1)?)?.checked_add(bytes));
        if width < CELL || height < CELL || needed.is_none_or(|needed| needed > data.len()) {
            return Err(DriverFailure::engine(format!("a frame of {width}x{height} pixels does not fit its {} bytes", data.len())));
        }
        let (columns, rows) = (width / CELL, height / CELL);
        let sample = |x: usize, y: usize| {
            let at = y * stride + x * 4;
            match order {
                PixelOrder::Bgra => brightness(data[at + 2], data[at + 1], data[at]),
                PixelOrder::Rgba => brightness(data[at], data[at + 1], data[at + 2]),
            }
        };
        let (near, far) = (CELL / 4, CELL * 3 / 4);
        let mut cells = Vec::with_capacity(columns * rows);
        for y in (0..rows).map(|row| row * CELL) {
            for x in (0..columns).map(|column| column * CELL) {
                let sum = sample(x + near, y + near) + sample(x + far, y + near) + sample(x + near, y + far) + sample(x + far, y + far);
                cells.push((sum / 4) as u8);
            }
        }
        Ok(Self { width: columns, height: rows, cells })
    }

    /// Reads a JPEG at an eighth of its size, which skips most of the decoding: a block's average is stored on its own.
    pub fn from_jpeg(data: &[u8]) -> Outcome<Self> {
        let unreadable = |error: jpeg_decoder::Error| DriverFailure::engine(format!("a JPEG frame could not be read: {error}"));
        let mut decoder = Decoder::new(data);
        decoder.read_info().map_err(unreadable)?;
        let full = decoder.info().ok_or_else(|| DriverFailure::engine("a JPEG frame has no header"))?;
        let eighth = |size: u16| size.div_ceil(CELL as u16);
        let (width, height) = decoder.scale(eighth(full.width), eighth(full.height)).map_err(unreadable)?;
        let bytes = decoder.decode().map_err(unreadable)?;
        let cells = match full.pixel_format {
            JpegFormat::L8 => bytes,
            JpegFormat::RGB24 => bytes.as_chunks().0.iter().map(|&[red, green, blue]| brightness(red, green, blue) as u8).collect(),
            other => return Err(DriverFailure::engine(format!("a JPEG frame has {other:?} pixels, not a screen's"))),
        };
        Ok(Self { width: width.into(), height: height.into(), cells })
    }

    /// Thumbnails of different sizes, as after a rotation, differ everywhere.
    pub fn difference(&self, other: &Self) -> Difference {
        if (self.width, self.height) != (other.width, other.height) {
            return Difference { changed: 1.0, mean: 255.0 };
        }
        let (mut changed, mut total) = (0u32, 0u64);
        for (before, after) in self.cells.iter().zip(&other.cells) {
            let change = before.abs_diff(*after);
            changed += u32::from(change > CELL_CHANGE);
            total += u64::from(change);
        }
        let cells = self.cells.len().max(1) as f64;
        Difference { changed: f64::from(changed) / cells, mean: total as f64 / cells }
    }
}

/// Decides, frame by frame, whether the screen has held still for long enough.
///
/// Each frame is compared with the first one of the current still stretch, not with the last one, so a slow fade that
/// changes little per frame still counts as motion.
#[derive(Debug)]
pub struct FrameTracker {
    quiet: Duration,
    still: Option<(Thumbnail, Instant)>,
}

impl FrameTracker {
    pub fn new(quiet: Duration) -> Self {
        Self { quiet, still: None }
    }

    /// Takes the next frame, and says whether the screen has settled.
    pub fn observe(&mut self, frame: Thumbnail, at: Instant) -> bool {
        match &self.still {
            Some((first, since)) if first.difference(&frame).is_still() => at.saturating_duration_since(*since) >= self.quiet,
            _ => {
                self.still = Some((frame, at));
                self.quiet.is_zero()
            }
        }
    }
}

/// Captures frames until the screen holds still, or until `params.timeout_ms`, which is an answer: some screens never
/// stop. The call's own deadline and a cancel are failures.
pub fn wait_until_still(params: &SettleParams, call: &Call, mut capture: impl FnMut() -> Outcome<Thumbnail>) -> Outcome<SettleResult> {
    let started = Instant::now();
    let limit = Duration::from_millis(params.timeout_ms.into());
    let mut tracker = FrameTracker::new(Duration::from_millis(params.quiet_ms.into()));
    let mut frames = 0;
    loop {
        call.check()?;
        let taken = Instant::now();
        let settled = tracker.observe(capture()?, taken);
        frames += 1;
        let waited = started.elapsed();
        if settled || waited >= limit {
            return Ok(SettleResult { settled, waited_ms: waited.as_secs_f64() * 1000.0, frames });
        }
        call.wait(FRAME.saturating_sub(taken.elapsed()).min(limit - waited))?;
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Placement {
    /// It moved, or was read only once so far.
    Moving,
    /// It holds still, but its center is off the screen or it has no size, so no tap reaches it.
    OutOfReach(Rect),
    /// It holds still, but it is disabled, or a tap at its center reaches something else.
    Blocked(Rect, Reach),
    Still(Rect),
}

/// Whether a tap at an element's center would act on that element.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reach {
    Open,
    Disabled,
    Covered,
}

/// One read of an element: where it is, and whether a tap there is one on it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Seen {
    pub rect: Rect,
    pub reach: Reach,
}

impl From<&RawNode> for Seen {
    fn from(node: &RawNode) -> Self {
        let reach = match node {
            RawNode { enabled: false, .. } => Reach::Disabled,
            RawNode { hittable: false, .. } => Reach::Covered,
            _ => Reach::Open,
        };
        Self { rect: node.rect, reach }
    }
}

/// Decides whether an element holds still, from repeated reads of its bounds. A tree can list a control while it still
/// slides in from off the screen, and a tap at that point misses it.
#[derive(Debug)]
pub struct BoundsTracker {
    viewport: ViewportSize,
    first: Option<(Rect, Instant)>,
}

impl BoundsTracker {
    pub fn new(viewport: ViewportSize) -> Self {
        Self { viewport, first: None }
    }

    /// Takes the next read. Bounds are still once two reads `BOUNDS_GAP` apart agree, or after one read of a screen that
    /// `screen_still` says has settled. Pass `None` when the element was not there.
    pub fn observe(&mut self, seen: Option<Seen>, at: Instant, screen_still: bool) -> Placement {
        let Some(Seen { rect, reach }) = seen else {
            self.first = None;
            return Placement::Moving;
        };
        let since = match self.first {
            Some((first, since)) if in_place(&first, &rect) => since,
            _ => {
                self.first = Some((rect, at));
                at
            }
        };
        if !screen_still && at.saturating_duration_since(since) < BOUNDS_GAP {
            return Placement::Moving;
        }
        match reach {
            _ if rect.is_empty() || !self.viewport.contains(rect.center()) => Placement::OutOfReach(rect),
            Reach::Open => Placement::Still(rect),
            blocked => Placement::Blocked(rect, blocked),
        }
    }
}

/// Whether two reads of an element's bounds agree.
pub fn in_place(a: &Rect, b: &Rect) -> bool {
    [(a.x, b.x), (a.y, b.y), (a.width, b.width), (a.height, b.height)].iter().all(|(a, b)| (a - b).abs() <= BOUNDS_DRIFT)
}

/// Reads an element's bounds until they hold still, and answers where a tap reaches it. One that never holds still, or
/// holds still out of reach, disabled, or covered, is `ELEMENT_NOT_ACTIONABLE` when the call runs out of time; one that is
/// not there is `ELEMENT_NOT_FOUND`.
pub fn wait_until_in_place(viewport: ViewportSize, call: &Call, mut read: impl FnMut() -> Outcome<Option<Seen>>) -> Outcome<Rect> {
    let mut tracker = BoundsTracker::new(viewport);
    loop {
        let taken = Instant::now();
        let seen = read()?;
        let placement = tracker.observe(seen, taken, false);
        if let Placement::Still(rect) = placement {
            return Ok(rect);
        }
        call.wait(BOUNDS_GAP.saturating_sub(taken.elapsed())).map_err(|failure| match (failure.code, seen, placement) {
            (DriverErrorCode::Timeout, None, _) => {
                DriverFailure::new(DriverErrorCode::ElementNotFound, format!("{}: the element is gone from the screen", call.label()))
            }
            (DriverErrorCode::Timeout, _, Placement::OutOfReach(_)) => {
                DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: the element is off the screen", call.label()))
            }
            (DriverErrorCode::Timeout, _, Placement::Blocked(_, Reach::Disabled)) => {
                DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: the element is disabled", call.label()))
            }
            (DriverErrorCode::Timeout, _, Placement::Blocked(..)) => {
                DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: something covers the element", call.label()))
                    .with_hint("answer the alert or close what is over it first")
            }
            (DriverErrorCode::Timeout, ..) => {
                DriverFailure::new(DriverErrorCode::ElementNotActionable, format!("{}: the element never stopped moving", call.label()))
            }
            _ => failure,
        })?;
    }
}

#[cfg(test)]
mod tests;
