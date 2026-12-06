"use client"

/**
 * A two-finger sideways swipe over a conversation tab's content goes back
 * and forward in that tab, as in Safari (`lib/tab-swipe/controller.ts`):
 * swipe right for the session it showed before, left to go forward again.
 *
 * Only in the desktop app on macOS, where the native side reads the
 * trackpad's real phases (`lib/tab-swipe/native.ts`): the window tells it
 * where its conversation column is and hears when fingers start a sideways
 * gesture there, how they move and when they lift. A plain wheel's sideways
 * steps stay the page's (they scroll wide code blocks), and so does a
 * gesture over anything that can still scroll that way itself.
 */

import { useEffect, type RefObject } from "react"
import {
  beginTabSwipe,
  cancelTabSwipe,
  endTabSwipe,
  isTabSwipeTracking,
  moveTabSwipe,
  shouldYieldToScroller,
} from "@/lib/tab-swipe/controller"
import {
  TAB_SWIPE_EVENT,
  setNativeTabSwipeRegion,
} from "@/lib/tab-swipe/native"
import {
  nativeSpaceGesturesPossible,
  subscribeNative,
  type NativeSwipePayload,
} from "@/lib/space-swipe/native"
import { TAB_VIEW_ATTRIBUTE } from "@/lib/tab-history-step"

/** The tab view a gesture that began at `(x, y)` is about, and the box its
 *  placeholder is drawn in; null when it is nobody's (a strip, a dialog). */
export function tabSwipeTargetAt(
  x: number,
  y: number,
  root: HTMLElement
): {
  tabId: string
  view: HTMLElement
  host: HTMLElement
  under: Element
} | null {
  const under = document.elementFromPoint(x, y)
  if (!under || !root.contains(under)) return null
  const view = under.closest<HTMLElement>(`[${TAB_VIEW_ATTRIBUTE}]`)
  const tabId = view?.getAttribute(TAB_VIEW_ATTRIBUTE)
  if (!view || !tabId) return null
  const host = view.closest<HTMLElement>("[data-conv-group-content]") ?? root
  return { tabId, view, host, under }
}

/** Listen for the swipe over `ref`'s element (the conversation column). */
export function useTabSwipe(
  ref: RefObject<HTMLElement | null>,
  enabled = true
): void {
  useEffect(() => {
    const root = ref.current
    if (!root || !enabled || !nativeSpaceGesturesPossible()) return
    let disposed = false
    let ignoring = false
    let reportFrame: number | null = null
    const report = () => {
      reportFrame = null
      if (disposed) return
      const rect = root.getBoundingClientRect()
      void setNativeTabSwipeRegion(
        rect.width > 0 && rect.height > 0
          ? {
              x: rect.left,
              y: rect.top,
              width: rect.width,
              height: rect.height,
            }
          : null
      )
    }
    const scheduleReport = () => {
      if (reportFrame == null) reportFrame = requestAnimationFrame(report)
    }
    const off = subscribeNative<NativeSwipePayload>(
      TAB_SWIPE_EVENT,
      (payload) => {
        switch (payload.kind) {
          case "began": {
            ignoring = true
            if (payload.x == null || payload.y == null) return
            const target = tabSwipeTargetAt(payload.x, payload.y, root)
            if (!target) return
            // Up to the group's box: a tiled group's row scrolls sideways
            // too, and goes first.
            if (shouldYieldToScroller(target.under, target.host, payload.dx)) {
              return
            }
            if (
              !beginTabSwipe(target.tabId, target.view, target.host, payload.t)
            )
              return
            ignoring = false
            moveTabSwipe(payload.dx, payload.t)
            return
          }
          case "changed":
            if (!ignoring && isTabSwipeTracking())
              moveTabSwipe(payload.dx, payload.t)
            return
          case "ended":
            if (!ignoring) endTabSwipe(payload.t)
            ignoring = false
            return
          case "cancelled":
            if (!ignoring) cancelTabSwipe()
            ignoring = false
            return
          default:
            // Momentum after the lift is never the swipe's; a wheel's steps
            // stay the page's.
            return
        }
      }
    )
    report()
    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(scheduleReport)
        : null
    observer?.observe(root)
    window.addEventListener("resize", scheduleReport)
    return () => {
      disposed = true
      off()
      observer?.disconnect()
      window.removeEventListener("resize", scheduleReport)
      if (reportFrame != null) cancelAnimationFrame(reportFrame)
      void setNativeTabSwipeRegion(null)
    }
  }, [ref, enabled])
}
