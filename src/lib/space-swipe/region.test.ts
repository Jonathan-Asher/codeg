import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  MAX_SETTLE_FRAMES,
  SETTLED_FRAMES,
  regionOf,
  sameRegion,
  watchRegion,
} from "./region"

// Frames by hand: each `frame()` runs what the last one queued.
let queued: Array<FrameRequestCallback> = []
function frame() {
  const run = queued
  queued = []
  for (const cb of run) cb(performance.now())
}
function frames(n: number) {
  for (let i = 0; i < n; i++) frame()
}

// The box each element takes, by hand (jsdom lays nothing out).
const boxes = new Map<Element, { x: number; w: number; h?: number }>()
let reads = 0

beforeEach(() => {
  queued = []
  reads = 0
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    queued.push(cb)
    return queued.length
  })
  vi.stubGlobal("cancelAnimationFrame", () => {
    queued = []
  })
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      reads++
      const box = boxes.get(this) ?? { x: 0, w: 0, h: 0 }
      const h = box.h ?? 868
      return {
        x: box.x,
        y: 0,
        left: box.x,
        top: 0,
        right: box.x + box.w,
        bottom: h,
        width: box.w,
        height: h,
        toJSON: () => ({}),
      } as DOMRect
    }
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  boxes.clear()
  document.body.innerHTML = ""
})

/** A sidebar inside a panel, as the workspace lays it out. */
function mount() {
  const panel = document.createElement("div")
  const aside = document.createElement("aside")
  const row = document.createElement("div")
  aside.appendChild(row)
  panel.appendChild(aside)
  document.body.appendChild(panel)
  return { panel, aside, row }
}

describe("a swipe surface's region", () => {
  it("is its box, or none when it takes no room", () => {
    const { aside } = mount()
    boxes.set(aside, { x: 0, w: 320 })
    expect(regionOf(aside)).toEqual({ x: 0, y: 0, width: 320, height: 868 })
    boxes.set(aside, { x: 0, w: 0 })
    expect(regionOf(aside)).toBeNull()
    expect(sameRegion(null, null)).toBe(true)
    expect(
      sameRegion(
        { x: 0, y: 0, width: 320, height: 868 },
        { x: 0.2, y: 0, width: 320.3, height: 868 }
      )
    ).toBe(true)
    expect(
      sameRegion(
        { x: -287, y: 0, width: 320, height: 868 },
        { x: 0, y: 0, width: 320, height: 868 }
      )
    ).toBe(false)
  })
})

describe("watching a swipe surface", () => {
  it("follows the sidebar sliding open at its full width to where it settles", () => {
    const { aside } = mount()
    const sent: Array<number | null> = []
    // Mounted as the slide begins: still off the window's left edge.
    boxes.set(aside, { x: -320, w: 320 })
    const stop = watchRegion(aside, (r) => sent.push(r?.x ?? null))
    expect(sent).toEqual([-320])
    // The panel uncovers it frame by frame; its size never changes, so no
    // ResizeObserver would say a word.
    for (const x of [-287, -200, -90, -12, 0]) {
      boxes.set(aside, { x, w: 320 })
      frame()
    }
    frames(SETTLED_FRAMES + 2)
    expect(sent).toEqual([-320, -287, -200, -90, -12, 0])
    // Settled: no more reading.
    const before = reads
    frames(5)
    expect(reads).toBe(before)
    stop()
  })

  it("reads it again when a box around it ends a transition, not one inside it", () => {
    const { panel, aside, row } = mount()
    boxes.set(aside, { x: -287, w: 320 })
    const sent: Array<number | null> = []
    const stop = watchRegion(aside, (r) => sent.push(r?.x ?? null))
    frames(MAX_SETTLE_FRAMES)
    expect(sent).toEqual([-287])
    // A row's hover color ends a transition: nothing moved the sidebar.
    boxes.set(aside, { x: 0, w: 320 })
    row.dispatchEvent(new Event("transitionend", { bubbles: true }))
    expect(queued).toHaveLength(0)
    // The panel's slide ends: where is it now?
    panel.dispatchEvent(new Event("transitionend", { bubbles: true }))
    frames(SETTLED_FRAMES + 1)
    expect(sent).toEqual([-287, 0])
    stop()
  })

  it("reads it again when the pointer comes over it, before fingers can land", () => {
    const { aside } = mount()
    boxes.set(aside, { x: -287, w: 320 })
    const sent: Array<number | null> = []
    const stop = watchRegion(aside, (r) => sent.push(r?.x ?? null))
    frames(MAX_SETTLE_FRAMES)
    boxes.set(aside, { x: 0, w: 320 })
    aside.dispatchEvent(new Event("pointerenter"))
    frames(2)
    expect(sent[sent.length - 1]).toBe(0)
    stop()
  })

  it("reads it again on a resize of it or of the window", () => {
    let observed: (() => void) | null = null
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          observed = cb
        }
        observe() {}
        disconnect() {
          observed = null
        }
      }
    )
    const { aside } = mount()
    boxes.set(aside, { x: 0, w: 320 })
    const sent: Array<number | null> = []
    const stop = watchRegion(aside, (r) => sent.push(r?.width ?? null))
    frames(MAX_SETTLE_FRAMES)
    boxes.set(aside, { x: 0, w: 280 })
    observed!()
    frames(2)
    expect(sent).toEqual([320, 280])
    boxes.set(aside, { x: 0, w: 300 })
    window.dispatchEvent(new Event("resize"))
    frames(2)
    expect(sent).toEqual([320, 280, 300])
    stop()
    expect(observed).toBeNull()
  })

  it("sends only what changed, an empty box as none, and nothing once stopped", () => {
    const { panel, aside } = mount()
    boxes.set(aside, { x: 0, w: 320 })
    const sent: Array<number | null> = []
    const stop = watchRegion(aside, (r) => sent.push(r?.x ?? null))
    frames(MAX_SETTLE_FRAMES)
    window.dispatchEvent(new Event("resize"))
    frames(MAX_SETTLE_FRAMES)
    expect(sent).toEqual([0])
    boxes.set(aside, { x: 0, w: 0 })
    window.dispatchEvent(new Event("resize"))
    frames(2)
    expect(sent).toEqual([0, null])
    stop()
    boxes.set(aside, { x: 0, w: 320 })
    window.dispatchEvent(new Event("resize"))
    panel.dispatchEvent(new Event("transitionend", { bubbles: true }))
    aside.dispatchEvent(new Event("pointerenter"))
    frames(5)
    expect(sent).toEqual([0, null])
  })

  it("gives up reading a box that never holds still", () => {
    const { aside } = mount()
    let x = 0
    boxes.set(aside, { x, w: 320 })
    const stop = watchRegion(aside, () => {})
    for (let i = 0; i < MAX_SETTLE_FRAMES + 20; i++) {
      boxes.set(aside, { x: ++x, w: 320 })
      frame()
    }
    expect(queued).toHaveLength(0)
    stop()
  })
})
