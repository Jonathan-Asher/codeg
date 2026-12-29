"use client"

import { useLayoutEffect } from "react"
import { createPortal } from "react-dom"
import { useTranslations } from "next-intl"
import { MessagesSquare } from "lucide-react"
import { create } from "zustand"
import { AgentIcon } from "@/components/agent-icon"
import { formatConversationTitle } from "@/lib/conversation-title"
import type { DbConversationSummary } from "@/lib/types"
import { cn } from "@/lib/utils"

/**
 * The label that follows the pointer while sessions are dragged out of the
 * sidebar (`use-sidebar-row-drag`): the session's title, or how many there are
 * and the first one's title.
 *
 * Its content renders when the drag starts and when it enters or leaves a chat;
 * its position is a transform written straight to the element each frame. One
 * for the whole window: one drag at a time.
 */

interface GhostState {
  sessions: readonly DbConversationSummary[]
  /** Over a chat that would take them. */
  over: boolean
}

const useGhostStore = create<GhostState>()(() => ({
  sessions: [],
  over: false,
}))

/** From the pointer to the label's top left corner. */
const OFFSET = { x: 12, y: 14 }
/** The label stays this far inside the window's edges. */
const EDGE_PX = 4

let element: HTMLDivElement | null = null
let pointer = { x: 0, y: 0 }
/** Measured when its content changes, never while it moves. */
let size = { width: 0, height: 0 }

function place() {
  if (!element) return
  const x = Math.min(
    pointer.x + OFFSET.x,
    window.innerWidth - size.width - EDGE_PX
  )
  const y = Math.min(
    pointer.y + OFFSET.y,
    window.innerHeight - size.height - EDGE_PX
  )
  element.style.transform = `translate3d(${Math.max(EDGE_PX, x)}px, ${Math.max(EDGE_PX, y)}px, 0)`
}

export const sessionDragGhost = {
  show(sessions: readonly DbConversationSummary[], x: number, y: number) {
    pointer = { x, y }
    useGhostStore.setState({ sessions, over: false })
  },
  move(x: number, y: number) {
    pointer = { x, y }
    place()
  },
  over(over: boolean) {
    if (useGhostStore.getState().over !== over) useGhostStore.setState({ over })
  },
  hide() {
    if (useGhostStore.getState().sessions.length > 0) {
      useGhostStore.setState({ sessions: [], over: false })
    }
  },
}

export function SessionDragGhost() {
  const t = useTranslations("Folder.sidebar")
  const tCard = useTranslations("Folder.conversationCard")
  const { sessions, over } = useGhostStore()
  const count = sessions.length
  useLayoutEffect(() => {
    if (!element) return
    size = { width: element.offsetWidth, height: element.offsetHeight }
    place()
  }, [sessions])
  if (count === 0) return null

  const first = sessions[0]
  const title =
    formatConversationTitle(first.title) || tCard("untitledConversation")
  return createPortal(
    <div
      ref={(node) => {
        element = node
      }}
      aria-hidden
      data-session-drag-ghost={count}
      className="pointer-events-none fixed top-0 left-0 z-[100] max-w-72"
    >
      <div
        className={cn(
          "flex items-center gap-1.5 rounded-full border bg-popover py-1 pr-3 pl-2 text-xs text-popover-foreground shadow-lg",
          "transition-colors duration-100",
          over ? "border-primary/60" : "border-border"
        )}
      >
        {count > 1 ? (
          <>
            <MessagesSquare className="size-3.5 shrink-0" />
            <span className="shrink-0 font-medium">
              {t("draggedSessions", { count })}
            </span>
          </>
        ) : (
          <AgentIcon
            agentType={first.agent_type}
            className="size-3.5 shrink-0"
          />
        )}
        <span
          className={cn(
            "min-w-0 truncate",
            count > 1 && "text-muted-foreground"
          )}
        >
          {title}
        </span>
      </div>
    </div>,
    document.body
  )
}
