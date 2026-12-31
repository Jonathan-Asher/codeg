/**
 * The space transition of a workspace window, as Arc shows one: the sidebar
 * swipe follows the fingers, and a step asked for by a key or a mouse button
 * plays the same transition on its own.
 *
 * What moves: the space bar's ring slides from the space shown to the next
 * one and the names cross over; the window's frame (sidebar, tab strip,
 * status bar) takes on the next space's color under its content; the tab
 * strip slides out while a picture of the next space's strip slides in
 * (`tab-preview.ts`). Each frame writes only transforms and opacity
 * (`frame.ts`), and once the fingers lift the rest runs as animations the
 * compositor plays by itself.
 *
 * The switch itself — saving the set left, reloading the tab store, the
 * window's tint — can hold the page up for a moment. It runs only once the
 * transition has come to rest on the next space, so it never stalls a moving
 * frame: the screen already shows the arrival, and the real strip replaces
 * the picture under it once its tabs are in.
 *
 * One transition at a time, and none to wait for: a gesture or a step that
 * comes during one takes over from it, from where it is on screen, so swipes
 * in quick succession go through many spaces. The spaces passed are never
 * switched to: a transition that took over starts from a picture of the space
 * the last one was heading to (`pictured`), and the switch follows once the
 * fingers rest. Only while the fingers are down is there no taking over: a
 * step then waits for the lift.
 */

import { create } from "zustand"
import {
  prefetchTabSetSwitch,
  spaceStepCandidates,
  switchToFirstAvailable,
} from "@/lib/space-switch"
import { fetchTabSet } from "@/lib/tab-set-cache"
import { spaceOfTabSet, useSpacesStore } from "@/stores/spaces-store"
import { useTabStore } from "@/stores/tab-store"
import {
  currentTabSet,
  sameTabSet,
  type TabSetRef,
} from "@/lib/workspace-window"
import { parseSpaceColor, spaceSwatchHex, spaceTint } from "@/lib/space-colors"
import { readGlobalThemeColor, setWindowSpaceColor } from "@/lib/window-theme"
import {
  SwipeGesture,
  type SwipeDirection,
  type SwipeRelease,
} from "@/lib/space-swipe/gesture"
import {
  layerStyle,
  settleCurve,
  type FrameGeometry,
  type LayerStyle,
  type SwipeLayerKind,
} from "@/lib/space-swipe/frame"
import {
  cachedTabPreview,
  loadTabPreview,
  rememberShownTabs,
  type PreviewTab,
} from "@/lib/space-swipe/tab-preview"

// ── What the React parts show ──────────────────────────────────────────────

export interface SpaceIdentity {
  /** The space bar's dot key: a space id, or "loose". */
  key: string
  /** The space's name; null for the window's untitled set. */
  name: string | null
  icon: string | null
  swatch: string | null
}

export interface SpaceSwipeView {
  /** A transition is on screen (its layers are mounted). */
  active: boolean
  reduced: boolean
  from: SpaceIdentity | null
  /** The space the transition is heading to (null: none that way). */
  to: SpaceIdentity | null
  preview: PreviewTab[] | null
  /** The picture's background: the next space's strip color. */
  previewBackground: string | null
  /** The transition starts from a picture too (`from`'s strip): the window
   *  has not switched to that space. */
  pictured: boolean
  origin: PreviewTab[] | null
  originBackground: string | null
  /** The names are shown (they outlast the transition a little). */
  labels: boolean
}

const IDLE_VIEW: SpaceSwipeView = {
  active: false,
  reduced: false,
  from: null,
  to: null,
  preview: null,
  previewBackground: null,
  pictured: false,
  origin: null,
  originBackground: null,
  labels: false,
}

export const useSpaceSwipeView = create<SpaceSwipeView>()(() => IDLE_VIEW)

// ── Layers ─────────────────────────────────────────────────────────────────

interface Layer {
  kind: SwipeLayerKind | "strip-host" | "bar"
  el: HTMLElement
  /** A wash's surface (and its base's): the sidebar's color or the strips'. */
  surface?: "sidebar" | "strip"
}

const layers = new Set<Layer>()

/**
 * A part of the transition is on screen (`kind`), or a place it uses: a
 * strip's host (`strip-host`, which clips the strip and holds the picture)
 * and the space bar (`bar`). Returns the unregister. A layer that mounts
 * mid-transition takes the current frame at once.
 */
