/**
 * Where this window's page is on screen, and when it last took focus, for
 * its presence on the window bus (`window-bus.ts`): a tab dragged out of
 * ANOTHER window can then say which window it is over before it is dropped,
 * without asking the app while the pointer moves (`lib/tab-drag-out`).
 *
 * Read from the page's own pointer events, never from the app: a move with
 * no button held gives `screenX - clientX` (and Y), which is where the page's
 * top left corner is in the screen space every window's pointer events use.
 * Moves with a button held are left alone (a drag, a window being moved), so
 * nothing here changes during a drag. The size is the viewport's. A hidden
 * page (minimized, another space) has no place on screen.
 */

import type { ScreenFrame } from "@/lib/window-bus"

/** A move of less than this does not count as the window moving. */
const MOVE_EPSILON_PX = 2

let frame: ScreenFrame | null = null
let focusedAt = 0
const listeners = new Set<() => void>()

function changed() {
  for (const listener of listeners) listener()
}

/** This window's page on screen (null: not known yet, or hidden). */
export function currentWindowFrame(): ScreenFrame | null {
  return frame
}

/** When this window last took focus (epoch ms, 0 if it has not). */
export function windowFocusedAt(): number {
  return focusedAt
}

export function subscribeWindowFrame(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function setFrame(next: ScreenFrame | null) {
  const prev = frame
  if (
    prev === next ||
    (prev != null &&
      next != null &&
      Math.abs(prev.x - next.x) < MOVE_EPSILON_PX &&
      Math.abs(prev.y - next.y) < MOVE_EPSILON_PX &&
      prev.width === next.width &&
      prev.height === next.height)
  ) {
    return
  }
  frame = next
  changed()
}

/** Start following this window's place and focus; returns the undo. */
export function trackWindowFrame(): () => void {
  if (typeof window === "undefined") return () => {}
  const onMove = (event: PointerEvent) => {
    if (event.buttons !== 0) return
    if (document.visibilityState === "hidden") return
    setFrame({
      x: Math.round(event.screenX - event.clientX),
      y: Math.round(event.screenY - event.clientY),
      width: window.innerWidth,
      height: window.innerHeight,
    })
  }
  const onResize = () => {
    if (frame) {
      setFrame({
        ...frame,
        width: window.innerWidth,
        height: window.innerHeight,
      })
    }
  }
  const onFocus = () => {
    focusedAt = Date.now()
    changed()
  }
  const onVisibility = () => {
    if (document.visibilityState === "hidden") setFrame(null)
  }
  if (typeof document.hasFocus === "function" && document.hasFocus()) {
    focusedAt = Date.now()
  }
  window.addEventListener("pointermove", onMove, {
    capture: true,
    passive: true,
  })
  window.addEventListener("resize", onResize)
  window.addEventListener("focus", onFocus)
  document.addEventListener("visibilitychange", onVisibility)
  return () => {
    window.removeEventListener("pointermove", onMove, true)
    window.removeEventListener("resize", onResize)
    window.removeEventListener("focus", onFocus)
    document.removeEventListener("visibilitychange", onVisibility)
  }
}

/** Test-only. */
export function __resetWindowFrameForTests(): void {
  frame = null
  focusedAt = 0
  listeners.clear()
}
