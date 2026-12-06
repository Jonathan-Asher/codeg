//! The macOS application menu: Tauri's default one, except that ⌘W is not
//! "Close Window".
//!
//! A key equivalent reaches the menu whenever the view holding keyboard focus
//! did not claim the keystroke. The workspace claims ⌘W itself — its keydown
//! listener closes the current tab and cancels the event — but only for
//! keystrokes its own document receives. One pressed inside an iframe (an
//! inline HTML preview) goes to that frame's document, and one pressed inside
//! a built-in browser page or an HTML document view goes to another webview
//! altogether. The workspace never saw those, WebKit handed them on, and the
//! predefined item closed the whole window where a tab was meant to go.
//!
//! So ⌘W is an item of our own. Over a workspace window it leaves the decision
//! to that window ([`CLOSE_SHORTCUT_EVENT`]), naming the browser surface that
//! had keyboard focus if one did — only the native side can tell which of its
//! views that was. Over any other window (settings, a commit window, an owned
//! browser window, an inspector) it does what the predefined item did.
//!
//! "Close Window" in the Window menu carries ⇧⌘W and closes the key window
//! the way its own close button does (`CloseRequested`, so the main window's
//! close-behaviour preference and Quick Ask's hide still apply). Inside a
//! workspace the keystroke is claimed first by the workspace's own
//! `close_window` shortcut, which closes the file tabs when the file pane has
//! focus and the window anywhere else; the menu item answers only when the
//! workspace did not see the key (a built-in browser page, an iframe) or for
//! any other window.
//!
//! The Window menu opens a new window of the key window's workspace (⇧⌘N),
//! with tabs of its own; macOS lists every window there by its title. A
//! window showing a colored space gets a dot of that color on its entry
//! ([`paint_window_marks`]); the space's name already leads the title.
//!
//! The Window menu also opens the local workspace (`main`), which a launch
//! that brings back only remote workspaces leaves hidden. The menu bar is
//! there whatever the key window shows — a remote workspace whose server is
//! down, or one whose credentials expired.
//!
//! The View menu's Back (⌘[) and Forward (⌘]) go back and forward in the
//! key workspace window's tab in front ([`TAB_HISTORY_EVENT`]), as the
//! workspace's own keys do. Like ⌘W, a keystroke reaches them only when the
//! page did not claim it: pressed inside a built-in browser page (which then
//! goes back in its own history), or inside an iframe. The code editor's
//! indent / outdent claims ⌘] / ⌘[ first while it has focus.
//!
//! Windows and Linux have no application menu, so nothing there turns an
//! unclaimed Ctrl+W into closing the window.

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::c_void;

use objc2::rc::Retained;
use objc2::{AnyThread, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSImage, NSWindow};
use objc2_foundation::{NSData, NSSize};
use serde::Serialize;
use tauri::menu::{
    AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID,
};
use tauri::{AppHandle, Emitter, Manager, Wry};

/// The File menu's "Close", bound to ⌘W.
const CLOSE_ID: &str = "app-menu:close";
/// The Window menu's "Close Window", bound to ⇧⌘W.
const CLOSE_WINDOW_ID: &str = "app-menu:close-window";
/// The Window menu's "Open Local Workspace": `main`, unminimized, shown and
/// focused, as the tray's "Show Workspace" does.
const OPEN_LOCAL_WORKSPACE_ID: &str = "app-menu:open-local-workspace";
/// The Window menu's "New Window" (⇧⌘N): another window of the key window's
/// workspace, with tabs of its own.
const NEW_WINDOW_ID: &str = "app-menu:new-window";
/// The View menu's "Back" (⌘[) and "Forward" (⌘]).
const TAB_BACK_ID: &str = "app-menu:tab-back";
const TAB_FORWARD_ID: &str = "app-menu:tab-forward";