export function registerSwipeLayer(
  kind: Layer["kind"],
  el: HTMLElement,
  surface?: "sidebar" | "strip"
): () => void {
  const layer: Layer = { kind, el, surface }
  layers.add(layer)
  if ((kind === "wash" || kind === "wash-base") && current) {
    prepareWash(layer, current)
    el.parentElement?.setAttribute(SPACE_WASHING_ATTRIBUTE, "")
  }
  if (kind !== "strip-host" && kind !== "bar" && current) {
    writeStyle(el, frameOf(kind, current))
  }
  return () => {
    layers.delete(layer)
    if (kind === "wash")
      el.parentElement?.removeAttribute(SPACE_WASHING_ATTRIBUTE)
  }
}

function layersOf(...kinds: Layer["kind"][]): Layer[] {
  return [...layers].filter((layer) => kinds.includes(layer.kind))
}

/** The strips on screen: each strip host's moving child. */
function stripElements(): HTMLElement[] {
  const strips: HTMLElement[] = []
  for (const host of layersOf("strip-host")) {
    for (const child of Array.from(host.el.children)) {
      if (
        child instanceof HTMLElement &&
        !child.hasAttribute("data-space-swipe-preview")
      ) {
        strips.push(child)
      }
    }
  }
  return strips
}

// ── The transition under way ───────────────────────────────────────────────

interface Target {
  ref: TabSetRef
  candidates: TabSetRef[]
  identity: SpaceIdentity
  color: string | null
}

interface Transition {
  /** The space it starts from. */
  origin: Target
  targets: Record<SwipeDirection, Target | null>
  /** Where it ends, once that is known: a target, or back at the origin. */
  goal: Target | null
  geometry: FrameGeometry
  /** It came on the heels of another one: another may follow, so its switch
   *  waits for the fingers to rest. */
  quick: boolean
  /** What was left of the transition it took over, going away while the new
   *  one moves: progress to add, since `startedAt`. */
  carry: number
  /** The progress on screen. */
  progress: number
  direction: SwipeDirection
  /** The direction the washes and the picture are prepared for. */
  preparedFor: SwipeDirection | null
  gesture: SwipeGesture | null
  phase: "tracking" | "settling" | "resting" | "landing" | "finishing"
  animations: Animation[]
  /** The progress its running animations started from (`progress`: where
   *  they end). */
  animatedFrom: number
  /** When it started (`performance.now()`). */
  startedAt: number
}

let current: Transition | null = null
let frameRequest: number | null = null
/** Steps asked for while the fingers are down. */
const queuedSteps: { delta: SwipeDirection; wrap: boolean }[] = []
/** Switches under way at the end of a transition (one that was taken over
 *  meanwhile still arrives, under the pictures). */
let landings = 0
/** When the last transition was let go of (`performance.now()`). */
let lastReleaseAt = -Infinity

/** Whether a transition is under way. */
export function isSpaceTransitionBusy(): boolean {
  return current != null
}

/** The transition under way, for a trace line: its phase and how long it
 *  has run (`landing 1840ms`); null when there is none. */
export function describeSpaceTransition(): string | null {
  const t = current
  if (!t) return null
  return `${t.phase} ${Math.round(performance.now() - t.startedAt)}ms`
}

/** Whether the window is switching space at the end of a transition: the
 *  space bar then leaves its own flash out (the names are showing). */
export function isSpaceTransitionLanding(): boolean {
  return landings > 0
}

function identityOf(ref: TabSetRef): {
  identity: SpaceIdentity
  color: string | null
} {
  const space = spaceOfTabSet(useSpacesStore.getState().spaces, ref)
  if (!space) {
    return {
      identity: { key: "loose", name: null, icon: null, swatch: null },
      color: null,
    }
  }
  return {
    identity: {
      key: String(space.id),
      name: space.name,
      icon: space.icon ?? null,
      swatch: spaceSwatchHex(space.color),
    },
    color: space.color ?? null,
  }
}

function targetOf(candidates: TabSetRef[]): Target | null {
  const ref = candidates[0]
  if (!ref) return null
  const { identity, color } = identityOf(ref)
  return { ref, candidates, identity, color }
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches
  } catch {
    return false
  }
}

