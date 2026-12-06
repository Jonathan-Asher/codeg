/**
 * The mouse's back and forward buttons (the thumb buttons of a Logitech MX,
 * buttons 4 and 5) switch the window to the previous and next space, as they
 * go back and forward in a browser.
 *
 * A page sees them as `button` 3 (back) and 4 (forward) on its mouse events —
 * where the engine reports them at all. On macOS the app reads them natively
 * too (`space_gestures.rs`) and takes them from its own page, so that is
 * where they come from in the desktop app; the page's own events stay the
 * way in a browser and on the other platforms. Pressed over a built-in
 * browser page or a preview (an iframe, anything marked
 * `data-space-nav-passthrough`), they are left to it: its history is theirs.
 *
 * On by default; Settings › Shortcuts turns them off (this device).
 */

/** `MouseEvent.button` of the back button. */
export const MOUSE_BACK_BUTTON = 3
/** `MouseEvent.button` of the forward button. */
export const MOUSE_FORWARD_BUTTON = 4

/** Where the switch is kept: absent or "on" is on, "off" is off. */
export const SPACE_MOUSE_BUTTONS_KEY = "codeg-space-mouse-buttons"
/** Dispatched on `window` when it changes in this window. */
export const SPACE_MOUSE_BUTTONS_EVENT = "codeg:space-mouse-buttons"

/** Marks a region whose mouse buttons are its own (a page, a preview). */
export const SPACE_NAV_PASSTHROUGH_ATTRIBUTE = "data-space-nav-passthrough"

/** The space step a mouse button asks for: back the previous space, forward
 *  the next; null for any other button. */
export function spaceStepForMouseButton(button: number): 1 | -1 | null {
  if (button === MOUSE_BACK_BUTTON) return -1
  if (button === MOUSE_FORWARD_BUTTON) return 1
  return null
}

export function readSpaceMouseButtons(): boolean {
  try {
    return localStorage.getItem(SPACE_MOUSE_BUTTONS_KEY) !== "off"
  } catch {
    return true
  }
}

export function writeSpaceMouseButtons(enabled: boolean): void {
  try {
    if (enabled) localStorage.removeItem(SPACE_MOUSE_BUTTONS_KEY)
    else localStorage.setItem(SPACE_MOUSE_BUTTONS_KEY, "off")
  } catch {
    /* this window still follows the change below */
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(SPACE_MOUSE_BUTTONS_EVENT))
  }
}

/** Whether a press on `target` belongs to what is under it: a frame, a
 *  browser page's place, a preview. */
export function isMouseNavPassthrough(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.tagName === "IFRAME" || target.tagName === "WEBVIEW") return true
  return target.closest(`[${SPACE_NAV_PASSTHROUGH_ATTRIBUTE}], iframe`) != null
}

/**
 * Pairs the two ways a press can arrive (the native one and the page's own),
 * so one press is one step whichever comes first, or both.
 */
export function createMouseButtonDedupe(windowMs = 80) {
  let last: { button: number; at: number } | null = null
  return {
    /** True when this press is new (act on it). */
    accept(button: number, at: number): boolean {
      if (last && last.button === button && at - last.at < windowMs) {
        return false
      }
      last = { button, at }
      return true
    },
  }
}
