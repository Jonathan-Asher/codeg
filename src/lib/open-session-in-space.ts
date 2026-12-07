/**
 * Going to a session: when it is a tab of one of the server's spaces and not
 * of the set this window shows, the window goes to that space and the tab
 * comes forward there. Every "take me to this session" goes through here: a
 * sidebar click, ⌘K, a notification (OS, browser, in-app toast, the pending
 * list, a critical alert), a `codeg://` link (the menu bar's waiting
 * sessions among them), a session badge in a transcript, the pet panel,
 * Quick Ask, the assistants page, a task's session, an automation's run.
 *
 * The rule, in order:
 * - asked for here (⌥-click / ⌥↵: "here, in this space"): here;
 * - a tab of the set on screen: here (that tab comes forward);
 * - a tab of other spaces: the one of them he was in last on this device
 *   (`space-recency`), else the first in the bar. When another window shows
 *   that space, that window is asked to bring the tab forward over the
 *   window bus (the desktop app brings it to the front), and nothing opens
 *   here: a session never ends up twice in one space;
 * - none: here, as before spaces (a session another window shows is still
 *   focused there, by `openTab`).
 *
 * Which spaces hold it is read from this window's copies of every space's
 * tabs (`tab-set-cache`) when it has them all and none is behind, so most
 * picks decide at once, with no round trip; otherwise the server is asked
 * (`find_conversation_spaces`).
 *
 * Whenever any of that cannot be worked out — a server without spaces, a
 * lookup that fails, a session no space holds — the session opens exactly as
 * it did before spaces: in this window's set. The window is always the one of
 * the session's server: a notification about a remote server's session is
 * routed to that server's window by the desktop app, and a link naming
 * another server is handed to its window (`session-link`).
 */

import { currentTabSetEpoch, useTabStore } from "@/stores/tab-store"
import {
  spaceOfTabSet,
  tabSetOfSpace,
  useSpacesStore,
} from "@/stores/spaces-store"
import { findConversationSpaces, type Space } from "@/lib/spaces-api"
import { switchWindowToSpace } from "@/lib/space-switch"
import { cachedTabSet } from "@/lib/tab-set-cache"
import { readSpaceRecency, type SpaceRecency } from "@/lib/space-recency"
import { postWindowMessage, windowBusKey } from "@/lib/window-bus"
import {
  currentTabSet,
  tabSetKey,
  type TabSetRef,
} from "@/lib/workspace-window"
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
 * Where a session opens (see the module comment). `spaceIds`: the spaces that
 * hold it, null when that could not be told. `spaces`: the server's list as
 * this window has it, in bar order. `recency`: when each space was last in
 * front on this device; of several that hold it, the latest wins, and the
 * bar's order decides between spaces never recorded.
 */
