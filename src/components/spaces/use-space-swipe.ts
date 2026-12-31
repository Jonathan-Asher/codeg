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
 * it still can (the space bar with many spaces) is that thing's; anywhere
 * else over the sidebar it is the swipe's, whatever holds the keyboard (the
 * composer keeps its focus and its draft through a switch).
 *
 * The native side reads a gesture as the sidebar's only inside the box it
 * was last given, so that box is kept up as the sidebar moves, not only when
 * it resizes (`lib/space-swipe/region.ts`: it slides open at its full width).
 * Each gesture's start is one trace line (`lib/swipe-trace.ts`).
 */

import { useEffect, type RefObject } from "react"
import {
  beginSwipe,
  cancelSwipe,
  describeSpaceTransition,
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
  lastNativeSwipeRegion,
  nativeSpaceGesturesPossible,
  setNativeSwipeRegion,
  subscribeNative,
  type NativeSwipePayload,
} from "@/lib/space-swipe/native"
import { watchRegion } from "@/lib/space-swipe/region"
import { sidewaysScrollerAt } from "@/lib/space-swipe/under-fingers"
import {
  traceSwipeStart,
  type SwipeDecision,
  type SwipeSource,
} from "@/lib/swipe-trace"

/** Whether something between `target` and `root` (the sidebar) would scroll
 *  sideways by `dx` itself. */
export function scrollsItself(
  target: EventTarget | null,
  root: HTMLElement,
  dx: number
): boolean {
  return sidewaysScrollerAt(target, root, dx) != null
}

/** One trace line for a sidebar gesture's start. */
function traceStart(
  source: SwipeSource,
  decision: SwipeDecision,
  info: {
    dx: number
    under: Element | null
    x?: number | null
    y?: number | null
    by?: Element | null
  },
  under?: string | null
) {
  traceSwipeStart({
    surface: "sidebar",
    source,
    decision,
    ...info,
    region: source === "native" ? lastNativeSwipeRegion() : undefined,
    busy: decision === "busy" ? under : null,
    over: decision === "track" ? under : null,
  })
}

/** Begin the transition for a gesture read as sideways, and say how it went
 *  (`busy`: another one was being tracked; `refused`: no spaces). */
function beginTraced(
  source: SwipeSource,
  at: number,
  width: number,
  info: {
    dx: number
    under: Element | null
    x?: number | null
    y?: number | null
  }
): boolean {
  const before = describeSpaceTransition()
  const taken = beginSwipe(at, width)
  traceStart(
    source,
    taken ? "track" : before ? "busy" : "refused",
    info,
    before
  )
  return taken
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

function route(
  driver: WheelDriver,
  actions: WheelAction[],
  width: number,
  under: () => Element | null
) {
  for (const action of actions) {
    if (action.kind === "began") {
      driver.owns = beginTraced("wheel", action.at, width, {
        dx: action.dx,
        under: under(),
      })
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
  width: () => number,
  under: Element | null = null
) {
  route(driver, driver.source.feed(sample), width(), () => under)
  driver.lastAt = sample.timeStamp
  driver.lastSeen = performance.now()
  if (driver.timer) clearTimeout(driver.timer)
  driver.timer = null
  if (!driver.source.busy) return
  // A stream ends when it goes quiet.
  const check = () => {
    driver.timer = null
    const now = driver.lastAt + (performance.now() - driver.lastSeen)
    route(driver, driver.source.idle(now), width(), () => null)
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
    // When the page's wheel stream last went to a scroller instead (one trace
    // line per stream, not per event).
    let yieldedAt = -Infinity
    schedulePreviewPrefetch(2500)

    // ── The page's own wheel events (until the native side answers, and
    //    wherever it does not) ─────────────────────────────────────────────
    const onWheel = (event: WheelEvent) => {
      if (native) return
      if (event.ctrlKey) return // a pinch
      const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY)
      const under = event.target instanceof Element ? event.target : null
      if (!domWheel.source.busy && horizontal) {
        const scroller = sidewaysScrollerAt(under, root, event.deltaX)
        if (scroller) {
          if (event.timeStamp - yieldedAt > GESTURE_GAP_MS) {
            traceStart("wheel", "scroller", {
              dx: event.deltaX,
              under,
              by: scroller,
            })
          }
          yieldedAt = event.timeStamp
          return
        }
      }
      feedWheel(domWheel, event, width, under)
      // A sideways stream here is ours: keep the browser from reading it as
      // back / forward.
      if (horizontal && event.cancelable && domWheel.source.tracking) {
        event.preventDefault()
      }
    }
    root.addEventListener("wheel", onWheel, { passive: false })

    // ── The native side (macOS app) ────────────────────────────────────────
    let off = () => {}
    let stopRegion = () => {}
    let ignoring = false
    if (nativeSpaceGesturesPossible()) {
      off = subscribeNative<NativeSwipePayload>(
        SPACE_SWIPE_EVENT,
        (payload) => {
          native = true
          switch (payload.kind) {
            case "began": {
              const at = { x: payload.x, y: payload.y }
              const under =
                payload.x != null && payload.y != null
                  ? document.elementFromPoint(payload.x, payload.y)
                  : null
              const scroller = sidewaysScrollerAt(under, root, payload.dx)
              ignoring = scroller != null
              if (scroller) {
                traceStart("native", "scroller", {
                  ...at,
                  dx: payload.dx,
                  under,
                  by: scroller,
                })
                return
              }
              if (
                beginTraced("native", payload.t, width(), {
                  ...at,
                  dx: payload.dx,
                  under,
                })
              )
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
                width,
                payload.x != null && payload.y != null
                  ? document.elementFromPoint(payload.x, payload.y)
                  : null
              )
              return
          }
        }
      )
      // Where the sidebar is, kept up as it moves as well as when it
      // resizes.
      stopRegion = watchRegion(root, (region) => {
        void setNativeSwipeRegion(region).then((answer) => {
          if (!disposed) native = answer
        })
      })
    }

    return () => {
      disposed = true
      root.removeEventListener("wheel", onWheel)
      off()
      stopRegion()
      if (nativeSpaceGesturesPossible()) void setNativeSwipeRegion(null)
    }
  }, [ref, enabled])
}
