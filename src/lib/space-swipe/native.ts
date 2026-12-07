/**
 * The desktop app's native side of the space gestures (macOS,
 * `src-tauri/.../space_gestures.rs`): this window tells it where its sidebar
 * is and whether the mouse's side buttons switch spaces, and hears back the
 * swipe's real phases and the button presses. Elsewhere (a browser, Windows,
 * Linux, an app without the commands) `native` is false and the page reads
 * its own wheel and mouse events instead.
 */

import { getShellTransport, isDesktop } from "@/lib/transport"
import { getCurrentWindowLabel } from "@/lib/browser/window-label"
import { isMacShortcutPlatform } from "@/lib/keyboard-shortcuts"

/** Mirrored by `SPACE_SWIPE_EVENT` in `space_gestures.rs`. */
export const SPACE_SWIPE_EVENT = "space-gesture://swipe"
/** Mirrored by `SPACE_NAV_BUTTON_EVENT` in `space_gestures.rs`. */
export const SPACE_NAV_BUTTON_EVENT = "space-gesture://button"

export type NativeSwipeKind =
  | "began"
  | "changed"
  | "ended"
  | "cancelled"
  | "momentum"
  | "wheel"

export interface NativeSwipePayload {
  window: string
  kind: NativeSwipeKind
  /** CSS px, positive toward the next space. */
  dx: number
  /** Where a gesture began, CSS px from the page's top left. */
  x?: number | null
  y?: number | null
  /** ms on the system's clock. */
  t: number
}

export interface NativeButtonPayload {
  window: string
  button: number
  x: number
  y: number
}

export interface CssRect {
  x: number
  y: number
  width: number
  height: number
}

interface Support {
  native?: boolean
}

/** Whether this window can have the native side at all. */
export function nativeSpaceGesturesPossible(): boolean {
  return isDesktop() && isMacShortcutPlatform()
}

function viewportWidth(): number {
  return typeof window === "undefined" ? 0 : window.innerWidth
}

let sidebarRegion: CssRect | null = null

/** Where this window last told the native side its sidebar is (for the
 *  swipe's trace line). */
export function lastNativeSwipeRegion(): CssRect | null {
  return sidebarRegion
}

/** Tell the native side where the sidebar is (null: none on screen). True
 *  when the native side reads the swipe for this window. */
export async function setNativeSwipeRegion(
  region: CssRect | null
): Promise<boolean> {
  if (!nativeSpaceGesturesPossible()) return false
  sidebarRegion = region
  try {
    const answer = await getShellTransport().call<Support>(
      "set_space_swipe_region",
      { region, viewportWidth: viewportWidth() }
    )
    return answer?.native === true
  } catch {
    return false
  }
}

/** Tell the native side whether the side buttons switch spaces. True when
 *  the native side reads them for this window. */
export async function setNativeMouseButtons(
  enabled: boolean
): Promise<boolean> {
  if (!nativeSpaceGesturesPossible()) return false
  try {
    const answer = await getShellTransport().call<Support>(
      "set_space_mouse_buttons",
      { enabled, viewportWidth: viewportWidth() }
    )
    return answer?.native === true
  } catch {
    return false
  }
}

/** Hear what the native side sends this window. */
export function subscribeNative<T extends { window: string }>(
  event: string,
  handler: (payload: T) => void
): () => void {
  if (!nativeSpaceGesturesPossible()) return () => {}
  let disposed = false
  let off: (() => void) | null = null
  const label = getCurrentWindowLabel()
  void getShellTransport()
    .subscribe<T>(event, (payload) => {
      if (payload?.window === label) handler(payload)
    })
    .then((dispose) => {
      if (disposed) dispose()
      else off = dispose
    })
    .catch(() => {})
  return () => {
    disposed = true
    off?.()
  }
}
