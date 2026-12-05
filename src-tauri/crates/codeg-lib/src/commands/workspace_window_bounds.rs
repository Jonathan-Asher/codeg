//! Where a workspace window sits on screen, as the remembered window list
//! keeps it, and where it goes back to at the next launch.
//!
//! Pure geometry, no windows: `workspace_windows` reads the frames off the
//! windows and the displays off the platform, and builds the windows where
//! [`place_on_screen`] says.
//!
//! Everything here is in logical pixels, with (0, 0) at the top-left of the
//! primary display: the space macOS itself places windows in, and the one a
//! window builder's `position` / `inner_size` take. A frame is the window's
//! outer top-left with its inner size, which on every platform codeg builds
//! workspace windows for (an overlay title bar on macOS, no native decorations
//! elsewhere) is the whole window.

use serde::{Deserialize, Serialize};

/// A rectangle in logical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    fn right(&self) -> f64 {
        self.x + self.width
    }

    fn bottom(&self) -> f64 {
        self.y + self.height
    }

    fn center(&self) -> (f64, f64) {
        (self.x + self.width / 2.0, self.y + self.height / 2.0)
    }

    fn is_usable(&self) -> bool {
        [self.x, self.y, self.width, self.height]
            .iter()
            .all(|v| v.is_finite())
            && self.width > 0.0
            && self.height > 0.0
    }

    /// The overlap of two rectangles; zero-sized when they do not meet.
    fn intersect(&self, other: &Rect) -> Rect {
        let x = self.x.max(other.x);
        let y = self.y.max(other.y);
        Rect {
            x,
            y,
            width: (self.right().min(other.right()) - x).max(0.0),
            height: (self.bottom().min(other.bottom()) - y).max(0.0),
        }
    }

    fn area(&self) -> f64 {
        self.width * self.height
    }
}

/// The display a window was on when its frame was taken.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DisplayRef {
    /// What the platform calls it ("Built-in Retina Display", "DELL U2720Q").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Where it sat in the arrangement, and how big it was.
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub scale: f64,
}

impl DisplayRef {
    fn frame(&self) -> Rect {
        Rect {
            x: self.x,
            y: self.y,
            width: self.width,
            height: self.height,
        }
    }
}

/// Where a workspace window sits.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WindowBounds {
    /// The window's normal frame: the one it has when it is neither maximized
    /// nor fullscreen, and goes back to when it leaves either.
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub maximized: bool,
    #[serde(default)]
    pub fullscreen: bool,
    /// The display the normal frame is on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<DisplayRef>,
}

impl WindowBounds {
    pub fn frame(&self) -> Rect {
        Rect {
            x: self.x,
            y: self.y,
            width: self.width,
            height: self.height,
        }
    }

    fn with_frame(&self, frame: Rect) -> Self {
        Self {
            x: frame.x,
            y: frame.y,
            width: frame.width,
            height: frame.height,
            ..self.clone()
        }
    }

    /// Something a window can be built with: finite, and not empty.
    pub fn is_usable(&self) -> bool {
        self.frame().is_usable()
    }
}

/// A display attached now.
#[derive(Debug, Clone, PartialEq)]
pub struct Display {
    pub name: Option<String>,
    pub frame: Rect,
    /// The part windows may use: the frame less the menu bar, the Dock, the
    /// taskbar.
    pub work_area: Rect,
    pub scale: f64,
    pub primary: bool,
}

impl Display {
    pub fn to_ref(&self) -> DisplayRef {
        DisplayRef {
            name: self.name.clone(),
            x: self.frame.x,
            y: self.frame.y,
            width: self.frame.width,
            height: self.frame.height,
            scale: self.scale,
        }
    }
}

/// How much of a window's top edge has to show on one display for it to be
/// reachable: its title bar's height, and enough width to grab it by.
const TITLE_STRIP_HEIGHT: f64 = 28.0;
const REACHABLE_WIDTH: f64 = 96.0;
const REACHABLE_HEIGHT: f64 = 14.0;

/// Whether the window's title bar shows on some display, enough to grab it.
fn reachable(frame: &Rect, displays: &[Display]) -> bool {
    let strip = Rect {
        height: TITLE_STRIP_HEIGHT.min(frame.height),
        ..*frame
    };
    let width_needed = REACHABLE_WIDTH.min(frame.width);
    let height_needed = REACHABLE_HEIGHT.min(strip.height);
    displays.iter().any(|display| {
        let shown = strip.intersect(&display.work_area);
        shown.width >= width_needed && shown.height >= height_needed
    })
}

