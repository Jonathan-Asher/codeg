"use client"

import {
  memo,
  useCallback,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react"
import {
  Download,
  FileText,
  Film,
  FolderOpen,
  ImageIcon,
  MonitorOff,
  Music,
  PanelRightOpen,
  Play,
  type LucideIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"

import { useArrivedOnCompletion } from "@/hooks/use-chat-motion"
import {
  opensInFilePanel,
  useMediaFileActions,
} from "@/hooks/use-media-file-actions"
import {
  useMediaPlayer,
  useNearView,
  usePauseOutOfView,
  usePicture,
} from "@/hooks/use-media-source"
import type { ReplyMediaItem } from "@/hooks/use-reply-media"
import {
  mediaExtension,
  mediaName,
  type MediaKind,
} from "@/lib/chat-media/formats"
import { knownFile } from "@/lib/chat-media/known"
import { noteMediaSize } from "@/lib/chat-media/source"
import { isLocalDesktop, isRemoteDesktopWindow } from "@/lib/platform"
import { formatBytes } from "@/lib/transfer-format"
import { cn } from "@/lib/utils"
import { FileReferenceActions } from "./file-reference-actions"
import { MediaNotice } from "./media-notice"
import { useOpenMediaViewer } from "./media-viewer-context"
import {
  useReplyMediaItems,
  useReplyMediaThread,
  type MediaBox,
} from "./reply-media-context"

/** How many files show before "+N more". */
const SHOWN_AT_FIRST = 6
/** The tallest a single picture or video is drawn. */
const FRAME_REM = 20
/** A picture larger than this waits for a click in a remote window: it would
 *  hold up a slow line for the sake of a card scrolled past. */
const REMOTE_PICTURE_AUTO_BYTES = 6 * 1024 * 1024

/**
 * The pictures, videos, audio and documents a finished reply names or made,
 * under its text: one picture or video at a readable size, several as a grid
 * of thumbnails, anything else as a row. Every place is laid out before its
 * file is loaded, so nothing in the thread moves as they come in.
 */
export const ReplyMedia = memo(function ReplyMedia({
  isResponseComplete,
}: {
  isResponseComplete: boolean
}) {
  const t = useTranslations("Folder.chat.replyMedia")
  const items = useReplyMediaItems()
  const [expanded, setExpanded] = useState(false)
  const arrived = useArrivedOnCompletion(isResponseComplete)
  if (!isResponseComplete || items.length === 0) return null

  const shown = expanded ? items : items.slice(0, SHOWN_AT_FIRST)
  const visuals = shown.filter(isVisual)
  const rows = shown.filter((item) => !isVisual(item))
  const more = items.length - shown.length
  // By what there is, not what shows: "+N more" must not resize the first.
  const single = items.filter(isVisual).length === 1

  return (
    <section
      aria-label={t("title")}
      data-testid="reply-media"
      className={cn(
        "not-prose @container mt-3 flex flex-col gap-2",
        arrived && "chat-enter"
      )}
    >
      {single
        ? visuals.map((item) => <VisualCard key={item.ref.path} item={item} />)
        : visuals.length > 0 && (
            <div
              className={cn(
                "grid max-w-3xl grid-cols-2 gap-2",
                // Two or four fill their rows two by two.
                visuals.length !== 2 &&
                  visuals.length !== 4 &&
                  "@md:grid-cols-3"
              )}
            >
              {visuals.map((item) => (
                <VisualCard key={item.ref.path} item={item} thumbnail />
              ))}
            </div>
          )}
      {rows.map((item) => (
        <FileRow key={item.ref.path} item={item} />
      ))}
      {more > 0 && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="self-start rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          {t("showMore", { count: more })}
        </button>
      )}
    </section>
  )
})

/** A picture or a video that is drawn; the rest are rows. */
function isVisual({ ref, state }: ReplyMediaItem): boolean {
  if (state === "gone" || state === "away") return false
  const { kind, unsupported } = ref.format
  return kind === "image" || (kind === "video" && !unsupported)
}

/** A file path as the target of a file reference, which reads escapes. */
function asTarget(path: string): string {
  return path.replace(/[%#?]/g, (c) => encodeURIComponent(c))
}

// ── Pictures and videos ──────────────────────────────────────────────────────

/** The frame a single picture or video is drawn in. */
function frameStyle(box: MediaBox): CSSProperties {
  if (!box) {
    return { height: `${FRAME_REM}rem`, width: "min(100%, 34rem)" }
  }
  const ratio = box.width / box.height
  return {
    aspectRatio: `${box.width} / ${box.height}`,
    // As wide as the height allows, and never enlarged.
    width: `min(100%, ${box.width}px, ${(FRAME_REM * ratio).toFixed(3)}rem)`,
  }
}

const VisualCard = memo(function VisualCard({
  item,
  thumbnail = false,
}: {
  item: ReplyMediaItem
  /** One of several: a cell of the grid, all alike. */
  thumbnail?: boolean
}) {
  const { path, format } = item.ref
  const { boxOf } = useReplyMediaThread()
  const name = mediaName(path)
  const pending = item.state === "pending"
  // Chosen once, when the file is known to be there: what the picture turns
  // out to be doesn't change it.
  const [box, setBox] = useState(() => (pending ? undefined : boxOf(path)))
  if (box === undefined && !pending) setBox(boxOf(path))
  return (
    <figure
      className={cn("group/media m-0 min-w-0", pending && "invisible")}
      data-media-state={item.state}
    >
      <FileReferenceActions target={asTarget(path)} className="flex w-full">
        <div
          style={thumbnail ? undefined : frameStyle(box ?? null)}
          className={cn(
            "relative flex items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/40",
            thumbnail && "aspect-[4/3] w-full"
          )}
        >
          {pending ? null : format.kind === "video" ? (
            <VideoFrame item={item} name={name} />
          ) : (
            <PictureFrame item={item} name={name} compact={thumbnail} />
          )}
        </div>
      </FileReferenceActions>
      <figcaption className="flex h-7 min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
        <span className="truncate" title={path} dir="ltr">
          {name}
        </span>
        {!thumbnail && item.size !== null && (
          <span className="shrink-0 tabular-nums">
            {formatBytes(item.size)}
          </span>
        )}
        <FileButtons
          item={item}
          className={cn(
            "opacity-0 transition-opacity group-focus-within/media:opacity-100 group-hover/media:opacity-100 [@media(hover:none)]:opacity-100",
            thumbnail && "ms-auto"
          )}
        />
      </figcaption>
    </figure>
  )
})

function PictureFrame({
  item,
  name,
  compact,
}: {
  item: ReplyMediaItem
  name: string
  compact: boolean
}) {
  const t = useTranslations("Folder.chat.replyMedia")
  const { path } = item.ref
  const view = useOpenMediaViewer()
  const near = useNearView()
  const large =
    isRemoteDesktopWindow() && (item.size ?? 0) > REMOTE_PICTURE_AUTO_BYTES
  const [wanted, setWanted] = useState(false)
  const { picture, failure, retry } = usePicture(path, item, {
    enabled: near && (!large || wanted),
    urgent: wanted,
  })
  const [broken, setBroken] = useState<string | null>(null)

  if (failure || (picture && broken === picture.url)) {
    return (
      <MediaNotice
        path={path}
        version={item}
        failure={failure ?? "unplayable"}
        onRetry={retry}
        compact={compact}
      />
    )
  }
  if (!picture) {
    return large && !wanted ? (
      <button
        type="button"
        onClick={() => setWanted(true)}
        className="flex size-full flex-col items-center justify-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
      >
        <ImageIcon aria-hidden="true" className="size-5 opacity-70" />
        {t("loadPicture", { size: formatBytes(item.size ?? 0) })}
      </button>
    ) : (
      <ImageIcon
        aria-hidden="true"
        className="size-5 text-muted-foreground/40"
      />
    )
  }
  return (
    <button
      type="button"
      onClick={() => view?.(path)}
      aria-label={t("view", { name })}
      className="size-full cursor-zoom-in focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={picture.url}
        alt={name}
        decoding="async"
        draggable={false}
        onLoad={(event) => {
          const { naturalWidth, naturalHeight } = event.currentTarget
          noteMediaSize(path, { width: naturalWidth, height: naturalHeight })
        }}
        onError={() => setBroken(picture.url)}
        // Whole in a thumbnail too: a screenshot cut at its edges hides what
        // it was taken for.
        className="size-full object-contain"
      />
    </button>
  )
}

/** "1:05", or "1:02:03" past an hour. */
export function clockTime(seconds: number): string {
  const total = Math.max(0, Math.round(seconds))
  const pad = (n: number) => String(n).padStart(2, "0")
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(total % 60)}`
    : `${minutes}:${pad(total % 60)}`
}

/**
 * A video as its first frame and length until it is clicked, then played in
 * the same place. The frame is the player itself, paused: what it loads for it
 * is kept, so the next time it comes off this Mac.
 */
function VideoFrame({ item, name }: { item: ReplyMediaItem; name: string }) {
  const t = useTranslations("Folder.chat.replyMedia")
  const { path } = item.ref
  const { positionOf, leaveAt } = useReplyMediaThread()
  const near = useNearView()
  const [opened, setOpened] = useState(false)
  const [element, setElement] = useState<HTMLVideoElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [length, setLength] = useState(() => knownFile(path)?.duration ?? null)
  const { stream, streamKey, failure, retry, mediaProps } = useMediaPlayer(
    path,
    item,
    {
      enabled: near || opened,
      urgent: opened,
      startAt: () => (opened ? positionOf(path) : 0),
    }
  )
  usePauseOutOfView(element, { scrolledAway: true })

  // Leaving the page: give the player's memory and its connection back.
  const attach = useCallback((video: HTMLVideoElement | null) => {
    videoRef.current = video
    setElement(video)
    if (!video) return
    return () => {
      video.pause()
      video.removeAttribute("src")
      video.load()
      videoRef.current = null
      setElement(null)
    }
  }, [])

  const play = () => {
    setOpened(true)
    const video = videoRef.current
    if (!video) return
    const from = positionOf(path)
    if (from > 0 && from < video.duration - 0.5) video.currentTime = from
    void video.play().catch(() => {})
  }

  if (failure) {
    return (
      <MediaNotice
        path={path}
        version={item}
        failure={failure}
        onRetry={retry}
        compact
      />
    )
  }
  return (
    <>
      {stream && (
        <video
          key={streamKey}
          ref={attach}
          // From just past the start: WebKit draws a frame only once it has
          // sought to one.
          src={`${stream.src}#t=0.001`}
          preload="metadata"
          controls={opened}
          autoPlay={opened}
          playsInline
          aria-label={name}
          {...mediaProps}
          onDurationChange={(event) => {
            const { duration } = event.currentTarget
            if (Number.isFinite(duration)) setLength(duration)
          }}
          onTimeUpdate={(event) => {
            if (opened) leaveAt(path, event.currentTarget.currentTime)
          }}
          onSuspend={() => {
            if (opened) stream.keep({ ended: false })
          }}
          onEnded={() => {
            leaveAt(path, 0)
            stream.keep({ ended: true })
          }}
          className="size-full bg-black object-contain"
        />
      )}
      {!opened && (
        <button
          type="button"
          onClick={play}
          aria-label={t("play", { name })}
          className="absolute inset-0 flex items-center justify-center focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
        >
          <span className="flex size-11 items-center justify-center rounded-full bg-black/55 text-white shadow-sm transition-transform group-hover/media:scale-105">
            <Play aria-hidden="true" className="ms-0.5 size-5 fill-current" />
          </span>
          {length !== null && (
            <span className="absolute end-2 bottom-2 rounded bg-black/60 px-1.5 py-0.5 text-2xs text-white tabular-nums">
              {clockTime(length)}
            </span>
          )}
        </button>
      )}
    </>
  )
}

