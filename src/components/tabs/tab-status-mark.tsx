"use client"

import { useTranslations } from "next-intl"
import type { ConversationStatus } from "@/lib/types"
import {
  ConversationStatusDot,
  type ConversationStatusDotActivity,
} from "@/components/conversations/conversation-status-dot"
import { useBackgroundTitle } from "@/components/conversations/session-activity"
import { useConversationBackground } from "@/stores/conversation-background-store"
import { useConversationAttentionStore } from "@/stores/conversation-attention-store"
import {
  ATTENTION_KIND_VISUAL,
  AttentionKindBadge,
} from "@/components/conversations/attention-kind"

/**
 * What a tab's status mark shows for its session: blocked on the user (a
 * permission, a question, a plan), which outranks the dot, else the review
 * status dot with the live background activity it can't show by itself (the
 * agent running a turn of its own, or idle while its background tasks run).
 * Subscribed per conversation, so another session's update re-renders nothing.
 *
 * Read from the server-wide stores only (attention, background), never from
 * this window's connections: a tab shows the right mark from its first frame,
 * whether its view has connected yet or not.
 */
export function useTabStatusMark(conversationId: number | null) {
  const background = useConversationBackground(conversationId)
  // A sub-agent the turn waits for is part of the turn, not background work.
  const besideTurn = background
    ? background.task_count -
      (background.tasks ?? []).filter((task) => task.kind === "subagent").length
    : 0
  const dotActivity: ConversationStatusDotActivity | null =
    background?.out_of_turn
      ? "working"
      : background && (besideTurn > 0 || background.held_open)
        ? "background"
        : null
  const dotTitle = useBackgroundTitle(dotActivity ?? "idle", background, null)
  const attention = useConversationAttentionStore((s) =>
    conversationId != null ? s.byConversationId.get(conversationId) : undefined
  )
  return { attention, dotActivity, dotTitle }
}

/**
 * A tab's status mark, where the strip shows it: before the title. The tab on
 * the strip and the picture of a space's strip a transition slides in
 * (`space-swipe-layers.tsx`) both draw it, so a tab looks the same in both.
 */
export function TabStatusMark({
  conversationId,
  status,
  testId = "tab-attention-badge",
}: {
  conversationId: number | null
  /** The session's review status (the summary's). */
  status: ConversationStatus | undefined
  testId?: string
}) {
  const tSidebar = useTranslations("Folder.sidebar")
  const { attention, dotActivity, dotTitle } = useTabStatusMark(conversationId)
  return attention ? (
    <AttentionKindBadge
      kind={attention}
      label={tSidebar(ATTENTION_KIND_VISUAL[attention].label)}
      testId={testId}
      className="-mx-0.5"
    />
  ) : (
    <ConversationStatusDot
      status={status}
      activity={dotActivity}
      title={dotTitle || undefined}
    />
  )
}
