/**
 * The two-finger swipe over a conversation tab's content: back and forward
 * in that tab (`lib/tab-history`), as Safari goes back a page. The tab's view
 * follows the fingers 1:1 and the session that way slides in beside it — a
 * placeholder with its title (`TabSwipeLayer`), as its transcript is not
 * loaded yet. Lifted past `COMMIT_FRACTION` of the view's width, or flicked,
 * the swipe lands: the placeholder takes the view's place and only then does
 * the tab switch session (the heavy part: the new view mounts and loads under
 * the placeholder, which then fades). Otherwise it springs back. With nothing
 * that way the view stretches a little and always springs back (the rubber
 * band of `SwipeGesture`). Reduce Motion cross-fades instead of sliding.
 *
 * Each frame writes transforms and opacity only, outside React; React renders
 * the placeholder once at the start (and again if the fingers turn the other
 * way). A horizontally scrollable element under the fingers that can still
 * scroll that way keeps the gesture (`shouldYieldToScroller`). A view that
 * shares its group's box (a tile, a pane of a split tab) cross-fades too,
 * rather than slide over its neighbour.
 */

import { create } from "zustand"
import {
  SwipeGesture,
  type SwipeDirection,
  type SwipeRelease,
} from "@/lib/space-swipe/gesture"
import { isSpaceTransitionBusy } from "@/lib/space-swipe/controller"
import { hasOpenMessageEdit } from "@/lib/open-message-edits"
import { tabSwipeFrame, type TabSwipeLayerStyle } from "@/lib/tab-swipe/frame"
import type { TabHistoryEntry } from "@/lib/tab-history"
import { tabHistoryTarget, useTabStore } from "@/stores/tab-store"

// ── What the placeholder shows ─────────────────────────────────────────────

export interface TabSwipeView {
  active: boolean
  /** The element the placeholder is drawn in (the tab group's content). */
  host: HTMLElement | null
  /** The tab view's box in `host`, CSS px. */
  rect: { left: number; top: number; width: number; height: number } | null
  /** The way the fingers go now, and the session that way (null: none). */
  direction: SwipeDirection | null
  entry: TabHistoryEntry | null
  reduced: boolean
}

const IDLE_VIEW: TabSwipeView = {
  active: false,
  host: null,
  rect: null,
  direction: null,
  entry: null,
  reduced: false,
}

export const useTabSwipeView = create<TabSwipeView>()(() => IDLE_VIEW)

let layer: HTMLElement | null = null

/** The placeholder's element (null: unmounted). It takes the current frame
 *  as it mounts. */
export function registerTabSwipeLayer(el: HTMLElement | null): void {
  layer = el
  if (el && current) writeStyle(el, frameOf(current).revealed)
}

// ── The swipe under way ────────────────────────────────────────────────────

interface Swipe {
  tabId: string
  view: HTMLElement
  targets: Record<SwipeDirection, TabHistoryEntry | null>
  gesture: SwipeGesture
  width: number
  progress: number
  direction: SwipeDirection | null
  reduced: boolean
  phase: "tracking" | "settling"
}

let current: Swipe | null = null
let frameRequest: number | null = null
let wheelHoldUntil = 0
let wheelHeld = false

/** Whether a tab swipe is under way (another one starting now is ignored). */
export function isTabSwipeBusy(): boolean {
  return current != null
}

export function isTabSwipeTracking(): boolean {
  return current?.phase === "tracking"
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches
  } catch {
    return false
  }
}

function frameOf(s: Swipe) {
  const side: SwipeDirection =
    s.progress < 0 ? -1 : s.progress > 0 ? 1 : (s.direction ?? 1)
  return tabSwipeFrame(
    s.progress,
    s.targets[side] != null,
    s.width,
    s.reduced,
    side
  )
}

function writeStyle(el: HTMLElement, style: TabSwipeLayerStyle) {
  el.style.transform = style.transform === "none" ? "" : style.transform
  el.style.opacity = style.opacity === "1" ? "" : style.opacity
}