/// The primary display, or the first one when none says it is.
fn primary(displays: &[Display]) -> Option<&Display> {
    displays
        .iter()
        .find(|display| display.primary)
        .or_else(|| displays.first())
}

/// The display a frame was taken on, if it is still attached: the one with
/// its name, and of several with that name (two monitors of one model), the
/// one nearest where it was.
fn still_attached<'a>(saved: &DisplayRef, displays: &'a [Display]) -> Option<&'a Display> {
    let name = saved.name.as_deref()?;
    let distance = |display: &Display| {
        (display.frame.x - saved.x).powi(2) + (display.frame.y - saved.y).powi(2)
    };
    displays
        .iter()
        .filter(|display| display.name.as_deref() == Some(name))
        .min_by(|a, b| distance(a).total_cmp(&distance(b)))
}

/// The display most of `frame` is on, or the nearest one when it is on none.
pub fn display_of<'a>(frame: &Rect, displays: &'a [Display]) -> Option<&'a Display> {
    let overlapping = displays
        .iter()
        .map(|display| (display, frame.intersect(&display.frame).area()))
        .filter(|(_, area)| *area > 0.0)
        .max_by(|(_, a), (_, b)| a.total_cmp(b))
        .map(|(display, _)| display);
    overlapping.or_else(|| {
        let (cx, cy) = frame.center();
        let distance = |display: &Display| {
            let (dx, dy) = display.frame.center();
            (dx - cx).powi(2) + (dy - cy).powi(2)
        };
        displays
            .iter()
            .min_by(|a, b| distance(a).total_cmp(&distance(b)))
    })
}

/// `value` moved as little as it takes into `[low, high]`; `low` when the
/// range is empty. Never panics, unlike `f64::clamp`.
fn clamp_into(value: f64, low: f64, high: f64) -> f64 {
    if high < low {
        low
    } else {
        value.max(low).min(high)
    }
}

/// Where a remembered window goes on the displays attached now.
///
/// * Its display is still attached but sits elsewhere in the arrangement: the
///   window moves with it.
/// * Its title bar shows on some display, enough to grab it: it goes back
///   exactly where it was — a window spread over two displays included.
/// * Otherwise it is brought onto a display: the one it was on when that one
///   is still attached (pulled inside it), else the primary one (centred).
///   Either way it is shrunk to fit that display's usable area.
///
/// Maximized and fullscreen are kept: they apply on whatever display the
/// normal frame lands on.
pub fn place_on_screen(saved: &WindowBounds, displays: &[Display]) -> WindowBounds {
    if displays.is_empty() {
        return saved.clone();
    }
    let mut frame = saved.frame();
    let home = saved
        .display
        .as_ref()
        .and_then(|was| still_attached(was, displays).map(|now| (was, now)));
    if let Some((was, now)) = home {
        frame.x += now.frame.x - was.frame().x;
        frame.y += now.frame.y - was.frame().y;
    }
    if reachable(&frame, displays) {
        let display = display_of(&frame, displays).map(Display::to_ref);
        return WindowBounds {
            display,
            ..saved.with_frame(frame)
        };
    }
    let Some(target) = home.map(|(_, now)| now).or_else(|| primary(displays)) else {
        return saved.clone();
    };
    let area = target.work_area;
    let width = frame.width.min(area.width);
    let height = frame.height.min(area.height);
    let (x, y) = if home.is_some() {
        (
            clamp_into(frame.x, area.x, area.right() - width),
            clamp_into(frame.y, area.y, area.bottom() - height),
        )
    } else {
        (
            area.x + (area.width - width) / 2.0,
            area.y + (area.height - height) / 2.0,
        )
    };
    WindowBounds {
        display: Some(target.to_ref()),
        ..saved.with_frame(Rect {
            x,
            y,
            width,
            height,
        })
    }
}

/// What a window looks like right now, as read off it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Observed {
    /// Its frame, when it shows its normal one (not maximized, not
    /// fullscreen).
    pub frame: Option<Rect>,
    pub maximized: bool,
    pub fullscreen: bool,
}

