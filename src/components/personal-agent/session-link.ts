"use client"

/**
 * The assistants page's way to open a session link in a reply
 * (`codeg://session/<id>`): what the conversation is codeg reads first —
 * its project and agent — then it opens as a conversation tab, where the
 * owner can answer what it waits on, as `useOpenInWorkbench` opens one.
 */

import { useCallback } from "react"
import { toast } from "sonner"

import type { SessionLinkOpener } from "@/components/ai-elements/session-link-opener"
import { useWorkbenchRoute } from "@/contexts/workbench-route-context"
import { personalAgentConversationTarget } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { goToSession } from "@/lib/open-session-in-space"

export function useSessionLinkOpener(): SessionLinkOpener {
  const { openConversations } = useWorkbenchRoute()
  return useCallback(
    (conversationId: number) => {
      personalAgentConversationTarget(conversationId)
        .then((target) =>
          // In its space when another space has it as a tab.
          goToSession(
            {
              folderId: target.folder_id,
              conversationId: target.conversation_id,
              agentType: target.agent_type,
            },
            {
              pin: false,
              title: target.title ?? undefined,
              beforeOpen: openConversations,
            }
          )
        )
        .catch((e) => toast.error(toErrorMessage(e)))
    },
    [openConversations]
  )
}