function applyFrame() {
  frameRequest = null
  const s = current
  if (!s) return
  const frame = frameOf(s)
  writeStyle(s.view, frame.current)
  if (layer) writeStyle(layer, frame.revealed)
}

function scheduleFrame() {
  if (frameRequest != null) return
  frameRequest = requestAnimationFrame(applyFrame)
}

function cancelFrame() {
  if (frameRequest != null) {
    cancelAnimationFrame(frameRequest)
    frameRequest = null
  }
}

/** The placeholder follows the way the fingers go: a render only when that
 *  changes. */
function noteDirection(s: Swipe) {
  if (s.progress === 0) return
  const direction: SwipeDirection = s.progress < 0 ? -1 : 1
  if (direction === s.direction) return
  s.direction = direction
  useTabSwipeView.setState({ direction, entry: s.targets[direction] })
}

// The page still gets every wheel event of the gesture: while it is the
// tab's, the transcript under it does not scroll with it.
function onWheelWhileSwiping(event: WheelEvent) {
  if (current || performance.now() < wheelHoldUntil) {
    if (event.cancelable) event.preventDefault()
  } else {
    releaseWheel()
  }
}

function holdWheel() {
  if (wheelHeld || typeof window === "undefined") return
  wheelHeld = true
  window.addEventListener("wheel", onWheelWhileSwiping, {
    capture: true,
    passive: false,
  })
}

function releaseWheel() {
  if (!wheelHeld) return
  wheelHeld = false
  window.removeEventListener("wheel", onWheelWhileSwiping, { capture: true })
}

// ── Whose gesture it is ────────────────────────────────────────────────────

/**
 * Whether something between `target` and `root` (the tab's group box)
 * would scroll sideways by `dx` itself (positive: the way the content of a
 * page moves when the fingers go left): a wide code block, a table, a diff, a
 * tiled group's row. Such an element
 * scrolls first, as in Safari; only one that cannot scroll further that way
 * at the gesture's start lets the tab go back or forward.
 */