/// Fold what a window looks like now into what was remembered of it. A
/// maximized or fullscreen window keeps the normal frame it had before —
/// the one it goes back to — and only the flags change. `None` when there is
/// nothing to remember yet: a window first seen maximized or fullscreen.
pub fn observe(
    previous: Option<&WindowBounds>,
    observed: Observed,
    displays: &[Display],
) -> Option<WindowBounds> {
    match (observed.frame, previous) {
        (Some(frame), _) if frame.is_usable() => Some(WindowBounds {
            x: frame.x,
            y: frame.y,
            width: frame.width,
            height: frame.height,
            maximized: observed.maximized,
            fullscreen: observed.fullscreen,
            display: display_of(&frame, displays).map(Display::to_ref),
        }),
        (_, Some(previous)) => Some(WindowBounds {
            maximized: observed.maximized,
            fullscreen: observed.fullscreen,
            ..previous.clone()
        }),
        (_, None) => None,
    }
}

/// One window as the window-state plugin stores it in `.window-state.json`:
/// physical pixels, outer position, inner size; `prev_x` / `prev_y` hold the
/// position from before it was maximized.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct LegacyWindowState {
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub prev_x: i32,
    pub prev_y: i32,
    pub maximized: bool,
    pub fullscreen: bool,
}

