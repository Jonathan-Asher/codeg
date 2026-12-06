import { afterEach, describe, expect, it, vi } from "vitest"
import {
  __resetWindowFrameForTests,
  currentWindowFrame,
  subscribeWindowFrame,
  trackWindowFrame,
} from "./window-frame"
import {
  __resetWindowRegistryForTests,
  notePresence,
  windowAtScreenPoint,
} from "./window-registry"

function move(clientX: number, clientY: number, buttons = 0) {
  const event = new MouseEvent("pointermove", {
    clientX,
    clientY,
    screenX: clientX + 640,
    screenY: clientY + 90,
    buttons,
  })
  window.dispatchEvent(event)
}

afterEach(() => {
  __resetWindowFrameForTests()
  __resetWindowRegistryForTests()
  vi.restoreAllMocks()
})

describe("where this window is on screen", () => {
  it("is read from a move with no button held", () => {
    const stop = trackWindowFrame()
    const heard = vi.fn()
    const off = subscribeWindowFrame(heard)
    try {
      expect(currentWindowFrame()).toBeNull()
      move(100, 50)
      expect(currentWindowFrame()).toEqual({
        x: 640,
        y: 90,
        width: window.innerWidth,
        height: window.innerHeight,
      })
      expect(heard).toHaveBeenCalledTimes(1)
      // The same place again: nothing to tell.
      move(300, 200)
      expect(heard).toHaveBeenCalledTimes(1)
    } finally {
      off()
      stop()
    }
  })

  it("is left alone while a button is held (a drag, a window being moved)", () => {
    const stop = trackWindowFrame()
    try {
      move(100, 50, 1)
      expect(currentWindowFrame()).toBeNull()
    } finally {
      stop()
    }
  })

  it("is unknown while the page is hidden", () => {
    const stop = trackWindowFrame()
    try {
      move(100, 50)
      expect(currentWindowFrame()).not.toBeNull()
      const hidden = vi
        .spyOn(document, "visibilityState", "get")
        .mockReturnValue("hidden")
      document.dispatchEvent(new Event("visibilitychange"))
      expect(currentWindowFrame()).toBeNull()
      // A move while hidden doesn't bring it back.
      move(100, 50)
      expect(currentWindowFrame()).toBeNull()
      hidden.mockRestore()
    } finally {
      stop()
    }
  })
})

describe("the window under a point on screen", () => {
  const presence = (
    from: string,
    frame: { x: number; y: number; width: number; height: number } | null,
    focusedAt: number
  ) =>
    notePresence({
      from,
      serverKey: "local",
      scope: "local",
      title: from,
      conversations: [],
      frame,
      focusedAt,
    })

  it("is the one focused last where windows overlap", () => {
    presence("back", { x: 0, y: 0, width: 800, height: 600 }, 1)
    presence("front", { x: 400, y: 300, width: 800, height: 600 }, 2)
    expect(windowAtScreenPoint(100, 100).window?.key).toBe("back")
    expect(windowAtScreenPoint(500, 400).window?.key).toBe("front")
    expect(windowAtScreenPoint(1300, 100)).toEqual({
      window: null,
      unknown: false,
    })
  })

  it("can't be ruled out while a window's place is unknown", () => {
    presence("known", { x: 0, y: 0, width: 800, height: 600 }, 1)
    presence("unknown", null, 2)
    expect(windowAtScreenPoint(1300, 100)).toEqual({
      window: null,
      unknown: true,
    })
  })

  it("follows a window that moved", () => {
    presence("w", { x: 0, y: 0, width: 800, height: 600 }, 1)
    expect(windowAtScreenPoint(900, 100).window).toBeNull()
    presence("w", { x: 500, y: 0, width: 800, height: 600 }, 1)
    expect(windowAtScreenPoint(900, 100).window?.key).toBe("w")
  })
})
