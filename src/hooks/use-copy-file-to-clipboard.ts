"use client"

import { useCallback } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { copyRemoteWorkspaceFileToClipboard } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { copyFilesToClipboard } from "@/lib/clipboard-files"
import { formatBytes } from "@/lib/transfer-format"
import { isTransferErrorReported } from "@/lib/workspace-transfers"

/** How long the "this one is big, copy anyway?" question stays up. */
const LARGE_COPY_PROMPT_MS = 15_000

/** A file (or, in a local window, a folder) to put on the OS clipboard. */
export interface CopyFileTarget {
  /** Display name, for the toasts. */
  name: string
  /**
   * Where the entry lives. `false`: on this machine, at `localPath`. `true`:
   * on the server behind this remote-desktop window, at `relativePath` under
   * `rootPath` — the same pair a download takes.
   */
  remote: boolean
  /** The entry on this machine; a function when it still has to be resolved
   *  (a `~/` path expands through the backend). */
  localPath?: string | (() => Promise<string>) | null
  rootPath?: string | null
  relativePath?: string | null
}

/**
 * "Copy file": put the file itself on this machine's clipboard, so a paste in
 * Finder, Mail or a chat app takes the file rather than its name.
 *
 * A local window hands the path straight to the OS clipboard. A remote-desktop
 * window fetches the file first (see `copyRemoteWorkspaceFileToClipboard`);
 * the transfer toast shows that copy's progress and outcome, so the only
 * toast left here is the question for a file over the size limit — "Copy
 * anyway" runs it again without the limit — and a failure the transfer toast
 * has not already shown. Menus decide whether to offer the row at all: a
 * browser has no OS clipboard for files.
 */
export function useCopyFileToClipboard(): (target: CopyFileTarget) => void {
  const t = useTranslations("Folder.fileTreeTab")

  return useCallback(
    (target: CopyFileTarget) => {
      const { name } = target
      const failed = (error: unknown) => {
        if (isTransferErrorReported(error)) return
        toast.error(t("toasts.copyFileFailed", { name }), {
          description: toErrorMessage(error),
        })
      }

      const copyLocal = async () => {
        const path =
          typeof target.localPath === "function"
            ? await target.localPath()
            : target.localPath
        if (!path) return
        await copyFilesToClipboard([path])
        toast.success(t("toasts.fileCopied", { name }))
      }

      const copyRemote = async (allowLarge: boolean) => {
        const { rootPath, relativePath } = target
        if (!rootPath || relativePath == null) return
        const result = await copyRemoteWorkspaceFileToClipboard({
          rootPath,
          path: relativePath,
          name,
          allowLarge,
        })
        if (result.status !== "tooLarge") return
        const limit = formatBytes(result.limit)
        const size =
          result.size != null
            ? formatBytes(result.size)
            : t("toasts.copyFileLargeUnknownSize", { limit })
        toast.warning(t("toasts.copyFileLargeTitle", { name, size }), {
          description: t("toasts.copyFileLargeDescription", { limit }),
          duration: LARGE_COPY_PROMPT_MS,
          action: {
            label: t("toasts.copyAnyway"),
            onClick: () => void copyRemote(true).catch(failed),
          },
        })
      }

      void (target.remote ? copyRemote(false) : copyLocal()).catch(failed)
    },
    [t]
  )
}
