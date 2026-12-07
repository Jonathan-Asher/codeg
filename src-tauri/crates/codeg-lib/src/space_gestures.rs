//! Space gestures from the native side: the two-finger sideways swipe over a
//! workspace window's sidebar, with the trackpad's real phases, and the
//! mouse's back and forward buttons (macOS).
//!
//! A page gets a trackpad gesture as plain wheel events: it cannot tell the
//! fingers from the momentum that follows their lift, nor when they lifted.
//! An `NSEvent` local monitor sees every scroll event before the window does,
//! phases included. Each workspace window tells this module where its sidebar
//! is ([`set_space_swipe_region`]); a gesture that starts there and goes
//! mostly sideways is forwarded to that window as [`SPACE_SWIPE_EVENT`]s —
//! began, changed, ended or cancelled, then momentum once after the lift,
//! which the page ignores. Nothing is taken from the window: the page still
//! gets every scroll event it always did.
//!
//! A scroll without phases (a mouse wheel, such as the thumb wheel of a
//! Logitech MX) that goes sideways over the sidebar is forwarded as `wheel`,
//! for the page to track the way it tracks a browser's wheel events.
//!
//! The mouse's back and forward buttons (`buttonNumber` 3 and 4) pressed over
//! a workspace window's own page are forwarded as [`SPACE_NAV_BUTTON_EVENT`]
//! and taken from the page, which would otherwise see a press of a button it
//! may report as the middle one. Over a built-in browser page they go on
//! untouched: that page's history is theirs. A window turns the buttons on and
//! off with [`set_space_mouse_buttons`] (Settings › Shortcuts).
//!
//! The same two-finger swipe over a conversation tab's content goes back and
//! forward in that tab, as in Safari. A window tells this module where its
//! conversation column is ([`set_tab_swipe_region`]); a gesture that starts
//! there and goes clearly sideways — more so than over the sidebar, since the
//! content scrolls up and down — is forwarded as [`TAB_SWIPE_EVENT`]s, with
//! the same phases. A wheel without phases over the content stays the page's
//! (it scrolls wide code blocks and tables sideways).
//!
//! A sideways swipe that starts over a workspace window outside both regions
//! (the tab strip, a side panel — or a sidebar whose region was left behind
//! where it used to be) goes to no one. The log notes it, at most once per
//! [`STRAY_LOG_EVERY`], with the regions the window gave, so a swipe that did
//! nothing can be told apart afterwards.
//!
//! Elsewhere than macOS every command answers that there is no native
//! support, and the page falls back to its wheel events and its own mouse
//! events.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::app_error::AppCommandError;
use crate::commands::workspace_window_kind::WorkspaceWindow;

/// The swipe, for the window it happens in. Mirrored by
/// `SPACE_SWIPE_EVENT` in `src/lib/space-swipe/native.ts`.
pub const SPACE_SWIPE_EVENT: &str = "space-gesture://swipe";

/// A back or forward button pressed over a window's own page. Mirrored by
/// `SPACE_NAV_BUTTON_EVENT` in `src/lib/space-swipe/native.ts`.
pub const SPACE_NAV_BUTTON_EVENT: &str = "space-gesture://button";

/// The swipe over a conversation tab's content (back / forward in the tab).
/// Mirrored by `TAB_SWIPE_EVENT` in `src/lib/tab-swipe/native.ts`.
pub const TAB_SWIPE_EVENT: &str = "space-gesture://tab-swipe";

/// Travel, in CSS pixels, a gesture makes before it is read as sideways or
/// not.
const DECIDE_DISTANCE: f64 = 6.0;

/// A gesture is sideways when its horizontal travel is at least this many
/// times its vertical travel.
const HORIZONTAL_RATIO: f64 = 1.2;

/// Over the content, which scrolls up and down under the same fingers, a
/// gesture goes further and much more sideways before it is ours.
const CONTENT_DECIDE_DISTANCE: f64 = 10.0;
const CONTENT_HORIZONTAL_RATIO: f64 = 2.0;

/// CSS pixels of one line of a wheel that scrolls by lines (no precise
/// deltas).
const LINE_PX: f64 = 12.0;

/// Where a gesture started: the sidebar (spaces) or a conversation tab's
/// content (back / forward in the tab).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SwipeRegion {
    #[default]
    Sidebar,
    Content,
}

impl SwipeRegion {
    fn decide_distance(self) -> f64 {
        match self {
            SwipeRegion::Sidebar => DECIDE_DISTANCE,
            SwipeRegion::Content => CONTENT_DECIDE_DISTANCE,
        }
    }

    fn horizontal_ratio(self) -> f64 {
        match self {
            SwipeRegion::Sidebar => HORIZONTAL_RATIO,
            SwipeRegion::Content => CONTENT_HORIZONTAL_RATIO,
        }
    }
}

/// One phase of a trackpad gesture (`NSEventPhase`), or none: a mouse wheel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    None,
    MayBegin,
    Began,
    Stationary,
    Changed,
    Ended,
    Cancelled,
}

