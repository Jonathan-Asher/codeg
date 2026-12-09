import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  shellCall: vi.fn(),
}))

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: mocks.call }),
  getShellTransport: () => ({ call: mocks.shellCall }),
}))

import {
  canOfferMoveToServer,
  getSessionMoveRecords,
  moveToServerBlock,
  openMovedSession,
  planSessionTransfer,
  runSessionTransfer,
  transferRefusalCode,
} from "./session-transfer"

beforeEach(() => {
  mocks.call.mockReset().mockResolvedValue(undefined)
  mocks.shellCall.mockReset().mockResolvedValue(undefined)
})

describe("which sessions can move", () => {
  it("offers a top-level project session only", () => {
    expect(canOfferMoveToServer({ kind: "regular", parent_id: null })).toBe(
      true
    )
    expect(canOfferMoveToServer({ kind: "chat", parent_id: null })).toBe(false)
    expect(canOfferMoveToServer({ kind: "regular", parent_id: 4 })).toBe(false)
    expect(canOfferMoveToServer(null)).toBe(false)
  })

  it("moves the history of Claude Code, Codex and Pi only", () => {
    for (const agent of ["claude_code", "codex", "pi"]) {
      expect(moveToServerBlock({ agent_type: agent, external_id: "s1" })).toBe(
        null
      )
    }
    expect(moveToServerBlock({ agent_type: "gemini", external_id: "s1" })).toBe(
      "unsupported_agent"
    )
    expect(
      moveToServerBlock({ agent_type: "claude_code", external_id: null })
    ).toBe("no_session")
  })
})

describe("calls", () => {
  it("plans and moves on this desktop's own backend", async () => {
    await planSessionTransfer(7, 2)
    expect(mocks.shellCall).toHaveBeenLastCalledWith("plan_session_transfer", {
      conversationId: 7,
      connectionId: 2,
      targetFolder: null,
    })
    await planSessionTransfer(7, 2, "  /Users/box/x  ")
    expect(mocks.shellCall).toHaveBeenLastCalledWith("plan_session_transfer", {
      conversationId: 7,
      connectionId: 2,
      targetFolder: "/Users/box/x",
    })
    await runSessionTransfer(7, 2, { replace: true })
    expect(mocks.shellCall).toHaveBeenLastCalledWith("run_session_transfer", {
      conversationId: 7,
      connectionId: 2,
      targetFolder: null,
      replace: true,
    })
    await openMovedSession("codeg://session/8?server=abc")
    expect(mocks.shellCall).toHaveBeenLastCalledWith("open_deep_link", {
      url: "codeg://session/8?server=abc",
    })
    expect(mocks.call).not.toHaveBeenCalled()
  })

  it("reads move records from the window's own server", async () => {
    await getSessionMoveRecords(5)
    expect(mocks.call).toHaveBeenCalledWith("get_session_move_records", {
      conversationId: 5,
    })
  })
})

describe("transferRefusalCode", () => {
  it("reads the code only from a refusal's own key", () => {
    expect(
      transferRefusalCode({
        i18n_key: "errors.already_on_target",
        i18n_params: { code: "already_on_target" },
      })
    ).toBe("already_on_target")
    expect(
      transferRefusalCode({
        i18n_key: "errors.other",
        i18n_params: { code: "already_on_target" },
      })
    ).toBe(null)
    expect(transferRefusalCode(null)).toBe(null)
  })
})
