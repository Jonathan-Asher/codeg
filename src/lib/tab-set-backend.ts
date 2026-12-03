/**
 * Where a workspace window's tab set is kept — the one seam the tab store
 * reads and saves it through.
 *
 * A PRIMARY window's tab set is the server's `opened_tab` table: compare-and-
 * set saves, mirrored to every client on `tabs://changed` (unchanged).
 *
 * An EXTRA window's (see `workspace-window.ts`) is kept on this device, in
 * `workspace:window-tabs:v1:{scope}`, in the same shape. The server does not
 * know it: other clients (the phone, a browser) see the primary window's tabs
 * only, and an extra window ignores `tabs://changed`, which is another
 * window's set. Keeping it here rather than as a second set on the server means
 * an extra window works against any server version — an older server would
 * ignore a set name and hand back (and accept saves over) the primary set.
 *
 * Every per-window device-local record is named here, so closing a window can
 * drop them all (`forgetWindowRecords`).
 */

import { listOpenedTabs, saveOpenedTabs } from "@/lib/api"
import type {
  OpenedTab,
  OpenedTabsSnapshot,
  SaveTabsOutcome,
} from "@/lib/types"
import {
  currentScope,
  currentServerKey,
  currentWindowId,
  isExtraWorkspaceWindow,
  parseScope,
} from "@/lib/workspace-window"

/** An extra window's tab set. */
export const WINDOW_TABS_KEY_PREFIX = "workspace:window-tabs:v1"
/** Tab groups, layout, drafts and pinned sub-agent tabs, per window. */
export const TAB_GROUPS_KEY_PREFIX = "workspace:tab-groups:v2"
/** The record every window shared before it was split per window. */
export const LEGACY_TAB_GROUPS_KEY = "workspace:tab-groups:v1"
/** When a primary window first read the legacy record (ms since epoch). */
export const LEGACY_TAB_GROUPS_MIGRATED_AT_KEY =
  "workspace:tab-groups:v1-migrated-at"
/** Split tabs: `{prefix}:{serverKey}` for a primary window (the key it always
 *  had), `{prefix}:{scope}` for an extra one. */
export const SPLIT_TABS_KEY_PREFIX = "workspace:split-tabs:v1"
/** The user's own tab groups (`manual-tab-groups`), per window, like the
 *  split tabs: a primary window's scope is its server key, so it keeps the
 *  record it had when groups were stored per server
 *  (`{prefix}:local`, `{prefix}:remote-{id}`); an extra window adds its
 *  window (`{prefix}:{serverKey}:w{n}`) and starts with no groups. */
export const MANUAL_GROUPS_KEY_PREFIX = "workspace:manual-tab-groups:v1"

/** How long after the first migration other primary windows may still read
 *  the legacy record: long enough for every window a launch reopens, short
 *  enough that a server added later does not inherit another's layout. */
export const LEGACY_TAB_GROUPS_MIGRATION_WINDOW_MS = 24 * 60 * 60 * 1000

export function windowTabsKey(scope: string = currentScope()): string {
  return `${WINDOW_TABS_KEY_PREFIX}:${scope}`
}

export function tabGroupsKey(scope: string = currentScope()): string {
  return `${TAB_GROUPS_KEY_PREFIX}:${scope}`
}

export function splitTabsKey(scope: string = currentScope()): string {
  return `${SPLIT_TABS_KEY_PREFIX}:${scope}`
}

export function manualGroupsKey(scope: string = currentScope()): string {
  return `${MANUAL_GROUPS_KEY_PREFIX}:${scope}`
}

/** True when this window's tab set is the server's (synced across clients). */
export function isServerSyncedTabSet(): boolean {
  return !isExtraWorkspaceWindow()
}

interface StoredWindowTabs {
  version: number
  items: OpenedTab[]
}

