import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  FOCUS_HISTORY_LIMIT,
  __resetFocusHistoryForTests,
  focusHistory,
  focusHistoryKey,
  lastFocusedSession,
  noteSessionFocused,
  readFocusHistory,
  useSessionFocusHistory,
} from "./session-focus-history"

const T0 = Date.parse("2026-12-06T10:00:00.000Z")

const ids = () => focusHistory().map((entry) => entry.id)

beforeEach(() => {
  localStorage.clear()
  __resetFocusHistoryForTests()
})

afterEach(() => {
  localStorage.clear()
  __resetFocusHistoryForTests()
})

describe("session focus history", () => {
  it("lists the sessions brought to the front, the latest first, once each", () => {
    noteSessionFocused(1, T0)
    noteSessionFocused(2, T0 + 1_000)
    noteSessionFocused(3, T0 + 2_000)
    noteSessionFocused(1, T0 + 3_000)

    expect(ids()).toEqual([1, 3, 2])
    expect(lastFocusedSession()).toBe(1)
    expect(focusHistory()[0]).toEqual({ id: 1, at: T0 + 3_000 })
  })

  it("survives a reload: it is read back from this device's storage", () => {
    noteSessionFocused(4, T0)
    noteSessionFocused(9, T0 + 1_000)

    __resetFocusHistoryForTests() // the window reloads
    expect(ids()).toEqual([9, 4])
  })

  it("keeps the latest ones only, up to the bound", () => {
    const total = FOCUS_HISTORY_LIMIT + 50
    for (let i = 1; i <= total; i++) noteSessionFocused(i, T0 + i)

    const kept = readFocusHistory()
    expect(kept).toHaveLength(FOCUS_HISTORY_LIMIT)
    expect(kept[0].id).toBe(total)
    expect(kept[kept.length - 1].id).toBe(total - FOCUS_HISTORY_LIMIT + 1)
  })

  it("keeps one history per server", () => {
    localStorage.setItem(
      focusHistoryKey("remote-7"),
      JSON.stringify([{ id: 42, at: T0 }])
    )
    noteSessionFocused(1, T0)

    expect(ids()).toEqual([1])
    expect(readFocusHistory("remote-7").map((e) => e.id)).toEqual([42])
  })

  it("places a focus recorded late by its time, not on top", () => {
    noteSessionFocused(1, T0 + 5_000)
    noteSessionFocused(2, T0 + 1_000)

    expect(ids()).toEqual([1, 2])
  })

  it("starts from what another window stored since", () => {
    noteSessionFocused(1, T0)
    // Another window of this device writes the shared record.
    localStorage.setItem(
      focusHistoryKey(),
      JSON.stringify([
        { id: 5, at: T0 + 2_000 },
        { id: 1, at: T0 },
      ])
    )
    noteSessionFocused(6, T0 + 3_000)

    expect(ids()).toEqual([6, 5, 1])
  })

  it("follows another window's writes live", () => {
    const { result } = renderHook(() => useSessionFocusHistory())
    expect(result.current).toEqual([])

    act(() => {
      localStorage.setItem(
        focusHistoryKey(),
        JSON.stringify([{ id: 8, at: T0 }])
      )
      window.dispatchEvent(
        new StorageEvent("storage", { key: focusHistoryKey() })
      )
    })
    expect(result.current.map((e) => e.id)).toEqual([8])

    act(() => noteSessionFocused(3, T0 + 1_000))
    expect(result.current.map((e) => e.id)).toEqual([3, 8])
  })

  it("reads a damaged record as empty", () => {
    localStorage.setItem(focusHistoryKey(), "{not json")
    expect(ids()).toEqual([])
    localStorage.setItem(
      focusHistoryKey(),
      JSON.stringify([{ id: "x", at: 1 }, null, { id: 2, at: T0 }])
    )
    __resetFocusHistoryForTests()
    expect(ids()).toEqual([2])
  })
})
