/**
 * Opening a session where it lives: when it is a tab of one of the server's
 * spaces and not of the set this window shows, the window goes to that space
 * and the tab comes forward there. What ⌘K and `codeg://` links do; a click
 * in the sidebar opens in the space on screen, as it always has.
 *
 * The space is picked by {@link decideSessionSpace}: the one on screen when
 * it is among them, else the first in the bar. When another window already
 * shows it (the desktop app's claim, or another browser tab's presence), that
 * window is asked to bring the tab forward over the window bus, and nothing
 * opens here: a session never ends up twice in one space.
 *
 * Whenever any of that cannot be worked out — a server without spaces, a
 * lookup that fails, a session no space holds — the session opens exactly as
 * it did before spaces: in this window's set.
 */

import { currentTabSetEpoch, useTabStore } from "@/stores/tab-store"
import { spaceOfTabSet, useSpacesStore } from "@/stores/spaces-store"
import { findConversationSpaces, type Space } from "@/lib/spaces-api"
import { switchWindowToSpace } from "@/lib/space-switch"
import { postWindowMessage, windowBusKey } from "@/lib/window-bus"
import { currentTabSet, type TabSetRef } from "@/lib/workspace-window"
import type { AgentType } from "@/lib/types"

/** The session being opened. */
export interface SessionInSpaceTarget {
  folderId: number
  conversationId: number
  agentType: AgentType
}

export type SessionSpaceDecision =
  /** Open it in this window's set, as before spaces. */
  | { kind: "here" }
  /** Show `space` in this window (or find the window that shows it), and
   *  bring the tab forward there. */
  | { kind: "space"; space: Space }

/**
 * Where a session opens (see the module comment). `spaceIds`: the spaces the
 * server says hold it, null when it could not say. `spaces`: the server's
 * list as this window has it, in bar order.
 */
export function decideSessionSpace(input: {
  supported: boolean | null
  /** The session is a tab of the set on screen already. */
  inCurrentSet: boolean
  spaceIds: readonly number[] | null
  spaces: readonly Space[]
  current: TabSetRef
}): SessionSpaceDecision {
  const { supported, inCurrentSet, spaceIds, spaces, current } = input
  if (supported !== true || inCurrentSet || spaceIds == null) {
    return { kind: "here" }
  }
  const holding = new Set(spaceIds)
  // In the bar's order as this window shows it; a space this window does not
  // know yet (created a moment ago elsewhere) is passed over.
  const candidates = spaces.filter((space) => holding.has(space.id))
  if (candidates.length === 0) return { kind: "here" }
  const shown = spaceOfTabSet(spaces, current)
  if (shown && candidates.some((space) => space.id === shown.id)) {
    return { kind: "here" }
  }
  return { kind: "space", space: candidates[0] }
}

/** Whether the set on screen has a tab on the session. */
export function isSessionInCurrentSet(
  target: Pick<SessionInSpaceTarget, "conversationId" | "agentType">
): boolean {
  return useTabStore
    .getState()
    .rawTabs.some(
      (tab) =>
        tab.conversationId === target.conversationId &&
        tab.agentType === target.agentType
    )
}

/** How long a link that arrives as the window starts may wait for the
 *  server's list of spaces before it opens in the set on screen. */
export const SPACES_LIST_WAIT_MS = 4_000

/** Resolves once this window knows whether its server has spaces, or after
 *  `timeoutMs`, whichever comes first. */
function spacesKnown(timeoutMs: number): Promise<void> {
  if (useSpacesStore.getState().supported != null) return Promise.resolve()
  return new Promise((resolve) => {
    let off: (() => void) | null = null
    const timer = setTimeout(() => {
      off?.()
      resolve()
    }, timeoutMs)
    off = useSpacesStore.subscribe((state) => {
      if (state.supported == null) return
      clearTimeout(timer)
      off?.()
      resolve()
    })
  })
}

/** Run `fn` once the set this window just moved to is in (its tabs read and
 *  hydrated); never when the window has moved on to yet another set. */
function whenArrived(fn: () => void): void {
  const epoch = currentTabSetEpoch()
  if (useTabStore.getState().tabsHydrated) {
    fn()
    return
  }
  const off = useTabStore.subscribe((state) => {
    if (currentTabSetEpoch() !== epoch) {
      off()
      return
    }
    if (!state.tabsHydrated) return
    off()
    fn()
  })
}

export type SessionInSpaceOutcome =
  /** Opened in this window's set (`open` ran). */
  | "here"
  /** This window moved to the session's space; `open` runs once the space's
   *  tabs are in. */
  | "switched"
  /** Another window shows the session's space and was asked to bring the
   *  tab forward; nothing opened here. */
  | "elsewhere"

export interface SessionInSpaceOptions {
  /** The window that shows the space could not be brought forward (a
   *  browser tab): say where the session is. */
  onElsewhere?: (space: Space) => void
  /** How long to wait for the list of spaces when it is not in yet (a link
   *  that arrives as the window starts: {@link SPACES_LIST_WAIT_MS}). By
   *  default nothing waits: the session opens in the set on screen. */
  waitForSpacesMs?: number
}

/**
 * Open the session in its space (see the module comment). `open` opens it in
 * this window's set the way the caller always has; it runs here, or in the
 * space this window moved to once that space's tabs are in.
 */
export async function openSessionInItsSpace(
  target: SessionInSpaceTarget,
  open: () => void,
  options: SessionInSpaceOptions = {}
): Promise<SessionInSpaceOutcome> {
  const wait = options.waitForSpacesMs ?? 0
  const known = useSpacesStore.getState().supported
  if (
    known === false ||
    (known == null && wait <= 0) ||
    isSessionInCurrentSet(target)
  ) {
    open()
    return "here"
  }
  await spacesKnown(wait)
  let spaceIds: number[] | null = null
  if (useSpacesStore.getState().supported === true) {
    try {
      const answer = await findConversationSpaces(
        target.conversationId,
        target.agentType
      )
      spaceIds = Array.isArray(answer) ? answer : null
    } catch (err) {
      console.warn("[spaces] finding the session's spaces failed:", err)
    }
  }
  const { supported, spaces } = useSpacesStore.getState()
  const decision = decideSessionSpace({
    supported,
    inCurrentSet: isSessionInCurrentSet(target),
    spaceIds,
    spaces,
    current: currentTabSet(),
  })
  if (decision.kind === "here") {
    open()
    return "here"
  }
  const outcome = await switchWindowToSpace(decision.space)
  switch (outcome.kind) {
    case "switched":
      whenArrived(open)
      return "switched"
    case "elsewhere":
      void postWindowMessage({
        type: "focus-conversation",
        from: windowBusKey(),
        to: outcome.owner,
        folderId: target.folderId,
        conversationId: target.conversationId,
        agentType: target.agentType,
      })
      if (!outcome.focused) options.onElsewhere?.(decision.space)
      return "elsewhere"
    default:
      open()
      return "here"
  }
}