function readWindowTabs(scope: string): StoredWindowTabs {
  try {
    const raw = localStorage.getItem(windowTabsKey(scope))
    if (!raw) return { version: 0, items: [] }
    const parsed = JSON.parse(raw) as Partial<StoredWindowTabs> | null
    const items = Array.isArray(parsed?.items)
      ? parsed.items.filter(isStoredTab)
      : []
    const version =
      typeof parsed?.version === "number" && Number.isFinite(parsed.version)
        ? parsed.version
        : 0
    return { version, items }
  } catch {
    return { version: 0, items: [] }
  }
}

function isStoredTab(value: unknown): value is OpenedTab {
  if (typeof value !== "object" || value === null) return false
  const tab = value as Record<string, unknown>
  return (
    typeof tab.folder_id === "number" &&
    typeof tab.conversation_id === "number" &&
    typeof tab.agent_type === "string" &&
    typeof tab.position === "number"
  )
}

/**
 * The tabs as the server would keep them: conversation tabs only (drafts are
 * device-local and ride the group record), one active at most, ordered by
 * position, with row ids.
 */
export function normalizeTabSet(items: OpenedTab[]): OpenedTab[] {
  let activeSeen = false
  return items
    .filter((item) => item.conversation_id != null)
    .slice()
    .sort((a, b) => a.position - b.position)
    .map((item, index) => {
      const isActive = item.is_active && !activeSeen
      if (isActive) activeSeen = true
      return {
        ...item,
        id: index + 1,
        is_active: isActive,
        is_anchored: item.is_anchored === true,
      }
    })
}

/** Replace this extra window's stored tab set (a handoff seeding a new
 *  window). Returns the stored version. */
export function writeWindowTabs(
  items: OpenedTab[],
  scope: string = currentScope()
): number {
  const next = readWindowTabs(scope).version + 1
  try {
    localStorage.setItem(
      windowTabsKey(scope),
      JSON.stringify({ version: next, items: normalizeTabSet(items) })
    )
  } catch {
    /* storage full or unavailable: the window keeps its tabs in memory */
  }
  return next
}

/** This window's persisted tab set. */
export async function loadTabSet(): Promise<OpenedTabsSnapshot> {
  if (isServerSyncedTabSet()) return listOpenedTabs()
  const stored = readWindowTabs(currentScope())
  return { version: stored.version, items: normalizeTabSet(stored.items) }
}

/**
 * Save this window's tab set. The server compares versions for a primary
 * window; an extra window's set has one writer (itself), so its save always
 * lands.
 */
export async function saveTabSet(
  items: OpenedTab[],
  expectedVersion: number,
  origin: string
): Promise<SaveTabsOutcome> {
  if (isServerSyncedTabSet()) {
    return saveOpenedTabs(items, expectedVersion, origin)
  }
  const tabs = normalizeTabSet(items)
  const version = writeWindowTabs(tabs)
  return { accepted: true, version, tabs }
}

/** Every device-local record of the extra window `scope`. */
export function windowRecordKeys(scope: string): string[] {
  return [
    windowTabsKey(scope),
    tabGroupsKey(scope),
    splitTabsKey(scope),
    manualGroupsKey(scope),
  ]
}

/** Drop the records of a closed extra window. A primary scope is never
 *  touched: closing a primary window keeps its tabs. */
export function forgetWindowRecords(scope: string): void {
  const parsed = parseScope(scope)
  if (!parsed || parsed.windowId == null) return
  for (const key of windowRecordKeys(scope)) {
    try {
      localStorage.removeItem(key)
    } catch {
      /* ignore */
    }
  }
}

/** The extra-window scopes that have records on this device, of `serverKey`
 *  or of every server. */
