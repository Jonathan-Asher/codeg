import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/session-transfer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/session-transfer")>()),
  planSessionTransfer: vi.fn(),
  runSessionTransfer: vi.fn(),
  openMovedSession: vi.fn(),
}))
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

import { toast } from "sonner"
import {
  openMovedSession,
  planSessionTransfer,
  runSessionTransfer,
  type TransferOutcome,
  type TransferPlan,
} from "@/lib/session-transfer"
import enMessages from "@/i18n/messages/en.json"
import { MoveToServerDialog } from "./move-to-server-dialog"

const MB = 1024 * 1024

function plan(overrides: Partial<TransferPlan> = {}): TransferPlan {
  return {
    conversationId: 7,
    agentType: "claude_code",
    serverName: "Box",
    connectionId: 1,
    sourceFolder: "/Users/me/Work/app",
    sourceCwd: "/Users/me/Work/app",
    homeRelative: "Work/app",
    targetFolder: "/Users/box/Work/app",
    target: {
      version: 1,
      instanceId: "abcdef0123456789",
      instanceName: "box",
      home: "/Users/box",
      targetFolder: "/Users/box/Work/app",
      folderState: "missing",
      folderWritable: true,
      refusal: null,
      existingConversationId: null,
      historyExists: false,
      replaceAllowed: true,
      maxBundleBytes: 8 * 1024 * MB,
    },
    history: [
      { root: "claude_project", path: "s.jsonl", size: 40_000 },
      { root: "claude_project", path: "s/subagents/a.jsonl", size: 10_000 },
      { root: "claude_file_history", path: "s/abc@v1", size: 2_000 },
    ],
    historyBytes: 52_000,
    copiesFolder: true,
    folder: {
      files: 120,
      dirs: 9,
      symlinks: 0,
      bytes: 3 * MB,
      excluded: ["node_modules", "target"],
      excludedCount: 2,
      skipped: 0,
    },
    totalBytes: 3 * MB + 52_000,
    confirmThresholdBytes: 200 * MB,
    needsConfirm: false,
    duplicate: false,
    replaceAllowed: true,
    refusal: null,
    ...overrides,
  }
}

const OUTCOME: TransferOutcome = {
  conversationId: 7,
  serverName: "Box",
  connectionId: 1,
  link: "codeg://session/88?server=abcdef0123456789",
  archived: true,
  target: {
    conversationId: 88,
    folderId: 3,
    folderPath: "/Users/box/Work/app",
    link: "codeg://session/88?server=abcdef0123456789",
    replaced: false,
    historyFiles: 3,
    folderCopied: true,
    bytes: 3 * MB,
  },
}

function renderDialog(onOpenChange = vi.fn()) {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <MoveToServerDialog
        conversationId={7}
        title="Fix the login"
        agentType="claude_code"
        connectionId={1}
        serverName="Box"
        open
        onOpenChange={onOpenChange}
      />
    </NextIntlClientProvider>
  )
  return { onOpenChange, user: userEvent.setup() }
}

beforeEach(() => {
  vi.mocked(planSessionTransfer).mockReset()
  vi.mocked(runSessionTransfer).mockReset()
  vi.mocked(openMovedSession).mockReset().mockResolvedValue(undefined)
  vi.mocked(toast.success).mockReset()
})

afterEach(cleanup)