function measureGeometry(
  origin: Target,
  targets: Transition["targets"],
  bandWidth: number,
  reduced: boolean,
  pictured: boolean
): FrameGeometry {
  let stripWidth = 0
  for (const host of layersOf("strip-host")) {
    stripWidth = Math.max(stripWidth, host.el.clientWidth)
  }
  let indicator: FrameGeometry["indicator"] = null
  const bar = layersOf("bar")[0]?.el
  if (bar) {
    const centerOf = (key: string | undefined): number | null => {
      if (key == null) return null
      const dot = bar.querySelector<HTMLElement>(`[data-space-dot="${key}"]`)
      return dot ? dot.offsetLeft + dot.offsetWidth / 2 : null
    }
    const from = centerOf(origin.identity.key)
    if (from != null) {
      indicator = {
        from,
        next: centerOf(targets[1]?.identity.key),
        prev: centerOf(targets[-1]?.identity.key),
      }
    }
  }
  return {
    pictured,
    reduced,
    stripWidth: Math.max(1, stripWidth),
    bandWidth: Math.max(1, bandWidth),
    indicator,
  }
}

function frameOf(kind: SwipeLayerKind, t: Transition): LayerStyle {
  const target = t.targets[t.direction]
  return layerStyle(kind, t.progress, t.direction, target != null, t.geometry)
}

function writeStyle(el: HTMLElement, style: LayerStyle) {
  el.style.transform = style.transform === "none" ? "" : style.transform
  el.style.opacity = style.opacity
}

function eachMoving(fn: (kind: SwipeLayerKind, el: HTMLElement) => void) {
  for (const layer of layers) {
    if (layer.kind === "strip-host" || layer.kind === "bar") continue
    fn(layer.kind, layer.el)
  }
  for (const el of stripElements()) fn("strip", el)
}

/** How long what was left of a transition taken over takes to go away. */
const CARRY_MS = 180

/** What is still left of it now. */
function carryNow(t: Transition): number {
  if (t.carry === 0) return 0
  const x = (performance.now() - t.startedAt) / CARRY_MS
  if (x >= 1) t.carry = 0
  return x >= 1 ? 0 : t.carry * (1 - settleCurve(x))
}

function show(t: Transition, progress: number) {
  t.progress = Math.max(-1, Math.min(1, progress))
  if (t.progress !== 0) t.direction = t.progress > 0 ? 1 : -1
}

function applyFrame() {
  frameRequest = null
  const t = current
  if (!t) return
  if (t.phase === "tracking" && t.gesture) {
    show(t, t.gesture.progress() + carryNow(t))
    if (t.carry !== 0) scheduleFrame()
  }
  prepareDirection(t)
  eachMoving((kind, el) => writeStyle(el, frameOf(kind, t)))
}

function scheduleFrame() {
  if (frameRequest != null) return
  frameRequest = requestAnimationFrame(applyFrame)
}

// ── Colors ─────────────────────────────────────────────────────────────────

/** A theme token as the global theme has it, without any space's tint. */
function untintedToken(name: string): string | null {
  if (typeof document === "undefined") return null
  const probe = document.createElement("div")
  const theme = readGlobalThemeColor()
  if (theme) probe.setAttribute("data-theme", theme)
  if (document.documentElement.classList.contains("dark"))
    probe.className = "dark"
  probe.style.display = "none"
  document.body.appendChild(probe)
  const value = getComputedStyle(probe).getPropertyValue(name).trim()
  probe.remove()
  return value || null
}

/** The color a surface takes in the space colored `color` (null: none). */
function surfaceColor(
  color: string | null,
  surface: "sidebar" | "strip"
): string | null {
  const parsed = parseSpaceColor(color)
  if (parsed) {
    const dark = document.documentElement.classList.contains("dark")
    return spaceTint(parsed)[dark ? "dark" : "light"].frame
  }
  return untintedToken(surface === "sidebar" ? "--sidebar" : "--muted")
}

/** How opaque a surface is (a workspace background image shows through). */
function surfaceAlpha(el: HTMLElement | null): number {
  if (!el) return 1
  const bg = getComputedStyle(el).backgroundColor
  if (!bg || bg === "transparent") return 0
  const slash = /\/\s*([0-9.]+)(%?)\s*\)$/.exec(bg)
  if (slash) return Number(slash[1]) / (slash[2] ? 100 : 1)
  const rgba = /^rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\s*\)$/.exec(bg)
  if (rgba) return Number(rgba[1])
  return 1
}

