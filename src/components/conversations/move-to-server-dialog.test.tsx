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
const GB = 1024 * MB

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
      canCreateFolder: true,
    },
    history: [
      { root: "claude_project", path: "s.jsonl", size: 40_000 },
      { root: "claude_project", path: "s/subagents/a.jsonl", size: 10_000 },
      { root: "claude_file_history", path: "s/abc@v1", size: 2_000 },
    ],
    historyBytes: 52_000,
    folderMissing: true,
    copiesFolder: true,
    historyOnly: false,
    historyOnlyAvailable: true,
    historyOnlyReason: null,
    folderShape: { isProject: true, repos: 0, projects: 0 },
    copyRefusal: null,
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
    expect(await screen.findByText("Not on Box yet.")).toBeTruthy()
    // A normal project folder: copying it is the choice.
    const copy = screen.getByRole("radio", { name: /^Copy the folder/ })
    expect(copy.getAttribute("aria-checked")).toBe("true")
    expect(
      screen
        .getByRole("radio", { name: /^Move only the history/ })
        .getAttribute("aria-checked")
    ).toBe("false")
    expect(screen.getByText("Copy the folder (120 files, 3.0 MB)")).toBeTruthy()
    expect(screen.getByText("Left out: node_modules, target")).toBeTruthy()
    expect(screen.queryByTestId("move-history-only-reason")).toBeNull()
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
      historyOnly: false,
    })
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(toast.success).toHaveBeenCalledWith(
      "Moved to Box",
      expect.objectContaining({ action: expect.anything() })
    )
    expect(openMovedSession).toHaveBeenCalledWith(OUTCOME.link)
  })

  it("says only the history moves into a folder already there", async () => {
    const base = plan()
    vi.mocked(planSessionTransfer).mockResolvedValueOnce(
      plan({
        folderMissing: false,
        copiesFolder: false,
        folder: null,
        folderShape: null,
        target: { ...base.target!, folderState: "exists" },
      })
    )
    renderDialog()
    expect((await screen.findByTestId("move-folder-exists")).textContent).toBe(
      "Already on Box: only the session's history moves. The files in that folder are left as they are, and nothing is copied from here."
    )
    expect(screen.queryByTestId("move-folder-choice")).toBeNull()
    expect(screen.queryByRole("radio")).toBeNull()
  })

  it("asks a second time before a large copy, and not for the history alone", async () => {
    const base = plan()
    vi.mocked(planSessionTransfer).mockResolvedValueOnce(
      plan({
        folder: { ...base.folder!, bytes: 450 * MB - 52_000 },
        totalBytes: 450 * MB,
        needsConfirm: true,
      })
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

    // Only the history: 50.8 KB, nothing to confirm.
    await user.click(
      screen.getByRole("radio", { name: /^Move only the history/ })
    )
    expect(screen.queryByTestId("move-confirm-large")).toBeNull()
    await waitFor(() => expect(move).not.toBeDisabled())
    // Back to the copy: its confirmation is asked for again.
    await user.click(screen.getByRole("radio", { name: /^Copy the folder/ }))
    expect(
      (
        screen.getByRole("checkbox", {
          name: "Copy 450.0 MB to Box",
        }) as HTMLElement
      ).getAttribute("aria-checked")
    ).toBe("false")
    expect(move).toBeDisabled()
  })

  it("suggests only the history for a folder too large to copy, with its sizes", async () => {
    const tooLarge = {
      code: "invalid_input",
      message: "The session and its folder are too large to move.",
      detail: "30.5 GB to write, 7.0 GB free there",
      i18n_key: "errors.bundle_too_large",
      i18n_params: {
        code: "bundle_too_large",
        needed: "32780572781",
        free: "7489654784",
      },
    }
    vi.mocked(planSessionTransfer).mockResolvedValueOnce(
      plan({
        agentType: "codex",
        historyBytes: 81 * MB,
        history: [{ root: "codex_sessions", path: "r.jsonl", size: 81 * MB }],
        copiesFolder: false,
        historyOnly: true,
        historyOnlyReason: "too_large",
        folder: {
          files: 174_159,
          dirs: 9_000,
          symlinks: 0,
          bytes: 32_600_000_000,
          excluded: [],
          excludedCount: 0,
          skipped: 0,
        },
        copyRefusal: tooLarge,
        totalBytes: 81 * MB,
      })
    )
    vi.mocked(runSessionTransfer).mockResolvedValueOnce({
      ...OUTCOME,
      target: { ...OUTCOME.target, folderCopied: false, folderCreated: true },
    })
    const { user } = renderDialog()
    const historyOnly = await screen.findByRole("radio", {
      name: /^Move only the history/,
    })
    expect(historyOnly.getAttribute("aria-checked")).toBe("true")
    expect(
      screen.getByText(
        "An empty folder is made on Box; the files stay on this computer."
      )
    ).toBeTruthy()
    expect(screen.getByTestId("move-history-only-reason").textContent).toBe(
      "Suggested: the folder is too large to copy there."
    )
    expect(
      screen.getByText("Copy the folder (174,159 files, 30.4 GB)")
    ).toBeTruthy()
    expect(screen.getByTestId("move-copy-refusal").textContent).toBe(
      "Too large for Box: 30.5 GB to write, 7.0 GB free there."
    )
    expect(screen.queryByTestId("move-refusal")).toBeNull()
    expect(screen.queryByTestId("move-confirm-large")).toBeNull()

    // Copying is refused, in sizes, not byte counts.
    await user.click(screen.getByRole("radio", { name: /^Copy the folder/ }))
    const refusal = await screen.findByTestId("move-refusal")
    expect(refusal.textContent).toBe(
      "The session and its folder are too large to move.30.5 GB to write, 7.0 GB free there"
    )
    const move = screen.getByRole("button", { name: "Move" })
    expect(move).toBeDisabled()

    await user.click(
      screen.getByRole("radio", { name: /^Move only the history/ })
    )
    await waitFor(() => expect(move).not.toBeDisabled())
    expect(screen.queryByTestId("move-refusal")).toBeNull()
    await user.click(move)
    expect(runSessionTransfer).toHaveBeenCalledWith(7, 1, {
      targetFolder: null,
      replace: false,
      historyOnly: true,
    })
  })

  it("suggests only the history for a parent of many projects, and still copies on request", async () => {
    vi.mocked(planSessionTransfer).mockResolvedValueOnce(
      plan({
        copiesFolder: false,
        historyOnly: true,
        historyOnlyReason: "many_projects",
        folderShape: { isProject: false, repos: 6, projects: 9 },
        totalBytes: 52_000,
      })
    )
    vi.mocked(runSessionTransfer).mockResolvedValueOnce(OUTCOME)
    const { user } = renderDialog()
    expect(
      (await screen.findByTestId("move-history-only-reason")).textContent
    ).toBe("Suggested: the folder holds 9 projects rather than being one.")
    await user.click(screen.getByRole("radio", { name: /^Copy the folder/ }))
    const move = screen.getByRole("button", { name: "Move" })
    await waitFor(() => expect(move).not.toBeDisabled())
    await user.click(move)
    expect(runSessionTransfer).toHaveBeenCalledWith(7, 1, {
      targetFolder: null,
      replace: false,
      historyOnly: false,
    })
  })

  it("says why a large folder is better left behind", async () => {
    const base = plan()
    vi.mocked(planSessionTransfer).mockResolvedValueOnce(
      plan({
        copiesFolder: false,
        historyOnly: true,
        historyOnlyReason: "large",
        folder: { ...base.folder!, bytes: 3 * GB },
        totalBytes: 52_000,
      })
    )
    renderDialog()
    expect(
      (await screen.findByTestId("move-history-only-reason")).textContent
    ).toBe("Suggested: the folder is large (3.0 GB).")
  })

  it("keeps the copy and its refusal when the target cannot make the folder", async () => {
    const base = plan()
    vi.mocked(planSessionTransfer).mockResolvedValueOnce(
      plan({
        target: { ...base.target!, canCreateFolder: false },
        historyOnlyAvailable: false,
        historyOnlyReason: "too_large",
        copyRefusal: {
          code: "invalid_input",
          message: "The session and its folder are too large to move.",
          i18n_key: "errors.bundle_too_large",
          i18n_params: {
            code: "bundle_too_large",
            needed: "9663676416",
            limit: "8589934592",
          },
        },
      })
    )
    renderDialog()
    const historyOnly = await screen.findByRole("radio", {
      name: /^Move only the history/,
    })
    expect(historyOnly).toBeDisabled()
    expect(
      screen.getByText("Update codeg on Box to move only the history.")
    ).toBeTruthy()
    expect((await screen.findByTestId("move-refusal")).textContent).toBe(
      "The session and its folder are too large to move.9.0 GB to send, at most 8.0 GB there"
    )
    expect(screen.getByRole("button", { name: "Move" })).toBeDisabled()
  })

  it("needs replace for a session already there", async () => {
    vi.mocked(planSessionTransfer).mockResolvedValueOnce(
      plan({
        duplicate: true,
        folderMissing: false,
        copiesFolder: false,
        folder: null,
      })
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
      historyOnly: false,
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
          folderMissing: false,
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
      historyOnly: false,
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
