import { afterEach, describe, expect, it, vi } from "vitest"

import {
  setSpaceIndexSwitchHandler,
  switchSpaceByIndex,
} from "./space-switch-registry"

afterEach(() => {
  setSpaceIndexSwitchHandler(null)
})

describe("space switch registry", () => {
  it("answers false while no handler is installed", () => {
    expect(switchSpaceByIndex(0)).toBe(false)
  })

  it("hands the index to the installed handler and returns its answer", () => {
    const handler = vi.fn((index: number) => index < 2)
    setSpaceIndexSwitchHandler(handler)
    expect(switchSpaceByIndex(1)).toBe(true)
    expect(switchSpaceByIndex(4)).toBe(false)
    expect(handler).toHaveBeenCalledWith(1)
    expect(handler).toHaveBeenCalledWith(4)
  })

  it("answers false again once the handler is removed", () => {
    setSpaceIndexSwitchHandler(() => true)
    setSpaceIndexSwitchHandler(null)
    expect(switchSpaceByIndex(0)).toBe(false)
  })
})
