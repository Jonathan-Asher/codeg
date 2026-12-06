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
import type { PresenceConversation, ScreenFrame } from "@/lib/window-bus"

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
  /** Where its page is on screen (see the presence message); null when not
   *  known. */
  frame: ScreenFrame | null
  /** When it last took focus (epoch ms; 0 when not known). */
  focusedAt: number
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
  frame?: ScreenFrame | null
  focusedAt?: number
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
    frame: validFrame(presence.frame),
    focusedAt:
      typeof presence.focusedAt === "number" &&
      Number.isFinite(presence.focusedAt)
        ? presence.focusedAt
        : 0,
  }
  const prev = windows.get(presence.from)
  if (
    prev &&
    sameFrame(prev.frame, next.frame) &&
    prev.focusedAt === next.focusedAt &&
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

function validFrame(frame: ScreenFrame | null | undefined): ScreenFrame | null {
  if (!frame || typeof frame !== "object") return null
  const { x, y, width, height } = frame
  if (![x, y, width, height].every((v) => typeof v === "number" && isFinite(v)))
    return null
  if (width <= 0 || height <= 0) return null
  return { x, y, width, height }
}

function sameFrame(a: ScreenFrame | null, b: ScreenFrame | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
  )
}

/**
 * The other window under the screen point `(x, y)`, as far as their presence
 * says where they are: of several, the one focused last (in front). `unknown`
 * is true when some window's place is not known, so a miss cannot be taken
 * as "no window there".
 */
export function windowAtScreenPoint(
  x: number,
  y: number
): { window: WindowPresence | null; unknown: boolean } {
  let hit: WindowPresence | null = null
  let unknown = false
  for (const presence of windows.values()) {
    const frame = presence.frame
    if (!frame) {
      unknown = true
      continue
    }
    if (
      x < frame.x ||
      y < frame.y ||
      x >= frame.x + frame.width ||
      y >= frame.y + frame.height
    ) {
      continue
    }
    if (!hit || presence.focusedAt > hit.focusedAt) hit = presence
  }
  return { window: hit, unknown }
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