// ── Rows ─────────────────────────────────────────────────────────────────────

const ROW =
  "flex h-11 min-w-0 items-center gap-2.5 rounded-lg border border-border bg-card px-3 ws-msg-card"

const ROW_ICONS: Record<MediaKind, LucideIcon> = {
  image: ImageIcon,
  video: Film,
  audio: Music,
  document: FileText,
}

function RowIcon({ item }: { item: ReplyMediaItem }) {
  const Icon =
    item.state === "away" ? MonitorOff : ROW_ICONS[item.ref.format.kind]
  return (
    <Icon
      aria-hidden="true"
      className="size-4 shrink-0 text-muted-foreground"
    />
  )
}

const FileRow = memo(function FileRow({ item }: { item: ReplyMediaItem }) {
  if (item.ref.format.kind === "audio" && item.state === "present") {
    return <AudioRow item={item} />
  }
  return <PlainRow item={item} />
})

function RowText({ item, note }: { item: ReplyMediaItem; note?: string }) {
  const { path } = item.ref
  const details = [
    mediaExtension(path).toUpperCase(),
    item.size !== null ? formatBytes(item.size) : null,
  ].filter(Boolean)
  return (
    <>
      <span
        dir="ltr"
        title={path}
        className={cn(
          "truncate text-xs font-medium text-foreground/85",
          item.state === "gone" && "text-muted-foreground line-through"
        )}
      >
        {mediaName(path)}
      </span>
      <span className="shrink-0 truncate text-2xs text-muted-foreground">
        {note ?? details.join(" · ")}
      </span>
    </>
  )
}

