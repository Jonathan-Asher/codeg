import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it } from "vitest"

import {
  loadDraftSyncEnabled,
  saveDraftSyncEnabled,
  useDraftSyncEnabled,
} from "./draft-sync-prefs"

beforeEach(() => {
  localStorage.clear()
})

describe("draft sync preference", () => {
  it("is on until turned off", () => {
    expect(loadDraftSyncEnabled()).toBe(true)
    saveDraftSyncEnabled(false)
    expect(loadDraftSyncEnabled()).toBe(false)
    saveDraftSyncEnabled(true)
    expect(loadDraftSyncEnabled()).toBe(true)
  })

  it("reaches every open composer at once", () => {
    const { result } = renderHook(() => useDraftSyncEnabled())
    expect(result.current[0]).toBe(true)
    act(() => saveDraftSyncEnabled(false))
    expect(result.current[0]).toBe(false)
    act(() => result.current[1](true))
    expect(result.current[0]).toBe(true)
  })
})
