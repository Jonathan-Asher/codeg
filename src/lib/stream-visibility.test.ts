import { afterEach, describe, expect, it, vi } from "vitest"

import {
  HIDDEN_STREAM_FLUSH_MS,
  PAGE_HIDDEN_STREAM_FLUSH_MS,
  UNFOCUSED_STREAM_FLUSH_MS,
  onStreamViewShown,
  registerStreamView,
  resetStreamVisibilityForTests,
  streamHoldMs,
} from "./stream-visibility"
import { startWindowIdleTracking } from "./window-idle"

let pageState: DocumentVisibilityState = "visible"

function setPage(state: DocumentVisibilityState) {
  pageState = state
  document.dispatchEvent(new Event("visibilitychange"))
}

vi.spyOn(document, "visibilityState", "get").mockImplementation(() => pageState)

afterEach(() => {
  resetStreamVisibilityForTests()
  pageState = "visible"
})

describe("stream visibility", () => {
  it("keeps the normal window for a key no view reports", () => {
    expect(streamHoldMs("tab-1")).toBeNull()
  })

  it("holds a view's deltas while its tab is in the background", () => {
    const view = registerStreamView("tab-1", false)
    expect(streamHoldMs("tab-1")).toBe(HIDDEN_STREAM_FLUSH_MS)
    view.update(true)
    expect(streamHoldMs("tab-1")).toBeNull()
  })

  it("holds every view's deltas longer while the page is hidden", () => {
    registerStreamView("tab-1", true)
    registerStreamView("tab-2", false)
    setPage("hidden")
    expect(streamHoldMs("tab-1")).toBe(PAGE_HIDDEN_STREAM_FLUSH_MS)
    expect(streamHoldMs("tab-2")).toBe(PAGE_HIDDEN_STREAM_FLUSH_MS)
    setPage("visible")
    expect(streamHoldMs("tab-1")).toBeNull()
    expect(streamHoldMs("tab-2")).toBe(HIDDEN_STREAM_FLUSH_MS)
  })

  it("tells the listeners when a hidden view comes on screen", () => {
    const shown = vi.fn()
    onStreamViewShown(shown)
    const view = registerStreamView("tab-1", false)
    expect(shown).not.toHaveBeenCalled()
    view.update(false)
    expect(shown).not.toHaveBeenCalled()
    view.update(true)
    expect(shown).toHaveBeenCalledExactlyOnceWith("tab-1")
    view.update(true)
    expect(shown).toHaveBeenCalledTimes(1)
  })

  it("tells the listeners about every shown view when the page comes back", () => {
    const shown = vi.fn()
    onStreamViewShown(shown)
    registerStreamView("tab-1", true)
    registerStreamView("tab-2", false)
    setPage("hidden")
    expect(shown).not.toHaveBeenCalled()
    setPage("visible")
    expect(shown.mock.calls).toEqual([["tab-1"]])
  })

  it("waits for the page when a view comes forward in a hidden window", () => {
    const shown = vi.fn()
    onStreamViewShown(shown)
    const view = registerStreamView("tab-1", false)
    setPage("hidden")
    view.update(true)
    expect(shown).not.toHaveBeenCalled()
    setPage("visible")
    expect(shown).toHaveBeenCalledExactlyOnceWith("tab-1")
  })

  it("lets a later view of the key replace an earlier one", () => {
    const first = registerStreamView("tab-1", false)
    const second = registerStreamView("tab-1", true)
    expect(streamHoldMs("tab-1")).toBeNull()
    // The replaced view can neither change nor remove the current one.
    first.update(false)
    first.dispose()
    expect(streamHoldMs("tab-1")).toBeNull()
    second.update(false)
    expect(streamHoldMs("tab-1")).toBe(HIDDEN_STREAM_FLUSH_MS)
    second.dispose()
    expect(streamHoldMs("tab-1")).toBeNull()
  })

  it("stops telling a listener once it unsubscribes", () => {
    const shown = vi.fn()
    const off = onStreamViewShown(shown)
    const view = registerStreamView("tab-1", false)
    off()
    view.update(true)
    expect(shown).not.toHaveBeenCalled()
  })

  it("throttles the front view while the window is unfocused and flushes on focus", () => {
    let focused = true
    const hasFocusSpy = vi
      .spyOn(document, "hasFocus")
      .mockImplementation(() => focused)
    const stopIdle = startWindowIdleTracking()
    const shown = vi.fn()
    const off = onStreamViewShown(shown)
    try {
      registerStreamView("tab-1", true)
      registerStreamView("tab-2", false)
      expect(streamHoldMs("tab-1")).toBeNull()

      focused = false
      window.dispatchEvent(new Event("blur"))
      expect(streamHoldMs("tab-1")).toBe(UNFOCUSED_STREAM_FLUSH_MS)
      expect(streamHoldMs("tab-2")).toBe(UNFOCUSED_STREAM_FLUSH_MS)
      expect(shown).not.toHaveBeenCalled()

      focused = true
      window.dispatchEvent(new Event("focus"))
      expect(streamHoldMs("tab-1")).toBeNull()
      expect(streamHoldMs("tab-2")).toBe(HIDDEN_STREAM_FLUSH_MS)
      expect(shown.mock.calls).toEqual([["tab-1"]])
    } finally {
      off()
      stopIdle()
      hasFocusSpy.mockRestore()
    }
  })
})
