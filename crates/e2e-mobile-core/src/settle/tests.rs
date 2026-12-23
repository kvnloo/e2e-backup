use super::*;
use crate::call::CancelToken;

const WIDTH: usize = 400;
const HEIGHT: usize = 800;

/// A screen of one grey, with rectangles of other greys painted over it.
fn screen(background: u8, painted: &[(usize, usize, usize, usize, u8)]) -> Thumbnail {
    let mut data = vec![background; WIDTH * HEIGHT * 4];
    for &(left, top, width, height, grey) in painted {
        for y in top..top + height {
            data[(y * WIDTH + left) * 4..(y * WIDTH + left + width) * 4].fill(grey);
        }
    }
    Thumbnail::from_pixels(Pixels { data: &data, width: WIDTH, height: HEIGHT, stride: WIDTH * 4, order: PixelOrder::Bgra }).expect("the frame fits")
}

fn call(budget: Duration) -> Call {
    Call::new("tap", budget, CancelToken::default())
}

#[test]
fn both_byte_orders_and_padded_rows_give_the_same_brightness() {
    let (width, height, stride) = (16, 8, 16 * 4 + 12);
    let paint = |pixel: [u8; 4]| {
        let mut data = vec![255; stride * height];
        for y in 0..height {
            for x in 0..width {
                data[y * stride + x * 4..][..4].copy_from_slice(&pixel);
            }
        }
        data
    };
    let read = |data: &[u8], order| Thumbnail::from_pixels(Pixels { data, width, height, stride, order }).unwrap();
    let orange = Thumbnail { width: 2, height: 1, cells: vec![161; 2] };
    assert_eq!(read(&paint([0, 145, 255, 255]), PixelOrder::Bgra), orange);
    assert_eq!(read(&paint([255, 145, 0, 255]), PixelOrder::Rgba), orange);
}

#[test]
fn a_frame_shorter_than_its_size_says_is_refused() {
    let pixels = |data, width, height, stride| Pixels { data, width, height, stride, order: PixelOrder::Rgba };
    let data = [0; 16 * 16 * 4];
    // The last row may stop where its pixels do, without its padding.
    assert!(Thumbnail::from_pixels(pixels(&data[..15 * 64 + 32], 8, 16, 64)).is_ok());
    for bad in [pixels(&data[..1000], 16, 16, 64), pixels(&data, 16, 16, 60), pixels(&data, 0, 0, 0), pixels(&data, usize::MAX, 16, 64)] {
        assert_eq!(Thumbnail::from_pixels(bad).expect_err("it does not fit").code, DriverErrorCode::EngineFailure);
    }
}

#[test]
fn a_jpeg_reads_at_an_eighth_of_its_size() {
    // 20x12, black on the left half and white on the right, so a partial block ends each row and column.
    let jpeg = include_bytes!("half.jpg");
    let thumbnail = Thumbnail::from_jpeg(jpeg).unwrap();
    assert_eq!((thumbnail.width, thumbnail.height, thumbnail.cells.len()), (3, 2, 6));
    assert!(thumbnail.cells[0] < 20 && thumbnail.cells[2] > 235, "{:?}", thumbnail.cells);
    assert_eq!(Thumbnail::from_jpeg(&jpeg[..jpeg.len() / 4]).expect_err("it is cut off").code, DriverErrorCode::EngineFailure);
}

#[test]
fn a_caret_and_a_spinner_are_not_motion_but_a_row_a_dim_and_a_rotation_are() {
    let still = screen(240, &[]);
    assert!(still.difference(&screen(240, &[(100, 300, 2, 24, 0)])).is_still(), "a caret");
    assert!(still.difference(&screen(240, &[(190, 390, 24, 24, 90)])).is_still(), "a spinner");
    assert!(!still.difference(&screen(240, &[(0, 300, WIDTH, 44, 200)])).is_still(), "a row");
    assert!(!still.difference(&screen(235, &[])).is_still(), "a dim over the whole screen");
    let turned = Thumbnail { width: still.height, height: still.width, cells: still.cells.clone() };
    assert!(!still.difference(&turned).is_still(), "a rotation");
}

#[test]
fn a_screen_settles_once_it_held_still_for_the_quiet_time() {
    let start = Instant::now();
    let at = |ms| start + Duration::from_millis(ms);
    let mut tracker = FrameTracker::new(Duration::from_millis(50));
    assert!(!tracker.observe(screen(240, &[]), at(0)));
    assert!(!tracker.observe(screen(240, &[(0, 0, WIDTH, 100, 0)]), at(60)), "it moved, so the quiet time starts over");
    assert!(!tracker.observe(screen(240, &[(0, 0, WIDTH, 100, 0)]), at(100)));
    assert!(tracker.observe(screen(240, &[(0, 0, WIDTH, 100, 0)]), at(110)));
    assert!(FrameTracker::new(Duration::ZERO).observe(screen(240, &[]), start), "no quiet time asked for");
}

#[test]
fn a_fade_too_slow_to_see_between_two_frames_is_still_motion() {
    let start = Instant::now();
    let mut tracker = FrameTracker::new(Duration::from_millis(100));
    for step in 0..20u8 {
        assert!(!tracker.observe(screen(240 - step, &[]), start + Duration::from_millis(u64::from(step) * 16)), "frame {step}");
    }
}

