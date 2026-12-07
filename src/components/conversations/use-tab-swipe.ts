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
 * gesture over anything that can still scroll that way itself, and one that
 * starts over the composer or another text field: two fingers there are
 * about the text, and a swipe that took the draft's tab away from under it
 * would be the last thing wanted.
 *
 * Each gesture's start is one trace line (`lib/swipe-trace.ts`).
 */

import { useEffect, type RefObject } from "react"
import {
  beginTabSwipe,
  cancelTabSwipe,
  endTabSwipe,
  isTabSwipeBusy,
  isTabSwipeTracking,
  moveTabSwipe,
} from "@/lib/tab-swipe/controller"
import {
  TAB_SWIPE_EVENT,
  lastNativeTabSwipeRegion,
  setNativeTabSwipeRegion,
} from "@/lib/tab-swipe/native"
import {
  nativeSpaceGesturesPossible,
  subscribeNative,
  type NativeSwipePayload,
} from "@/lib/space-swipe/native"
import {
  describeSpaceTransition,
  isSpaceTransitionBusy,
} from "@/lib/space-swipe/controller"
import { watchRegion } from "@/lib/space-swipe/region"
import { editableAt, sidewaysScrollerAt } from "@/lib/space-swipe/under-fingers"
import { traceSwipeStart, type SwipeDecision } from "@/lib/swipe-trace"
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
    let ignoring = false
    const began = (payload: NativeSwipePayload) => {
      ignoring = true
      const trace = (
        decision: SwipeDecision,
        under: Element | null,
        by?: Element | null
      ) =>
        traceSwipeStart({
          surface: "content",
          source: "native",
          x: payload.x,
          y: payload.y,
          dx: payload.dx,
          under,
          region: lastNativeTabSwipeRegion(),
          decision,
          by,
          busy:
            decision === "busy"
              ? (describeSpaceTransition() ?? "tab swipe")
              : null,
        })
      if (payload.x == null || payload.y == null) {
        trace("outside", null)
        return
      }
      const target = tabSwipeTargetAt(payload.x, payload.y, root)
      if (!target) {
        trace("outside", document.elementFromPoint(payload.x, payload.y))
        return
      }
      // Over the composer or a text field: the text's.
      const field = editableAt(target.under, target.view)
      if (field) {
        trace("editable", target.under, field)
        return
      }
      // Up to the group's box: a tiled group's row scrolls sideways too,
      // and goes first.
      const scroller = sidewaysScrollerAt(target.under, target.host, payload.dx)
      if (scroller) {
        trace("scroller", target.under, scroller)
        return
      }
      if (isTabSwipeBusy() || isSpaceTransitionBusy()) {
        trace("busy", target.under)
        return
      }
      if (!beginTabSwipe(target.tabId, target.view, target.host, payload.t)) {
        trace("refused", target.under)
        return
      }
      trace("track", target.under)
      ignoring = false
      moveTabSwipe(payload.dx, payload.t)
    }
    const off = subscribeNative<NativeSwipePayload>(
      TAB_SWIPE_EVENT,
      (payload) => {
        switch (payload.kind) {
          case "began":
            began(payload)
            return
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
    // Where the column is, kept up as it moves as well as when it resizes.
    const stopRegion = watchRegion(root, (region) => {
      void setNativeTabSwipeRegion(region)
    })
    return () => {
      off()
      stopRegion()
      void setNativeTabSwipeRegion(null)
    }
  }, [ref, enabled])
}