/** A document, a video no player takes, or a file that isn't there. */
function PlainRow({ item }: { item: ReplyMediaItem }) {
  const t = useTranslations("Folder.chat.replyMedia")
  const { path, format } = item.ref
  const { openInPanel, openExternally, download } = useMediaFileActions(
    path,
    item
  )
  const note =
    item.state === "gone"
      ? t("gone")
      : item.state === "away"
        ? t("away")
        : undefined
  const inPanel = opensInFilePanel(path) && !format.unsupported
  const open = () => {
    if (inPanel) openInPanel()
    else if (isLocalDesktop()) openExternally()
    else void download()
  }
  const content: ReactNode = (
    <>
      <RowIcon item={item} />
      <RowText item={item} note={note} />
    </>
  )
  return (
    <FileReferenceActions target={asTarget(path)} className="flex w-full">
      <div
        className={cn(ROW, "w-full", item.state === "pending" && "invisible")}
        data-media-state={item.state}
      >
        {item.state === "present" ? (
          <button
            type="button"
            onClick={open}
            aria-label={t("open", { name: mediaName(path) })}
            className="flex h-full min-w-0 flex-1 items-center gap-2.5 text-start focus-visible:outline-none focus-visible:underline"
          >
            {content}
          </button>
        ) : (
          <span
            className="flex min-w-0 flex-1 items-center gap-2.5"
            title={item.state === "away" ? t("awayHint") : undefined}
          >
            {content}
          </span>
        )}
        <FileButtons item={item} />
      </div>
    </FileReferenceActions>
  )
}

