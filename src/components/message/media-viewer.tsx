"use client"

import { useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"

import { ImagePreviewDialog } from "@/components/ui/image-preview-dialog"
import { useMediaFileActions } from "@/hooks/use-media-file-actions"
import { useMediaPlayer, usePicture } from "@/hooks/use-media-source"
import type { ReplyMediaItem } from "@/hooks/use-reply-media"
import { mediaFormat, mediaName } from "@/lib/chat-media/formats"
import { filePresence } from "@/lib/chat-media/presence"
import type { MediaVersion } from "@/lib/chat-media/source"
import { isLocalDesktop } from "@/lib/platform"
import { useImageActions } from "./image-actions"
import { MediaNotice } from "./media-notice"

const UNKNOWN: MediaVersion = { size: null, modifiedMs: null }

function versionOf(
  path: string,
  pictures: readonly ReplyMediaItem[]
): MediaVersion {
  const item = pictures.find((picture) => picture.ref.path === path)
  if (item) return item
  const fact = filePresence.get(path)
  return fact?.state === "present" ? fact : UNKNOWN
}

/**
 * A picture or video of a reply over the whole window: with zoom, copy,
 * download and, for a picture among several of the reply, previous and next.
 */
export function MediaViewer({
  path,
  pictures,
  onView,
  onClose,
}: {
  path: string
  /** The pictures to look through, in the reply's order. */
  pictures: readonly ReplyMediaItem[]
  onView: (path: string) => void
  onClose: () => void
}) {
  const version = useMemo(() => versionOf(path, pictures), [path, pictures])
  return mediaFormat(path)?.kind === "video" ? (
    <VideoViewer path={path} version={version} onClose={onClose} />
  ) : (
    <PictureViewer
      path={path}
      version={version}
      pictures={pictures}
      onView={onView}
      onClose={onClose}
    />
  )
}

function PictureViewer({
  path,
  version,
  pictures,
  onView,
  onClose,
}: {
  path: string
  version: MediaVersion
  pictures: readonly ReplyMediaItem[]
  onView: (path: string) => void
  onClose: () => void
}) {
  const t = useTranslations("Folder.chat.replyMedia")
  const tImage = useTranslations("Folder.chat.messageList")
  const { picture, failure, retry } = usePicture(path, version, {
    enabled: true,
    urgent: true,
  })
  const { canCopy, copy } = useImageActions()
  const { download } = useMediaFileActions(path, version)
  const blob = picture?.blob ?? null

  // Read ahead of the click: WebKit takes a copy only from within it.
  const [encoded, setEncoded] = useState<{ blob: Blob; data: string } | null>(
    null
  )
  useEffect(() => {
    if (!blob || !canCopy) return
    const reader = new FileReader()
    reader.onload = () => {
      const url = typeof reader.result === "string" ? reader.result : ""
      setEncoded({ blob, data: url.slice(url.indexOf(",") + 1) })
    }
    reader.readAsDataURL(blob)
    return () => {
      reader.onload = null
    }
  }, [blob, canCopy])

  const at = pictures.findIndex((item) => item.ref.path === path)
  const go = (to: number) => {
    const next = pictures[to]
    return next ? () => onView(next.ref.path) : undefined
  }
  const name = mediaName(path)
  return (
    <ImagePreviewDialog
      src={picture?.url ?? ""}
      alt={name}
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      loadingLabel={t("loading")}
      zoomLabels={{ zoomIn: t("zoomIn"), zoomOut: t("zoomOut") }}
      onDownload={() => void download()}
      downloadLabel={tImage("downloadImage")}
      onCopy={
        canCopy && blob
          ? () => {
              if (encoded?.blob !== blob) return
              void copy({
                name,
                data: encoded.data,
                mime_type: blob.type,
                uri: null,
              })
            }
          : undefined
      }
      copyLabel={tImage("copyImage")}
      gallery={
        at >= 0 && pictures.length > 1
          ? {
              position: t("position", {
                current: at + 1,
                total: pictures.length,
              }),
              previousLabel: t("previous"),
              nextLabel: t("next"),
              onPrevious: go(at - 1),
              onNext: go(at + 1),
            }
          : undefined
      }
    >
      {failure ? (
        <MediaNotice
          path={path}
          version={version}
          failure={failure}
          onRetry={retry}
          className="text-white"
        />
      ) : undefined}
    </ImagePreviewDialog>
  )
}

function VideoViewer({
  path,
  version,
  onClose,
}: {
  path: string
  version: MediaVersion
  onClose: () => void
}) {
  const t = useTranslations("Folder.chat.replyMedia")
  const { stream, streamKey, failure, retry, mediaProps } = useMediaPlayer(
    path,
    version,
    { enabled: true, urgent: true }
  )
  const { download } = useMediaFileActions(path, version)
  const name = mediaName(path)

  return (
    <ImagePreviewDialog
      src=""
      alt={name}
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      // On this Mac the file is in the Finder already.
      onDownload={isLocalDesktop() ? undefined : () => void download()}
      downloadLabel={t("download")}
    >
      {failure ? (
        <MediaNotice
          path={path}
          version={version}
          failure={failure}
          onRetry={retry}
          className="text-white"
        />
      ) : (
        <video
          key={streamKey}
          src={stream?.src}
          controls
          autoPlay
          playsInline
          aria-label={name}
          {...mediaProps}
          onClick={(event) => event.stopPropagation()}
          onSuspend={() => stream?.keep({ ended: false })}
          onEnded={() => stream?.keep({ ended: true })}
          className="max-h-[90vh] min-h-40 min-w-64 max-w-[90vw] rounded-lg bg-black"
        />
      )}
    </ImagePreviewDialog>
  )
}