export function storedExtraScopes(serverKey?: string): string[] {
  const scopes = new Set<string>()
  const prefixes = [
    WINDOW_TABS_KEY_PREFIX,
    TAB_GROUPS_KEY_PREFIX,
    SPLIT_TABS_KEY_PREFIX,
    MANUAL_GROUPS_KEY_PREFIX,
  ]
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key) continue
      for (const prefix of prefixes) {
        if (!key.startsWith(`${prefix}:`)) continue
        const scope = key.slice(prefix.length + 1)
        const parsed = parseScope(scope)
        if (!parsed || parsed.windowId == null) continue
        if (serverKey != null && parsed.serverKey !== serverKey) continue
        scopes.add(scope)
      }
    }
  } catch {
    /* ignore */
  }
  return [...scopes]
}

/**
 * Drop the records of extra windows that no longer exist. `live` lists the
 * extra windows that do (open, or remembered to reopen), as scopes. This
 * window's own scope is always kept.
 */
export function pruneClosedWindowRecords(live: Iterable<string>): string[] {
  const keep = new Set(live)
  keep.add(currentScope())
  const dropped: string[] = []
  for (const scope of storedExtraScopes()) {
    if (keep.has(scope)) continue
    forgetWindowRecords(scope)
    dropped.push(scope)
  }
  return dropped
}

/**
 * The draft tab ids every window's stored group record lists — the drafts
 * alive somewhere on this device. The composer-draft sweep keeps their text;
 * without this a window would delete the unsent text of every other window's
 * drafts as orphans of its own tab set.
 */
export function draftIdsInStoredRecords(): Set<string> {
  const ids = new Set<string>()
  const collect = (raw: string | null) => {
    if (!raw) return
    try {
      const parsed = JSON.parse(raw) as { drafts?: unknown } | null
      if (!Array.isArray(parsed?.drafts)) return
      for (const draft of parsed.drafts) {
        const id = (draft as { id?: unknown } | null)?.id
        if (typeof id === "string") ids.add(id)
      }
    } catch {
      /* ignore an unreadable record */
    }
  }
  try {
    collect(localStorage.getItem(LEGACY_TAB_GROUPS_KEY))
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.startsWith(`${TAB_GROUPS_KEY_PREFIX}:`)) {
        collect(localStorage.getItem(key))
      }
    }
  } catch {
    /* ignore */
  }
  return ids
}

/**
 * The stored group record this window starts from: its own, or — for a
 * primary window that has none yet — the record all windows shared before it
 * was split per window, for a day after the first window took it (see
 * `LEGACY_TAB_GROUPS_MIGRATION_WINDOW_MS`). An extra window never reads the
 * legacy record. Returns the raw JSON.
 */
export function readTabGroupsRecord(now: number = Date.now()): string | null {
  try {
    const own = localStorage.getItem(tabGroupsKey())
    if (own) return own
    if (currentWindowId() != null) return null
    const legacy = localStorage.getItem(LEGACY_TAB_GROUPS_KEY)
    if (!legacy) return null
    const stampRaw = localStorage.getItem(LEGACY_TAB_GROUPS_MIGRATED_AT_KEY)
    const stamp = stampRaw != null ? Number(stampRaw) : NaN
    if (!Number.isFinite(stamp)) {
      localStorage.setItem(LEGACY_TAB_GROUPS_MIGRATED_AT_KEY, String(now))
      return legacy
    }
    if (now - stamp <= LEGACY_TAB_GROUPS_MIGRATION_WINDOW_MS) return legacy
    // Past the window: every window that was going to migrate has.
    localStorage.removeItem(LEGACY_TAB_GROUPS_KEY)
    return null
  } catch {
    return null
  }
}

/** Write this window's group record. */
export function writeTabGroupsRecord(blob: string): void {
  try {
    localStorage.setItem(tabGroupsKey(), blob)
  } catch {
    /* ignore */
  }
}

/** This window's split-tab record key. A primary window keeps the key it
 *  always had (`{prefix}:{serverKey}`); an extra one adds its window. */
export function currentSplitTabsKey(): string {
  return currentWindowId() == null
    ? splitTabsKey(currentServerKey())
    : splitTabsKey(currentScope())
}
