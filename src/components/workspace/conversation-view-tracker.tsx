"use client"

import { useEffect } from "react"

import { startConversationViewTracking } from "@/lib/conversation-views"

/** Records the conversations the user brings to the front in this window:
 *  the switcher's history on this device (`lib/session-focus-history`), and
 *  the server's views every client's session lists order by (see
 *  `lib/recent-sessions`). */
export function ConversationViewTracker() {
  useEffect(() => startConversationViewTracking(), [])
  return null
}