/// A window's bounds as the window-state plugin kept them before the window
/// list kept them itself. The plugin's pixels are physical; they are scaled
/// back by the primary display's factor, which is what its own restore did
/// (it handed them to a window being built on that display). The display is
/// left unknown: [`place_on_screen`] then brings anything that ends up out
/// of reach onto the primary display.
pub fn from_legacy(state: &LegacyWindowState, displays: &[Display]) -> Option<WindowBounds> {
    if state.width == 0 || state.height == 0 {
        return None;
    }
    let scale = primary(displays)
        .map(|display| display.scale)
        .filter(|scale| scale.is_finite() && *scale > 0.0)?;
    let (x, y) = if state.maximized {
        (state.prev_x, state.prev_y)
    } else {
        (state.x, state.y)
    };
    let bounds = WindowBounds {
        x: f64::from(x) / scale,
        y: f64::from(y) / scale,
        width: f64::from(state.width) / scale,
        height: f64::from(state.height) / scale,
        maximized: state.maximized,
        fullscreen: state.fullscreen,
        display: None,
    };
    bounds.is_usable().then_some(bounds)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    /// A MacBook's built-in display: 1728×1117 points, a 37-point menu bar.
    fn laptop() -> Display {
        Display {
            name: Some("Built-in Retina Display".into()),
            frame: rect(0.0, 0.0, 1728.0, 1117.0),
            work_area: rect(0.0, 37.0, 1728.0, 1080.0),
            scale: 2.0,
            primary: true,
        }
    }

    /// An external 2560×1440 display to the right of the laptop.
    fn external_at(x: f64, y: f64) -> Display {
        Display {
            name: Some("DELL U2720Q".into()),
            frame: rect(x, y, 2560.0, 1440.0),
            work_area: rect(x, y + 25.0, 2560.0, 1415.0),
            scale: 1.0,
            primary: false,
        }
    }

    fn bounds_on(display: &Display, x: f64, y: f64, width: f64, height: f64) -> WindowBounds {
        WindowBounds {
            x,
            y,
            width,
            height,
            maximized: false,
            fullscreen: false,
            display: Some(display.to_ref()),
        }
    }

    #[test]
    fn a_window_on_an_attached_display_goes_back_exactly_where_it_was() {
        let displays = [laptop(), external_at(1728.0, 0.0)];
        let saved = bounds_on(&displays[1], 2000.0, 100.0, 1400.0, 900.0);
        assert_eq!(place_on_screen(&saved, &displays), saved);

        let saved = bounds_on(&displays[0], 100.0, 60.0, 1200.0, 800.0);
        assert_eq!(place_on_screen(&saved, &displays), saved);
    }

    #[test]
    fn a_window_spread_over_two_displays_stays_spread() {
        let displays = [laptop(), external_at(1728.0, 0.0)];
        let saved = bounds_on(&displays[0], 1200.0, 100.0, 1400.0, 900.0);
        let placed = place_on_screen(&saved, &displays);
        assert_eq!(placed.frame(), saved.frame());
    }

    #[test]
    fn a_window_whose_display_is_gone_comes_to_the_primary_display() {
        let external = external_at(1728.0, 0.0);
        let saved = bounds_on(&external, 2000.0, 100.0, 1400.0, 900.0);
        let placed = place_on_screen(&saved, &[laptop()]);
        // Centred in the laptop's usable area, same size: it fits.
        assert_eq!(placed.frame(), rect(164.0, 127.0, 1400.0, 900.0));
        assert_eq!(placed.display, Some(laptop().to_ref()));
    }

    #[test]
    fn a_window_too_big_for_the_display_it_lands_on_is_shrunk_to_fit() {
        let external = external_at(1728.0, 0.0);
        let saved = bounds_on(&external, 1800.0, 30.0, 2400.0, 1400.0);
        let placed = place_on_screen(&saved, &[laptop()]);
        assert_eq!(placed.frame(), rect(0.0, 37.0, 1728.0, 1080.0));
    }

    #[test]
    fn a_display_moved_in_the_arrangement_takes_its_windows_with_it() {
        // The external display was right of the laptop; now it is left of it.
        let was = external_at(1728.0, 0.0);
        let saved = bounds_on(&was, 2000.0, 100.0, 1400.0, 900.0);
        let displays = [laptop(), external_at(-2560.0, -200.0)];
        let placed = place_on_screen(&saved, &displays);
        assert_eq!(
            placed.frame(),
            rect(2000.0 - 1728.0 - 2560.0, -100.0, 1400.0, 900.0)
        );
        assert_eq!(placed.display, Some(displays[1].to_ref()));
    }

    #[test]
    fn a_window_pushed_out_of_reach_on_its_own_display_is_pulled_back_in() {
        let displays = [laptop()];
        // Only the bottom few points of the window still show at the top.
        let saved = bounds_on(&displays[0], 300.0, -880.0, 1200.0, 900.0);
        let placed = place_on_screen(&saved, &displays);
        assert_eq!(placed.frame(), rect(300.0, 37.0, 1200.0, 900.0));

        // Off the right edge but for a sliver narrower than a grip.
        let saved = bounds_on(&displays[0], 1680.0, 200.0, 1000.0, 700.0);
        let placed = place_on_screen(&saved, &displays);
        assert_eq!(placed.frame(), rect(728.0, 200.0, 1000.0, 700.0));
    }

    #[test]
    fn a_title_bar_showing_enough_to_grab_is_left_alone() {
        let displays = [laptop()];
        let saved = bounds_on(&displays[0], 1600.0, 200.0, 1000.0, 700.0);
        assert_eq!(place_on_screen(&saved, &displays), saved);
    }

    #[test]
    fn two_displays_of_one_model_are_told_apart_by_where_they_were() {
        let left = external_at(-2560.0, 0.0);
        let right = external_at(1728.0, 0.0);
        let saved = bounds_on(&right, 2000.0, 100.0, 1400.0, 900.0);
        let displays = [left.clone(), laptop(), right.clone()];
        assert_eq!(place_on_screen(&saved, &displays), saved);
        assert_eq!(still_attached(&right.to_ref(), &displays), Some(&right));
        assert_eq!(still_attached(&left.to_ref(), &displays), Some(&left));
    }

    #[test]
    fn maximized_and_fullscreen_survive_a_move() {
        let external = external_at(1728.0, 0.0);
        let saved = WindowBounds {
            maximized: true,
            fullscreen: true,
            ..bounds_on(&external, 2000.0, 100.0, 1400.0, 900.0)
        };
        let placed = place_on_screen(&saved, &[laptop()]);
        assert!(placed.maximized && placed.fullscreen);
    }

    #[test]
    fn with_no_display_known_nothing_moves() {
        let saved = bounds_on(&laptop(), -5000.0, -5000.0, 1200.0, 800.0);
        assert_eq!(place_on_screen(&saved, &[]), saved);
    }

    #[test]
    fn a_window_without_a_display_is_judged_by_where_it_is() {
        let saved = WindowBounds {
            display: None,
            ..bounds_on(&laptop(), 5000.0, 100.0, 1000.0, 700.0)
        };
        let placed = place_on_screen(&saved, &[laptop()]);
        assert_eq!(placed.frame(), rect(364.0, 227.0, 1000.0, 700.0));

        let saved = WindowBounds {
            display: None,
            ..bounds_on(&laptop(), 100.0, 100.0, 1000.0, 700.0)
        };
        let placed = place_on_screen(&saved, &[laptop()]);
        assert_eq!(placed.frame(), saved.frame());
        assert_eq!(placed.display, Some(laptop().to_ref()));
    }

    #[test]
    fn the_display_of_a_frame_is_the_one_most_of_it_is_on() {
        let displays = [laptop(), external_at(1728.0, 0.0)];
        assert_eq!(
            display_of(&rect(1500.0, 100.0, 1000.0, 700.0), &displays),
            Some(&displays[1])
        );
        assert_eq!(
            display_of(&rect(100.0, 100.0, 1000.0, 700.0), &displays),
            Some(&displays[0])
        );
        // On none: the nearest.
        assert_eq!(
            display_of(&rect(-3000.0, 100.0, 1000.0, 700.0), &displays),
            Some(&displays[0])
        );
        assert_eq!(display_of(&rect(0.0, 0.0, 10.0, 10.0), &[]), None);
    }

    #[test]
    fn observing_a_normal_window_takes_its_frame_and_display() {
        let displays = [laptop(), external_at(1728.0, 0.0)];
        let observed = Observed {
            frame: Some(rect(2000.0, 100.0, 1400.0, 900.0)),
            maximized: false,
            fullscreen: false,
        };
        assert_eq!(
            observe(None, observed, &displays),
            Some(bounds_on(&displays[1], 2000.0, 100.0, 1400.0, 900.0))
        );
    }

    #[test]
    fn a_maximized_or_fullscreen_window_keeps_the_frame_it_goes_back_to() {
        let displays = [laptop()];
        let before = bounds_on(&displays[0], 100.0, 60.0, 1200.0, 800.0);
        let maximized = Observed {
            frame: None,
            maximized: true,
            fullscreen: false,
        };
        assert_eq!(
            observe(Some(&before), maximized, &displays),
            Some(WindowBounds {
                maximized: true,
                ..before.clone()
            })
        );
        let fullscreen = Observed {
            frame: None,
            maximized: false,
            fullscreen: true,
        };
        assert_eq!(
            observe(Some(&before), fullscreen, &displays),
            Some(WindowBounds {
                fullscreen: true,
                ..before.clone()
            })
        );
        // First seen maximized: nothing to go back to yet.
        assert_eq!(observe(None, maximized, &displays), None);
        // A frame that cannot be built with is not taken.
        let empty = Observed {
            frame: Some(rect(0.0, 0.0, 0.0, 0.0)),
            maximized: false,
            fullscreen: false,
        };
        assert_eq!(observe(Some(&before), empty, &displays), Some(before));
    }

    #[test]
    fn the_plugins_physical_pixels_are_scaled_by_the_primary_display() {
        // As the plugin stored `main` on a Retina laptop.
        let legacy = LegacyWindowState {
            width: 2584,
            height: 2100,
            x: 436,
            y: 100,
            prev_x: 1012,
            prev_y: 276,
            maximized: false,
            fullscreen: false,
        };
        assert_eq!(
            from_legacy(&legacy, &[laptop()]),
            Some(WindowBounds {
                x: 218.0,
                y: 50.0,
                width: 1292.0,
                height: 1050.0,
                maximized: false,
                fullscreen: false,
                display: None,
            })
        );
        // Maximized: the position from before it was.
        let maximized = LegacyWindowState {
            maximized: true,
            ..legacy.clone()
        };
        let bounds = from_legacy(&maximized, &[laptop()]).unwrap();
        assert_eq!((bounds.x, bounds.y), (506.0, 138.0));
        assert!(bounds.maximized);
        // Never sized (the plugin's placeholder), or no display to scale by.
        assert_eq!(
            from_legacy(&LegacyWindowState::default(), &[laptop()]),
            None
        );
        assert_eq!(from_legacy(&legacy, &[]), None);
    }

    #[test]
    fn the_plugin_file_reads_as_written() {
        let raw = r#"{"main":{"width":2584,"height":2100,"x":436,"y":100,"prev_x":1012,
            "prev_y":276,"maximized":false,"visible":true,"decorated":true,"fullscreen":false}}"#;
        let parsed: std::collections::HashMap<String, LegacyWindowState> =
            serde_json::from_str(raw).unwrap();
        assert_eq!(parsed["main"].width, 2584);
        assert_eq!(parsed["main"].prev_y, 276);
    }

    #[test]
    fn bounds_read_back_as_written() {
        let saved = bounds_on(&laptop(), 218.0, 50.0, 1292.0, 1050.0);
        let raw = serde_json::to_string(&saved).unwrap();
        assert_eq!(
            raw,
            r#"{"x":218.0,"y":50.0,"width":1292.0,"height":1050.0,"maximized":false,"fullscreen":false,"display":{"name":"Built-in Retina Display","x":0.0,"y":0.0,"width":1728.0,"height":1117.0,"scale":2.0}}"#
        );
        assert_eq!(serde_json::from_str::<WindowBounds>(&raw).unwrap(), saved);
        // Older or partial entries: the flags and the display are optional.
        let bare: WindowBounds =
            serde_json::from_str(r#"{"x":1,"y":2,"width":3,"height":4}"#).unwrap();
        assert!(!bare.maximized && !bare.fullscreen && bare.display.is_none());
    }
}
