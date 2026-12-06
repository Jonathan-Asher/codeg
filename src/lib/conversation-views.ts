import { markConversationsViewed } from "@/lib/api"
import { isRemoteActivation } from "@/lib/composer-focus"
import {
  lastFocusedSession,
  noteSessionFocused,
} from "@/lib/session-focus-history"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { currentTabSetEpoch, useTabStore } from "@/stores/tab-store"

/**
 * Views are reported this long after the last one, so a burst of switches
 * (cycling through tabs, the switcher pressed twice) is one call.
 */
export const VIEW_REPORT_DELAY_MS = 1_000

/** Views not reported yet: conversation id → when (ms, this client's clock). */
const pending = new Map<number, number>()
let timer: ReturnType<typeof setTimeout> | null = null

/**
 * The user opened `conversationId`. This client's lists re-sort at once (the
 * row's `last_viewed_at` moves locally, never its `updated_at`); the server
 * hears about it a beat later, batched with any switch in between, and tells
 * every other client.
 */
export function noteConversationViewed(
  conversationId: number,
  now: number = Date.now()
): void {
  useAppWorkspaceStore.getState().updateConversationLocal(conversationId, {
    last_viewed_at: new Date(now).toISOString(),
  })
  pending.set(conversationId, now)
  if (timer != null) clearTimeout(timer)
  timer = setTimeout(() => void flushConversationViews(), VIEW_REPORT_DELAY_MS)
}

/** Report the queued views now. Each goes as an age, so the server places it
 *  by its own clock. Best effort: a failed report leaves the local order as
 *  it is, and the next view or refresh reconciles it. */
export async function flushConversationViews(
  now: number = Date.now()
): Promise<void> {
  if (timer != null) {
    clearTimeout(timer)
    timer = null
  }
  if (pending.size === 0) return
  const views = Array.from(pending, ([conversationId, at]) => ({
    conversationId,
    ageMs: Math.max(0, now - at),
  }))
  pending.clear()
  try {
    await markConversationsViewed(views)
  } catch (err) {
    console.warn("[conversation-views] reporting views failed:", err)
  }
}

function activeTabIdentity(): {
  tabId: string | null
  conversationId: number | null
} {
  const { activeTabId, tabs } = useTabStore.getState()
  return {
    tabId: activeTabId,
    conversationId:
      tabs.find((tab) => tab.id === activeTabId)?.conversationId ?? null,
  }
}

/** The user brought `conversationId` to the front at `at`: the switcher's
 *  history on this device (`session-focus-history`) and the server's view
 *  (`last_viewed_at`, every client's lists) both hear of it. */
function noteFocus(conversationId: number, at: number = Date.now()): void {
  noteSessionFocused(conversationId, at)
  noteConversationViewed(conversationId, at)
}

/** Runs `fn` once the frame being drawn has painted: the switch itself
 *  shows first, the lists re-sort right after. */
function afterNextPaint(fn: () => void): void {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => setTimeout(fn, 0))
  } else {
    setTimeout(fn, 0)
  }
}

export interface ViewTrackingOptions {
  /** Schedules the local re-sort after a switch (default: after the next
   *  paint, so the lists never slow the switch down). */
  defer?: (fn: () => void) => void
}

function pageVisible(): boolean {
  return (
    typeof document === "undefined" || document.visibilityState === "visible"
  )
}

function windowFocused(): boolean {
  return typeof document === "undefined" || document.hasFocus()
}

/**
 * Record a focus each time a conversation comes to the front of this window:
 *
 * - it BECOMES the active tab: picked in the switcher, clicked in the sidebar
 *   or the strip, stepped to (⌃Tab, ⌘1–9), opened from a link or a
 *   notification;
 * - the window moves to another space in place, and the space's tab in front
 *   is that conversation (the arriving tab is what the user now looks at);
 * - the window comes back to the front with it in front (another window or
 *   app was in front meanwhile).
 *
 * Moving through the switcher's rows or hovering a session changes no tab, so
 * it records nothing. Neither does the tab restored when the window's tabs
 * first load (or load again after a backend reset): that is where the user
 * left off, not something just opened. Nor a change of the tab in front that
 * mirrors another client (the phone, another window on the same set): that
 * client records its own. A tab passed through on the way to another one in
 * the same frame (a space's tab in front, replaced at once by the session the
 * switcher picked there) is not recorded either. A switch made while the page
 * is hidden (another window drove it) counts once the page is shown with it
 * still in front.
 *
 * Returns the stop function; stopping reports whatever is still queued.
 */
export function startConversationViewTracking({
  defer = afterNextPaint,
}: ViewTrackingOptions = {}): () => void {
  let hydrated = false
  // The tab-set generation (`currentTabSetEpoch`) last seen loaded; null
  // before the first load.
  let hydratedEpoch: number | null = null
  let current: number | null = null
  let currentTabId: string | null = null
  let hidden: number | null = null
  // The window was seen losing focus since its last focus was recorded.
  let blurred = !windowFocused()

  const record = (id: number) => {
    if (!pageVisible()) {
      hidden = id
      return
    }
    const at = Date.now()
    defer(() => {
      // Still in front once the switch has painted: not one passed through.
      if (current === id) noteFocus(id, at)
    })
  }

  const check = () => {
    if (!useTabStore.getState().tabsHydrated) {
      // Before the first load, after a backend switch reset the tabs, or
      // while a space the window moved to loads.
      hydrated = false
      return
    }
    const { tabId, conversationId: id } = activeTabIdentity()
    const tabChanged = tabId !== currentTabId
    currentTabId = tabId
    if (!hydrated) {
      hydrated = true
      const epoch = currentTabSetEpoch()
      // Another set than the one last loaded: the window moved to a space in
      // place. The first load, or a reload of the same set, restores.
      const arrived = hydratedEpoch != null && hydratedEpoch !== epoch
      hydratedEpoch = epoch
      current = id
      hidden = null
      if (arrived && id != null) record(id)
      return
    }
    if (id === current) return
    current = id
    hidden = null
    if (id == null) return
    // Another client's focus, mirrored here (`composer-focus`). Read only
    // when the tab in front changed: the session of the same tab changing
    // (a draft that became a session, "switch this tab") is this window's.
    if (tabChanged && isRemoteActivation()) return
    record(id)
  }
  const onVisibilityChange = () => {
    if (!pageVisible()) {
      void flushConversationViews()
      return
    }
    if (hidden != null && hidden === current) noteFocus(hidden)
    hidden = null
  }
  const onWindowBlur = () => {
    blurred = true
  }
  const onWindowFocus = () => {
    if (!blurred) return
    blurred = false
    if (!hydrated || current == null || !pageVisible()) return
    // Already the last one focused on this device (the window lost focus to
    // another app, a menu or a dialog of its own): nothing moves.
    if (lastFocusedSession() === current) return
    noteFocus(current)
  }

  check()
  const unsubscribe = useTabStore.subscribe(check)
  document.addEventListener("visibilitychange", onVisibilityChange)
  window.addEventListener("focus", onWindowFocus)
  window.addEventListener("blur", onWindowBlur)
  return () => {
    unsubscribe()
    document.removeEventListener("visibilitychange", onVisibilityChange)
    window.removeEventListener("focus", onWindowFocus)
    window.removeEventListener("blur", onWindowBlur)
    void flushConversationViews()
  }
}