impl Phase {
    /// The phase an `NSEventPhase` value names (its bits; one is set).
    pub fn from_bits(bits: usize) -> Phase {
        if bits & 0x1 != 0 {
            Phase::Began
        } else if bits & 0x2 != 0 {
            Phase::Stationary
        } else if bits & 0x4 != 0 {
            Phase::Changed
        } else if bits & 0x8 != 0 {
            Phase::Ended
        } else if bits & 0x10 != 0 {
            Phase::Cancelled
        } else if bits & 0x20 != 0 {
            Phase::MayBegin
        } else {
            Phase::None
        }
    }
}

/// One scroll event, read for the page: `dx` in CSS pixels, positive toward
/// the next space — the way the fingers go, whatever the system's "natural
/// scrolling" says (see [`travel_of`]).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ScrollSample {
    pub phase: Phase,
    pub momentum: Phase,
    pub dx: f64,
    pub dy: f64,
}

/// What the page is told.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SwipeKind {
    /// A sideways gesture over the sidebar started; `dx` is its travel so far.
    Began,
    Changed,
    /// The fingers lifted.
    Ended,
    /// The system called the gesture off.
    Cancelled,
    /// The momentum after the lift started (once per gesture).
    Momentum,
    /// A sideways step of a wheel without phases.
    Wheel,
}

/// A forwarded event, before it is addressed.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Forward {
    pub kind: SwipeKind,
    pub dx: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum State {
    Idle,
    /// Fingers down over the sidebar, not yet clearly sideways or not.
    Deciding {
        dx: f64,
        dy: f64,
    },
    /// A sideways gesture the page is tracking.
    Tracking,
    /// The fingers lifted from a tracked gesture: its momentum may follow.
    Lifted,
    /// A gesture that is not ours (it started elsewhere, or went up/down).
    Ignoring,
    /// Fingers down outside every region, not yet clearly sideways or not:
    /// never the page's, but a sideways one is noted ([`SwipeClassifier::take_stray`]).
    Stray {
        dx: f64,
        dy: f64,
    },
}

/// Reads the scroll events of one window's gestures into what the page needs.
#[derive(Debug)]
pub struct SwipeClassifier {
    state: State,
    /// Where the latest gesture started.
    region: SwipeRegion,
    /// The latest gesture started outside every region and went sideways:
    /// the page was never told (see [`SwipeClassifier::take_stray`]).
    stray: bool,
}

impl Default for SwipeClassifier {
    fn default() -> Self {
        Self::new()
    }
}

impl SwipeClassifier {
    pub fn new() -> Self {
        Self {
            state: State::Idle,
            region: SwipeRegion::Sidebar,
            stray: false,
        }
    }

    /// Whether a gesture that started outside every region has just been
    /// read as sideways (once per gesture): a swipe that did nothing, which
    /// the log notes in case a region the page reported is not where it is.
    pub fn take_stray(&mut self) -> bool {
        std::mem::take(&mut self.stray)
    }

    /// Whether the gesture under way is one the page tracks.
    pub fn is_tracking(&self) -> bool {
        self.state == State::Tracking
    }

    /// Where the latest gesture started: what its forwards are about. A
    /// wheel step is always the sidebar's.
    pub fn region(&self) -> SwipeRegion {
        self.region
    }

    /// Read one event, with the sidebar the only region.
    pub fn feed(
        &mut self,
        sample: ScrollSample,
        over_sidebar: impl FnOnce() -> bool,
    ) -> Option<Forward> {
        self.feed_in(sample, || over_sidebar().then_some(SwipeRegion::Sidebar))
    }

    /// Read one event. `region_at` (the region under the pointer, if any) is
    /// asked only when a gesture (or a wheel step) starts: a gesture that
    /// started over a region stays its own wherever the pointer goes.
    pub fn feed_in(
        &mut self,
        sample: ScrollSample,
        region_at: impl FnOnce() -> Option<SwipeRegion>,
    ) -> Option<Forward> {
        if sample.momentum != Phase::None {
            // After the lift: the page tracks the fingers only.
            if sample.momentum == Phase::Began && self.state == State::Lifted {
                self.state = State::Idle;
                return Some(Forward {
                    kind: SwipeKind::Momentum,
                    dx: sample.dx,
                });
            }
            return None;
        }
        match sample.phase {
            Phase::None => {
                // A wheel without phases: each step stands alone.
                if self.state == State::Tracking {
                    return None;
                }
                let sideways =
                    sample.dx != 0.0 && sample.dx.abs() >= sample.dy.abs() * HORIZONTAL_RATIO;
                (sideways && region_at() == Some(SwipeRegion::Sidebar)).then_some(Forward {
                    kind: SwipeKind::Wheel,
                    dx: sample.dx,
                })
            }
            Phase::MayBegin | Phase::Stationary => None,
            Phase::Began => {
                self.stray = false;
                self.state = match region_at() {
                    Some(region) => {
                        self.region = region;
                        State::Deciding {
                            dx: sample.dx,
                            dy: sample.dy,
                        }
                    }
                    None => State::Stray {
                        dx: sample.dx,
                        dy: sample.dy,
                    },
                };
                self.decide()
            }
            Phase::Changed => match self.state {
                State::Deciding { dx, dy } => {
                    self.state = State::Deciding {
                        dx: dx + sample.dx,
                        dy: dy + sample.dy,
                    };
                    self.decide()
                }
                State::Stray { dx, dy } => {
                    self.state = State::Stray {
                        dx: dx + sample.dx,
                        dy: dy + sample.dy,
                    };
                    self.decide()
                }
                State::Tracking => Some(Forward {
                    kind: SwipeKind::Changed,
                    dx: sample.dx,
                }),
                _ => None,
            },
            Phase::Ended => {
                let was = self.state;
                self.state = if was == State::Tracking {
                    State::Lifted
                } else {
                    State::Idle
                };
                (was == State::Tracking).then_some(Forward {
                    kind: SwipeKind::Ended,
                    dx: sample.dx,
                })
            }
            Phase::Cancelled => {
                let was = self.state;
                self.state = State::Idle;
                (was == State::Tracking).then_some(Forward {
                    kind: SwipeKind::Cancelled,
                    dx: 0.0,
                })
            }
        }
    }

