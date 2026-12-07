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
 * One transition at a time. A step asked for during one waits for it (two at
 * most); a gesture that starts during one is ignored, momentum included.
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
import { currentTabSet, type TabSetRef } from "@/lib/workspace-window"
import { parseSpaceColor, spaceSwatchHex, spaceTint } from "@/lib/space-colors"
import { readGlobalThemeColor, setWindowSpaceColor } from "@/lib/window-theme"
import {
  SwipeGesture,
  type SwipeDirection,
  type SwipeRelease,
} from "@/lib/space-swipe/gesture"
import {
  layerStyle,
  type FrameGeometry,
  type LayerStyle,
  type SwipeLayerKind,
} from "@/lib/space-swipe/frame"
import {
  cachedTabPreview,
  loadTabPreview,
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
  labels: false,
}

export const useSpaceSwipeView = create<SpaceSwipeView>()(() => IDLE_VIEW)

// ── Layers ─────────────────────────────────────────────────────────────────

interface Layer {
  kind: SwipeLayerKind | "strip-host" | "bar"
  el: HTMLElement
  /** A wash's surface: the sidebar's color or the strips'. */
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
  if (kind === "wash" && current) {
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

function layersOf(kind: Layer["kind"]): Layer[] {
  return [...layers].filter((layer) => layer.kind === kind)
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
  targets: Record<SwipeDirection, Target | null>
  geometry: FrameGeometry
  progress: number
  direction: SwipeDirection
  /** The direction the washes and the picture are prepared for. */
  preparedFor: SwipeDirection | null
  gesture: SwipeGesture | null
  phase: "tracking" | "settling" | "landing" | "finishing"
  animations: Animation[]
  /** When it started (`performance.now()`). */
  startedAt: number
}

let current: Transition | null = null
let frameRequest: number | null = null
const queuedSteps: { delta: SwipeDirection; wrap: boolean }[] = []
let landingSwitch = false

/** Whether a transition is under way (a gesture starting now is ignored). */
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
  return landingSwitch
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
  targets: Transition["targets"],
  bandWidth: number,
  reduced: boolean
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
    const from = centerOf(identityOf(currentTabSet()).identity.key)
    if (from != null) {
      indicator = {
        from,
        next: centerOf(targets[1]?.identity.key),
        prev: centerOf(targets[-1]?.identity.key),
      }
    }
  }
  return {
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

function applyFrame() {
  frameRequest = null
  const t = current
  if (!t) return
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
  for (const layer of layersOf("wash")) {
    const surface = layer.el.parentElement
    if (!surface) continue
    if (on) surface.setAttribute(SPACE_WASHING_ATTRIBUTE, "")
    else surface.removeAttribute(SPACE_WASHING_ATTRIBUTE)
  }
}

function prepareWash(layer: Layer, t: Transition) {
  const target = t.targets[t.direction]
  const color = target
    ? surfaceColor(target.color, layer.surface ?? "strip")
    : null
  const alpha = surfaceAlpha(layer.el.parentElement)
  layer.el.style.background = color && alpha > 0 ? withAlpha(color, alpha) : ""
}

/** The washes and the picture follow the side the transition is about. */
function prepareDirection(t: Transition) {
  if (t.preparedFor === t.direction) return
  t.preparedFor = t.direction
  for (const layer of layersOf("wash")) prepareWash(layer, t)
  const target = t.targets[t.direction]
  const stripHost = layersOf("strip-host")[0]?.el
  const stripSurface = stripHost?.closest<HTMLElement>(".space-chrome") ?? null
  const background =
    target && stripSurface ? surfaceColor(target.color, "strip") : null
  const alpha = surfaceAlpha(stripSurface)
  const preview = target ? cachedTabPreview(target.ref) : null
  useSpaceSwipeView.setState({
    to: target?.identity ?? null,
    preview,
    previewBackground:
      background && alpha > 0 ? withAlpha(background, alpha) : null,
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
  t.progress = to
  await Promise.all(running.map((anim) => anim.finished.catch(() => {})))
  t.animations = []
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

// ── Starting, landing, finishing ───────────────────────────────────────────

function start(
  targets: Transition["targets"],
  bandWidth: number,
  gesture: SwipeGesture | null
): Transition {
  const reduced = prefersReducedMotion()
  const t: Transition = {
    targets,
    geometry: measureGeometry(targets, bandWidth, reduced),
    progress: 0,
    direction: targets[1] ? 1 : -1,
    preparedFor: null,
    gesture,
    phase: gesture ? "tracking" : "settling",
    animations: [],
    startedAt: performance.now(),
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
  for (const el of stripElements()) el.style.willChange = "transform, opacity"
  setWashing(true)
  useSpaceSwipeView.setState({
    active: true,
    reduced,
    from: identityOf(currentTabSet()).identity,
    to: null,
    preview: null,
    previewBackground: null,
    labels: true,
  })
  prepareDirection(t)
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

async function land(t: Transition, direction: SwipeDirection) {
  t.phase = "landing"
  const target = t.targets[direction]
  if (!target) {
    await finish(t, false)
    return
  }
  // The switch keeps the picture of the strip left (`switchWindowToTabSet`).
  landingSwitch = true
  let outcome = null
  try {
    outcome = await switchToFirstAvailable(target.candidates)
  } catch {
    outcome = null
  }
  if (outcome?.kind === "switched") {
    // The window's own tint, now, under the washes that already show it:
    // they go in the same frame.
    const { color } = identityOf(currentTabSet())
    setWindowSpaceColor(color)
    for (const layer of layersOf("wash")) {
      layer.el.style.opacity = "0"
      layer.el.style.background = ""
    }
    setWashing(false)
    await tabsIn(TAB_WAIT_MS)
    await nextFrames(2)
    landingSwitch = false
    await finish(t, true)
    return
  }
  landingSwitch = false
  // Not switched (another window has it, or it is gone): back.
  t.direction = direction
  await animate(t, 0, settleDuration(t.progress, 0, t.geometry.reduced))
  await finish(t, false)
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
  for (const layer of layersOf("wash")) {
    layer.el.style.opacity = "0"
    layer.el.style.background = ""
    layer.el.style.willChange = ""
  }
  setWashing(false)
  const fading: Promise<unknown>[] = []
  if (landed) {
    for (const layer of layersOf("preview")) {
      if (typeof layer.el.animate !== "function") continue
      fading.push(
        layer.el
          .animate([{ opacity: 1 }, { opacity: 0 }], {
            duration: 140,
            easing: "ease-out",
            fill: "forwards",
          })
          .finished.catch(() => {})
      )
    }
  }
  await Promise.all(fading)
  current = null
  useSpaceSwipeView.setState({
    active: false,
    preview: null,
    previewBackground: null,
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
 * Fingers started a sideways swipe over the sidebar (`bandWidth` its width).
 * False when it is not taken: a transition is under way, or the window has
 * no spaces.
 */
export function beginSwipe(at: number, bandWidth: number): boolean {
  if (current) return false
  if (useSpacesStore.getState().supported !== true) return false
  const targets: Transition["targets"] = {
    1: targetOf(spaceStepCandidates(1, { wrap: false })),
    [-1]: targetOf(spaceStepCandidates(-1, { wrap: false })),
  } as Transition["targets"]
  const gesture = new SwipeGesture(
    {
      width: bandWidth,
      canGo: (direction) => targets[direction] != null,
    },
    at
  )
  start(targets, bandWidth, gesture)
  // Either side may be where it lands: have both at hand by then.
  for (const target of [targets[1], targets[-1]]) {
    if (target) prefetchTabSetSwitch(target.ref)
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
  t.progress = t.gesture.move(dx, at)
  if (t.progress !== 0) t.direction = t.progress > 0 ? 1 : -1
  scheduleFrame()
}

/** The fingers lifted at `at`; `takeBack` of the last moves were momentum. */
export function endSwipe(at: number, takeBack = 0): SwipeRelease | null {
  const t = current
  if (!t || t.phase !== "tracking" || !t.gesture) return null
  if (takeBack > 0) {
    t.gesture.dropLast(takeBack)
    t.progress = t.gesture.progress()
    if (t.progress !== 0) t.direction = t.progress > 0 ? 1 : -1
  }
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
  t.phase = "settling"
  void settle(t, { commit: null, progress: t.progress, velocity: 0 })
}

async function settle(t: Transition, release: SwipeRelease) {
  try {
    if (release.commit) {
      t.direction = release.commit
      await animate(
        t,
        release.commit,
        settleDuration(t.progress, release.commit, t.geometry.reduced)
      )
      await land(t, release.commit)
    } else {
      await animate(t, 0, settleDuration(t.progress, 0, t.geometry.reduced))
      await finish(t, false)
    }
  } catch (err) {
    console.warn("[spaces] the space transition failed:", err)
    landingSwitch = false
    if (current === t) await finish(t, false)
  }
}

// ── Steps (keys, mouse buttons) ────────────────────────────────────────────

/** Step duration when nothing tracks it (a key, a mouse button). */
const STEP_DURATION_MS = 280

/**
 * The next (1) or previous (-1) space with the transition: ⌘⌥ arrows and
 * the mouse's side buttons (which may go round from the last to the first,
 * `wrap`). A step asked for during a transition waits for it. False when
 * there is nowhere to go, so the key goes on.
 */
export function requestSpaceStep(
  delta: SwipeDirection,
  { wrap }: { wrap: boolean }
): boolean {
  if (useSpacesStore.getState().supported !== true) return false
  if (current) {
    if (queuedSteps.length < 2) queuedSteps.push({ delta, wrap })
    return true
  }
  const candidates = spaceStepCandidates(delta, { wrap })
  const target = targetOf(candidates)
  if (!target) return false
  const targets = { 1: null, [-1]: null } as Transition["targets"]
  targets[delta] = target
  prefetchTabSetSwitch(target.ref)
  const t = start(targets, 0, null)
  t.direction = delta
  void (async () => {
    try {
      await animate(
        t,
        delta,
        t.geometry.reduced ? settleDuration(0, 1, true) : STEP_DURATION_MS
      )
      await land(t, delta)
    } catch (err) {
      console.warn("[spaces] the space step failed:", err)
      landingSwitch = false
      if (current === t) await finish(t, false)
    }
  })()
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
  landingSwitch = false
  if (labelTimer) clearTimeout(labelTimer)
  labelTimer = null
  if (prefetchTimer) clearTimeout(prefetchTimer)
  prefetchTimer = null
  layers.clear()
  useSpaceSwipeView.setState(IDLE_VIEW)
}