/// Sent to a workspace window when ⌘W reached the menu while it was the key
/// window. Mirrored by `CLOSE_SHORTCUT_EVENT` in `src/lib/menu-close-shortcut.ts`.
pub const CLOSE_SHORTCUT_EVENT: &str = "app://close-shortcut";

/// Sent to the key workspace window by Back / Forward. Mirrored by
/// `TAB_HISTORY_MENU_EVENT` in `src/lib/tab-history-step.ts`.
pub const TAB_HISTORY_EVENT: &str = "app://tab-history";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TabHistoryPayload {
    /// The workspace window it is for (see `CloseShortcutPayload::window`).
    window: String,
    /// `back` or `forward`.
    direction: &'static str,
    /// The built-in browser surface that had keyboard focus, by its backend
    /// tab id: its own page goes back or forward.
    surface_tab_id: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CloseShortcutPayload {
    /// The workspace window the shortcut was pressed in. The frontend
    /// subscribes with `EventTarget::Any`, so every webview hears the event
    /// whatever it is addressed to; this is what the listener checks.
    window: String,
    /// The built-in browser surface (a browser tab's page, or a document view)
    /// that had keyboard focus, by its backend tab id.
    surface_tab_id: Option<String>,
}

/// Tauri's default macOS menu (`tauri::menu::Menu::default`), item for item,
/// except for the close items and the local workspace entry.
pub fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let pkg_info = app.package_info();
    let config = app.config();
    let about_metadata = AboutMetadata {
        name: Some(pkg_info.name.clone()),
        version: Some(pkg_info.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };
    let close = MenuItem::with_id(app, CLOSE_ID, "Close", true, Some("CmdOrCtrl+W"))?;
    let close_window = MenuItem::with_id(
        app,
        CLOSE_WINDOW_ID,
        "Close Window",
        true,
        Some("CmdOrCtrl+Shift+W"),
    )?;
    let open_local_workspace = MenuItem::with_id(
        app,
        OPEN_LOCAL_WORKSPACE_ID,
        "Open Local Workspace",
        true,
        None::<&str>,
    )?;
    let new_window = MenuItem::with_id(
        app,
        NEW_WINDOW_ID,
        "New Window",
        true,
        Some("CmdOrCtrl+Shift+N"),
    )?;
    let tab_back = MenuItem::with_id(app, TAB_BACK_ID, "Back", true, Some("CmdOrCtrl+["))?;
    let tab_forward = MenuItem::with_id(app, TAB_FORWARD_ID, "Forward", true, Some("CmdOrCtrl+]"))?;
    Menu::with_items(
        app,
        &[
            &Submenu::with_items(
                app,
                pkg_info.name.clone(),
                true,
                &[
                    &PredefinedMenuItem::about(app, None, Some(about_metadata))?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::services(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::hide(app, None)?,
                    &PredefinedMenuItem::hide_others(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::quit(app, None)?,
                ],
            )?,
            &Submenu::with_items(app, "File", true, &[&close])?,
            &Submenu::with_items(
                app,
                "Edit",
                true,
                &[
                    &PredefinedMenuItem::undo(app, None)?,
                    &PredefinedMenuItem::redo(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::cut(app, None)?,
                    &PredefinedMenuItem::copy(app, None)?,
                    &PredefinedMenuItem::paste(app, None)?,
                    &PredefinedMenuItem::select_all(app, None)?,
                ],
            )?,
            &Submenu::with_items(
                app,
                "View",
                true,
                &[
                    &tab_back,
                    &tab_forward,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::fullscreen(app, None)?,
                ],
            )?,
            &Submenu::with_id_and_items(
                app,
                WINDOW_SUBMENU_ID,
                "Window",
                true,
                &[
                    &new_window,
                    &open_local_workspace,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::minimize(app, None)?,
                    &PredefinedMenuItem::maximize(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &close_window,
                ],
            )?,
            &Submenu::with_id_and_items(app, HELP_SUBMENU_ID, "Help", true, &[])?,
        ],
    )
}

/// Act on one of this menu's items; `false` for any other id. Menu events
/// are delivered on the main thread.
pub fn handle_event(app: &AppHandle, id: &str) -> bool {
    match id {
        OPEN_LOCAL_WORKSPACE_ID => {
            crate::commands::workspace_windows::show_local_workspace_window(app)
        }
        NEW_WINDOW_ID => {
            let key_label = key_window().and_then(|key| {
                let key_ptr = Retained::as_ptr(&key) as *mut c_void;
                app.webview_windows()
                    .into_values()
                    .find(|window| window.ns_window().is_ok_and(|ptr| ptr == key_ptr))
                    .map(|window| window.label().to_string())
            });
            crate::commands::workspace_windows::open_new_window_from_menu(app, key_label);
        }
        CLOSE_ID => close_shortcut(app),
        TAB_BACK_ID => tab_history(app, "back"),
        TAB_FORWARD_ID => tab_history(app, "forward"),
        CLOSE_WINDOW_ID => {
            if let Some(window) = key_window() {
                window.performClose(None);
            }
        }
        _ => return false,
    }
    true
}

fn key_window() -> Option<Retained<NSWindow>> {
    NSApplication::sharedApplication(MainThreadMarker::new()?).keyWindow()
}

/// Put a dot of its space's color on each workspace window's entry in the
/// Window menu, and take it off the others. macOS keeps that list itself —
/// one entry per window, by its title, targeting the window — so the entries
/// are found by their target. Main thread only (menu events and
/// `run_on_main_thread` are).
pub(crate) fn paint_window_marks(app: &AppHandle) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let Some(menu) = NSApplication::sharedApplication(mtm).windowsMenu() else {
        return;
    };
    let dots = crate::commands::workspace_windows::window_dot_colors();
    let workspace: Vec<(*mut c_void, Option<[u8; 3]>)> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, _)| is_workspace_window(label))
        .filter_map(|(label, window)| {
            let ptr = window.ns_window().ok()?;
            Some((ptr, dots.get(&label).copied()))
        })
        .collect();
    for index in 0..menu.numberOfItems() {
        let Some(item) = menu.itemAtIndex(index) else {
            continue;
        };
        let Some(target) = item.target() else {
            continue;
        };
        let target_ptr = Retained::as_ptr(&target) as *mut c_void;
        let Some((_, rgb)) = workspace.iter().find(|(ptr, _)| *ptr == target_ptr) else {
            continue;
        };
        let dot = rgb.and_then(color_dot);
        item.setImage(dot.as_deref());
    }
}

thread_local! {
    /// The dot images, by color: made once, on the main thread.
    static DOTS: RefCell<HashMap<[u8; 3], Retained<NSImage>>> = RefCell::new(HashMap::new());
}

/// Side of a dot, in points, and the pixels it is drawn at (Retina).
const DOT_POINTS: f64 = 10.0;
const DOT_PIXELS: u32 = 20;

fn color_dot(rgb: [u8; 3]) -> Option<Retained<NSImage>> {
    if let Some(known) = DOTS.with(|dots| dots.borrow().get(&rgb).cloned()) {
        return Some(known);
    }
    let png = dot_png(rgb)?;
    let data = NSData::with_bytes(&png);
    let image = NSImage::initWithData(NSImage::alloc(), &data)?;
    image.setSize(NSSize::new(DOT_POINTS, DOT_POINTS));
    DOTS.with(|dots| dots.borrow_mut().insert(rgb, image.clone()));
    Some(image)
}

/// A filled circle of `rgb`, edges smoothed, on a transparent square: PNG.
fn dot_png(rgb: [u8; 3]) -> Option<Vec<u8>> {
    let size = DOT_PIXELS;
    let center = size as f64 / 2.0;
    let radius = center - 1.0;
    let image = image::RgbaImage::from_fn(size, size, |x, y| {
        let dx = x as f64 + 0.5 - center;
        let dy = y as f64 + 0.5 - center;
        let coverage = (radius + 0.5 - (dx * dx + dy * dy).sqrt()).clamp(0.0, 1.0);
        image::Rgba([rgb[0], rgb[1], rgb[2], (coverage * 255.0).round() as u8])
    });
    let mut png = Vec::new();
    image
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .ok()?;
    Some(png)
}

fn close_shortcut(app: &AppHandle) {
    let Some(key) = key_window() else {
        return;
    };
    let key_ptr = Retained::as_ptr(&key) as *mut c_void;
    let workspace = app.webview_windows().into_values().find(|window| {
        is_workspace_window(window.label()) && window.ns_window().is_ok_and(|ptr| ptr == key_ptr)
    });
    let Some(window) = workspace else {
        // Not a workspace: what the predefined "Close Window" did. Also the
        // path for windows tauri does not know about, such as an inspector.
        key.performClose(None);
        return;
    };
    let payload = CloseShortcutPayload {
        window: window.label().to_string(),
        surface_tab_id: focused_surface(&key),
    };
    if let Err(err) = window.emit_to(window.label(), CLOSE_SHORTCUT_EVENT, payload) {
        tracing::warn!("[menu] ⌘W could not reach {}: {err}", window.label());
    }
}

/// Back / Forward: to the key window when it is a workspace; any other window
/// has no tabs to step through.
fn tab_history(app: &AppHandle, direction: &'static str) {
    let Some(key) = key_window() else {
        return;
    };
    let key_ptr = Retained::as_ptr(&key) as *mut c_void;
    let workspace = app.webview_windows().into_values().find(|window| {
        is_workspace_window(window.label()) && window.ns_window().is_ok_and(|ptr| ptr == key_ptr)
    });
    let Some(window) = workspace else {
        return;
    };
    let payload = TabHistoryPayload {
        window: window.label().to_string(),
        direction,
        surface_tab_id: focused_surface(&key),
    };
    if let Err(err) = window.emit_to(window.label(), TAB_HISTORY_EVENT, payload) {
        tracing::warn!(
            "[menu] back/forward could not reach {}: {err}",
            window.label()
        );
    }
}

/// `main`, the `remote-workspace-*` windows and the extra windows of either:
/// the windows that load the workspace.
fn is_workspace_window(label: &str) -> bool {
    crate::commands::workspace_window_kind::WorkspaceWindow::from_label(label).is_some()
}

#[cfg(feature = "browser-child")]
fn focused_surface(window: &NSWindow) -> Option<String> {
    crate::browser::surface_child::tab_with_keyboard_focus(window)
}

#[cfg(not(feature = "browser-child"))]
fn focused_surface(_window: &NSWindow) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_menu_dot_is_a_solid_circle_of_its_color() {
        for rgb in [[0x42, 0x85, 0xf4], [0, 0, 0], [0xff, 0xff, 0xff]] {
            let png = dot_png(rgb).expect("encoded");
            let decoded = image::load_from_memory(&png).unwrap().to_rgba8();
            assert_eq!(decoded.dimensions(), (DOT_PIXELS, DOT_PIXELS));
            // Solid in the middle, clear in the corners.
            let middle = decoded.get_pixel(DOT_PIXELS / 2, DOT_PIXELS / 2);
            assert_eq!(middle.0, [rgb[0], rgb[1], rgb[2], 255], "{rgb:?}");
            assert_eq!(decoded.get_pixel(0, 0)[3], 0, "{rgb:?}");
        }
    }

    #[test]
    fn workspace_windows_are_main_and_remote_workspaces() {
        assert!(is_workspace_window("main"));
        assert!(is_workspace_window("remote-workspace-3"));
        assert!(is_workspace_window("workspace-12"));
        assert!(is_workspace_window("remote-workspace-3-12"));
        assert!(!is_workspace_window("settings"));
        assert!(!is_workspace_window("remote-settings-3"));
        assert!(!is_workspace_window("commit-1"));
        assert!(!is_workspace_window("pet"));
    }
}
