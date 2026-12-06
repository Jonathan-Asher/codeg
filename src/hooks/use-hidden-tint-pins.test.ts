import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const theme = vi.hoisted(() => ({
  pin: null as Record<string, string> | null,
}))
vi.mock("@/lib/window-theme", () => ({
  tintPinStyle: () => theme.pin,
}))

import { useHiddenTintPins } from "./use-hidden-tint-pins"

const blue = { "--primary": "oklch(0.6 0.2 260)" }
const green = { "--primary": "oklch(0.6 0.2 150)" }

beforeEach(() => {
  theme.pin = null
})

describe("the tint a hidden tab view keeps", () => {
  it("is taken as the view is hidden and kept while it stays hidden", () => {
    theme.pin = blue
    const { result, rerender } = renderHook(
      ({ hidden }) => useHiddenTintPins(hidden),
      { initialProps: { hidden: ["a"] } }
    )
    expect(result.current.get("a")).toBe(blue)
    // The window changes color: a stays as it was, b (hidden now) keeps
    // the new one.
    theme.pin = green
    rerender({ hidden: ["a", "b"] })
    expect(result.current.get("a")).toBe(blue)
    expect(result.current.get("b")).toBe(green)
  })

  it("is let go as the view is shown, and taken anew when hidden again", () => {
    theme.pin = blue
    const { result, rerender } = renderHook(
      ({ hidden }) => useHiddenTintPins(hidden),
      { initialProps: { hidden: ["a"] } }
    )
    rerender({ hidden: [] as string[] })
    expect(result.current.has("a")).toBe(false)
    theme.pin = green
    rerender({ hidden: ["a"] })
    expect(result.current.get("a")).toBe(green)
  })

  it("keeps nothing where there is nothing to keep, and settles", () => {
    let renders = 0
    const { result } = renderHook(() => {
      renders++
      return useHiddenTintPins(["a", "b"])
    })
    expect(result.current.size).toBe(0)
    expect(renders).toBeLessThan(3)
  })
})