function withAlpha(color: string, alpha: number): string {
  if (alpha >= 0.999) return color
  return `color-mix(in oklch, ${color} ${Math.round(alpha * 1000) / 10}%, transparent)`
}

/** Set on a surface a wash covers while a transition shows it: what paints the
 *  frame's color over the surface — the sidebar's session rows — lets the wash
 *  through (globals.css), so the whole surface takes the next color, not only
 *  the gaps between the rows. */
export const SPACE_WASHING_ATTRIBUTE = "data-space-washing"

function setWashing(on: boolean) {
  for (const layer of layersOf("wash", "wash-base")) {
    const surface = layer.el.parentElement
    if (!surface) continue
    if (on) surface.setAttribute(SPACE_WASHING_ATTRIBUTE, "")
    else surface.removeAttribute(SPACE_WASHING_ATTRIBUTE)
  }
}

function prepareWash(layer: Layer, t: Transition) {
  const target =
    layer.kind === "wash"
      ? t.targets[t.direction]
      : t.geometry.pictured
        ? t.origin
        : null
  const color = target
    ? surfaceColor(target.color, layer.surface ?? "strip")
    : null
  const alpha = surfaceAlpha(layer.el.parentElement)
  layer.el.style.background = color && alpha > 0 ? withAlpha(color, alpha) : ""
}

/** What a picture of a strip in the space colored `color` is drawn on. */
function pictureBackground(color: string | null): string | null {
  const stripHost = layersOf("strip-host")[0]?.el
  const surface = stripHost?.closest<HTMLElement>(".space-chrome") ?? null
  const background = surface ? surfaceColor(color, "strip") : null
  const alpha = surfaceAlpha(surface)
  return background && alpha > 0 ? withAlpha(background, alpha) : null
}

/** The washes and the picture follow the side the transition is about. */
function prepareDirection(t: Transition) {
  if (t.preparedFor === t.direction) return
  t.preparedFor = t.direction
  for (const layer of layersOf("wash")) prepareWash(layer, t)
  const target = t.targets[t.direction]
  const preview = target ? cachedTabPreview(target.ref) : null
  useSpaceSwipeView.setState({
    to: target?.identity ?? null,
    preview,
    previewBackground: target ? pictureBackground(target.color) : null,
  })
  if (target && !preview) {
    const wanted = target
    void loadTabPreview(target.ref).then((tabs) => {
      if (current !== t || t.targets[t.direction] !== wanted || !tabs) return
      useSpaceSwipeView.setState({ preview: tabs })
    })
  }
}

// ── Animation ──────────────────────────────────────────────────────────────

const EASE = "cubic-bezier(0.22, 0.8, 0.26, 1)"

function settleDuration(from: number, to: number, reduced: boolean): number {
  if (reduced) return 140
  const distance = Math.abs(to - from)
  return Math.round(Math.min(320, Math.max(150, 120 + 260 * distance)))
}

/** Animate every layer from `from` to `to` (compositor animations where
 *  the engine has them), then leave the end state written in. */
async function animate(t: Transition, to: number, duration: number) {
  prepareDirection(t)
  const from = t.progress
  const hasTarget = t.targets[t.direction] != null
  const styleAt = (kind: SwipeLayerKind, p: number) =>
    layerStyle(kind, p, t.direction, hasTarget, t.geometry)
  const running: Animation[] = []
  eachMoving((kind, el) => {
    const a = styleAt(kind, from)
    const b = styleAt(kind, to)
    writeStyle(el, b)
    if (typeof el.animate !== "function" || duration <= 0) return
    running.push(
      el.animate(
        [
          { transform: a.transform, opacity: a.opacity },
          { transform: b.transform, opacity: b.opacity },
        ],
        { duration, easing: EASE }
      )
    )
  })
  t.animations = running
  t.animatedFrom = from
  t.progress = to
  await Promise.all(running.map((anim) => anim.finished.catch(() => {})))
  if (current === t) t.animations = []
}

/** The same, frame by frame, for a transition that took over from another:
 *  it can start short of its own origin, on the side of the space the other
 *  one left, and passes its origin on the way (`animate` has one side). */
