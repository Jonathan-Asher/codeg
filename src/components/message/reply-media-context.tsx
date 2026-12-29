"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react"

import {
  askAboutReplyMedia,
  useReplyMedia,
  type ReplyMediaItem,
} from "@/hooks/use-reply-media"
import type { MediaPathContext } from "@/lib/chat-media/detect"
import { knownFile } from "@/lib/chat-media/known"
import type { MessageTurn } from "@/lib/types"
import { MediaViewer } from "./media-viewer"
import { MediaViewerContext } from "./media-viewer-context"

/** The size a picture or video is drawn from, in pixels; null when it is not
 *  known yet, for a frame of a set size. */
export type MediaBox = { width: number; height: number } | null

/** What the cards of one thread share while it is open. */
interface ReplyMediaThread {
  /**
   * The box of a file, the same for as long as the thread is open: a row that
   * the list mounts again comes back at the height it had. What was measured
   * meanwhile counts from the next time the chat is opened.
   */
  boxOf: (path: string) => MediaBox
  /** Where a video was left, for when it is scrolled back to. */
  positionOf: (path: string) => number
  leaveAt: (path: string, seconds: number) => void
  /** Ask about the files of the replies around this one, so their cards know
   *  what to show by the time they are scrolled to. */
  askAround: (turns: readonly MessageTurn[], context: MediaPathContext) => void
}

/** How many replies above and below one that is drawn are asked about. */
const ASK_ABOVE = 6
const ASK_BELOW = 2
/** After the rows that are being drawn are. */
const ASK_DELAY_MS = 60

function createThread(
  replies: () => readonly (readonly MessageTurn[])[]
): ReplyMediaThread {
  const boxes = new Map<string, MediaBox>()
  const positions = new Map<string, number>()
  return {
    boxOf: (path) => {
      let box = boxes.get(path)
      if (box === undefined) {
        const known = knownFile(path)
        box =
          known?.width && known.height
            ? { width: known.width, height: known.height }
            : null
        boxes.set(path, box)
      }
      return box
    },
    positionOf: (path) => positions.get(path) ?? 0,
    leaveAt: (path, seconds) => {
      if (seconds > 0) positions.set(path, seconds)
      else positions.delete(path)
    },
    askAround: (turns, context) => {
      const all = replies()
      const at = all.indexOf(turns)
      if (at < 0) return
      const until = Math.min(all.length, at + ASK_BELOW + 1)
      for (let i = Math.max(0, at - ASK_ABOVE); i < until; i += 1) {
        if (i !== at) askAboutReplyMedia(all[i], context)
      }
    },
  }
}

const ReplyMediaThreadContext = createContext<ReplyMediaThread>(
  createThread(() => [])
)

/** Around one thread. `replies` gives its finished replies, oldest first, as
 *  they are when asked. */
export function ReplyMediaThreadProvider({
  replies,
  children,
}: {
  replies: () => readonly (readonly MessageTurn[])[]
  children: ReactNode
}) {
  const [thread] = useState(() => createThread(replies))
  return (
    <ReplyMediaThreadContext.Provider value={thread}>
      {children}
    </ReplyMediaThreadContext.Provider>
  )
}

export function useReplyMediaThread(): ReplyMediaThread {
  return useContext(ReplyMediaThreadContext)
}

const NO_ITEMS: ReplyMediaItem[] = []
const ReplyMediaItemsContext = createContext<ReplyMediaItem[]>(NO_ITEMS)

/** The files the reply around the caller shows. */
export function useReplyMediaItems(): ReplyMediaItem[] {
  return useContext(ReplyMediaItemsContext)
}

/**
 * Around one reply: finds the files it names, for the cards under it, and
 * holds the viewer they and the paths in its text open.
 */
export function ReplyMediaProvider({
  turns,
  complete,
  children,
}: {
  turns: readonly MessageTurn[] | undefined
  /** A reply still being written shows nothing yet. */
  complete: boolean
  children: ReactNode
}) {
  const { items, context } = useReplyMedia(turns, complete)
  const [viewing, setViewing] = useState<string | null>(null)
  const { askAround } = useReplyMediaThread()

  useEffect(() => {
    if (!complete || !turns) return
    const timer = setTimeout(() => askAround(turns, context), ASK_DELAY_MS)
    return () => clearTimeout(timer)
  }, [askAround, complete, context, turns])

  const close = useCallback(() => setViewing(null), [])
  const pictures = useMemo(
    () =>
      items.filter(
        (item) => item.state === "present" && item.ref.format.kind === "image"
      ),
    [items]
  )
  return (
    <MediaViewerContext.Provider value={complete ? setViewing : null}>
      <ReplyMediaItemsContext.Provider value={items}>
        {children}
      </ReplyMediaItemsContext.Provider>
      {viewing !== null && (
        <MediaViewer
          path={viewing}
          pictures={pictures}
          onView={setViewing}
          onClose={close}
        />
      )}
    </MediaViewerContext.Provider>
  )
}
