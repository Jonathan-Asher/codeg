/**
 * The sessions the user brought to the front on this device, the most recent
 * first: the order of the ⌘K switcher's list with nothing typed
 * (`recent-sessions`), like Arc's command bar or Alt-Tab.
 *
 * A session counts as focused when it comes to the front in a window of this
 * device: its tab chosen (a click, ⌃Tab, ⌘1–9, the sidebar, a switcher pick,
 * a `codeg://` link), shown as a space's tab in front when the window moves to
 * that space, or in front of a window that comes back to the front. The view
 * tracker (`conversation-views`) records each one.
 *
 * Kept per server, in localStorage, and bounded ({@link FOCUS_HISTORY_LIMIT}).
 * It is the device's own: another device's views reorder the server's
 * `last_viewed_at`, never this list. Every window of the server on this device
 * shares it: a write starts from what is stored (another window may have
 * written since), and reaches the other windows through the `storage` event.
 * A session closed since stays in it: the switcher still offers it.
 */

import { useSyncExternalStore } from "react"

import { currentServerKey } from "@/lib/workspace-window"

/** The most sessions the history keeps. */
export const FOCUS_HISTORY_LIMIT = 100

export const FOCUS_HISTORY_KEY_PREFIX = "quick-switch:focus-history:v1"

/** One session brought to the front: its conversation id, and when (ms). */
export interface SessionFocus {
  id: number
  at: number
}

export function focusHistoryKey(
  serverKey: string = currentServerKey()
): string {
  return `${FOCUS_HISTORY_KEY_PREFIX}:${serverKey}`
}

const EMPTY: readonly SessionFocus[] = []

/** Newest first, one entry per session, at most the limit. */
function normalize(entries: readonly SessionFocus[]): SessionFocus[] {
  const seen = new Set<number>()
  const out: SessionFocus[] = []
  for (const entry of [...entries].sort((a, b) => b.at - a.at)) {
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    out.push(entry)
    if (out.length >= FOCUS_HISTORY_LIMIT) break
  }
  return out
}

function isEntry(value: unknown): value is SessionFocus {
  if (typeof value !== "object" || value === null) return false
  const entry = value as Record<string, unknown>
  return (
    typeof entry.id === "number" &&
    Number.isFinite(entry.id) &&
    typeof entry.at === "number" &&
    Number.isFinite(entry.at)
  )
}

function parse(raw: string | null): readonly SessionFocus[] {
  if (!raw) return EMPTY
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return EMPTY
    const entries = normalize(parsed.filter(isEntry))
    return entries.length > 0 ? entries : EMPTY
  } catch {
    return EMPTY
  }
}

/** The stored history of `serverKey`, newest first (empty when unreadable). */
export function readFocusHistory(
  serverKey: string = currentServerKey()
): readonly SessionFocus[] {
  try {
    return parse(localStorage.getItem(focusHistoryKey(serverKey)))
  } catch {
    return EMPTY
  }
}

// The history of the server this window works on, as last read or written.
let cache: { serverKey: string; entries: readonly SessionFocus[] } | null = null
const listeners = new Set<() => void>()

function emit() {
  for (const listener of [...listeners]) listener()
}

function setCache(serverKey: string, entries: readonly SessionFocus[]) {
  cache = { serverKey, entries }
  emit()
}

/** This window's server's history, newest first. */
export function focusHistory(): readonly SessionFocus[] {
  const serverKey = currentServerKey()
  if (cache?.serverKey !== serverKey) {
    cache = { serverKey, entries: readFocusHistory(serverKey) }
  }
  return cache.entries
}

/** The session brought to the front last on this device, if any: read
 *  from storage, so a focus another window recorded a moment ago counts. */
export function lastFocusedSession(): number | null {
  const stored = readFocusHistory()
  return (stored.length > 0 ? stored : focusHistory())[0]?.id ?? null
}

/**
 * The user brought `conversationId` to the front at `at` (ms). It moves to
 * the head of the history (or takes its place by time, should another window
 * have written a later one meanwhile); the oldest past the limit drop off.
 */
export function noteSessionFocused(
  conversationId: number,
  at: number = Date.now()
): void {
  const serverKey = currentServerKey()
  const stored = readFocusHistory(serverKey)
  const known = cache?.serverKey === serverKey ? cache.entries : EMPTY
  // What is stored wins; what this window holds covers storage that failed.
  const next = normalize([
    { id: conversationId, at },
    ...stored.filter((entry) => entry.id !== conversationId),
    ...known.filter((entry) => entry.id !== conversationId),
  ])
  try {
    localStorage.setItem(focusHistoryKey(serverKey), JSON.stringify(next))
  } catch {
    /* storage full or unavailable: this window still keeps it */
  }
  setCache(serverKey, next)
}

function onStorage(event: StorageEvent) {
  // `key` is null when the whole storage was cleared.
  if (event.key != null && event.key !== focusHistoryKey()) return
  const serverKey = currentServerKey()
  setCache(serverKey, readFocusHistory(serverKey))
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (listeners.size === 1 && typeof window !== "undefined") {
    window.addEventListener("storage", onStorage)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage)
    }
  }
}

/** This window's server's history, newest first; re-renders when this or
 *  another window of the device records a focus. */
export function useSessionFocusHistory(): readonly SessionFocus[] {
  return useSyncExternalStore(subscribe, focusHistory, () => EMPTY)
}

/** Test-only: forget what was read, as a reload does. */
export function __resetFocusHistoryForTests(): void {
  cache = null
}
