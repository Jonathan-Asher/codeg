import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * "Copy file" in a remote-desktop window: the file is fetched from the server
 * into this machine's app cache and that local copy goes on the clipboard —
 * one Rust command, run as a tracked transfer so the toast shows its progress.
 */

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isDesktop: vi.fn(() => true),
  connectionId: 7 as number | null,
  notifyUnauthorized: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }))
// The transfer store listens for progress in a desktop window; the events
// under test are fed to it directly.
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}))

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: vi.fn() }),
  getShellTransport: () => ({ call: vi.fn() }),
  getServerBaseUrl: () => "http://box:3000",
  isDesktop: mocks.isDesktop,
  isRemoteDesktopMode: () => mocks.connectionId !== null,
  getActiveRemoteConnectionId: () => mocks.connectionId,
  notifyRemoteDesktopUnauthorized: mocks.notifyUnauthorized,
}))

import {
  CLIPBOARD_COPY_I18N_KEY_TOO_LARGE,
  copyRemoteWorkspaceFileToClipboard,
  REMOTE_CLIPBOARD_COPY_MAX_BYTES,
} from "@/lib/api"
import {
  __resetWorkspaceTransfersForTests,
  applyTransferProgress,
  getTransfersSnapshot,
  isTransferErrorReported,
} from "@/lib/workspace-transfers"

const args = {
  rootPath: "/srv/repo",
  path: "media/talk.mov",
  name: "talk.mov",
}

function invokedArgs(): Record<string, unknown> {
  const [command, payload] = mocks.invoke.mock.calls[0] as [
    string,
    Record<string, unknown>,
  ]
  expect(command).toBe("remote_copy_workspace_file_to_clipboard")
  return payload
}

beforeEach(() => {
  __resetWorkspaceTransfersForTests()
  mocks.invoke.mockReset()
  mocks.notifyUnauthorized.mockReset()
  mocks.isDesktop.mockReturnValue(true)
  mocks.connectionId = 7
})

describe("copyRemoteWorkspaceFileToClipboard", () => {
  it("fetches through the connection under the size cap and reports the copy as done", async () => {
    mocks.invoke.mockResolvedValue({
      transferId: "dl-x",
      bytes: 1234,
      localPath: "/Users/me/Library/Caches/app.codeg/clipboard/abc/talk.mov",
    })

    const result = await copyRemoteWorkspaceFileToClipboard(args)

    expect(result).toEqual({ status: "copied", bytes: 1234 })
    const payload = invokedArgs()
    expect(payload).toMatchObject({
      connectionId: 7,
      rootPath: "/srv/repo",
      path: "media/talk.mov",
      maxBytes: REMOTE_CLIPBOARD_COPY_MAX_BYTES,
    })
    expect(REMOTE_CLIPBOARD_COPY_MAX_BYTES).toBe(500 * 1024 * 1024)
    // The row the toast renders is a clipboard copy under the id Rust adopts.
    const [row] = getTransfersSnapshot()
    expect(row).toMatchObject({
      id: payload.transferId,
      purpose: "clipboard",
      name: "talk.mov",
      savePath: null,
      status: "done",
      loaded: 1234,
    })
  })

  it("lifts the cap when the user said copy anyway", async () => {
    mocks.invoke.mockResolvedValue({ transferId: "t", bytes: 1, localPath: "" })
    await copyRemoteWorkspaceFileToClipboard({ ...args, allowLarge: true })
    expect(invokedArgs().maxBytes).toBeNull()
  })

  it("turns a size refusal into a question, leaving no transfer row", async () => {
    mocks.invoke.mockRejectedValue({
      code: "invalid_input",
      message: "The file is too large to copy to the clipboard",
      i18n_key: CLIPBOARD_COPY_I18N_KEY_TOO_LARGE,
      i18n_params: { size: "734003200", limit: "524288000" },
    })

    const result = await copyRemoteWorkspaceFileToClipboard(args)

    expect(result).toEqual({
      status: "tooLarge",
      size: 734003200,
      limit: 524288000,
    })
    expect(getTransfersSnapshot()).toEqual([])
  })

  it("reports an unknown size when the copy stopped past the limit", async () => {
    mocks.invoke.mockRejectedValue({
      code: "invalid_input",
      message: "The file is too large to copy to the clipboard",
      i18n_key: CLIPBOARD_COPY_I18N_KEY_TOO_LARGE,
      i18n_params: { limit: "524288000" },
    })
    expect(await copyRemoteWorkspaceFileToClipboard(args)).toEqual({
      status: "tooLarge",
      size: null,
      limit: 524288000,
    })
  })

  it("shows a failure on the transfer row and tags it as reported", async () => {
    mocks.invoke.mockRejectedValue({
      code: "invalid_input",
      message: "Path is not a file",
    })

    const error = await copyRemoteWorkspaceFileToClipboard(args).catch(
      (err: unknown) => err
    )

    expect(isTransferErrorReported(error)).toBe(true)
    const [row] = getTransfersSnapshot()
    expect(row).toMatchObject({ status: "error", error: "Path is not a file" })
  })

  it("asks for the remote token again when the remote refused it", async () => {
    mocks.invoke.mockRejectedValue({
      code: "authentication_failed",
      message: "Remote Workspace token is invalid",
    })
    await copyRemoteWorkspaceFileToClipboard(args).catch(() => {})
    expect(mocks.notifyUnauthorized).toHaveBeenCalled()
  })

  it("records a cancelled copy as cancelled, not failed", async () => {
    mocks.invoke.mockRejectedValue({
      code: "task_execution_failed",
      message: "Workspace transfer cancelled",
    })
    expect(await copyRemoteWorkspaceFileToClipboard(args)).toEqual({
      status: "cancelled",
    })
    expect(getTransfersSnapshot()[0]).toMatchObject({ status: "cancelled" })
  })

  it("is not done until the clipboard holds it, whatever the stream says", async () => {
    let finish: (value: unknown) => void = () => {}
    mocks.invoke.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve
      })
    )
    const pending = copyRemoteWorkspaceFileToClipboard(args)
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalled())
    const id = invokedArgs().transferId as string

    // The download's own events: bytes move the bar; "done" (sent before the
    // clipboard write) and "error" (sent for a size refusal) do not settle it.
    for (const state of ["running", "done", "error"] as const) {
      applyTransferProgress({
        transferId: id,
        direction: "download",
        loaded: 600,
        total: 1000,
        state,
        error: state === "error" ? "too large" : null,
      })
    }
    expect(getTransfersSnapshot()[0]).toMatchObject({
      status: "running",
      loaded: 600,
      total: 1000,
    })

    finish({ transferId: id, bytes: 1000, localPath: "/tmp/x" })
    await pending
    expect(getTransfersSnapshot()[0]).toMatchObject({ status: "done" })
  })

  it("refuses outside a remote-desktop window", async () => {
    mocks.connectionId = null
    await expect(copyRemoteWorkspaceFileToClipboard(args)).rejects.toThrow(
      /remote-desktop window/
    )
    mocks.connectionId = 7
    mocks.isDesktop.mockReturnValue(false)
    await expect(copyRemoteWorkspaceFileToClipboard(args)).rejects.toThrow(
      /remote-desktop window/
    )
    expect(mocks.invoke).not.toHaveBeenCalled()
  })
})
