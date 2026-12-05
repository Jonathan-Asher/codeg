import { cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  remoteId: 7 as number | null,
  ready: [] as Array<() => void>,
  retry: vi.fn(),
}))
vi.mock("@/lib/transport", () => ({
  isDesktop: () => true,
  getActiveRemoteConnectionId: () => h.remoteId,
  getTransport: () => ({
    onReady: (cb: () => void) => {
      h.ready.push(cb)
      return () => {
        h.ready = h.ready.filter((c) => c !== cb)
      }
    },
  }),
}))
vi.mock("@/lib/settings-sync/fan-out", () => ({ retryPendingSyncs: h.retry }))

import { markPending } from "@/lib/settings-sync/store"
import { SettingsSyncOnConnect } from "./settings-sync-on-connect"

beforeEach(() => {
  window.localStorage.clear()
  h.remoteId = 7
  h.ready = []
  h.retry.mockReset().mockResolvedValue([])
})

afterEach(() => cleanup())

describe("SettingsSyncOnConnect", () => {
  it("copies what this server missed when its window opens and each time the link comes up", () => {
    markPending(7, ["talk"], "skip")
    const { unmount } = render(<SettingsSyncOnConnect />)
    expect(h.retry).toHaveBeenCalledWith({ only: 7 })

    h.ready.forEach((cb) => cb())
    expect(h.retry).toHaveBeenCalledTimes(2)

    unmount()
    expect(h.ready).toHaveLength(0)
  })

  it("does nothing when nothing is owed, or in this machine's own window", () => {
    render(<SettingsSyncOnConnect />)
    h.ready.forEach((cb) => cb())
    expect(h.retry).not.toHaveBeenCalled()
    cleanup()

    h.remoteId = null
    markPending(7, ["talk"], "skip")
    render(<SettingsSyncOnConnect />)
    expect(h.retry).not.toHaveBeenCalled()
    expect(h.ready).toHaveLength(0)
  })
})
