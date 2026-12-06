/**
 * Back and forward in a conversation tab, the way a browser tab has them: the
 * sessions a tab showed before the one it shows now, and the ones it went
 * back from.
 *
 * A tab's page changes when another session takes its place — a sidebar
 * click that replaces the tab in front, "switch this tab" in the switcher, a
 * preview tab reused for the next session. The session it showed goes on its
 * back list and its forward list empties. Back shows the newest session of the
 * back list in the same tab (its slot, group, split pane and pin are the
 * tab's), with the session it left first on the forward list; Forward the
 * other way round. A draft that becomes a session is the same page, and a
 * draft replaced by a session leaves nothing behind.
 *
 * Kept on this device only, per tab set (`currentScope()`: the server's
 * Default space, a named space, an extra window's own set), in localStorage.
 * Older clients and other devices never see it. Within a tab set a session
 * has one tab, so a tab's history is filed under the session it shows
 * (`tabHistoryKey`) and moves with it from session to session. A tab's id
 * would not do: a draft's id is volatile, and a tab's id changes with its
 * session.
 *
 * Pure bookkeeping: what a step may land on (open elsewhere, deleted) is the
 * tab store's call (`navigateTabHistory`).
 */

import { create } from "zustand"
import { currentScope } from "@/lib/workspace-window"
import type { AgentType } from "@/lib/types"

/** One page of a tab: a session it showed. */
export interface TabHistoryEntry {
  folderId: number
  conversationId: number
  agentType: AgentType
  /** Its title when the tab left it (a placeholder shows it). */
  title: string
}

/** A tab's history around the session it shows now. */
export interface TabHistory {
  /** Oldest first: the last one is where Back goes. */
  back: TabHistoryEntry[]
  /** Nearest first: the first one is where Forward goes. */
  forward: TabHistoryEntry[]
}

export type TabHistoryDirection = -1 | 1

/** Entries a tab keeps, back and forward together. */
export const TAB_HISTORY_LIMIT = 50
/** Tabs a tab set keeps a history for; the least recently changed go first. */
export const TAB_HISTORY_TABS_LIMIT = 100

const STORAGE_PREFIX = "codeg-tab-history:v1:"

export const EMPTY_TAB_HISTORY: TabHistory = Object.freeze({
  back: [],
  forward: [],
}) as TabHistory

/** The key a tab's history is filed under: the session it shows. */
export function tabHistoryKey(
  agentType: AgentType,
  conversationId: number
): string {
  return `${agentType}:${conversationId}`
}

export function tabHistoryKeyOfEntry(entry: TabHistoryEntry): string {
  return tabHistoryKey(entry.agentType, entry.conversationId)
}

// ── Pure steps ─────────────────────────────────────────────────────────────

/** `history` cut to `limit` entries: the oldest back ones go first, then the
 *  farthest forward ones. */
export function boundTabHistory(
  history: TabHistory,
  limit = TAB_HISTORY_LIMIT
): TabHistory {
  let { back, forward } = history
  const over = back.length + forward.length - limit
  if (over <= 0) return history
  const fromBack = Math.min(over, back.length)
  back = back.slice(fromBack)
  const fromForward = over - fromBack
  if (fromForward > 0) forward = forward.slice(0, forward.length - fromForward)
  return { back, forward }
}

/**
 * The tab left `from` for another session: `from` goes on top of its back
 * list and the forward list empties. `from` null (a draft, a sub-agent's
 * thread) leaves nothing to go back to: the history starts over.
 */
export function pushTabHistory(
  history: TabHistory,
  from: TabHistoryEntry | null
): TabHistory {
  if (!from) return EMPTY_TAB_HISTORY
  return boundTabHistory({ back: [...history.back, from], forward: [] })
}

/** What an entry is to a step: one to land on, one to pass over and keep
 *  (open in another tab or window), or one to pass over and drop (gone). */
export type TabHistoryUse = "ok" | "skip" | "gone"