function glide(t: Transition, to: number, duration: number): Promise<void> {
  const from = t.progress
  t.carry = 0
  const startedAt = performance.now()
  return new Promise((resolve) => {
    const step = () => {
      if (current !== t) return resolve()
      const x =
        duration > 0
          ? Math.min(1, (performance.now() - startedAt) / duration)
          : 1
      show(t, x < 1 ? from + (to - from) * settleCurve(x) : to)
      applyFrame()
      if (x < 1) requestAnimationFrame(step)
      else resolve()
    }
    step()
  })
}

/** The progress on screen, in the middle of an animation too. */
function shownProgress(t: Transition): number {
  const played = t.animations[0]?.effect?.getComputedTiming().progress
  if (played == null) return t.progress
  return t.animatedFrom + (t.progress - t.animatedFrom) * played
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

/** Until the tab store holds the arrived set's tabs (or `ms` passed). */
function tabsIn(ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (useTabStore.getState().tabsHydrated) {
      resolve()
      return
    }
    let off: () => void = () => {}
    const done = () => {
      clearTimeout(timer)
      off()
      resolve()
    }
    const timer = setTimeout(done, ms)
    off = useTabStore.subscribe((state) => {
      if (state.tabsHydrated) done()
    })
  })
}

// ── Taking over ────────────────────────────────────────────────────────────

/** Where a transition starts from. */
interface Departure {
  origin: Target
  /** The window is not on that space: it is shown by pictures. */
  pictured: boolean
  /** What is left of the transition taken over: progress from `origin`,
   *  toward the space it came from (`behind`). */
  carry: number
  behind: Target | null
}

/** A transition that starts this soon after the last one was let go of is one
 *  of several in a row. */
const QUICK_SUCCESSION_MS = 700

/**
 * Where a gesture or a step starting now sets out from: the space on screen,
 * or, during a transition, the one that is heading to, from where it is by
 * now. Null while the fingers are down. Changes nothing yet (`leave` does).
 */
function departure(): Departure | null {
  const t = current
  if (!t) {
    const origin = targetOf([currentTabSet()])
    return origin && { origin, pictured: false, carry: 0, behind: null }
  }
  if (t.phase === "tracking" || !t.goal) return null
  const { goal } = t
  // Its switch is done and its pictures are fading: the window is there.
  if (t.phase === "finishing") {
    const origin = targetOf([currentTabSet()])
    return origin && { origin, pictured: false, carry: 0, behind: null }
  }
  if (goal === t.origin) {
    const progress = shownProgress(t)
    const behind = progress === 0 ? null : t.targets[progress > 0 ? 1 : -1]
    return {
      origin: goal,
      pictured: t.geometry.pictured === true,
      carry: behind ? progress : 0,
      behind,
    }
  }
  const side: SwipeDirection = goal === t.targets[1] ? 1 : -1
  const left = shownProgress(t) - side
  return {
    origin: goal,
    pictured: true,
    // More than a step behind (a held key): from a step behind.
    carry: Math.max(-1, Math.min(1, left)),
    behind: left === 0 ? null : t.origin,
  }
}

/** Let go of the transition under way, for `next` to start: its animations
 *  stop where they are, and what it was still waiting for ends on its own. */
function leave() {
  const t = current
  if (!t) return
  current = null
  if (frameRequest != null) {
    cancelAnimationFrame(frameRequest)
    frameRequest = null
  }
  for (const anim of t.animations) anim.cancel()
  t.animations = []
  // The window's own strip is still there: its picture, for the way back.
  if (!t.geometry.pictured && t.phase !== "finishing") rememberShownTabs()
}

// ── Starting, landing, finishing ───────────────────────────────────────────