    fn decide(&mut self) -> Option<Forward> {
        if let State::Stray { dx, dy } = self.state {
            // Read the way a sidebar gesture would be.
            if dx.abs() + dy.abs() >= DECIDE_DISTANCE {
                self.stray = dx.abs() >= dy.abs() * HORIZONTAL_RATIO;
                self.state = State::Ignoring;
            }
            return None;
        }
        let State::Deciding { dx, dy } = self.state else {
            return None;
        };
        if dx.abs() + dy.abs() < self.region.decide_distance() {
            return None;
        }
        if dx.abs() >= dy.abs() * self.region.horizontal_ratio() {
            self.state = State::Tracking;
            Some(Forward {
                kind: SwipeKind::Began,
                dx,
            })
        } else {
            self.state = State::Ignoring;
            None
        }
    }
}

/// A scroll delta, in points, as the page's travel: positive toward the next
/// space, which is the fingers going left. With "natural scrolling" on (the
/// direction inverted from the device) the delta goes the way the fingers do,
/// so it is turned around; with it off it already goes against them.
pub fn travel_of(scrolling_delta: f64, inverted_from_device: bool) -> f64 {
    if inverted_from_device {
        -scrolling_delta
    } else {
        scrolling_delta
    }
}

/// A scroll delta in CSS pixels: `precise` deltas are points, the others
/// lines.
pub fn delta_px(delta: f64, precise: bool, css_per_point: f64) -> f64 {
    if precise {
        delta * css_per_point
    } else {
        delta * LINE_PX
    }
}

/// The space step a mouse button asks for: back (`buttonNumber` 3) the
/// previous space, forward (4) the next one.
pub fn side_button_step(button_number: isize) -> Option<i8> {
    match button_number {
        3 => Some(-1),
        4 => Some(1),
        _ => None,
    }
}

/// A rectangle of the page, in CSS pixels from its top left.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize)]
pub struct CssRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl CssRect {
    pub fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x < self.x + self.width && y >= self.y && y < self.y + self.height
    }
}

/// CSS pixels per point of a page `viewport_width` CSS pixels wide shown in a
/// view `view_width` points wide (the page's zoom); 1 when either is unknown.
pub fn css_per_point(viewport_width: f64, view_width: f64) -> f64 {
    if viewport_width > 0.0 && view_width > 0.0 {
        viewport_width / view_width
    } else {
        1.0
    }
}

/// A region for a log line: `x,y wxh` in CSS pixels, or `none`.
pub fn region_text(region: Option<CssRect>) -> String {
    match region {
        Some(r) => format!("{:.0},{:.0} {:.0}x{:.0}", r.x, r.y, r.width, r.height),
        None => "none".to_string(),
    }
}

/// At most one stray-swipe line per this long (the rest are counted).
pub const STRAY_LOG_EVERY: std::time::Duration = std::time::Duration::from_secs(20);

/// Paces the log line for a sideways swipe that began outside every region:
/// one per [`STRAY_LOG_EVERY`], with how many were left out since.
#[derive(Debug, Default)]
pub struct StrayLog {
    last: Option<std::time::Instant>,
    skipped: u32,
}

impl StrayLog {
    /// Whether a line may be written at `now`: `Some(skipped)` (the strays
    /// left out since the last line), or `None` (counted instead).
    pub fn admit(&mut self, now: std::time::Instant) -> Option<u32> {
        if self
            .last
            .is_some_and(|last| now.duration_since(last) < STRAY_LOG_EVERY)
        {
            self.skipped += 1;
            return None;
        }
        self.last = Some(now);
        Some(std::mem::take(&mut self.skipped))
    }
}

/// What a workspace window told this module (read by the macOS monitor).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Default)]
struct WindowEntry {
    /// Its `NSWindow`, as a pointer (how an event names its window).
    ns_window: usize,
    region: Option<CssRect>,
    /// The conversation column (the tab swipe's region).
    content_region: Option<CssRect>,
    viewport_width: f64,
    mouse_buttons: bool,
}

static WINDOWS: Mutex<Option<HashMap<String, WindowEntry>>> = Mutex::new(None);

fn with_windows<T>(f: impl FnOnce(&mut HashMap<String, WindowEntry>) -> T) -> T {
    let mut guard = WINDOWS.lock().unwrap_or_else(|e| e.into_inner());
    f(guard.get_or_insert_with(HashMap::new))
}

/// A workspace window is gone: forget what it told us.
pub fn forget_window(label: &str) {
    with_windows(|windows| {
        windows.remove(label);
    });
}

/// The answer to both commands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceGestureSupport {
    /// The native side forwards the swipe and the buttons in this app.
    pub native: bool,
}

