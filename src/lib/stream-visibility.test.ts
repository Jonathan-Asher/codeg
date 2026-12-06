import { afterEach, describe, expect, it, vi } from "vitest"

import {
  onStreamViewShown,
  registerStreamView,
  resetStreamVisibilityForTests,
  streamViewHidden,
} from "./stream-visibility"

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
    expect(streamViewHidden("tab-1")).toBe(false)
  })

  it("is hidden while the view's tab is in the background", () => {
    const view = registerStreamView("tab-1", false)
    expect(streamViewHidden("tab-1")).toBe(true)
    view.update(true)
    expect(streamViewHidden("tab-1")).toBe(false)
  })

  it("is hidden while the page is, whatever the tab", () => {
    registerStreamView("tab-1", true)
    setPage("hidden")
    expect(streamViewHidden("tab-1")).toBe(true)
    setPage("visible")
    expect(streamViewHidden("tab-1")).toBe(false)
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
    expect(streamViewHidden("tab-1")).toBe(false)
    // The replaced view can neither change nor remove the current one.
    first.update(false)
    first.dispose()
    expect(streamViewHidden("tab-1")).toBe(false)
    second.update(false)
    expect(streamViewHidden("tab-1")).toBe(true)
    second.dispose()
    expect(streamViewHidden("tab-1")).toBe(false)
  })

  it("stops telling a listener once it unsubscribes", () => {
    const shown = vi.fn()
    const off = onStreamViewShown(shown)
    const view = registerStreamView("tab-1", false)
    off()
    view.update(true)
    expect(shown).not.toHaveBeenCalled()
  })
})
