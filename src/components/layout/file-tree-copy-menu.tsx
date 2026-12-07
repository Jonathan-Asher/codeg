"use client"

import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  ContextMenuItem,
  ContextMenuSubContent,
} from "@/components/ui/context-menu"
import { useCopyFileToClipboard } from "@/hooks/use-copy-file-to-clipboard"
import { isRemoteDesktopWindow } from "@/lib/platform"
import { copyTextFromMenu } from "@/lib/utils"

/**
 * The file tree's "Copy" submenu, shared by the file rows, the directory rows
 * and the workspace-root row so the three can't drift apart.
 *
 * Two entries are text: the workspace-relative path (what a prompt or a `git`
 * invocation wants) and the absolute one (what another app wants). The third
 * puts the entry ITSELF on the OS clipboard, so pasting in Finder / Explorer
 * writes a copy of the file.
 *
 * `remote` covers both the browser and a remote-desktop window: there the
 * workspace lives on another host. A remote-desktop window still copies a
 * FILE, by downloading it to this machine first (from `downloadRoot`, as the
 * Download row does); a folder would only arrive as a ZIP, so its row is
 * left out there. A browser has no OS clipboard for files: no row at all.
 *
 * `relativePath` is null for an entry outside any root it could be relative
 * to (a file a message names, elsewhere on the disk): that row is disabled,
 * and so is a remote copy, which has nothing to fetch it under.
 */
export function FileTreeCopySubContent({
  name,
  relativePath,
  absolutePath,
  kind,
  remote,
  downloadRoot = null,
}: {
  /** Display name of the entry, for the copy-the-file-itself toasts. */
  name: string
  relativePath: string | null
  absolutePath: string
  kind: "file" | "dir"
  remote: boolean
  /** The root `relativePath` is under, where a remote window fetches the
   *  file from. */
  downloadRoot?: string | null
}) {
  const t = useTranslations("Folder.fileTreeTab")
  const copyFile = useCopyFileToClipboard()
  const remoteWindow = remote && isRemoteDesktopWindow()
  const offerItself = !remote || (remoteWindow && kind === "file")
  const canCopyItself =
    !remote || (downloadRoot != null && relativePath != null)

  const copyPath = async (value: string) => {
    // copyTextFromMenu defers the write until this context menu has closed, so
    // the execCommand clipboard fallback works in non-secure web contexts.
    const ok = await copyTextFromMenu(value)
    if (ok) {
      toast.success(t("toasts.pathCopied"))
    } else {
      toast.error(t("toasts.copyPathFailed"))
    }
  }

  return (
    <ContextMenuSubContent>
      <ContextMenuItem
        disabled={relativePath == null}
        onSelect={() => {
          if (relativePath != null) void copyPath(relativePath)
        }}
      >
        {t("copyRelativePath")}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => void copyPath(absolutePath)}>
        {t("copyAbsolutePath")}
      </ContextMenuItem>
      {offerItself && (
        <ContextMenuItem
          disabled={!canCopyItself}
          onSelect={() =>
            copyFile({
              name,
              remote,
              localPath: absolutePath,
              rootPath: downloadRoot,
              relativePath,
            })
          }
        >
          {kind === "dir" ? t("copyDirectoryItself") : t("copyFileItself")}
        </ContextMenuItem>
      )}
    </ContextMenuSubContent>
  )
}
