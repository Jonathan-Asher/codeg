import { describe, expect, it } from "vitest"
import {
  COMMIT_FRACTION,
  FLICK_VELOCITY,
  RUBBER_BAND_LIMIT,
  SwipeGesture,
  rubberBand,
} from "./gesture"

const WIDTH = 250

function gesture(canGo: { next?: boolean; prev?: boolean } = {}) {
  const { next = true, prev = true } = canGo
  return new SwipeGesture(
    { width: WIDTH, canGo: (d) => (d > 0 ? next : prev) },
    0
  )
}

/** Fingers moving `total` px over `ms`, a frame (16 ms) at a time. */
function drag(g: SwipeGesture, total: number, ms: number, from = 0) {
  const frames = Math.max(1, Math.round(ms / 16))
  for (let i = 1; i <= frames; i++) g.move(total / frames, from + i * 16)
  return from + frames * 16
}

describe("the space swipe gesture", () => {
  it("tracks the fingers 1:1 as a share of the sidebar's width", () => {
    const g = gesture()
    expect(g.move(25, 16)).toBeCloseTo(0.1)
    expect(g.move(25, 32)).toBeCloseTo(0.2)
    expect(g.move(-75, 48)).toBeCloseTo(-0.1)
    // Never past a whole step.
    expect(g.move(-1000, 64)).toBe(-1)
  })

  it("goes on to the next space once the fingers pass the threshold", () => {
    const g = gesture()
    // Slowly, then resting before the lift: no velocity at all.
    const end = drag(g, WIDTH * (COMMIT_FRACTION + 0.02), 800)
    const release = g.release(end + 200)
    expect(release.velocity).toBe(0)
    expect(release.commit).toBe(1)
  })

  it("goes back short of the threshold when the fingers were slow", () => {
    const g = gesture()
    const end = drag(g, WIDTH * (COMMIT_FRACTION - 0.05), 800)
    expect(g.release(end + 200).commit).toBeNull()
    // The previous space likewise.
    const back = gesture()
    const t = drag(back, -WIDTH * 0.3, 800)
    expect(back.release(t + 200).commit).toBeNull()
  })

  it("goes on after a short fast flick", () => {
    const g = gesture()
    // 40 px in 48 ms: well over the flick velocity, far under the threshold.
    const end = drag(g, 40, 48)
    const release = g.release(end)
    expect(Math.abs(release.progress)).toBeLessThan(COMMIT_FRACTION)
    expect(release.velocity).toBeGreaterThan(FLICK_VELOCITY)
    expect(release.commit).toBe(1)

    const prev = gesture()
    const t = drag(prev, -40, 48)
    expect(prev.release(t).commit).toBe(-1)
  })

  it("goes back after a flick back, even past the threshold", () => {
    const g = gesture()
    let t = drag(g, WIDTH * 0.7, 400)
    // Then quickly back toward where it started, still past the threshold.
    t = drag(g, -WIDTH * 0.25, 48, t)
    const release = g.release(t)
    expect(release.progress).toBeGreaterThan(COMMIT_FRACTION)
    expect(release.commit).toBeNull()
  })

  it("rubber-bands past the last space and always springs back", () => {
    const g = gesture({ next: false })
    let progress = 0
    let t = 0
    for (let i = 1; i <= 40; i++) {
      t = i * 16
      progress = g.move(20, t)
    }
    // 800 px of travel shows as a short stretch, never past the limit.
    expect(progress).toBeGreaterThan(0)
    expect(progress).toBeLessThan(RUBBER_BAND_LIMIT)
    expect(g.release(t).commit).toBeNull()
    // A flick into the edge does not pass it either.
    const flick = gesture({ next: false })
    const end = drag(flick, 60, 32)
    expect(flick.release(end).commit).toBeNull()
  })

  it("rubber-bands before the first space too, and still goes on the other way", () => {
    const g = gesture({ prev: false })
    expect(g.move(-200, 16)).toBeGreaterThan(-RUBBER_BAND_LIMIT)
    expect(g.move(-200, 32)).toBeLessThan(0)
    // Back across the start toward a space that is there: tracked again.
    expect(g.move(500, 48)).toBeCloseTo(100 / WIDTH)
  })

  it("stretches less and less", () => {
    expect(rubberBand(0)).toBe(0)
    const a = rubberBand(0.2)
    const b = rubberBand(0.4)
    const c = rubberBand(4)
    expect(b - a).toBeLessThan(a)
    expect(c).toBeLessThan(RUBBER_BAND_LIMIT)
    expect(rubberBand(-0.4)).toBeCloseTo(-b)
  })

  it("forgets moves that turned out to be momentum", () => {
    const g = gesture()
    let t = drag(g, 60, 160)
    // Momentum that a wheel source only recognised a few events late.
    for (const dx of [30, 28, 26, 24]) {
      t += 16
      g.move(dx, t)
    }
    g.dropLast(4)
    expect(g.distance).toBeCloseTo(60)
    expect(g.progress()).toBeCloseTo(60 / WIDTH)
  })
})