function start(
  from: Departure,
  targets: Transition["targets"],
  bandWidth: number,
  gesture: SwipeGesture | null
): Transition {
  leave()
  const reduced = prefersReducedMotion()
  const { origin, pictured, behind } = from
  // The space left behind is where the rest of its way out is shown: only
  // when that is the neighbour on that side.
  const back: SwipeDirection = from.carry > 0 ? 1 : -1
  if (behind && !targets[back]) targets[back] = behind
  const beside = targets[back]
  const carry =
    behind && beside && sameTabSet(beside.ref, behind.ref) ? from.carry : 0
  const now = performance.now()
  const t: Transition = {
    origin,
    targets,
    goal: null,
    geometry: measureGeometry(origin, targets, bandWidth, reduced, pictured),
    quick: pictured || now - lastReleaseAt < QUICK_SUCCESSION_MS,
    carry,
    progress: carry,
    direction: carry !== 0 ? back : targets[1] ? 1 : -1,
    preparedFor: null,
    gesture,
    phase: gesture ? "tracking" : "settling",
    animations: [],
    animatedFrom: 0,
    startedAt: now,
  }
  current = t
  if (labelTimer) {
    clearTimeout(labelTimer)
    labelTimer = null
  }
  // The names of the last transition may be fading: they show again.
  for (const anim of document
    .querySelector<HTMLElement>("[data-space-swipe-labels]")
    ?.getAnimations?.() ?? []) {
    anim.cancel()
  }
  for (const layer of layersOf("wash")) layer.el.style.willChange = "opacity"
  for (const layer of layersOf("wash-base")) prepareWash(layer, t)
  for (const el of stripElements()) el.style.willChange = "transform, opacity"
  setWashing(true)
  const originPreview = pictured ? cachedTabPreview(origin.ref) : null
  useSpaceSwipeView.setState({
    active: true,
    reduced,
    from: origin.identity,
    to: null,
    preview: null,
    previewBackground: null,
    pictured,
    origin: originPreview,
    originBackground: pictured ? pictureBackground(origin.color) : null,
    labels: true,
  })
  if (pictured && !originPreview) {
    void loadTabPreview(origin.ref).then((tabs) => {
      if (current === t && tabs) useSpaceSwipeView.setState({ origin: tabs })
    })
  }
  prepareDirection(t)
  // What it took over is on screen until something is written over it.
  if (pictured || carry !== 0) applyFrame()
  return t
}

const TAB_WAIT_MS = 1200
const LABEL_HOLD_MS = 650

let labelTimer: ReturnType<typeof setTimeout> | null = null

/** The names fade, then go (unless a new transition took them over). */
async function hideLabels() {
  if (current) return
  const labels = document.querySelector<HTMLElement>(
    "[data-space-swipe-labels]"
  )
  if (labels && typeof labels.animate === "function") {
    await labels
      .animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: 180,
        easing: "ease-out",
        fill: "forwards",
      })
      .finished.catch(() => {})
  }
  if (!current) useSpaceSwipeView.setState({ labels: false })
}

async function land(t: Transition) {
  const { goal } = t
  if (!goal) {
    await finish(t, false)
    return
  }
  t.phase = "landing"
  // The switch keeps the picture of the strip left (`switchWindowToTabSet`).
  landings++
  try {
    let outcome = null
    try {
      outcome = await switchToFirstAvailable(goal.candidates)
    } catch {
      outcome = null
    }
    // Back on the space the window never left counts as there.
    if (outcome?.kind === "switched" || outcome?.kind === "same") {
      if (current === t) {
        // The window's own tint, now, under the washes that already show it:
        // they go in the same frame.
        const { color } = identityOf(currentTabSet())
        setWindowSpaceColor(color)
        for (const layer of layersOf("wash", "wash-base")) {
          layer.el.style.opacity = "0"
          layer.el.style.background = ""
        }
        setWashing(false)
      }
      await tabsIn(TAB_WAIT_MS)
      await nextFrames(2)
      if (current === t) await finish(t, true)
      return
    }
  } finally {
    landings--
  }
  if (current !== t) return
  // Not switched (another window has it, or it is gone): back.
  if (!t.geometry.pictured) {
    t.goal = t.origin
    t.phase = "settling"
    await animate(t, 0, settleDuration(t.progress, 0, t.geometry.reduced))
    if (current !== t) return
  }
  await finish(t, false)
}

/** How long a transition that came on the heels of another waits for one more
 *  before it switches: the switch itself holds the page up for a moment. */
const REST_MS = 200

/** Its animation is over: on to the switch, or done. */
async function arrive(t: Transition) {
  if (current !== t) return
  // Back at the space the window is on.
  if (t.goal === t.origin && !t.geometry.pictured) {
    await finish(t, false)
    return
  }
  if (t.quick) {
    t.phase = "resting"
    if (t.goal) prefetchTabSetSwitch(t.goal.ref)
    await new Promise((resolve) => setTimeout(resolve, REST_MS))
    if (current !== t) return
  }
  await land(t)
}

