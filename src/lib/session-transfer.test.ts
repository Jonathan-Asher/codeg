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
  folderChoiceOutcome,
  getSessionMoveRecords,
  moveToServerBlock,
  openMovedSession,
  planSessionTransfer,
  refusalSizes,
  runSessionTransfer,
  transferRefusalCode,
  type TransferPlan,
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
      historyOnly: false,
    })
    await runSessionTransfer(7, 2, { historyOnly: true })
    expect(mocks.shellCall).toHaveBeenLastCalledWith("run_session_transfer", {
      conversationId: 7,
      connectionId: 2,
      targetFolder: null,
      replace: false,
      historyOnly: true,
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

const MB = 1024 * 1024

const TOO_LARGE = {
  code: "invalid_input",
  message: "too large",
  i18n_key: "errors.bundle_too_large",
  i18n_params: {
    code: "bundle_too_large",
    needed: "32780572781",
    free: "7489654784",
  },
}

function missingFolderPlan(
  overrides: Partial<TransferPlan> = {}
): TransferPlan {
  return {
    conversationId: 7,
    agentType: "codex",
    serverName: "Box",
    connectionId: 1,
    sourceFolder: "/Users/me/Documents/Work",
    sourceCwd: "/Users/me/Documents/Work",
    homeRelative: "Documents/Work",
    targetFolder: "/Users/box/Documents/Work",
    target: null,
    history: [],
    historyBytes: 81 * MB,
    folderMissing: true,
    copiesFolder: false,
    historyOnly: true,
    historyOnlyAvailable: true,
    historyOnlyReason: "too_large",
    folder: {
      files: 174_159,
      dirs: 1,
      symlinks: 0,
      bytes: 30_000 * MB,
      excluded: [],
      excludedCount: 0,
      skipped: 0,
    },
    folderShape: { isProject: false, repos: 6, projects: 9 },
    copyRefusal: TOO_LARGE,
    totalBytes: 81 * MB,
    confirmThresholdBytes: 200 * MB,
    needsConfirm: false,
    duplicate: false,
    replaceAllowed: true,
    refusal: null,
    ...overrides,
  }
}

describe("folderChoiceOutcome", () => {
  it("sends only the history, or the folder with its refusal", () => {
    const plan = missingFolderPlan()
    expect(folderChoiceOutcome(plan, true)).toEqual({
      historyOnly: true,
      copiesFolder: false,
      totalBytes: 81 * MB,
      needsConfirm: false,
      refusal: null,
    })
    expect(folderChoiceOutcome(plan, false)).toEqual({
      historyOnly: false,
      copiesFolder: true,
      totalBytes: 30_081 * MB,
      needsConfirm: true,
      refusal: TOO_LARGE,
    })
  })

  it("has no choice for a folder already there, or a target that cannot make it", () => {
    const there = missingFolderPlan({
      folderMissing: false,
      historyOnly: false,
      historyOnlyReason: null,
      folder: null,
      copyRefusal: null,
    })
    for (const historyOnly of [true, false]) {
      expect(folderChoiceOutcome(there, historyOnly)).toMatchObject({
        historyOnly: false,
        copiesFolder: false,
        totalBytes: 81 * MB,
      })
    }
    const older = missingFolderPlan({
      historyOnlyAvailable: false,
      historyOnly: false,
      copiesFolder: true,
    })
    expect(folderChoiceOutcome(older, true)).toMatchObject({
      historyOnly: false,
      copiesFolder: true,
      refusal: TOO_LARGE,
    })
  })

  it("keeps a refusal that holds whichever way the folder goes", () => {
    const refusal = { ...TOO_LARGE, i18n_key: "errors.target_unreachable" }
    const plan = missingFolderPlan({ refusal })
    expect(folderChoiceOutcome(plan, true).refusal).toBe(refusal)
    expect(folderChoiceOutcome(plan, false).refusal).toBe(refusal)
  })
})

describe("refusalSizes", () => {
  it("reads the sizes a too-large refusal names", () => {
    expect(refusalSizes(TOO_LARGE)).toEqual({
      needed: 32780572781,
      free: 7489654784,
      limit: null,
    })
    expect(refusalSizes({ i18n_params: { needed: "10", limit: "4" } })).toEqual(
      { needed: 10, free: null, limit: 4 }
    )
    expect(refusalSizes({ i18n_params: { needed: "10" } })).toBe(null)
    expect(refusalSizes({ i18n_params: { needed: "lots", free: "1" } })).toBe(
      null
    )
    expect(refusalSizes({ i18n_params: { code: "x" } })).toBe(null)
    expect(refusalSizes(null)).toBe(null)
  })
})