function AudioRow({ item }: { item: ReplyMediaItem }) {
  const t = useTranslations("Folder.chat.replyMedia")
  const { path } = item.ref
  const name = mediaName(path)
  const [opened, setOpened] = useState(false)
  const [element, setElement] = useState<HTMLAudioElement | null>(null)
  const { stream, streamKey, failure, retry, mediaProps } = useMediaPlayer(
    path,
    item,
    { enabled: opened, urgent: true }
  )
  usePauseOutOfView(element, { scrolledAway: false })

  return (
    <div className={ROW} data-media-state={item.state}>
      {!opened ? (
        <button
          type="button"
          onClick={() => setOpened(true)}
          aria-label={t("play", { name })}
          className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary transition-colors hover:bg-primary/20 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <Play aria-hidden="true" className="ms-0.5 size-3.5 fill-current" />
        </button>
      ) : (
        <Music
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
        />
      )}
      <RowText
        item={item}
        note={
          failure === "away"
            ? t("away")
            : failure === "unplayable"
              ? t("unplayable", {
                  format: mediaExtension(path).toUpperCase(),
                })
              : failure
                ? t("failed", { name })
                : undefined
        }
      />
      {opened && !failure && (
        <audio
          key={streamKey}
          ref={setElement}
          src={stream?.src}
          controls
          autoPlay
          aria-label={name}
          {...mediaProps}
          onSuspend={() => stream?.keep({ ended: false })}
          onEnded={() => stream?.keep({ ended: true })}
          className="h-8 min-w-24 flex-1"
        />
      )}
      {failure && failure !== "unplayable" && (
        <button
          type="button"
          onClick={retry}
          className="text-2xs text-primary hover:underline"
        >
          {t("retry")}
        </button>
      )}
      <FileButtons item={item} className="ms-auto" />
    </div>
  )
}

// ── What can be done with a file ─────────────────────────────────────────────

function FileButtons({
  item,
  className,
}: {
  item: ReplyMediaItem
  className?: string
}) {
  const t = useTranslations("Folder.chat.replyMedia")
  const tFile = useTranslations("Folder.videoPreview")
  const { path } = item.ref
  const { openInPanel, reveal, download } = useMediaFileActions(path, item)
  if (item.state !== "present") return null
  const here = isLocalDesktop()
  return (
    <span className={cn("flex shrink-0 items-center", className)}>
      {opensInFilePanel(path) && (
        <FileButton
          icon={PanelRightOpen}
          label={t("openInPanel")}
          onClick={openInPanel}
        />
      )}
      {here ? (
        <FileButton
          icon={FolderOpen}
          label={tFile(fileManagerKey())}
          onClick={reveal}
        />
      ) : (
        <FileButton
          icon={Download}
          label={t("download")}
          onClick={() => void download()}
        />
      )}
    </span>
  )
}

function FileButton({
  icon: Icon,
  label,
  onClick,
}: {
  icon: LucideIcon
  label: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      <Icon aria-hidden="true" className="size-3.5" />
    </button>
  )
}

/** What this system calls its file manager. */
function fileManagerKey():
  | "showInFinder"
  | "showInExplorer"
  | "showInFileManager" {
  const platform = `${navigator.platform} ${navigator.userAgent}`.toLowerCase()
  if (platform.includes("mac")) return "showInFinder"
  if (platform.includes("win")) return "showInExplorer"
  return "showInFileManager"
}
