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
 *
 * The switch itself can hold the page up for a moment, and the momentum
 * that piles up meanwhile can then arrive after what looks like a pause. So a
 * gesture that switched cannot end until the switch is on screen and
 * `STEP_COOLDOWN_MS` more have passed.
 */

import { useEffect, type RefObject } from "react"

/** Horizontal travel, in CSS pixels, that makes a swipe. */
export const SWIPE_THRESHOLD_PX = 70
/** Quiet time that ends a gesture (momentum events come every frame). */
export const GESTURE_GAP_MS = 220
/** After a switch is on screen, how long its gesture still cannot end. */
export const STEP_COOLDOWN_MS = 450

export interface SwipeTracker {
  /** Feed one wheel event; returns the step it triggers, if any. */
  feed: (
    event: Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode" | "timeStamp">
  ) => 1 | -1 | null
  /** The switch the last step asked for is on screen. */
  settle: () => void
}

/** The gesture logic, apart from the DOM (for tests). `clock`: milliseconds,
 *  on the same time line as the events' `timeStamp`. */
export function createSwipeTracker(
  clock: () => number = () => performance.now()
): SwipeTracker {
  let travel = 0
  let lastAt = -Infinity
  let fired = false
  // A gesture that switched holds on until its switch has settled.
  let awaitingSettle = false
  let holdUntil = -Infinity
  return {
    feed(event) {
      const gap = event.timeStamp - lastAt
      lastAt = event.timeStamp
      const held = fired && (awaitingSettle || clock() < holdUntil)
      if (gap > GESTURE_GAP_MS && !held) {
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
      awaitingSettle = true
      const step = travel > 0 ? 1 : -1
      travel = 0
      return step
    },
    settle() {
      if (!awaitingSettle) return
      awaitingSettle = false
      holdUntil = clock() + STEP_COOLDOWN_MS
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

/** Listen on `ref`'s element; `onStep` gets 1 (next) or -1 (previous), and
 *  returns what settles once its switch is done. */
export function useSpaceSwipe(
  ref: RefObject<HTMLElement | null>,
  onStep: (delta: 1 | -1) => Promise<unknown> | void,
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
      if (!step) return
      // Settled once the switch is done and has been painted.
      void Promise.resolve(onStep(step))
        .catch(() => {})
        .then(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve())
              )
            )
        )
        .then(() => tracker.settle())
    }
    root.addEventListener("wheel", onWheel, { passive: false })
    return () => root.removeEventListener("wheel", onWheel)
  }, [ref, onStep, enabled])
}
