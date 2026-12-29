"use client"

import {
  useEffect,
  useMemo,
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent,
} from "react"
import type { Components } from "streamdown"

import { FileReferenceActions } from "@/components/message/file-reference-actions"
import { useOpenMediaViewer } from "@/components/message/media-viewer-context"
import { useOpenFileTarget } from "@/hooks/use-open-file-target"
import { useHomeFolder } from "@/hooks/use-reply-media"
import { resolveMediaPath } from "@/lib/chat-media/detect"
import { mediaFormat } from "@/lib/chat-media/formats"
import { filePresence, useFileFact } from "@/lib/chat-media/presence"
import { languageFromPath } from "@/lib/language-detect"
import { cn } from "@/lib/utils"
import { useAssistantReply } from "./json-render-pre"
import { useTranscriptRoot } from "./markdown-local-image"

type InlineCodeProps = ComponentProps<"code"> & {
  // react-markdown passes the originating hast node; it must not reach the DOM.
  node?: unknown
}

/** `:12`, `:12:3` or `#L12` after a path: where in the file. */
const POSITION = /(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/
/** Never part of a path worth asking about: a glob, a template, a command. */
const NOT_A_PATH = /[*{}$|<>"'`\\\n]/

/**
 * The file a code span names if it is nothing but a path, and the line it
 * points at. Whether that file exists is asked before the span becomes a link;
 * this only leaves out what can't be one (`/clear`, `obj.method()`, `v1.2`),
 * so a reply full of code asks about little. Exported for unit tests.
 */
export function pathInCodeSpan(
  text: string
): { path: string; line: number | null } | null {
  const span = text.trim()
  if (!span || span.length > 1024 || NOT_A_PATH.test(span)) return null
  const position = POSITION.exec(span)
  const path = position ? span.slice(0, position.index) : span
  const line = position ? Number(position[1] ?? position[2]) : null
  const name = path.slice(path.lastIndexOf("/") + 1)
  if (!name || name === "." || name === "..") return null
  // A network share: following it would have this machine contact that host.
  if (path.startsWith("//")) return null

  if (/^(?:\/|~\/|file:\/\/)/i.test(path)) {
    // `/clear` is a command far more often than a file at the root.
    if (/^\/[^/.]+$/.test(path)) return null
    return { path, line }
  }
  // Relative to the session's folder: one word, and a file's name at its end.
  if (/[\s:=,;]/.test(path)) return null
  if (path.includes("/")) return /\.[^./]+$/.test(name) ? { path, line } : null
  return mediaFormat(name) || languageFromPath(name) !== "plaintext"
    ? { path, line }
    : null
}

const CODE = "rounded bg-muted px-1.5 py-0.5 font-mono text-sm"

/**
 * Inline code. In a finished reply, a span that is exactly the path of a file
 * that exists opens it: a picture or video in the viewer, anything else in the
 * file panel, as a file link does. It stays the same text in the same place,
 * to be read, wrapped and selected like any other.
 */
function InlineCode({
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  node,
  className,
  ...props
}: InlineCodeProps) {
  const inReply = useAssistantReply()
  const view = useOpenMediaViewer()
  const text = typeof props.children === "string" ? props.children : null
  const target = useMemo(
    () => (inReply && text !== null ? pathInCodeSpan(text) : null),
    [inReply, text]
  )
  const code = {
    ...props,
    className: cn(CODE, className),
    "data-streamdown": "inline-code",
  }
  return target && view ? (
    <PathCode {...code} path={target.path} line={target.line} view={view} />
  ) : (
    <code {...code} />
  )
}

function PathCode({
  path: written,
  line,
  view,
  className,
  ...props
}: ComponentProps<"code"> & {
  path: string
  line: number | null
  view: (path: string) => void
}) {
  const folder = useTranscriptRoot()
  const home = useHomeFolder(written.startsWith("~/"))
  const openFileTarget = useOpenFileTarget()
  const path = useMemo(
    () => resolveMediaPath(written, { folder, home }),
    [written, folder, home]
  )
  const fact = useFileFact(path)
  useEffect(() => {
    if (path) filePresence.want(path, { folder, home })
  }, [path, folder, home])

  if (path === null || fact?.state !== "present") {
    return <code {...props} className={className} />
  }

  const open = () => {
    const format = mediaFormat(path)
    const viewed =
      format?.kind === "image" ||
      (format?.kind === "video" && !format.unsupported)
    if (viewed) view(path)
    else void openFileTarget(path, { line })
  }
  const handleClick = (event: MouseEvent<HTMLElement>) => {
    // The end of a drag over the text, or the second click of two: that was
    // to select it.
    if (event.detail > 1) return
    const selection = window.getSelection()
    if (
      selection &&
      !selection.isCollapsed &&
      selection.getRangeAt(0).intersectsNode(event.currentTarget)
    ) {
      return
    }
    open()
  }
  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter") return
    event.preventDefault()
    open()
  }
  return (
    <FileReferenceActions
      asChild
      target={path.replace(/[%#?]/g, (c) => encodeURIComponent(c))}
    >
      <code
        {...props}
        role="link"
        tabIndex={0}
        title={path}
        data-file-path=""
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        className={cn(
          className,
          "cursor-pointer decoration-muted-foreground/60 underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none"
        )}
      />
    </FileReferenceActions>
  )
}

/** Inline code only: a fenced block goes on to its own `pre` and `code`. */
export const markdownCodePathComponents = {
  inlineCode: InlineCode,
} as unknown as Components