/**
 * Where a step `direction` (-1 back, 1 forward) lands: the index, in the
 * back or forward list, of the nearest entry that way it may land on; null
 * when there is none.
 */
export function planTabHistoryStep(
  history: TabHistory,
  direction: TabHistoryDirection,
  usable: (entry: TabHistoryEntry) => TabHistoryUse
): number | null {
  if (direction === -1) {
    for (let i = history.back.length - 1; i >= 0; i--) {
      if (usable(history.back[i]) === "ok") return i
    }
    return null
  }
  for (let i = 0; i < history.forward.length; i++) {
    if (usable(history.forward[i]) === "ok") return i
  }
  return null
}

/**
 * The step itself: the tab showed `current` and lands on the entry `index`
 * of the list `direction` names. As in a browser's list of pages, the entries
 * it passed over stay between the two (on the other list), unless `gone`
 * says they are no more.
 */
export function applyTabHistoryStep(
  history: TabHistory,
  current: TabHistoryEntry,
  direction: TabHistoryDirection,
  index: number,
  gone: (entry: TabHistoryEntry) => boolean = () => false
): { target: TabHistoryEntry; history: TabHistory } | null {
  const keep = (list: TabHistoryEntry[]) => list.filter((e) => !gone(e))
  if (direction === -1) {
    const target = history.back[index]
    if (!target) return null
    return {
      target,
      history: boundTabHistory({
        back: keep(history.back.slice(0, index)),
        forward: keep([
          ...history.back.slice(index + 1),
          current,
          ...history.forward,
        ]),
      }),
    }
  }
  const target = history.forward[index]
  if (!target) return null
  return {
    target,
    history: boundTabHistory({
      back: keep([
        ...history.back,
        current,
        ...history.forward.slice(0, index),
      ]),
      forward: keep(history.forward.slice(index + 1)),
    }),
  }
}

// ── Storage ────────────────────────────────────────────────────────────────

interface StoredRecord {
  back: TabHistoryEntry[]
  forward: TabHistoryEntry[]
  /** Last change (epoch ms): the least recent records go past the limit. */
  at: number
}

type ScopeRecords = Map<string, StoredRecord>

const cache = new Map<string, ScopeRecords>()

// Another window of this app wrote a tab set's records (it showed that set
// before this one did): read them again when next asked.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key == null) {
      cache.clear()
    } else if (event.key.startsWith(STORAGE_PREFIX)) {
      cache.delete(event.key.slice(STORAGE_PREFIX.length))
    }
  })
}

/** Bumped on every change, for menus that show whether a step is there. */
export const useTabHistoryVersion = create<{ version: number }>()(() => ({
  version: 0,
}))

function bump() {
  useTabHistoryVersion.setState((s) => ({ version: s.version + 1 }))
}

function storageKey(scope: string): string {
  return `${STORAGE_PREFIX}${scope}`
}

function isEntry(value: unknown): value is TabHistoryEntry {
  if (!value || typeof value !== "object") return false
  const e = value as Record<string, unknown>
  return (
    typeof e.folderId === "number" &&
    Number.isFinite(e.folderId) &&
    typeof e.conversationId === "number" &&
    Number.isFinite(e.conversationId) &&
    typeof e.agentType === "string" &&
    e.agentType !== "" &&
    typeof e.title === "string"
  )
}

function sanitizeList(value: unknown): TabHistoryEntry[] {
  if (!Array.isArray(value)) return []
  return value.filter(isEntry).map((e) => ({
    folderId: e.folderId,
    conversationId: e.conversationId,
    agentType: e.agentType,
    title: e.title,
  }))
}

function readScope(scope: string): ScopeRecords {
  const known = cache.get(scope)
  if (known) return known
  const records: ScopeRecords = new Map()
  try {
    const raw =
      typeof localStorage === "undefined"
        ? null
        : localStorage.getItem(storageKey(scope))
    const parsed: unknown = raw ? JSON.parse(raw) : null
    if (parsed && typeof parsed === "object") {
      for (const [key, value] of Object.entries(
        parsed as Record<string, unknown>
      )) {
        if (!value || typeof value !== "object") continue
        const v = value as Record<string, unknown>
        const history = boundTabHistory({
          back: sanitizeList(v.back),
          forward: sanitizeList(v.forward),
        })
        if (history.back.length === 0 && history.forward.length === 0) continue
        records.set(key, {
          ...history,
          at: typeof v.at === "number" ? v.at : 0,
        })
      }
    }
  } catch {
    /* an unreadable record is no history */
  }
  cache.set(scope, records)
  return records
}

