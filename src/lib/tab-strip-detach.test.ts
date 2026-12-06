import { describe, expect, it } from "vitest"
import {
  collapseShifts,
  distanceFromBand,
  isDetachedAt,
  OFF_STRIP_END_PX,
  type StripBand,
} from "./tab-strip-detach"

// A strip 40px tall at the top of an 800px row, its tabs 34px tall.
const band: StripBand = {
  left: 100,
  right: 900,
  top: 0,
  bottom: 40,
  tabHeight: 34,
}

describe("leaving the strip", () => {
  it("stays on it until the pointer is a tab's height above or below", () => {
    expect(isDetachedAt(false, band, 300, 20)).toBe(false)
    // Below: 34px past the strip's bottom edge is still on it…
    expect(isDetachedAt(false, band, 300, 40 + 34)).toBe(false)
    // …a pixel more is off.
    expect(isDetachedAt(false, band, 300, 40 + 35)).toBe(true)
    // Above, the same.
    expect(isDetachedAt(false, band, 300, -34)).toBe(false)
    expect(isDetachedAt(false, band, 300, -35)).toBe(true)
  })

  it("leaves past either end of the strip", () => {
    expect(isDetachedAt(false, band, 100 - OFF_STRIP_END_PX, 20)).toBe(false)
    expect(isDetachedAt(false, band, 100 - OFF_STRIP_END_PX - 1, 20)).toBe(true)
    expect(isDetachedAt(false, band, 900 + OFF_STRIP_END_PX + 1, 20)).toBe(true)
  })
})

describe("coming back", () => {
  it("only within half a tab's height of the strip (no flicker at the line)", () => {
    // Off, then back to just inside the leaving threshold: still off.
    expect(isDetachedAt(true, band, 300, 40 + 34)).toBe(true)
    expect(isDetachedAt(true, band, 300, 40 + 18)).toBe(true)
    // Within half a tab's height (17px): back on.
    expect(isDetachedAt(true, band, 300, 40 + 17)).toBe(false)
    expect(isDetachedAt(true, band, 300, 20)).toBe(false)
    expect(isDetachedAt(true, band, 300, -17)).toBe(false)
    expect(isDetachedAt(true, band, 300, -18)).toBe(true)
  })

  it("only between the strip's ends", () => {
    expect(isDetachedAt(true, band, 99, 20)).toBe(true)
    expect(isDetachedAt(true, band, 100, 20)).toBe(false)
    expect(isDetachedAt(true, band, 900, 20)).toBe(false)
    expect(isDetachedAt(true, band, 901, 20)).toBe(true)
  })

  it("measures from the strip's edges", () => {
    expect(distanceFromBand(band, 20)).toBe(0)
    expect(distanceFromBand(band, 55)).toBe(15)
    expect(distanceFromBand(band, -5)).toBe(5)
  })
})

describe("the strip closing up behind the lifted tabs", () => {
  it("moves every later slot left by the widths that left", () => {
    expect(collapseShifts([100, 100, 100, 100, 100], new Set([1]))).toEqual([
      0, 0, -100, -100, -100,
    ])
  })

  it("closes several gaps (tabs selected together), each by what left before it", () => {
    expect(
      collapseShifts([100, 60, 100, 100, 40, 100], new Set([1, 4]))
    ).toEqual([0, 0, -60, -60, 0, -100])
  })

  it("leaves the strip as it is when nothing left", () => {
    expect(collapseShifts([100, 100], new Set())).toEqual([0, 0])
  })
})
