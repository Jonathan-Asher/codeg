import { renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  noteSpaceShown,
  readSpaceRecency,
  spaceRecencyKey,
  SPACE_RECENCY_LIMIT,
  useRecordSpaceRecency,
} from "./space-recency"
import {
  __resetWorkspaceWindowForTests,
  setCurrentTabSet,
} from "./workspace-window"

beforeEach(() => {
  localStorage.clear()
  __resetWorkspaceWindowForTests(null, { kind: "default" })
})

afterEach(() => {
  vi.restoreAllMocks()
  __resetWorkspaceWindowForTests()
  window.history.replaceState(null, "", "/")
})

describe("noteSpaceShown", () => {
  it("records when each space was last in front", () => {
    noteSpaceShown({ kind: "default" }, 100)
    noteSpaceShown({ kind: "space", spaceId: 7 }, 200)
    expect(readSpaceRecency()).toEqual({ default: 100, s7: 200 })
  })

  it("never records an untitled window's set", () => {
    noteSpaceShown({ kind: "loose", windowId: 4 }, 100)
    expect(readSpaceRecency()).toEqual({})
  })

  it("keeps a later visit another window recorded", () => {
    noteSpaceShown({ kind: "space", spaceId: 7 }, 500)
    noteSpaceShown({ kind: "space", spaceId: 7 }, 300)
    expect(readSpaceRecency().s7).toBe(500)
  })

  it("keeps each server's record apart", () => {
    noteSpaceShown({ kind: "space", spaceId: 7 }, 100)
    window.history.replaceState(null, "", "/?remoteConnectionId=2")
    noteSpaceShown({ kind: "space", spaceId: 7 }, 900)
    expect(readSpaceRecency("local")).toEqual({ s7: 100 })
    expect(readSpaceRecency("remote-2")).toEqual({ s7: 900 })
  })

  it("drops the oldest past the limit", () => {
    for (let i = 1; i <= SPACE_RECENCY_LIMIT + 3; i++) {
      noteSpaceShown({ kind: "space", spaceId: i }, i)
    }
    const kept = readSpaceRecency()
    expect(Object.keys(kept)).toHaveLength(SPACE_RECENCY_LIMIT)
    expect(kept.s1).toBeUndefined()
    expect(kept[`s${SPACE_RECENCY_LIMIT + 3}`]).toBe(SPACE_RECENCY_LIMIT + 3)
  })

  it("reads nothing from a broken record", () => {
    localStorage.setItem(spaceRecencyKey(), "{not json")
    expect(readSpaceRecency()).toEqual({})
    localStorage.setItem(spaceRecencyKey(), JSON.stringify({ s1: "x", s2: 4 }))
    expect(readSpaceRecency()).toEqual({ s2: 4 })
  })
})

describe("useRecordSpaceRecency", () => {
  it("records the set the window moves to, and the one it comes back on", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false)
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000)
    renderHook(() => useRecordSpaceRecency(true))
    // Not in front when it started: nothing yet.
    expect(readSpaceRecency()).toEqual({})

    setCurrentTabSet({ kind: "space", spaceId: 7 })
    expect(readSpaceRecency()).toEqual({ s7: 1_000 })

    now.mockReturnValue(2_000)
    window.dispatchEvent(new Event("focus"))
    expect(readSpaceRecency()).toEqual({ s7: 2_000 })
  })

  it("records the set on screen at once in a window in front", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true)
    vi.spyOn(Date, "now").mockReturnValue(5_000)
    renderHook(() => useRecordSpaceRecency(true))
    expect(readSpaceRecency()).toEqual({ default: 5_000 })
  })

  it("records nothing against a server without spaces", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true)
    const { unmount } = renderHook(() => useRecordSpaceRecency(false))
    setCurrentTabSet({ kind: "space", spaceId: 7 })
    window.dispatchEvent(new Event("focus"))
    expect(readSpaceRecency()).toEqual({})
    unmount()
  })
})