async function finish(t: Transition, landed: boolean) {
  t.phase = "finishing"
  if (frameRequest != null) {
    cancelAnimationFrame(frameRequest)
    frameRequest = null
  }
  // The real strip back in place, under the picture.
  for (const el of stripElements()) {
    el.style.transform = ""
    el.style.opacity = ""
    el.style.willChange = ""
  }
  for (const layer of layersOf("wash", "wash-base")) {
    layer.el.style.opacity = "0"
    layer.el.style.background = ""
    layer.el.style.willChange = ""
  }
  setWashing(false)
  if (landed) {
    // Whichever picture shows the space arrived at (the other is off to the
    // side, or has none of its own to fade).
    const kind = t.goal === t.origin ? "origin" : "preview"
    for (const layer of layersOf(kind)) {
      if (typeof layer.el.animate !== "function") continue
      t.animations.push(
        layer.el.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: 140,
          easing: "ease-out",
          fill: "forwards",
        })
      )
    }
  }
  await Promise.all(t.animations.map((anim) => anim.finished.catch(() => {})))
  if (current !== t) return
  current = null
  useSpaceSwipeView.setState({
    active: false,
    preview: null,
    previewBackground: null,
    pictured: false,
    origin: null,
    originBackground: null,
  })
  // The names stay a moment on the space arrived at; back where it was they
  // just fade.
  if (labelTimer) clearTimeout(labelTimer)
  labelTimer = null
  if (landed) {
    labelTimer = setTimeout(() => {
      labelTimer = null
      void hideLabels()
    }, LABEL_HOLD_MS)
  } else {
    void hideLabels()
  }
  const next = queuedSteps.shift()
  if (next) requestSpaceStep(next.delta, { wrap: next.wrap })
  else if (landed) schedulePreviewPrefetch()
}

let prefetchTimer: ReturnType<typeof setTimeout> | null = null

/** Read the neighbours' strips from the server in a quiet moment, so the
 *  next swipe has a picture to slide in even toward a set this device has
 *  not shown yet. */
export function schedulePreviewPrefetch(delayMs = 1500): void {
  if (prefetchTimer) clearTimeout(prefetchTimer)
  prefetchTimer = setTimeout(() => {
    prefetchTimer = null
    if (current || useSpacesStore.getState().supported !== true) return
    for (const delta of [1, -1] as const) {
      const ref = spaceStepCandidates(delta, { wrap: false })[0]
      if (!ref) continue
      if (!cachedTabPreview(ref)) void loadTabPreview(ref)
      // And the set itself, for the switch the next swipe ends in.
      void fetchTabSet(ref)
    }
  }, delayMs)
}

// ── The gesture ────────────────────────────────────────────────────────────

/**
 * Fingers started a sideways swipe over the sidebar (`bandWidth` its width):
 * from the space on screen, or, on the heels of another swipe, from the one
 * that is heading to. False when it is not taken: another gesture is being
 * tracked, or the window has no spaces.
 */
export function beginSwipe(at: number, bandWidth: number): boolean {
  if (useSpacesStore.getState().supported !== true) return false
  const from = departure()
  if (!from) return false
  const next = (delta: SwipeDirection) =>
    targetOf(spaceStepCandidates(delta, { wrap: false, from: from.origin.ref }))
  const targets = { 1: next(1), [-1]: next(-1) } as Transition["targets"]
  // As they are now: a space only shown on its way out is not one to go to.
  const reachable = { 1: targets[1] != null, [-1]: targets[-1] != null }
  const gesture = new SwipeGesture(
    {
      width: bandWidth,
      canGo: (direction) => reachable[direction] === true,
    },
    at
  )
  const t = start(from, targets, bandWidth, gesture)
  // Either side may be where it lands: have both at hand by then. In a row
  // of swipes only where it comes to rest is (`arrive`).
  if (!t.quick) {
    for (const target of [targets[1], targets[-1]]) {
      if (target) prefetchTabSetSwitch(target.ref)
    }
  }
  return true
}

/** Whether the swipe under way is being tracked (moves count). */
export function isSwipeTracking(): boolean {
  return current?.phase === "tracking"
}