function writeScope(scope: string, records: ScopeRecords) {
  if (records.size > TAB_HISTORY_TABS_LIMIT) {
    const oldest = [...records.entries()]
      .sort((a, b) => a[1].at - b[1].at)
      .slice(0, records.size - TAB_HISTORY_TABS_LIMIT)
    for (const [key] of oldest) records.delete(key)
  }
  try {
    if (typeof localStorage === "undefined") return
    if (records.size === 0) {
      localStorage.removeItem(storageKey(scope))
    } else {
      localStorage.setItem(
        storageKey(scope),
        JSON.stringify(Object.fromEntries(records))
      )
    }
  } catch {
    /* the history still holds in memory for this window */
  }
}

/** The history of the tab showing the session `key`, in the tab set on
 *  screen (or `scope`). */
export function readTabHistory(
  key: string,
  scope: string = currentScope()
): TabHistory {
  const record = readScope(scope).get(key)
  return record
    ? { back: record.back, forward: record.forward }
    : EMPTY_TAB_HISTORY
}

/** Set (or, empty, drop) the history of the tab showing `key`. */
export function writeTabHistory(
  key: string,
  history: TabHistory,
  scope: string = currentScope()
): void {
  const records = readScope(scope)
  const had = records.has(key)
  if (history.back.length === 0 && history.forward.length === 0) {
    if (!had) return
    records.delete(key)
  } else {
    const bounded = boundTabHistory(history)
    records.set(key, {
      back: bounded.back,
      forward: bounded.forward,
      at: Date.now(),
    })
  }
  writeScope(scope, records)
  bump()
}

/** Drop the history of the tab showing `key`, returning what it was. */
export function takeTabHistory(
  key: string,
  scope: string = currentScope()
): TabHistory | null {
  const history = readTabHistory(key, scope)
  if (history.back.length === 0 && history.forward.length === 0) return null
  writeTabHistory(key, EMPTY_TAB_HISTORY, scope)
  return history
}

/** What undoes one `recordTabReplaced`. */
export interface TabHistoryUndo {
  scope: string
  fromKey: string | null
  from: TabHistory
  toKey: string
  to: TabHistory
}

/**
 * The tab showing `fromKey` (null: a draft or a sub-agent's thread) now shows
 * the session `toKey`: its history moves along, with `from` (what it showed)
 * on top of the back list. Returns what undoes it.
 */
export function recordTabReplaced(
  fromKey: string | null,
  from: TabHistoryEntry | null,
  toKey: string
): TabHistoryUndo {
  const scope = currentScope()
  const before =
    fromKey != null ? readTabHistory(fromKey, scope) : EMPTY_TAB_HISTORY
  const undo: TabHistoryUndo = {
    scope,
    fromKey,
    from: before,
    toKey,
    to: readTabHistory(toKey, scope),
  }
  if (fromKey != null && fromKey !== toKey) {
    writeTabHistory(fromKey, EMPTY_TAB_HISTORY, scope)
  }
  writeTabHistory(toKey, pushTabHistory(before, from), scope)
  return undo
}

/** Take back a `recordTabReplaced`. */
export function undoTabReplaced(undo: TabHistoryUndo): void {
  writeTabHistory(undo.toKey, undo.to, undo.scope)
  if (undo.fromKey != null) writeTabHistory(undo.fromKey, undo.from, undo.scope)
}

/** Test-only: forget what was read from storage. */
export function __resetTabHistoryForTests(): void {
  cache.clear()
  useTabHistoryVersion.setState({ version: 0 })
}
