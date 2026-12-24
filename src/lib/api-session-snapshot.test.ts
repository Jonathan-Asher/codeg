import { beforeEach, describe, expect, it, vi } from "vitest"

const call = vi.hoisted(() => vi.fn())
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call }),
  getShellTransport: () => ({ call }),
  getServerBaseUrl: () => "http://localhost",
  isDesktop: () => true,
  isRemoteDesktopMode: () => false,
  getActiveRemoteConnectionId: () => null,
  notifyRemoteDesktopUnauthorized: vi.fn(),
}))

import { acpGetSessionSnapshot } from "./api"

beforeEach(() => {
  call.mockReset()
  call.mockResolvedValue(null)
})

describe("acpGetSessionSnapshot", () => {
  it("asks for the whole state as it always did", async () => {
    await acpGetSessionSnapshot("c1")
    expect(call).toHaveBeenCalledWith("acp_get_session_snapshot", {
      connectionId: "c1",
    })
  })

  it("asks for the state without the running turn", async () => {
    await acpGetSessionSnapshot("c1", { omitLive: true })
    expect(call).toHaveBeenCalledWith("acp_get_session_snapshot", {
      connectionId: "c1",
      omitLive: true,
    })
  })
})
