import { renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useSessionBusyRetry } from "@/hooks/use-session-busy-retry"

describe("useSessionBusyRetry", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("tries once after the wait for the refusals so far", () => {
    const onRetry = vi.fn()
    renderHook(() =>
      useSessionBusyRetry({ enabled: true, attempts: 1, onRetry })
    )
    vi.advanceTimersByTime(3_999)
    expect(onRetry).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onRetry).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(60_000)
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it("re-arms on each new refusal, waiting longer", () => {
    const onRetry = vi.fn()
    const { rerender } = renderHook(
      ({ attempts }) =>
        useSessionBusyRetry({ enabled: true, attempts, onRetry }),
      { initialProps: { attempts: 1 } }
    )
    vi.advanceTimersByTime(4_000)
    expect(onRetry).toHaveBeenCalledTimes(1)
    rerender({ attempts: 2 })
    vi.advanceTimersByTime(7_999)
    expect(onRetry).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(onRetry).toHaveBeenCalledTimes(2)
  })

  it("does nothing while disabled, and stops when it becomes so", () => {
    const onRetry = vi.fn()
    const { rerender } = renderHook(
      ({ enabled }) => useSessionBusyRetry({ enabled, attempts: 1, onRetry }),
      { initialProps: { enabled: false } }
    )
    vi.advanceTimersByTime(60_000)
    expect(onRetry).not.toHaveBeenCalled()
    rerender({ enabled: true })
    vi.advanceTimersByTime(2_000)
    rerender({ enabled: false })
    vi.advanceTimersByTime(60_000)
    expect(onRetry).not.toHaveBeenCalled()
  })
})
