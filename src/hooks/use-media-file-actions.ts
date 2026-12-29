"use client"

import { useCallback } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { useOpenFileTarget } from "@/hooks/use-open-file-target"
import { toErrorMessage } from "@/lib/app-error"
import { mediaFormat, mediaName } from "@/lib/chat-media/formats"
import {
  downloadMedia,
  readMediaBase64,
  type MediaVersion,
} from "@/lib/chat-media/source"
import { downloadImage } from "@/lib/image-download"
import { filePreviewKind, isPdfFile } from "@/lib/language-detect"
import { isLocalDesktop, openLocalFile, revealItemInDir } from "@/lib/platform"
import { isTransferErrorReported } from "@/lib/workspace-transfers"

/** Whether the file panel has a viewer for it. */
export function opensInFilePanel(path: string): boolean {
  return filePreviewKind(path) !== null || isPdfFile(path)
}

/** What can be done with one file a reply shows, wherever it is offered. */
export function useMediaFileActions(
  path: string,
  version: MediaVersion | null
) {
  const t = useTranslations("Folder.videoPreview")
  const openFileTarget = useOpenFileTarget()
  const name = mediaName(path)

  const openInPanel = useCallback(() => {
    void openFileTarget(path)
  }, [openFileTarget, path])

  const orSay = useCallback(
    (work: Promise<unknown>) => {
      work.catch((error) => {
        toast.error(t("openFailed", { name }), {
          description: toErrorMessage(error),
        })
      })
    },
    [name, t]
  )
  const reveal = useCallback(() => orSay(revealItemInDir(path)), [orSay, path])
  const openExternally = useCallback(
    () => orSay(openLocalFile(path)),
    [orSay, path]
  )

  const download = useCallback(async () => {
    try {
      if (isLocalDesktop()) {
        // The file is on this Mac: a copy of it, where the user says.
        await downloadImage({
          data: await readMediaBase64(path),
          mime_type: mediaFormat(path)?.mime ?? "image/png",
          suggestedName: name,
        })
        return
      }
      const result = await downloadMedia(path, version)
      if (result.status === "done" && !result.reported && result.savedPath) {
        toast.success(t("downloadSaved", { name }), {
          description: result.savedPath,
        })
      }
    } catch (error) {
      if (isTransferErrorReported(error)) return
      toast.error(t("downloadFailed", { name }), {
        description: toErrorMessage(error),
      })
    }
  }, [name, path, t, version])

  return { openInPanel, reveal, openExternally, download }
}