describe("MoveToServerDialog", () => {
  it("reviews the folder copy and the history, then moves and opens the copy", async () => {
    vi.mocked(planSessionTransfer).mockResolvedValueOnce(plan())
    vi.mocked(runSessionTransfer).mockResolvedValueOnce(OUTCOME)
    const { user, onOpenChange } = renderDialog()

    expect(screen.getByRole("status").textContent).toBe("Checking Box…")
    expect(planSessionTransfer).toHaveBeenCalledWith(7, 1, null)
    expect(
      await screen.findByText(
        "Not there yet: the folder is copied (120 files, 3.0 MB)."
      )
    ).toBeTruthy()
    expect(screen.getByText("Left out: node_modules, target")).toBeTruthy()
    expect(screen.getByTestId("move-history").textContent).toBe(
      "Claude Code: 3 files, 50.8 KB"
    )
    expect(
      (screen.getByLabelText("Folder on Box") as HTMLInputElement).value
    ).toBe("/Users/box/Work/app")

    const move = screen.getByRole("button", { name: "Move" })
    await waitFor(() => expect(move).not.toBeDisabled())
    await user.click(move)
    expect(runSessionTransfer).toHaveBeenCalledWith(7, 1, {
      targetFolder: null,
      replace: false,
    })
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(toast.success).toHaveBeenCalledWith(
      "Moved to Box",
      expect.objectContaining({ action: expect.anything() })
    )
    expect(openMovedSession).toHaveBeenCalledWith(OUTCOME.link)
  })

  it("says a folder already there is used as it is", async () => {
    const base = plan()
    vi.mocked(planSessionTransfer).mockResolvedValueOnce(
      plan({
        copiesFolder: false,
        folder: null,
        target: { ...base.target!, folderState: "exists" },
      })
    )
    renderDialog()
    expect(
      (await screen.findByTestId("move-folder-exists")).textContent
    ).toMatch(/^Already on Box: its files are used as they are/)
    expect(screen.queryByTestId("move-folder-copy")).toBeNull()
  })

  it("asks a second time before a large move", async () => {
    vi.mocked(planSessionTransfer).mockResolvedValueOnce(
      plan({ needsConfirm: true, totalBytes: 450 * MB })
    )
    vi.mocked(runSessionTransfer).mockResolvedValueOnce(OUTCOME)
    const { user } = renderDialog()
    const confirm = await screen.findByRole("checkbox", {
      name: "Copy 450.0 MB to Box",
    })
    const move = screen.getByRole("button", { name: "Move" })
    expect(move).toBeDisabled()
    await user.click(confirm)
    await waitFor(() => expect(move).not.toBeDisabled())
  })

  it("needs replace for a session already there", async () => {
    vi.mocked(planSessionTransfer).mockResolvedValueOnce(
      plan({ duplicate: true, copiesFolder: false, folder: null })
    )
    vi.mocked(runSessionTransfer).mockResolvedValueOnce(OUTCOME)
    const { user } = renderDialog()
    expect(
      await screen.findByText("This session is already on Box.")
    ).toBeTruthy()
    const move = screen.getByRole("button", { name: "Move" })
    expect(move).toBeDisabled()
    await user.click(screen.getByTestId("move-replace"))
    await waitFor(() => expect(move).not.toBeDisabled())
    await user.click(move)
    expect(runSessionTransfer).toHaveBeenCalledWith(7, 1, {
      targetFolder: null,
      replace: true,
    })
  })

  it("shows the target's refusal in plain words and keeps Move off", async () => {
    vi.mocked(planSessionTransfer).mockResolvedValueOnce(
      plan({
        agentType: "codex",
        duplicate: true,
        replaceAllowed: false,
        refusal: {
          code: "already_exists",
          message: "This Codex thread is already on the other computer.",
          i18n_key: "errors.codex_already_on_target",
          i18n_params: { code: "codex_already_on_target" },
        },
      })
    )
    renderDialog()
    const refusal = await screen.findByTestId("move-refusal")
    expect(refusal.textContent).toBe(
      "This Codex thread is already on the other computer, and codeg never overwrites Codex history."
    )
    expect(screen.queryByTestId("move-replace")).toBeNull()
    expect(screen.getByRole("button", { name: "Move" })).toBeDisabled()
    // Codex itself is left alone here.
    expect(screen.getByText(/only codeg archives its copy/)).toBeTruthy()
  })

  it("shows why the session cannot go at all", async () => {
    vi.mocked(planSessionTransfer).mockRejectedValueOnce({
      code: "turn_in_progress",
      message: "The session is working.",
      i18n_key: "errors.conversation_running",
      i18n_params: { code: "conversation_running" },
    })
    renderDialog()
    expect((await screen.findByTestId("move-server-error")).textContent).toBe(
      "The session is working. Move it once its reply has finished."
    )
    expect(screen.getByRole("button", { name: "Move" })).toBeDisabled()
  })

  it("asks where a folder outside the home goes, and plans again there", async () => {
    vi.mocked(planSessionTransfer)
      .mockResolvedValueOnce(
        plan({
          homeRelative: null,
          targetFolder: null,
          target: null,
          copiesFolder: false,
          folder: null,
          refusal: {
            code: "invalid_input",
            message: "choose",
            i18n_key: "errors.target_folder_required",
            i18n_params: { code: "target_folder_required" },
          },
        })
      )
      .mockResolvedValueOnce(plan({ targetFolder: "/Users/box/Projects/app" }))
    vi.mocked(runSessionTransfer).mockResolvedValueOnce(OUTCOME)
    const { user } = renderDialog()
    expect((await screen.findByTestId("move-refusal")).textContent).toMatch(
      /outside the home folder; type where it goes/
    )
    const field = screen.getByLabelText("Folder on Box")
    await user.type(field, "/Users/box/Projects/app")
    await user.click(screen.getByRole("button", { name: "Check" }))
    expect(planSessionTransfer).toHaveBeenLastCalledWith(
      7,
      1,
      "/Users/box/Projects/app"
    )
    const move = screen.getByRole("button", { name: "Move" })
    await waitFor(() => expect(move).not.toBeDisabled())
    await user.click(move)
    expect(runSessionTransfer).toHaveBeenCalledWith(7, 1, {
      targetFolder: "/Users/box/Projects/app",
      replace: false,
    })
  })

  it("keeps the dialog open with the reason when the move fails", async () => {
    vi.mocked(planSessionTransfer).mockResolvedValueOnce(plan())
    vi.mocked(runSessionTransfer).mockRejectedValueOnce({
      code: "network_error",
      message: "The other computer could not be reached.",
      detail: "error sending request: connection refused",
      i18n_key: "errors.target_unreachable",
      i18n_params: { code: "target_unreachable" },
    })
    const { user, onOpenChange } = renderDialog()
    const move = await screen.findByRole("button", { name: "Move" })
    await waitFor(() => expect(move).not.toBeDisabled())
    await user.click(move)
    const failed = await screen.findByTestId("move-failed")
    expect(failed.textContent).toContain(
      "The move did not complete: The other computer could not be reached."
    )
    expect(failed.textContent).toContain("connection refused")
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
    expect(openMovedSession).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Move" })).not.toBeDisabled()
  })
})
