import { afterEach, describe, expect, it } from "vitest"

import {
  clearSessionBusy,
  reportSessionBusy,
  sessionBusyFor,
  sessionBusyRetryDelayMs,
  useSessionBusyStore,
} from "@/stores/session-busy-store"

describe("session-busy-store", () => {
  afterEach(() => {
    useSessionBusyStore.setState({ bySession: {} })
  })

  it("counts every refusal from the first one on", () => {
    reportSessionBusy("thread-1", 1_000)
    expect(sessionBusyFor("thread-1")).toEqual({ since: 1_000, attempts: 1 })
    reportSessionBusy("thread-1", 5_000)
    expect(sessionBusyFor("thread-1")).toEqual({ since: 1_000, attempts: 2 })
    expect(sessionBusyFor("thread-2")).toBeUndefined()
  })

  it("forgets a session once it is free", () => {
    reportSessionBusy("thread-1")
    reportSessionBusy("thread-2")
    clearSessionBusy("thread-1")
    expect(sessionBusyFor("thread-1")).toBeUndefined()
    expect(sessionBusyFor("thread-2")).toBeDefined()
    // Clearing what is not there changes nothing.
    const before = useSessionBusyStore.getState()
    clearSessionBusy("thread-1")
    clearSessionBusy(null)
    expect(useSessionBusyStore.getState()).toBe(before)
  })

  it("ignores a refusal with no session id", () => {
    reportSessionBusy("")
    expect(useSessionBusyStore.getState().bySession).toEqual({})
  })

  it("tries again soon at first, then every 30 seconds", () => {
    expect(sessionBusyRetryDelayMs(0)).toBe(4_000)
    expect(sessionBusyRetryDelayMs(1)).toBe(4_000)
    expect(sessionBusyRetryDelayMs(2)).toBe(8_000)
    expect(sessionBusyRetryDelayMs(3)).toBe(15_000)
    expect(sessionBusyRetryDelayMs(4)).toBe(30_000)
    expect(sessionBusyRetryDelayMs(40)).toBe(30_000)
  })
})
