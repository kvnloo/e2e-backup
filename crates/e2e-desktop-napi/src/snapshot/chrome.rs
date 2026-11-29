//! The window's own chrome: the title-bar buttons it names, the band they sit in, and the controls macOS puts there.

use super::Rect;
use crate::ax::Accessible;

/// The title-bar buttons a window names as its own; `None` when it names none, so the walk falls back to their subrole.
pub(super) fn window_chrome<E: Accessible>(window: &E) -> Option<Vec<E>> {
    let buttons: Vec<E> = ["AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton"].iter().filter_map(|name| window.element(name)).collect();
    (!buttons.is_empty()).then_some(buttons)
}

/// The band of the screen the title-bar buttons sit in, from the top of the highest to the bottom of the lowest.
pub(super) fn title_bar_band<E: Accessible>(buttons: &[E]) -> Option<(f64, f64)> {
    let frames: Vec<_> = buttons.iter().filter_map(Accessible::frame).collect();
    let top = frames.iter().map(|(_, y, _, _)| *y).reduce(f64::min)?;
    let bottom = frames.iter().map(|(_, y, _, height)| y + height).reduce(f64::max)?;
    Some((top, bottom))
}

/// Whether a direct child of the window is a control macOS put in its title bar, beside the close button: a menu button
/// whose middle lies in the band the title-bar buttons sit in, under one of the windows macOS draws there (`drawn`).
/// macOS 27 adds a "Window sharing" one while the window is recorded or shared, drawn as a small window of the app's
/// own; its title is localized and it carries no identifier. A menu button of the app's own has no window of its own,
/// so it stays wherever it sits.
/// `drawn` is asked only for a menu button in the band.
pub(super) fn system_title_bar_control(ax_role: &str, bounds: Option<Rect>, band: Option<(f64, f64)>, drawn: impl FnOnce() -> Vec<Rect>) -> bool {
    let (Some(bounds), Some((top, bottom))) = (bounds, band) else { return false };
    let (center_x, middle) = (bounds.x + bounds.width / 2.0, bounds.y + bounds.height / 2.0);
    if ax_role != "AXMenuButton" || middle < top || middle > bottom {
        return false;
    }
    drawn().iter().any(|window| center_x >= window.x && center_x <= window.x + window.width && middle >= window.y && middle <= window.y + window.height)
}