export function moveSwipe(dx: number, at: number): void {
  const t = current
  if (!t || t.phase !== "tracking" || !t.gesture) return
  t.gesture.move(dx, at)
  scheduleFrame()
}

/** The fingers lifted at `at`; `takeBack` of the last moves were momentum. */
export function endSwipe(at: number, takeBack = 0): SwipeRelease | null {
  const t = current
  if (!t || t.phase !== "tracking" || !t.gesture) return null
  if (takeBack > 0) t.gesture.dropLast(takeBack)
  show(t, t.gesture.progress() + carryNow(t))
  const release = t.gesture.release(at)
  t.phase = "settling"
  if (frameRequest != null) {
    cancelAnimationFrame(frameRequest)
    frameRequest = null
  }
  void settle(t, release)
  return release
}

/** The system called the gesture off: back where it was. */
export function cancelSwipe(): void {
  const t = current
  if (!t || t.phase !== "tracking") return
  if (t.gesture) show(t, t.gesture.progress() + carryNow(t))
  t.phase = "settling"
  void settle(t, { commit: null, progress: t.progress, velocity: 0 })
}

/** Let go of at `t.progress`: on to the space `release` commits to, or back. */
async function settle(
  t: Transition,
  release: Pick<SwipeRelease, "commit"> & Partial<SwipeRelease>,
  duration?: number
) {
  const to = release.commit ?? 0
  t.goal = (release.commit && t.targets[release.commit]) || t.origin
  lastReleaseAt = performance.now()
  try {
    // Off to the other side of its origin still, or showing pictures: frame
    // by frame.
    const byFrame = t.geometry.pictured === true || t.progress * to < 0
    if (!byFrame && release.commit) t.direction = release.commit
    await (byFrame ? glide : animate)(
      t,
      to,
      duration ?? settleDuration(t.progress, to, t.geometry.reduced)
    )
    await arrive(t)
  } catch (err) {
    console.warn("[spaces] the space transition failed:", err)
    if (current === t) await finish(t, false)
  }
}

// ── Steps (keys, mouse buttons) ────────────────────────────────────────────

/** Step duration when nothing tracks it (a key, a mouse button). */
const STEP_DURATION_MS = 280
/** Steps come no closer than this: a held key repeats faster than anyone can
 *  follow. */
const STEP_GAP_MS = 90
let lastStepAt = -Infinity

/**
 * The next (1) or previous (-1) space with the transition: ⌘⌥ arrows and
 * the mouse's side buttons (which may go round from the last to the first,
 * `wrap`). A step asked for during a transition goes on from where that one
 * is heading. False when there is nowhere to go, so the key goes on.
 */
export function requestSpaceStep(
  delta: SwipeDirection,
  { wrap }: { wrap: boolean }
): boolean {
  if (useSpacesStore.getState().supported !== true) return false
  const from = departure()
  if (!from) {
    // The fingers are down: after them.
    if (queuedSteps.length < 2) queuedSteps.push({ delta, wrap })
    return true
  }
  const target = targetOf(
    spaceStepCandidates(delta, { wrap, from: from.origin.ref })
  )
  // Nowhere on from here; during a transition the key was still for it.
  if (!target) return current != null
  const now = performance.now()
  if (now - lastStepAt < STEP_GAP_MS) return true
  lastStepAt = now
  const targets = { 1: null, [-1]: null } as Transition["targets"]
  targets[delta] = target
  const t = start(from, targets, 0, null)
  if (!t.quick) prefetchTabSetSwitch(target.ref)
  void settle(
    t,
    { commit: delta },
    t.geometry.reduced ? settleDuration(0, 1, true) : STEP_DURATION_MS
  )
  return true
}

/** Test-only. */
export function __resetSpaceSwipeForTests(): void {
  current = null
  if (frameRequest != null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(frameRequest)
  }
  frameRequest = null
  queuedSteps.length = 0
  landings = 0
  lastReleaseAt = -Infinity
  lastStepAt = -Infinity
  if (labelTimer) clearTimeout(labelTimer)
  labelTimer = null
  if (prefetchTimer) clearTimeout(prefetchTimer)
  prefetchTimer = null
  layers.clear()
  useSpaceSwipeView.setState(IDLE_VIEW)
}