export function shouldYieldToScroller(
  target: Element | null,
  root: Element,
  dx: number
): boolean {
  let el: Element | null = target
  while (el) {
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

// ── The gesture ────────────────────────────────────────────────────────────

/**
 * Fingers started a sideways swipe over the view `view` of the tab `tabId`,
 * drawn in `host` (its group's content box). False when it is not taken: a
 * swipe or a space transition is under way, or the tab is no session's.
 */
export function beginTabSwipe(
  tabId: string,
  view: HTMLElement,
  host: HTMLElement,
  at: number
): boolean {
  if (current || isSpaceTransitionBusy()) return false
  const tab = useTabStore.getState().rawTabs.find((t) => t.id === tabId)
  if (!tab) return false
  const width = Math.max(1, view.clientWidth)
  // A message open in its editor keeps the tab where it is: the rubber band
  // says so.
  const locked = hasOpenMessageEdit(tabId)
  const targets: Record<SwipeDirection, TabHistoryEntry | null> = {
    [-1]: locked ? null : tabHistoryTarget(tabId, -1),
    1: locked ? null : tabHistoryTarget(tabId, 1),
  } as Record<SwipeDirection, TabHistoryEntry | null>
  const gesture = new SwipeGesture(
    { width, canGo: (direction) => targets[direction] != null },
    at
  )
  const viewBox = view.getBoundingClientRect()
  const hostBox = host.getBoundingClientRect()
  // A view that shares its box (a tile, a pane of a split tab) would slide
  // over its neighbour: it cross-fades in place instead.
  const shared =
    viewBox.width < hostBox.width - 1 || viewBox.height < hostBox.height - 1
  const reduced = prefersReducedMotion() || shared
  current = {
    tabId,
    view,
    targets,
    gesture,
    width,
    progress: 0,
    direction: null,
    reduced,
    phase: "tracking",
  }
  view.style.willChange = reduced ? "opacity" : "transform"
  holdWheel()
  useTabSwipeView.setState({
    active: true,
    host,
    rect: {
      left: viewBox.left - hostBox.left,
      top: viewBox.top - hostBox.top,
      width: viewBox.width,
      height: viewBox.height,
    },
    direction: null,
    entry: null,
    reduced,
  })
  return true
}

/** `dx` more of travel (positive: fingers going left, toward Forward). */
export function moveTabSwipe(dx: number, at: number): void {
  const s = current
  if (!s || s.phase !== "tracking") return
  s.progress = s.gesture.move(dx, at)
  noteDirection(s)
  scheduleFrame()
}

/** The fingers lifted at `at`. */
export function endTabSwipe(at: number): SwipeRelease | null {
  const s = current
  if (!s || s.phase !== "tracking") return null
  const release = s.gesture.release(at)
  s.phase = "settling"
  cancelFrame()
  void settle(s, release)
  return release
}

/** The system called the gesture off: back where it was. */
export function cancelTabSwipe(): void {
  const s = current
  if (!s || s.phase !== "tracking") return
  s.phase = "settling"
  cancelFrame()
  void settle(s, { commit: null, progress: s.progress, velocity: 0 })
}

// ── Settling ───────────────────────────────────────────────────────────────

const EASE = "cubic-bezier(0.22, 0.8, 0.26, 1)"
/** After the swipe, the momentum of the fingers' lift still arrives as wheel
 *  events: held this long more. */
const WHEEL_HOLD_AFTER_MS = 350

function settleDuration(from: number, to: number, reduced: boolean): number {
  if (reduced) return 140
  const distance = Math.abs(to - from)
  return Math.round(Math.min(300, Math.max(140, 110 + 240 * distance)))
}

async function animateTo(s: Swipe, to: number) {
  const fromProgress = s.progress
  const from = frameOf(s)
  // At rest the incoming page waits on the side it came from (`direction`),
  // so springing back slides it out that way.
  s.progress = to
  const end = frameOf(s)
  const duration = settleDuration(fromProgress, to, s.reduced)
  const running: Animation[] = []
  const play = (
    el: HTMLElement | null,
    a: TabSwipeLayerStyle,
    b: TabSwipeLayerStyle
  ) => {
    if (!el) return
    writeStyle(el, b)
    if (typeof el.animate !== "function") return
    running.push(
      el.animate(
        [
          { transform: a.transform, opacity: a.opacity },
          { transform: b.transform, opacity: b.opacity },
        ],
        { duration, easing: EASE }
      )
    )
  }
  play(s.view, from.current, end.current)
  play(layer, from.revealed, end.revealed)
  await Promise.all(running.map((anim) => anim.finished.catch(() => {})))
}

function nextFrames(count: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (left: number) => {
      if (left <= 0) resolve()
      else requestAnimationFrame(() => step(left - 1))
    }
    step(count)
  })
}

async function settle(s: Swipe, release: SwipeRelease) {
  try {
    const direction = release.commit
    if (direction != null && s.targets[direction]) {
      await animateTo(s, direction)
      // Landed on screen: now the tab changes session, under the
      // placeholder.
      const moved = useTabStore
        .getState()
        .navigateTabHistory(s.tabId, direction)
      if (moved) {
        await nextFrames(2)
        await fadeLayer()
        finish(s)
        return
      }
    }
    await animateTo(s, 0)
  } catch (err) {
    console.warn("[tab-swipe] the swipe failed:", err)
  }
  finish(s)
}

async function fadeLayer() {
  const el = layer
  if (!el || typeof el.animate !== "function") return
  await el
    .animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: 140,
      easing: "ease-out",
      fill: "forwards",
    })
    .finished.catch(() => {})
}

function finish(s: Swipe) {
  cancelFrame()
  s.view.style.transform = ""
  s.view.style.opacity = ""
  s.view.style.willChange = ""
  if (current === s) current = null
  wheelHoldUntil = performance.now() + WHEEL_HOLD_AFTER_MS
  useTabSwipeView.setState(IDLE_VIEW)
}

/** Test-only. */
export function __resetTabSwipeForTests(): void {
  cancelFrame()
  current = null
  layer = null
  wheelHoldUntil = 0
  releaseWheel()
  useTabSwipeView.setState(IDLE_VIEW)
}
