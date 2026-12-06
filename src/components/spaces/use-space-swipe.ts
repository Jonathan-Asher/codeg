"use client"

/**
 * A two-finger sideways swipe on the sidebar moves the window to the next or
 * previous space, as in Arc, following the fingers: swipe left for the next
 * one, right for the previous one, the way the content moves with them. The
 * transition itself is `lib/space-swipe/controller.ts`'s.
 *
 * In the desktop app on macOS the gesture's real phases come from the native
 * side (`lib/space-swipe/native.ts`): the window tells it where the sidebar
 * is, and hears when fingers start a sideways gesture there, how they move,
 * and when they lift — momentum never counts. Everywhere else the phases are
 * read from the sidebar's own wheel events (`lib/space-swipe/wheel-source.ts`).
 *
 * A gesture over something in the sidebar that scrolls sideways itself while
 * it still can (the space bar with many spaces) is that thing's.
 */

import { useEffect, type RefObject } from "react"
import {
  beginSwipe,
  cancelSwipe,
  endSwipe,
  isSwipeTracking,
  moveSwipe,
  schedulePreviewPrefetch,
} from "@/lib/space-swipe/controller"
import {
  GESTURE_GAP_MS,
  createWheelGestureSource,
  type WheelAction,
  type WheelGestureSource,
} from "@/lib/space-swipe/wheel-source"
import {
  SPACE_SWIPE_EVENT,
  nativeSpaceGesturesPossible,
  setNativeSwipeRegion,
  subscribeNative,
  type NativeSwipePayload,
} from "@/lib/space-swipe/native"

/** Whether something between `target` and `root` would scroll sideways by
 *  `dx` itself. */
export function scrollsItself(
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

/**
 * Feeds a wheel source's phases to the transition. One per window, outside
 * React: the sidebar can remount while a gesture's momentum is still coming,
 * and a fresh source would take that momentum for a new swipe.
 */
interface WheelDriver {
  source: WheelGestureSource
  /** The gesture under way is the transition's. */
  owns: boolean
  timer: ReturnType<typeof setTimeout> | null
  /** The last event: its time on the events' clock, and on ours. */
  lastAt: number
  lastSeen: number
}

function createWheelDriver(): WheelDriver {
  return {
    source: createWheelGestureSource(),
    owns: false,
    timer: null,
    lastAt: 0,
    lastSeen: 0,
  }
}

const domWheel = createWheelDriver()
const nativeWheel = createWheelDriver()

function route(driver: WheelDriver, actions: WheelAction[], width: number) {
  for (const action of actions) {
    if (action.kind === "began") {
      driver.owns = beginSwipe(action.at, width)
      if (driver.owns) moveSwipe(action.dx, action.at)
    } else if (action.kind === "changed") {
      if (driver.owns) moveSwipe(action.dx, action.at)
    } else {
      if (driver.owns) endSwipe(action.at, action.takeBack)
      driver.owns = false
    }
  }
}

function feedWheel(
  driver: WheelDriver,
  sample: Parameters<WheelGestureSource["feed"]>[0],
  width: () => number
) {
  route(driver, driver.source.feed(sample), width())
  driver.lastAt = sample.timeStamp
  driver.lastSeen = performance.now()
  if (driver.timer) clearTimeout(driver.timer)
  driver.timer = null
  if (!driver.source.busy) return
  // A stream ends when it goes quiet.
  const check = () => {
    driver.timer = null
    const now = driver.lastAt + (performance.now() - driver.lastSeen)
    route(driver, driver.source.idle(now), width())
    if (driver.source.busy) driver.timer = setTimeout(check, GESTURE_GAP_MS)
  }
  driver.timer = setTimeout(check, GESTURE_GAP_MS + 5)
}

/** Listen on `ref`'s element (the sidebar) while `enabled`. */
export function useSpaceSwipe(
  ref: RefObject<HTMLElement | null>,
  enabled = true
): void {
  useEffect(() => {
    const root = ref.current
    if (!root || !enabled) return
    const width = () => root.clientWidth
    let disposed = false
    let native = false
    schedulePreviewPrefetch(2500)

    // ── The page's own wheel events (until the native side answers, and
    //    wherever it does not) ─────────────────────────────────────────────
    const onWheel = (event: WheelEvent) => {
      if (native) return
      if (event.ctrlKey) return // a pinch
      const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY)
      if (
        !domWheel.source.busy &&
        horizontal &&
        scrollsItself(event.target, root, event.deltaX)
      ) {
        return
      }
      feedWheel(domWheel, event, width)
      // A sideways stream here is ours: keep the browser from reading it as
      // back / forward.
      if (horizontal && event.cancelable && domWheel.source.tracking) {
        event.preventDefault()
      }
    }
    root.addEventListener("wheel", onWheel, { passive: false })

    // ── The native side (macOS app) ────────────────────────────────────────
    let off = () => {}
    let observer: ResizeObserver | null = null
    let reportFrame: number | null = null
    let ignoring = false
    const report = () => {
      reportFrame = null
      const rect = root.getBoundingClientRect()
      void setNativeSwipeRegion({
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      }).then((answer) => {
        if (!disposed) native = answer
      })
    }
    const scheduleReport = () => {
      if (reportFrame == null) reportFrame = requestAnimationFrame(report)
    }
    if (nativeSpaceGesturesPossible()) {
      off = subscribeNative<NativeSwipePayload>(
        SPACE_SWIPE_EVENT,
        (payload) => {
          native = true
          switch (payload.kind) {
            case "began": {
              const under =
                payload.x != null && payload.y != null
                  ? document.elementFromPoint(payload.x, payload.y)
                  : null
              ignoring = scrollsItself(under, root, payload.dx)
              if (ignoring) return
              if (beginSwipe(payload.t, width()))
                moveSwipe(payload.dx, payload.t)
              return
            }
            case "changed":
              if (!ignoring && isSwipeTracking())
                moveSwipe(payload.dx, payload.t)
              return
            case "ended":
              if (!ignoring) endSwipe(payload.t)
              ignoring = false
              return
            case "cancelled":
              if (!ignoring) cancelSwipe()
              ignoring = false
              return
            case "momentum":
              // After the lift: never the transition's.
              return
            case "wheel":
              feedWheel(
                nativeWheel,
                {
                  deltaX: payload.dx,
                  deltaY: 0,
                  deltaMode: 0,
                  timeStamp: payload.t,
                },
                width
              )
              return
          }
        }
      )
      report()
      observer =
        typeof ResizeObserver === "function"
          ? new ResizeObserver(scheduleReport)
          : null
      observer?.observe(root)
      window.addEventListener("resize", scheduleReport)
    }

    return () => {
      disposed = true
      root.removeEventListener("wheel", onWheel)
      off()
      observer?.disconnect()
      window.removeEventListener("resize", scheduleReport)
      if (reportFrame != null) cancelAnimationFrame(reportFrame)
      if (nativeSpaceGesturesPossible()) void setNativeSwipeRegion(null)
    }
  }, [ref, enabled])
}