export function decideSessionSpace(input: {
  supported: boolean | null
  /** The session is a tab of the set on screen already. */
  inCurrentSet: boolean
  spaceIds: readonly number[] | null
  spaces: readonly Space[]
  current: TabSetRef
  recency?: SpaceRecency
}): SessionSpaceDecision {
  const { supported, inCurrentSet, spaceIds, spaces, current, recency } = input
  if (supported !== true || inCurrentSet || spaceIds == null) {
    return { kind: "here" }
  }
  const holding = new Set(spaceIds)
  // In the bar's order as this window shows it; a space this window does not
  // know (created a moment ago elsewhere, or deleted) is passed over.
  const candidates = spaces.filter((space) => holding.has(space.id))
  if (candidates.length === 0) return { kind: "here" }
  const shown = spaceOfTabSet(spaces, current)
  if (shown && candidates.some((space) => space.id === shown.id)) {
    return { kind: "here" }
  }
  const shownAt = (space: Space) =>
    recency?.[tabSetKey(tabSetOfSpace(space))] ?? -Infinity
  let best = candidates[0]
  for (const space of candidates) {
    if (shownAt(space) > shownAt(best)) best = space
  }
  return { kind: "space", space: best }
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

/**
 * The spaces that hold the session, from this window's copies of their tabs
 * (`tab-set-cache`): null unless it has a copy of every space but the one on
 * screen and none is behind the version the list gives it.
 */
export function cachedSessionSpaces(
  target: Pick<SessionInSpaceTarget, "conversationId" | "agentType">
): number[] | null {
  const { supported, spaces } = useSpacesStore.getState()
  if (supported !== true || spaces.length === 0) return null
  const shown = spaceOfTabSet(spaces, currentTabSet())
  const holding: number[] = []
  for (const space of spaces) {
    // The set on screen: its tabs are the store's (`isSessionInCurrentSet`).
    if (shown && space.id === shown.id) continue
    const copy = cachedTabSet(tabSetOfSpace(space))
    if (!copy || copy.version < space.tabsVersion) return null
    if (
      copy.items.some(
        (item) =>
          item.conversation_id === target.conversationId &&
          item.agent_type === target.agentType
      )
    ) {
      holding.push(space.id)
    }
  }
  return holding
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
  /** Open it here, in this space, wherever else it is (⌥-click, ⌥↵). */
  here?: boolean
  /** The window that shows the space could not be brought forward (a
   *  browser tab): say where the session is. By default, what the workspace
   *  registered ({@link setOpenElsewhereNotifier}). */
  onElsewhere?: (space: Space) => void
  /** How long to wait for the list of spaces when it is not in yet (a link
   *  or a notification that arrives as the window starts:
   *  {@link SPACES_LIST_WAIT_MS}). By default nothing waits: the session
   *  opens in the set on screen. */
  waitForSpacesMs?: number
}

let elsewhereNotifier: ((space: Space) => void) | null = null

/** What saying "it is open in another window" does in this window (the
 *  workspace's spaces bridge registers a toast). */
export function setOpenElsewhereNotifier(
  notifier: ((space: Space) => void) | null
): () => void {
  elsewhereNotifier = notifier
  return () => {
    if (elsewhereNotifier === notifier) elsewhereNotifier = null
  }
}

/**
 * Open the session in its space (see the module comment). `open` opens it in
 * this window's set the way the caller always has; it runs here, or in the
 * space this window moved to once that space's tabs are in. When the answer
 * is "here" and needs no lookup, `open` runs before this returns.
 */
export async function openSessionInItsSpace(
  target: SessionInSpaceTarget,
  open: () => void,
  options: SessionInSpaceOptions = {}
): Promise<SessionInSpaceOutcome> {
  const wait = options.waitForSpacesMs ?? 0
  const known = useSpacesStore.getState().supported
  if (
    options.here === true ||
    known === false ||
    (known == null && wait <= 0) ||
    isSessionInCurrentSet(target)
  ) {
    open()
    return "here"
  }
  if (known == null) await spacesKnown(wait)
  if (useSpacesStore.getState().supported !== true) {
    open()
    return "here"
  }
  // Nothing awaited when the list was in: a session no other space has
  // opens before this returns.
  const cached = cachedSessionSpaces(target)
  if (cached != null) {
    return carryOut(decide(target, cached), target, open, options)
  }
  let spaceIds: number[] | null = null
  try {
    const answer = await findConversationSpaces(
      target.conversationId,
      target.agentType
    )
    spaceIds = Array.isArray(answer) ? answer : null
  } catch (err) {
    console.warn("[spaces] finding the session's spaces failed:", err)
  }
  return carryOut(decide(target, spaceIds), target, open, options)
}

function decide(
  target: SessionInSpaceTarget,
  spaceIds: readonly number[] | null
): SessionSpaceDecision {
  const { supported, spaces } = useSpacesStore.getState()
  return decideSessionSpace({
    supported,
    inCurrentSet: isSessionInCurrentSet(target),
    spaceIds,
    spaces,
    current: currentTabSet(),
    recency: readSpaceRecency(),
  })
}

async function carryOut(
  decision: SessionSpaceDecision,
  target: SessionInSpaceTarget,
  open: () => void,
  options: SessionInSpaceOptions
): Promise<SessionInSpaceOutcome> {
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
      if (!outcome.focused) {
        ;(options.onElsewhere ?? elsewhereNotifier)?.(decision.space)
      }
      return "elsewhere"
    default:
      open()
      return "here"
  }
}

export interface GoToSessionOptions extends SessionInSpaceOptions {
  /** Open it as a kept tab (default) or a preview, when it opens. */
  pin?: boolean
  /** The tab's title until the session's own is in. */
  title?: string
  /** Runs just before the tab opens in this window: leaving a full-page
   *  route (Automations, the assistants page…) for the conversations. Not
   *  when another window shows it. */
  beforeOpen?: () => void
}

/**
 * {@link openSessionInItsSpace} for a caller with nothing special to do: the
 * session opens as a tab of this window's set (`openTab`), in its space when
 * it has one.
 */
export function goToSession(
  target: SessionInSpaceTarget,
  { pin = true, title, beforeOpen, ...options }: GoToSessionOptions = {}
): Promise<SessionInSpaceOutcome> {
  return openSessionInItsSpace(
    target,
    () => {
      beforeOpen?.()
      const { openTab } = useTabStore.getState()
      const { folderId, conversationId, agentType } = target
      if (options.here === true) {
        openTab(folderId, conversationId, agentType, pin, title, { here: true })
      } else if (title !== undefined) {
        openTab(folderId, conversationId, agentType, pin, title)
      } else {
        openTab(folderId, conversationId, agentType, pin)
      }
    },
    options
  )
}
