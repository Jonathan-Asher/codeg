"use client"

import { memo, useCallback } from "react"
import { useTranslations } from "next-intl"
import { ArrowRightLeft } from "lucide-react"
import remarkBreaks from "remark-breaks"

import { MessageResponse } from "@/components/ai-elements/message"
import type { AdaptedContentPart } from "@/lib/adapters/ai-elements-adapter"
import { parsePeerMessageMeta } from "@/lib/agent-run-meta"
import { requestConversationFocus } from "@/lib/conversation-focus"
import type { PeerMessage, PeerSegment } from "@/lib/peer-message"
import { notifySessionLink, openSessionLink } from "@/lib/session-link"

import { PlainTextWithBadges } from "./plain-text-with-badges"

// Agents write these line by line, so a line break stays one. Named on purpose:
// see `remarkReasoningBreaks` in ai-elements/reasoning.tsx.
const remarkPeerBreaks = Object.defineProperty(() => remarkBreaks(), "name", {
  value: "remarkPeerBreaks",
})
const PEER_PLUGINS = [remarkPeerBreaks]

/**
 * A message another session sent here: who wrote it, on which machine, and
 * what it says. The name opens that session. What the tag tells the receiving
 * agent stays out: it is about the agent, not for the reader.
 */
export const PeerMessageCard = memo(function PeerMessageCard({
  message,
}: {
  message: PeerMessage
}) {
  const t = useTranslations("Folder.chat.messageList.peerMessage")
  const { from, machine, isQuestion, link, body } = message
  const name = from ?? t("unnamed")

  const open = useCallback(() => {
    if (!link) return
    void openSessionLink(link, {
      openHere: (target) => {
        requestConversationFocus(target)
      },
      notify: notifySessionLink,
    })
  }, [link])

  return (
    <div
      data-testid="peer-message"
      className="min-w-0 rounded-lg border border-foreground/10 bg-background/60 text-sm"
    >
      <div className="flex min-w-0 items-center gap-2 border-b border-foreground/10 px-3 py-1.5 text-xs text-muted-foreground">
        <ArrowRightLeft aria-hidden className="size-3.5 shrink-0" />
        <span className="shrink-0">{t(isQuestion ? "asks" : "from")}</span>
        {link ? (
          <button
            type="button"
            onClick={open}
            title={t("open")}
            dir="auto"
            className="min-w-0 truncate font-medium text-foreground underline-offset-2 hover:underline"
          >
            {name}
          </button>
        ) : (
          <span
            dir="auto"
            className="min-w-0 truncate font-medium text-foreground"
          >
            {name}
          </span>
        )}
        {machine && <span className="shrink-0">· {machine}</span>}
      </div>
      <div className="px-3 py-2">
        <MessageResponse additionalRemarkPlugins={PEER_PLUGINS}>
          {body}
        </MessageResponse>
      </div>
    </div>
  )
})

/** The message among a System note's parts, or `null`. */
export function peerMessageFromParts(
  parts: AdaptedContentPart[]
): PeerMessage | null {
  for (const part of parts) {
    if (part.type !== "tool-call") continue
    const message = parsePeerMessageMeta(part.meta)
    if (message) return message
  }
  return null
}

/** A user message that holds other sessions' messages, around the user's own
 *  words if there are any. */
export const PeerMessageText = memo(function PeerMessageText({
  segments,
}: {
  segments: PeerSegment[]
}) {
  return (
    <div className="space-y-2">
      {segments.map((segment, index) =>
        segment.kind === "text" ? (
          <PlainTextWithBadges key={index} text={segment.text} />
        ) : (
          <PeerMessageCard key={index} message={segment.message} />
        )
      )}
    </div>
  )
})
