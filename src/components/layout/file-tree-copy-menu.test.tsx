import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  copyTextFromMenu: vi.fn(async () => true),
  copyFilesToClipboard: vi.fn(async () => undefined),
  copyRemoteWorkspaceFileToClipboard: vi.fn<
    (args: {
      rootPath: string
      path: string
      name: string
      allowLarge?: boolean
    }) => Promise<
      | { status: "copied"; bytes: number }
      | { status: "tooLarge"; size: number | null; limit: number }
    >
  >(async () => ({ status: "copied", bytes: 1 })),
  remoteDesktopWindow: false,
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
}))

vi.mock("@/lib/utils", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/utils")>("@/lib/utils")
  return { ...actual, copyTextFromMenu: mocks.copyTextFromMenu }
})

vi.mock("@/lib/clipboard-files", () => ({
  copyFilesToClipboard: mocks.copyFilesToClipboard,
}))

vi.mock("@/lib/api", () => ({
  copyRemoteWorkspaceFileToClipboard: mocks.copyRemoteWorkspaceFileToClipboard,
}))

vi.mock("@/lib/platform", () => ({
  isRemoteDesktopWindow: () => mocks.remoteDesktopWindow,
}))

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    warning: mocks.toastWarning,
  },
}))

vi.mock("next-intl", () => ({
  // The labels under test are the keys themselves; the real strings live in
  // the message catalogs and are covered by the i18n parity suite.
  useTranslations: () => (key: string, params?: Record<string, string>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}))

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"

import { FileTreeCopySubContent } from "./file-tree-copy-menu"

function renderMenu(
  overrides: Partial<{
    name: string
    relativePath: string | null
    absolutePath: string
    kind: "file" | "dir"
    remote: boolean
    downloadRoot: string | null
  }> = {}
) {
  const props = {
    name: "api.ts",
    relativePath: "src/lib/api.ts",
    absolutePath: "/Users/me/repo/src/lib/api.ts",
    kind: "file" as const,
    remote: false,
    ...overrides,
  }
  render(
    <ContextMenu>
      <ContextMenuTrigger data-testid="target">row</ContextMenuTrigger>
      <ContextMenuContent>
        {/* Pinned open: what's under test is the submenu's contents, not
            Radix's hover-to-open choreography. */}
        <ContextMenuSub open>
          <ContextMenuSubTrigger>copy</ContextMenuSubTrigger>
          <FileTreeCopySubContent {...props} />
        </ContextMenuSub>
      </ContextMenuContent>
    </ContextMenu>
  )
  fireEvent.contextMenu(screen.getByTestId("target"))
}

function item(name: string): HTMLElement {
  return screen.getByRole("menuitem", { name })
}

describe("FileTreeCopySubContent", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.copyTextFromMenu.mockResolvedValue(true)
    mocks.copyFilesToClipboard.mockResolvedValue(undefined)
    mocks.copyRemoteWorkspaceFileToClipboard.mockResolvedValue({
      status: "copied",
      bytes: 1,
    })
    mocks.remoteDesktopWindow = false
  })

  it("copies the workspace-relative path, not the absolute one", async () => {
    renderMenu()
    fireEvent.click(item("copyRelativePath"))
    await waitFor(() =>
      expect(mocks.copyTextFromMenu).toHaveBeenCalledWith("src/lib/api.ts")
    )
    expect(mocks.toastSuccess).toHaveBeenCalledWith("toasts.pathCopied")
  })

  it("copies the absolute path from the other row", async () => {
    renderMenu()
    fireEvent.click(item("copyAbsolutePath"))
    await waitFor(() =>
      expect(mocks.copyTextFromMenu).toHaveBeenCalledWith(
        "/Users/me/repo/src/lib/api.ts"
      )
    )
  })

  it("reports a refused clipboard write instead of claiming success", async () => {
    // The execCommand fallback returns false in a non-secure web context; a
    // success toast there would be a lie.
    mocks.copyTextFromMenu.mockResolvedValue(false)
    renderMenu()
    fireEvent.click(item("copyRelativePath"))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("toasts.copyPathFailed")
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it("puts the file itself on the OS clipboard by absolute path", async () => {
    renderMenu()
    fireEvent.click(item("copyFileItself"))
    await waitFor(() =>
      expect(mocks.copyFilesToClipboard).toHaveBeenCalledWith([
        "/Users/me/repo/src/lib/api.ts",
      ])
    )
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      'toasts.fileCopied:{"name":"api.ts"}'
    )
  })

  it("labels a directory row as a folder", () => {
    renderMenu({ kind: "dir", name: "lib", relativePath: "src/lib" })
    expect(item("copyDirectoryItself")).toBeTruthy()
    expect(
      screen.queryByRole("menuitem", { name: "copyFileItself" })
    ).toBeNull()
  })

  it("surfaces a failed native copy", async () => {
    mocks.copyFilesToClipboard.mockRejectedValue(new Error("clipboard busy"))
    renderMenu()
    fireEvent.click(item("copyFileItself"))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        'toasts.copyFileFailed:{"name":"api.ts"}',
        { description: "clipboard busy" }
      )
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it("hides the copy-the-file-itself row in a browser", () => {
    // A browser has no OS clipboard for files, and the files are on another
    // host anyway: the row must not exist.
    renderMenu({ remote: true, downloadRoot: "/Users/me/repo" })
    expect(item("copyRelativePath")).toBeTruthy()
    expect(item("copyAbsolutePath")).toBeTruthy()
    expect(
      screen.queryByRole("menuitem", { name: "copyFileItself" })
    ).toBeNull()
  })

  describe("in a remote-desktop window", () => {
    beforeEach(() => {
      mocks.remoteDesktopWindow = true
    })

    it("fetches the file from the server, never the server's clipboard", async () => {
      renderMenu({ remote: true, downloadRoot: "/srv/repo" })
      fireEvent.click(item("copyFileItself"))
      await waitFor(() =>
        expect(mocks.copyRemoteWorkspaceFileToClipboard).toHaveBeenCalledWith({
          rootPath: "/srv/repo",
          path: "src/lib/api.ts",
          name: "api.ts",
          allowLarge: false,
        })
      )
      expect(mocks.copyFilesToClipboard).not.toHaveBeenCalled()
      // The transfer toast announces the copy; no second toast here.
      expect(mocks.toastSuccess).not.toHaveBeenCalled()
    })

    it("leaves a folder out: it would only arrive as a ZIP", () => {
      renderMenu({
        remote: true,
        kind: "dir",
        name: "lib",
        relativePath: "src/lib",
        downloadRoot: "/srv/repo",
      })
      expect(
        screen.queryByRole("menuitem", { name: "copyDirectoryItself" })
      ).toBeNull()
    })

    it("disables the row when there is no root to fetch the file under", () => {
      renderMenu({
        remote: true,
        relativePath: null,
        downloadRoot: "/srv/repo",
      })
      expect(item("copyFileItself")).toHaveAttribute("data-disabled")
    })

    it("asks before copying a file over the limit, then copies it anyway", async () => {
      mocks.copyRemoteWorkspaceFileToClipboard.mockResolvedValueOnce({
        status: "tooLarge",
        size: 734003200,
        limit: 524288000,
      })
      renderMenu({ remote: true, downloadRoot: "/srv/repo" })
      fireEvent.click(item("copyFileItself"))
      await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalled())

      const [title, options] = mocks.toastWarning.mock.calls[0] as [
        string,
        {
          description: string
          action: { label: string; onClick: () => void }
        },
      ]
      expect(title).toBe(
        'toasts.copyFileLargeTitle:{"name":"api.ts","size":"700.0 MB"}'
      )
      expect(options.description).toBe(
        'toasts.copyFileLargeDescription:{"limit":"500.0 MB"}'
      )
      expect(options.action.label).toBe("toasts.copyAnyway")

      options.action.onClick()
      await waitFor(() =>
        expect(
          mocks.copyRemoteWorkspaceFileToClipboard
        ).toHaveBeenLastCalledWith(
          expect.objectContaining({ allowLarge: true })
        )
      )
    })

    it("says over-the-limit when the server never said the size", async () => {
      mocks.copyRemoteWorkspaceFileToClipboard.mockResolvedValueOnce({
        status: "tooLarge",
        size: null,
        limit: 524288000,
      })
      renderMenu({ remote: true, downloadRoot: "/srv/repo" })
      fireEvent.click(item("copyFileItself"))
      await waitFor(() =>
        expect(mocks.toastWarning).toHaveBeenCalledWith(
          'toasts.copyFileLargeTitle:{"name":"api.ts","size":"toasts.copyFileLargeUnknownSize:{\\"limit\\":\\"500.0 MB\\"}"}',
          expect.anything()
        )
      )
    })

    it("toasts a failure the transfer row did not already show", async () => {
      mocks.copyRemoteWorkspaceFileToClipboard.mockRejectedValueOnce(
        new Error("connection lost")
      )
      renderMenu({ remote: true, downloadRoot: "/srv/repo" })
      fireEvent.click(item("copyFileItself"))
      await waitFor(() =>
        expect(mocks.toastError).toHaveBeenCalledWith(
          'toasts.copyFileFailed:{"name":"api.ts"}',
          { description: "connection lost" }
        )
      )
    })
  })
})
