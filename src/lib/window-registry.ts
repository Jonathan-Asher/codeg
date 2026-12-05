/**
 * What the other workspace windows of this app show, as their presence
 * messages on the window bus say (`window-bus.ts`). Read synchronously — by
 * `openTab`, to focus a session another window already shows instead of
 * opening it twice, and by the tab menu's "Move tab to window ▸".
 *
 * Eventually consistent by design: a window answers `hello` and republishes
 * whenever its tabs or title change, and leaves on `gone` (or the desktop
 * app's `workspace://window-closed`). A stale entry costs at most a focus
 * request the other window answers by opening the session itself.
 */

import type { AgentType } from "@/lib/types"
import type { PresenceConversation } from "@/lib/window-bus"

export interface WindowPresence {
  /** Bus key: the Tauri label on the desktop. */
  key: string
  serverKey: string
  scope: string
  /** The tab set it shows (`tabSetKey`), null from a build without spaces. */
  tabSet: string | null
  /** The space it shows (see the presence message), null when unknown. */
  spaceId: number | null
  title: string
  conversations: ReadonlySet<string>
}

const windows = new Map<string, WindowPresence>()
const listeners = new Set<() => void>()
let snapshot: readonly WindowPresence[] = []

function conversationKey(conversationId: number, agentType: AgentType) {
  return `${agentType}:${conversationId}`
}

function changed() {
  snapshot = [...windows.values()].sort((a, b) =>
    a.title.localeCompare(b.title)
  )
  for (const listener of listeners) listener()
}

export function notePresence(presence: {
  from: string
  serverKey: string
  scope: string
  tabSet?: string
  spaceId?: number | null
  title: string
  conversations: PresenceConversation[]
}): void {
  const next: WindowPresence = {
    key: presence.from,
    serverKey: presence.serverKey,
    scope: presence.scope,
    tabSet: typeof presence.tabSet === "string" ? presence.tabSet : null,
    spaceId: typeof presence.spaceId === "number" ? presence.spaceId : null,
    title: presence.title,
    conversations: new Set(
      presence.conversations.map(([id, agent]) => conversationKey(id, agent))
    ),
  }
  const prev = windows.get(presence.from)
  if (
    prev &&
    prev.title === next.title &&
    prev.serverKey === next.serverKey &&
    prev.scope === next.scope &&
    prev.tabSet === next.tabSet &&
    prev.spaceId === next.spaceId &&
    prev.conversations.size === next.conversations.size &&
    [...next.conversations].every((c) => prev.conversations.has(c))
  ) {
    return
  }
  windows.set(presence.from, next)
  changed()
}

export function forgetWindow(key: string): void {
  if (windows.delete(key)) changed()
}

/** Another window of `serverKey` that shows the session, if one does. */
export function windowShowingConversation(
  serverKey: string,
  conversationId: number,
  agentType: AgentType
): WindowPresence | null {
  const key = conversationKey(conversationId, agentType)
  for (const presence of windows.values()) {
    if (presence.serverKey === serverKey && presence.conversations.has(key)) {
      return presence
    }
  }
  return null
}

/** Another window of `serverKey` that shows the tab set `tabSet`
 *  (`tabSetKey`), if one does. */
export function windowShowingTabSet(
  serverKey: string,
  tabSet: string
): WindowPresence | null {
  for (const presence of windows.values()) {
    if (presence.serverKey === serverKey && presence.tabSet === tabSet) {
      return presence
    }
  }
  return null
}

/** The other windows of `serverKey`, by title. */
export function windowsOfServer(serverKey: string): WindowPresence[] {
  return snapshot.filter((presence) => presence.serverKey === serverKey)
}

export function subscribeWindowRegistry(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function windowRegistrySnapshot(): readonly WindowPresence[] {
  return snapshot
}

/** Test-only. */
export function __resetWindowRegistryForTests(): void {
  windows.clear()
  snapshot = []
  listeners.clear()
}
