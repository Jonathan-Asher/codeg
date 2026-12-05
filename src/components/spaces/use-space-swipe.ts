"use client"

/**
 * A two-finger horizontal swipe on the sidebar moves the window to the next
 * or previous space, as in Arc: swipe left for the next one, right for the
 * previous one — the direction the trackpad scrolls (the system's "natural
 * scrolling" setting included), like turning a page.
 *
 * A trackpad swipe arrives as a stream of wheel events, and keeps coming as
 * momentum after the fingers lift. The stream's horizontal travel is summed;
 * past `SWIPE_THRESHOLD_PX` the space changes once, and nothing more happens
 * until the stream has been quiet for `GESTURE_GAP_MS` — the gesture, its
 * momentum included, is over. A mostly vertical stream (scrolling the list)
 * never counts, and neither does a stream over something in the sidebar
 * that scrolls sideways itself while it still can (the space bar with many
 * spaces).
 */

import { useEffect, type RefObject } from "react"

/** Horizontal travel, in CSS pixels, that makes a swipe. */
export const SWIPE_THRESHOLD_PX = 70
/** Quiet time that ends a gesture (momentum events come every frame). */
export const GESTURE_GAP_MS = 220

export interface SwipeTracker {
  /** Feed one wheel event; returns the step it triggers, if any. */
  feed: (
    event: Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode" | "timeStamp">
  ) => 1 | -1 | null
}

/** The gesture logic, apart from the DOM (for tests). */
export function createSwipeTracker(): SwipeTracker {
  let travel = 0
  let lastAt = -Infinity
  let fired = false
  return {
    feed(event) {
      const gap = event.timeStamp - lastAt
      lastAt = event.timeStamp
      if (gap > GESTURE_GAP_MS) {
        travel = 0
        fired = false
      }
      // Lines or pages (a mouse wheel on some systems) are no trackpad swipe.
      if (event.deltaMode !== 0) return null
      const dx = event.deltaX
      const dy = event.deltaY
      if (Math.abs(dx) <= Math.abs(dy)) {
        // Mostly vertical: a scroll of the list. Start over.
        travel = 0
        return null
      }
      if (fired) return null
      travel += dx
      if (Math.abs(travel) < SWIPE_THRESHOLD_PX) return null
      fired = true
      const step = travel > 0 ? 1 : -1
      travel = 0
      return step
    },
  }
}

/** Whether something between `target` and `root` would scroll sideways by
 *  `dx` itself. */
function scrollsItself(
  target: EventTarget | null,
  root: HTMLElement,
  dx: number
): boolean {
  let el = target instanceof Element ? target : null
  while (el && el !== root.parentElement) {
    if (el instanceof HTMLElement && el.scrollWidth > el.clientWidth + 1) {
      const overflow = getComputedStyle(el).overflowX
      if (overflow === "auto" || overflow === "scroll") {
        const max = el.scrollWidth - el.clientWidth
        if (dx > 0 ? el.scrollLeft < max - 1 : el.scrollLeft > 1) return true
      }
    }
    if (el === root) break
    el = el.parentElement
  }
  return false
}

/** One per window, outside React: a step can remount the sidebar while the
 *  gesture's momentum is still coming, and a fresh tracker would take that
 *  momentum for a new swipe. */
const windowTracker = createSwipeTracker()

/** Listen on `ref`'s element; `onStep` gets 1 (next) or -1 (previous). */
export function useSpaceSwipe(
  ref: RefObject<HTMLElement | null>,
  onStep: (delta: 1 | -1) => void,
  enabled = true
): void {
  useEffect(() => {
    const root = ref.current
    if (!root || !enabled) return
    const tracker = windowTracker
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return // a pinch
      const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY)
      if (horizontal && scrollsItself(event.target, root, event.deltaX)) return
      const step = tracker.feed(event)
      // A sideways stream here is ours: keep the browser from reading it as
      // back / forward.
      if (horizontal && event.cancelable) event.preventDefault()
      if (step) onStep(step)
    }
    root.addEventListener("wheel", onWheel, { passive: false })
    return () => root.removeEventListener("wheel", onWheel)
  }, [ref, onStep, enabled])
}