#[test]
fn waiting_ends_with_an_answer_at_its_timeout_and_with_a_failure_at_the_calls() {
    let mut grey = 0u8;
    let mut moving = || {
        grey = grey.wrapping_add(60);
        Ok(screen(grey, &[]))
    };
    let result = wait_until_still(&SettleParams { quiet_ms: 1000, timeout_ms: 40 }, &call(Duration::from_secs(60)), &mut moving).unwrap();
    assert!(!result.settled && result.waited_ms >= 40.0 && result.frames > 0, "{result:?}");
    let params = SettleParams { quiet_ms: 1000, timeout_ms: 60_000 };
    let failure = wait_until_still(&params, &call(Duration::from_millis(20)), &mut moving).expect_err("the call ran out");
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Timeout, false));
    let settled = wait_until_still(&SettleParams { quiet_ms: 20, timeout_ms: 60_000 }, &call(Duration::from_secs(60)), || Ok(screen(9, &[]))).unwrap();
    assert!(settled.settled && settled.frames >= 2, "{settled:?}");
}

const VIEWPORT: ViewportSize = ViewportSize { width: 400.0, height: 800.0 };

fn button(x: f64) -> Rect {
    Rect { x, y: 700.0, width: 100.0, height: 44.0 }
}

fn open(rect: Rect) -> Option<Seen> {
    Some(Seen { rect, reach: Reach::Open })
}

#[test]
fn bounds_hold_still_after_two_equal_reads_far_enough_apart() {
    let start = Instant::now();
    let at = |ms| start + Duration::from_millis(ms);
    let mut tracker = BoundsTracker::new(VIEWPORT);
    assert_eq!(tracker.observe(open(button(10.0)), at(0), false), Placement::Moving);
    assert_eq!(tracker.observe(open(button(10.0)), at(5), false), Placement::Moving, "both reads may be of one frame");
    assert_eq!(tracker.observe(open(button(40.0)), at(40), false), Placement::Moving);
    assert_eq!(tracker.observe(open(button(40.3)), at(72), false), Placement::Still(button(40.3)), "less than half a point is rounding");
    assert_eq!(tracker.observe(None, at(80), false), Placement::Moving);
    assert_eq!(tracker.observe(open(button(40.0)), at(120), false), Placement::Moving, "it went away, so it starts over");
    assert_eq!(BoundsTracker::new(VIEWPORT).observe(open(button(10.0)), start, true), Placement::Still(button(10.0)), "the frames already proved it");
}

#[test]
fn an_element_a_tap_cannot_reach_never_counts_as_in_place() {
    let start = Instant::now();
    for rect in [button(-90.0), button(400.0), Rect { width: 0.0, ..button(10.0) }] {
        assert_eq!(BoundsTracker::new(VIEWPORT).observe(open(rect), start, true), Placement::OutOfReach(rect));
    }
}

#[test]
fn an_element_that_never_gets_in_place_fails_with_the_reason() {
    let fails = |mut read: Box<dyn FnMut() -> Option<Seen>>| {
        let failure = wait_until_in_place(VIEWPORT, &call(Duration::from_millis(120)), || Ok(read())).expect_err("it is never in place");
        (failure.code, failure.message)
    };
    let mut x = 0.0;
    let sliding = move || {
        x += 3.0;
        open(button(x))
    };
    assert_eq!(fails(Box::new(sliding)), (DriverErrorCode::ElementNotActionable, "tap: the element never stopped moving".into()));
    assert_eq!(fails(Box::new(|| open(button(-90.0)))), (DriverErrorCode::ElementNotActionable, "tap: the element is off the screen".into()));
    assert_eq!(fails(Box::new(|| None)), (DriverErrorCode::ElementNotFound, "tap: the element is gone from the screen".into()));
    assert_eq!(wait_until_in_place(VIEWPORT, &call(Duration::from_secs(60)), || Ok(open(button(10.0)))), Ok(button(10.0)));
}

#[test]
fn an_element_that_is_disabled_or_covered_is_waited_for_and_never_tapped() {
    let start = Instant::now();
    let shut = |reach| Some(Seen { rect: button(10.0), reach });
    for (reach, why) in [(Reach::Disabled, "the element is disabled"), (Reach::Covered, "something covers the element")] {
        assert_eq!(BoundsTracker::new(VIEWPORT).observe(shut(reach), start, true), Placement::Blocked(button(10.0), reach));
        let failure = wait_until_in_place(VIEWPORT, &call(Duration::from_millis(120)), || Ok(shut(reach))).expect_err("a tap would miss it");
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::ElementNotActionable, false));
        assert!(failure.message.contains(why), "{}", failure.message);
    }
    // The alert over it closes after a few reads.
    let mut reads = 0;
    let uncovered = || {
        reads += 1;
        Ok(if reads < 4 { shut(Reach::Covered) } else { open(button(10.0)) })
    };
    assert_eq!(wait_until_in_place(VIEWPORT, &call(Duration::from_secs(60)), uncovered), Ok(button(10.0)));
    assert!(reads >= 4);
}
