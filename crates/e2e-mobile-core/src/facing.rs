//! Where SpringBoard's elements are when an iOS device is held in landscape, for each way to read them.

use crate::types::{Orientation, Rect, ViewportSize};

/// A frame of the screen held upright, where the user sees it.
fn facing_user(frame: Rect, orientation: Orientation, size: ViewportSize) -> Rect {
    let Rect { x, y, width, height } = frame;
    match orientation {
        Orientation::Portrait => frame,
        Orientation::PortraitUpsideDown => Rect { x: size.width - x - width, y: size.height - y - height, ..frame },
        Orientation::LandscapeLeft => Rect { x: y, y: size.width - x - width, width: height, height: width },
        Orientation::LandscapeRight => Rect { x: size.height - y - height, y: x, width: height, height: width },
    }
}

/// Turns the frames of SpringBoard into the interface's, as an app's are. They come in the order of the tree, with their
/// depth. A system alert is drawn as the app below it is turned, but its window may be listed as on the screen held upright.
/// Each window that fills the screen shows by its shape which it is: iOS turns the application above them, and the home
/// screen of an iPad, apart from the rest.
pub fn face_user<'a>(frames: impl Iterator<Item = (u32, &'a mut Rect)>, orientation: Orientation, upright: ViewportSize) {
    if !matches!(orientation, Orientation::LandscapeLeft | Orientation::LandscapeRight) {
        return;
    }
    // Some windows are listed in pixels, so what counts is the proportion.
    let shaped = |frame: &Rect, width: f64, height: f64| !frame.is_empty() && (frame.width * height / (frame.height * width) - 1.0).abs() < 0.01;
    let mut turn = false;
    for (depth, frame) in frames {
        if depth <= 1 {
            turn = shaped(frame, upright.width, upright.height) || turn && !shaped(frame, upright.height, upright.width);
        }
        if turn {
            *frame = facing_user(*frame, orientation, upright);
        }
    }
}