fn update_entry(
    window: &tauri::WebviewWindow,
    update: impl FnOnce(&mut WindowEntry),
) -> Result<SpaceGestureSupport, AppCommandError> {
    let label = window.label().to_string();
    if WorkspaceWindow::from_label(&label).is_none() {
        return Err(AppCommandError::invalid_input(format!(
            "{label} is not a workspace window"
        )));
    }
    #[cfg(target_os = "macos")]
    let ns_window = window.ns_window().map(|ptr| ptr as usize).unwrap_or(0);
    #[cfg(not(target_os = "macos"))]
    let ns_window = 0usize;
    with_windows(|windows| {
        let entry = windows.entry(label).or_default();
        entry.ns_window = ns_window;
        update(entry);
    });
    Ok(SpaceGestureSupport {
        native: native_supported(),
    })
}

fn native_supported() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::installed()
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// The calling workspace window's sidebar is at `region` (`None`: it has
/// none on screen), in a page `viewport_width` CSS pixels wide.
#[tauri::command]
pub fn set_space_swipe_region(
    window: tauri::WebviewWindow,
    region: Option<CssRect>,
    viewport_width: f64,
) -> Result<SpaceGestureSupport, AppCommandError> {
    update_entry(&window, |entry| {
        entry.region = region;
        entry.viewport_width = viewport_width;
    })
}

/// The calling workspace window's conversation column is at `region` (`None`:
/// none on screen), in a page `viewport_width` CSS pixels wide: a sideways
/// swipe that starts there goes back and forward in the tab under it.
#[tauri::command]
pub fn set_tab_swipe_region(
    window: tauri::WebviewWindow,
    region: Option<CssRect>,
    viewport_width: f64,
) -> Result<SpaceGestureSupport, AppCommandError> {
    update_entry(&window, |entry| {
        entry.content_region = region;
        entry.viewport_width = viewport_width;
    })
}

/// Whether the mouse's back and forward buttons switch the calling window's
/// space.
#[tauri::command]
pub fn set_space_mouse_buttons(
    window: tauri::WebviewWindow,
    enabled: bool,
    viewport_width: f64,
) -> Result<SpaceGestureSupport, AppCommandError> {
    update_entry(&window, |entry| {
        entry.mouse_buttons = enabled;
        entry.viewport_width = viewport_width;
    })
}

/// Install the event monitor (macOS; elsewhere nothing). Main thread, once.
pub fn install(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    macos::install(app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

#[cfg(target_os = "macos")]
mod macos {
    use std::cell::{Cell, RefCell};
    use std::ptr::NonNull;
    use std::sync::OnceLock;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventType, NSView, NSWindow};
    use objc2_foundation::NSPoint;
    use serde::Serialize;
    use tauri::{AppHandle, Emitter};

    use super::*;

    static APP: OnceLock<AppHandle> = OnceLock::new();

    thread_local! {
        static CLASSIFIER: RefCell<SwipeClassifier> = RefCell::new(SwipeClassifier::new());
        /// The window the gesture under way belongs to.
        static GESTURE_WINDOW: RefCell<Option<String>> = const { RefCell::new(None) };
        /// A back / forward button whose press was taken from the page: its
        /// release goes too.
        static TAKEN_BUTTON: Cell<Option<isize>> = const { Cell::new(None) };
        /// The monitor, kept for the life of the app.
        static MONITOR: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
        /// Paces the stray-swipe line.
        static STRAY_LOG: RefCell<StrayLog> = RefCell::new(StrayLog::default());
        /// Where the gesture under way began (CSS pixels).
        static STRAY_AT: Cell<(f64, f64)> = const { Cell::new((0.0, 0.0)) };
    }

    pub(super) fn installed() -> bool {
        APP.get().is_some()
    }

    #[derive(Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SwipePayload {
        /// The workspace window it is for: every webview hears the event, and
        /// this is what the listener checks.
        window: String,
        kind: SwipeKind,
        dx: f64,
        /// Where a gesture began (CSS pixels), for the page to check what is
        /// under it.
        x: Option<f64>,
        y: Option<f64>,
        /// The event's time, in milliseconds on the system's clock.
        t: f64,
    }

    #[derive(Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ButtonPayload {
        window: String,
        button: isize,
        x: f64,
        y: f64,
    }

    pub(super) fn install(app: &AppHandle) {
        if MainThreadMarker::new().is_none() || APP.get().is_some() {
            return;
        }
        let _ = APP.set(app.clone());
        let mask =
            NSEventMask::ScrollWheel | NSEventMask::OtherMouseDown | NSEventMask::OtherMouseUp;
        let block = RcBlock::new(|event: NonNull<NSEvent>| -> *mut NSEvent {
            // SAFETY: AppKit hands the monitor a live event, on the main
            // thread, for the length of this call.
            let ev = unsafe { event.as_ref() };
            let taken = match ev.r#type() {
                NSEventType::ScrollWheel => {
                    on_scroll(ev);
                    false
                }
                NSEventType::OtherMouseDown => on_button(ev, true),
                NSEventType::OtherMouseUp => on_button(ev, false),
                _ => false,
            };
            if taken {
                std::ptr::null_mut()
            } else {
                event.as_ptr()
            }
        });
        // SAFETY: the block returns the event it was given or null.
        let monitor =
            unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &block) };
        if monitor.is_none() {
            tracing::warn!("[space-gestures] the event monitor could not be installed");
        }
        MONITOR.with(|m| *m.borrow_mut() = monitor);
    }

    /// The workspace window `window` is, and what it told us.
    fn entry_of(window: &NSWindow) -> Option<(String, WindowEntry)> {
        let pointer = window as *const NSWindow as usize;
        with_windows(|windows| {
            windows
                .iter()
                .find(|(_, entry)| entry.ns_window == pointer && pointer != 0)
                .map(|(label, entry)| (label.clone(), entry.clone()))
        })
    }

    /// `event`'s location in its window's content view, top-left origin, in
    /// points; and that view's width.
    fn location_in_content(event: &NSEvent, window: &NSWindow) -> Option<(NSPoint, f64)> {
        let content = window.contentView()?;
        let point = content.convertPoint_fromView(event.locationInWindow(), None);
        let bounds = content.bounds();
        let y = if content.isFlipped() {
            point.y
        } else {
            bounds.size.height - point.y
        };
        Some((NSPoint::new(point.x, y), bounds.size.width))
    }

    fn on_scroll(event: &NSEvent) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let Some(window) = event.window(mtm) else {
            return;
        };
        let phase = Phase::from_bits(event.phase().0);
        let momentum = Phase::from_bits(event.momentumPhase().0);
        let tracking = CLASSIFIER.with(|c| c.borrow().is_tracking());
        // Cheap way out for the common case: scrolling anywhere else.
        let entry = entry_of(&window);
        let Some((label, entry)) = entry else {
            if tracking && phase != Phase::None {
                // The gesture's window is gone from our list: let it end.
                CLASSIFIER.with(|c| *c.borrow_mut() = SwipeClassifier::new());
            }
            return;
        };
        let Some((location, view_width)) = location_in_content(event, &window) else {
            return;
        };
        let scale = css_per_point(entry.viewport_width, view_width);
        let precise = event.hasPreciseScrollingDeltas();
        let inverted = event.isDirectionInvertedFromDevice();
        let sample = ScrollSample {
            phase,
            momentum,
            dx: travel_of(delta_px(event.scrollingDeltaX(), precise, scale), inverted),
            dy: delta_px(event.scrollingDeltaY(), precise, scale),
        };
        let x = location.x * scale;
        let y = location.y * scale;
        let region = entry.region;
        let content_region = entry.content_region;
        let (forward, swipe_region, stray) = CLASSIFIER.with(|c| {
            let mut c = c.borrow_mut();
            let forward = c.feed_in(sample, || {
                if region.is_some_and(|r| r.contains(x, y)) {
                    Some(SwipeRegion::Sidebar)
                } else if content_region.is_some_and(|r| r.contains(x, y)) {
                    Some(SwipeRegion::Content)
                } else {
                    None
                }
            });
            (forward, c.region(), c.take_stray())
        });
        if phase == Phase::Began {
            GESTURE_WINDOW.with(|w| *w.borrow_mut() = Some(label.clone()));
            STRAY_AT.with(|at| at.set((x, y)));
        }
        if stray {
            // A sideways swipe the page never heard of: over the tab strip or
            // a side panel it is meant to be, but over the sidebar it means
            // the region the page reported is not where the sidebar is.
            let admitted = STRAY_LOG.with(|log| log.borrow_mut().admit(std::time::Instant::now()));
            if let Some(skipped) = admitted {
                let (sx, sy) = STRAY_AT.with(|at| at.get());
                tracing::info!(
                    "[space-gestures] sideways swipe outside the swipe regions: window={label} at={sx:.0},{sy:.0} sidebar={} content={} viewport={:.0} view={view_width:.0}{}",
                    region_text(region),
                    region_text(content_region),
                    entry.viewport_width,
                    if skipped > 0 {
                        format!(" (+{skipped} more since the last line)")
                    } else {
                        String::new()
                    }
                );
            }
        }
        let Some(forward) = forward else {
            return;
        };
        let target = if forward.kind == SwipeKind::Wheel {
            Some(label)
        } else {
            GESTURE_WINDOW.with(|w| w.borrow().clone())
        };
        let Some(target) = target else {
            return;
        };
        let began = matches!(forward.kind, SwipeKind::Began | SwipeKind::Wheel);
        let payload = SwipePayload {
            window: target.clone(),
            kind: forward.kind,
            dx: forward.dx,
            x: began.then_some(x),
            y: began.then_some(y),
            t: event.timestamp() * 1000.0,
        };
        let event_name = if forward.kind != SwipeKind::Wheel && swipe_region == SwipeRegion::Content
        {
            TAB_SWIPE_EVENT
        } else {
            SPACE_SWIPE_EVENT
        };
        if let Some(app) = APP.get() {
            if let Err(err) = app.emit_to(target.as_str(), event_name, payload) {
                tracing::debug!("[space-gestures] swipe not delivered to {target}: {err}");
            }
        }
    }

    /// Whether the view under `event` belongs to a built-in browser page.
    fn over_browser_page(event: &NSEvent, window: &NSWindow) -> bool {
        let Some(content) = window.contentView() else {
            return false;
        };
        // `hitTest:` takes a point in the view's superview.
        // SAFETY: main thread; the content view is alive while its window is.
        let parent = unsafe { content.superview() };
        let point = match parent.as_deref() {
            Some(parent) => parent.convertPoint_fromView(event.locationInWindow(), None),
            None => event.locationInWindow(),
        };
        let Some(hit) = content.hitTest(point) else {
            return false;
        };
        let mut chain = Vec::new();
        let mut view: Retained<NSView> = hit;
        loop {
            chain.push(Retained::as_ptr(&view) as usize);
            // SAFETY: main thread; a view in the window's hierarchy.
            match unsafe { view.superview() } {
                Some(parent) => view = parent,
                None => break,
            }
        }
        is_browser_surface(&chain)
    }

    #[cfg(feature = "browser-child")]
    fn is_browser_surface(chain: &[usize]) -> bool {
        crate::browser::surface_child::is_surface_view_chain(chain)
    }

    #[cfg(not(feature = "browser-child"))]
    fn is_browser_surface(_chain: &[usize]) -> bool {
        false
    }

    /// A back / forward button: true when it is taken from the page.
    fn on_button(event: &NSEvent, down: bool) -> bool {
        let number = event.buttonNumber();
        if side_button_step(number).is_none() {
            return false;
        }
        if !down {
            // Its press was taken: so is its release.
            return TAKEN_BUTTON.with(|taken| {
                if taken.get() == Some(number) {
                    taken.set(None);
                    true
                } else {
                    false
                }
            });
        }
        let Some(mtm) = MainThreadMarker::new() else {
            return false;
        };
        let Some(window) = event.window(mtm) else {
            return false;
        };
        let Some((label, entry)) = entry_of(&window) else {
            return false;
        };
        if !entry.mouse_buttons || over_browser_page(event, &window) {
            return false;
        }
        let Some((location, view_width)) = location_in_content(event, &window) else {
            return false;
        };
        let scale = css_per_point(entry.viewport_width, view_width);
        let payload = ButtonPayload {
            window: label.clone(),
            button: number,
            x: location.x * scale,
            y: location.y * scale,
        };
        let Some(app) = APP.get() else {
            return false;
        };
        if let Err(err) = app.emit_to(label.as_str(), SPACE_NAV_BUTTON_EVENT, payload) {
            tracing::debug!("[space-gestures] button not delivered to {label}: {err}");
            return false;
        }
        TAKEN_BUTTON.with(|taken| taken.set(Some(number)));
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(phase: Phase, dx: f64, dy: f64) -> ScrollSample {
        ScrollSample {
            phase,
            momentum: Phase::None,
            dx,
            dy,
        }
    }

    fn momentum(phase: Phase, dx: f64) -> ScrollSample {
        ScrollSample {
            phase: Phase::None,
            momentum: phase,
            dx,
            dy: 0.0,
        }
    }

    fn kinds(
        classifier: &mut SwipeClassifier,
        samples: &[ScrollSample],
        over: bool,
    ) -> Vec<SwipeKind> {
        samples
            .iter()
            .filter_map(|s| classifier.feed(*s, || over))
            .map(|f| f.kind)
            .collect()
    }

    #[test]
    fn phases_are_read_from_their_bits() {
        assert_eq!(Phase::from_bits(0), Phase::None);
        assert_eq!(Phase::from_bits(1), Phase::Began);
        assert_eq!(Phase::from_bits(2), Phase::Stationary);
        assert_eq!(Phase::from_bits(4), Phase::Changed);
        assert_eq!(Phase::from_bits(8), Phase::Ended);
        assert_eq!(Phase::from_bits(16), Phase::Cancelled);
        assert_eq!(Phase::from_bits(32), Phase::MayBegin);
    }

    #[test]
    fn a_sideways_gesture_over_the_sidebar_is_tracked_from_its_first_travel() {
        let mut c = SwipeClassifier::new();
        let began = c.feed(sample(Phase::Began, 2.0, 0.0), || true);
        assert_eq!(began, None, "too little travel to tell yet");
        let decided = c.feed(sample(Phase::Changed, 5.0, 1.0), || true).unwrap();
        assert_eq!(decided.kind, SwipeKind::Began);
        // Everything travelled so far, so the page follows the fingers 1:1.
        assert_eq!(decided.dx, 7.0);
        let changed = c.feed(sample(Phase::Changed, 10.0, 0.0), || true).unwrap();
        assert_eq!(
            changed,
            Forward {
                kind: SwipeKind::Changed,
                dx: 10.0
            }
        );
        let ended = c.feed(sample(Phase::Ended, 0.0, 0.0), || true).unwrap();
        assert_eq!(ended.kind, SwipeKind::Ended);
    }

    #[test]
    fn a_vertical_gesture_is_left_alone() {
        let mut c = SwipeClassifier::new();
        let got = kinds(
            &mut c,
            &[
                sample(Phase::Began, 1.0, 3.0),
                sample(Phase::Changed, 2.0, 8.0),
                sample(Phase::Changed, 9.0, 1.0),
                sample(Phase::Ended, 0.0, 0.0),
            ],
            true,
        );
        assert!(got.is_empty(), "{got:?}");
    }

    #[test]
    fn a_diagonal_gesture_must_be_clearly_sideways() {
        let mut c = SwipeClassifier::new();
        // 45°: not sideways enough.
        let got = kinds(
            &mut c,
            &[
                sample(Phase::Began, 4.0, 4.0),
                sample(Phase::Changed, 4.0, 4.0),
            ],
            true,
        );
        assert!(got.is_empty());
    }

    #[test]
    fn a_gesture_that_starts_outside_the_sidebar_is_not_ours() {
        let mut c = SwipeClassifier::new();
        let got = kinds(
            &mut c,
            &[
                sample(Phase::Began, 10.0, 0.0),
                sample(Phase::Changed, 10.0, 0.0),
                sample(Phase::Ended, 0.0, 0.0),
            ],
            false,
        );
        assert!(got.is_empty());
    }

    #[test]
    fn the_region_is_asked_only_when_a_gesture_begins() {
        let mut c = SwipeClassifier::new();
        assert!(c.feed(sample(Phase::Began, 8.0, 0.0), || true).is_some());
        // The pointer left the sidebar mid-gesture: still ours.
        let changed = c.feed(sample(Phase::Changed, 8.0, 0.0), || panic!("asked again"));
        assert_eq!(changed.unwrap().kind, SwipeKind::Changed);
    }

    #[test]
    fn momentum_is_announced_once_and_never_tracked() {
        let mut c = SwipeClassifier::new();
        let got = kinds(
            &mut c,
            &[
                sample(Phase::Began, 12.0, 0.0),
                sample(Phase::Changed, 20.0, 0.0),
                sample(Phase::Ended, 0.0, 0.0),
                momentum(Phase::Began, 18.0),
                momentum(Phase::Changed, 15.0),
                momentum(Phase::Changed, 12.0),
                momentum(Phase::Ended, 0.0),
            ],
            true,
        );
        assert_eq!(
            got,
            vec![
                SwipeKind::Began,
                SwipeKind::Changed,
                SwipeKind::Ended,
                SwipeKind::Momentum
            ]
        );
    }

    #[test]
    fn momentum_of_a_gesture_that_was_not_ours_says_nothing() {
        let mut c = SwipeClassifier::new();
        let got = kinds(
            &mut c,
            &[
                sample(Phase::Began, 0.0, 12.0),
                sample(Phase::Ended, 0.0, 0.0),
                momentum(Phase::Began, 0.0),
            ],
            true,
        );
        assert!(got.is_empty());
    }

    #[test]
    fn a_cancelled_gesture_is_reported_and_ends() {
        let mut c = SwipeClassifier::new();
        let got = kinds(
            &mut c,
            &[
                sample(Phase::Began, 10.0, 0.0),
                sample(Phase::Cancelled, 0.0, 0.0),
                sample(Phase::Changed, 10.0, 0.0),
            ],
            true,
        );
        assert_eq!(got, vec![SwipeKind::Began, SwipeKind::Cancelled]);
    }

    #[test]
    fn a_short_touch_that_never_decided_ends_quietly() {
        let mut c = SwipeClassifier::new();
        let got = kinds(
            &mut c,
            &[
                sample(Phase::Began, 1.0, 0.0),
                sample(Phase::Ended, 0.0, 0.0),
            ],
            true,
        );
        assert!(got.is_empty());
    }

    #[test]
    fn a_wheel_without_phases_steps_sideways_over_the_sidebar_only() {
        let mut c = SwipeClassifier::new();
        let step = c.feed(sample(Phase::None, 4.0, 0.0), || true).unwrap();
        assert_eq!(
            step,
            Forward {
                kind: SwipeKind::Wheel,
                dx: 4.0
            }
        );
        assert_eq!(c.feed(sample(Phase::None, 4.0, 0.0), || false), None);
        assert_eq!(c.feed(sample(Phase::None, 0.0, 4.0), || true), None);
    }

    #[test]
    fn travel_follows_the_fingers_whatever_natural_scrolling_says() {
        // Fingers going left: with natural scrolling the delta is negative.
        assert_eq!(travel_of(-10.0, true), 10.0);
        // Without it the same fingers give a positive delta.
        assert_eq!(travel_of(10.0, false), 10.0);
    }

    #[test]
    fn deltas_become_css_pixels() {
        assert_eq!(delta_px(10.0, true, 0.5), 5.0);
        assert_eq!(delta_px(1.0, false, 0.5), LINE_PX);
        assert_eq!(css_per_point(1000.0, 1250.0), 0.8);
        assert_eq!(css_per_point(0.0, 1250.0), 1.0);
    }

    #[test]
    fn back_is_the_previous_space_and_forward_the_next() {
        assert_eq!(side_button_step(3), Some(-1));
        assert_eq!(side_button_step(4), Some(1));
        assert_eq!(side_button_step(2), None, "the middle button is not ours");
        assert_eq!(side_button_step(5), None);
    }

    #[test]
    fn a_region_contains_its_inside_only() {
        let r = CssRect {
            x: 0.0,
            y: 40.0,
            width: 260.0,
            height: 600.0,
        };
        assert!(r.contains(10.0, 50.0));
        assert!(!r.contains(260.0, 50.0));
        assert!(!r.contains(10.0, 30.0));
    }

    #[test]
    fn a_gesture_over_the_content_is_tracked_for_the_tab() {
        let mut c = SwipeClassifier::new();
        let content = || Some(SwipeRegion::Content);
        // Six pixels decide over the sidebar, not over the content.
        assert_eq!(c.feed_in(sample(Phase::Began, 7.0, 0.0), content), None);
        let began = c
            .feed_in(sample(Phase::Changed, 5.0, 0.0), content)
            .unwrap();
        assert_eq!(began.kind, SwipeKind::Began);
        assert_eq!(began.dx, 12.0);
        assert_eq!(c.region(), SwipeRegion::Content);
        let ended = c.feed_in(sample(Phase::Ended, 0.0, 0.0), content).unwrap();
        assert_eq!(ended.kind, SwipeKind::Ended);
        assert_eq!(c.region(), SwipeRegion::Content);
    }

    #[test]
    fn over_the_content_a_gesture_must_be_much_more_sideways() {
        let content = || Some(SwipeRegion::Content);
        // Sideways enough for the sidebar (1.5:1), not for the content.
        let mut c = SwipeClassifier::new();
        assert_eq!(c.feed_in(sample(Phase::Began, 9.0, 6.0), content), None);
        assert_eq!(c.feed_in(sample(Phase::Changed, 9.0, 6.0), content), None);
        let mut s = SwipeClassifier::new();
        assert_eq!(
            s.feed(sample(Phase::Began, 9.0, 6.0), || true)
                .map(|f| f.kind),
            Some(SwipeKind::Began)
        );
    }

    #[test]
    fn a_wheel_without_phases_over_the_content_stays_the_page_s() {
        let mut c = SwipeClassifier::new();
        let got = c.feed_in(sample(Phase::None, 8.0, 0.0), || Some(SwipeRegion::Content));
        assert_eq!(got, None);
    }

    #[test]
    fn each_gesture_remembers_where_it_started() {
        let mut c = SwipeClassifier::new();
        assert!(c
            .feed_in(sample(Phase::Began, 12.0, 0.0), || Some(
                SwipeRegion::Content
            ))
            .is_some());
        c.feed_in(sample(Phase::Ended, 0.0, 0.0), || None);
        assert!(c
            .feed_in(sample(Phase::Began, 8.0, 0.0), || Some(
                SwipeRegion::Sidebar
            ))
            .is_some());
        assert_eq!(c.region(), SwipeRegion::Sidebar);
    }

    #[test]
    fn a_sideways_gesture_outside_every_region_is_noted_once() {
        let mut c = SwipeClassifier::new();
        assert_eq!(c.feed_in(sample(Phase::Began, 3.0, 0.0), || None), None);
        assert!(!c.take_stray(), "too little travel to tell yet");
        assert_eq!(c.feed_in(sample(Phase::Changed, 5.0, 1.0), || None), None);
        assert!(c.take_stray());
        assert!(!c.take_stray(), "once per gesture");
        // The rest of it stays nobody's.
        assert_eq!(c.feed_in(sample(Phase::Changed, 9.0, 0.0), || None), None);
        assert_eq!(c.feed_in(sample(Phase::Ended, 0.0, 0.0), || None), None);
        assert!(!c.take_stray());
    }

    #[test]
    fn an_up_and_down_gesture_outside_every_region_is_not_noted() {
        let mut c = SwipeClassifier::new();
        c.feed_in(sample(Phase::Began, 1.0, 4.0), || None);
        c.feed_in(sample(Phase::Changed, 1.0, 6.0), || None);
        assert!(!c.take_stray());
        // Nor a touch that never went anywhere.
        c.feed_in(sample(Phase::Began, 1.0, 0.0), || None);
        c.feed_in(sample(Phase::Ended, 0.0, 0.0), || None);
        assert!(!c.take_stray());
    }

    #[test]
    fn a_gesture_over_a_region_is_never_a_stray() {
        let mut c = SwipeClassifier::new();
        let began = c.feed(sample(Phase::Began, 12.0, 0.0), || true);
        assert_eq!(began.map(|f| f.kind), Some(SwipeKind::Began));
        assert!(!c.take_stray());
    }

    #[test]
    fn the_stray_line_is_paced_and_counts_what_it_left_out() {
        let mut log = StrayLog::default();
        let t0 = std::time::Instant::now();
        assert_eq!(log.admit(t0), Some(0));
        assert_eq!(log.admit(t0 + std::time::Duration::from_secs(1)), None);
        assert_eq!(log.admit(t0 + std::time::Duration::from_secs(5)), None);
        assert_eq!(log.admit(t0 + STRAY_LOG_EVERY), Some(2));
        assert_eq!(
            log.admit(t0 + STRAY_LOG_EVERY + std::time::Duration::from_secs(1)),
            None
        );
    }

    #[test]
    fn a_region_reads_as_its_box_in_a_log_line() {
        let r = CssRect {
            x: -287.4,
            y: 0.0,
            width: 320.0,
            height: 868.2,
        };
        assert_eq!(region_text(Some(r)), "-287,0 320x868");
        assert_eq!(region_text(None), "none");
    }

    #[test]
    fn the_payload_kinds_are_camel_case() {
        assert_eq!(
            serde_json::to_string(&SwipeKind::Began).unwrap(),
            "\"began\""
        );
        assert_eq!(
            serde_json::to_string(&SwipeKind::Momentum).unwrap(),
            "\"momentum\""
        );
        let support = SpaceGestureSupport { native: true };
        assert_eq!(
            serde_json::to_string(&support).unwrap(),
            "{\"native\":true}"
        );
    }
}
