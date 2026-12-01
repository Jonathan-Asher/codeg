/**
 * Split tabs: one strip tab that shows two sessions side by side (or stacked),
 * like a browser's split view or a terminal tab with two panes.
 *
 * A split tab is a PAIR of ordinary tabs. Both stay in `rawTabs`, keep their
 * own conversation view, connection and synced `opened_tabs` row, and the
 * pair only decides how they are shown: the strip shows the first (the
 * "host", keyed here) as one entry carrying both titles, and selecting either
 * one shows both panes. Other clients, which know nothing of the pair, simply
 * see two tabs. The pairing is device-local, like the split groups.
 *
 * Pure: the tab store, the strip and the panel share these rules.
 */

/** `row`: side by side. `column`: one above the other. */
export type SplitTabOrientation = "row" | "column"

export interface SplitTab {
  /** The tab in the second pane. The record key is the tab in the first. */
  partner: string
  /** The first pane's share of the tab's width (`row`) or height. */
  ratio: number
  orientation: SplitTabOrientation
}

/** Every split tab, keyed by its first pane's tab id. */
export type SplitTabs = Readonly<Record<string, SplitTab>>

export const NO_SPLIT_TABS: SplitTabs = Object.freeze({})
export const DEFAULT_SPLIT_TAB_RATIO = 0.5
/** Neither pane gets narrower than this share. */
export const MIN_SPLIT_TAB_RATIO = 0.2

export function clampSplitTabRatio(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SPLIT_TAB_RATIO
  return Math.min(1 - MIN_SPLIT_TAB_RATIO, Math.max(MIN_SPLIT_TAB_RATIO, value))
}

export function newSplitTab(partner: string): SplitTab {
  return { partner, ratio: DEFAULT_SPLIT_TAB_RATIO, orientation: "row" }
}

/** The first pane of the split tab `tabId` is in, or null when it is in none. */
export function splitTabHostOf(
  splitTabs: SplitTabs,
  tabId: string | null | undefined
): string | null {
  if (tabId == null) return null
  if (Object.prototype.hasOwnProperty.call(splitTabs, tabId)) return tabId
  for (const [host, pair] of Object.entries(splitTabs)) {
    if (pair.partner === tabId) return host
  }
  return null
}

/** The other pane of the split tab `tabId` is in, or null. */
export function splitTabOtherPane(
  splitTabs: SplitTabs,
  tabId: string | null | undefined
): string | null {
  const host = splitTabHostOf(splitTabs, tabId)
  if (host == null) return null
  return host === tabId ? splitTabs[host].partner : host
}

/** Whether `tabId` is the SECOND pane of a split tab (the strip hides it). */
export function isSplitTabPartner(
  splitTabs: SplitTabs,
  tabId: string
): boolean {
  const host = splitTabHostOf(splitTabs, tabId)
  return host != null && host !== tabId
}

/**
 * The record with every pair that cannot stand dropped: a pane paired with
 * itself, a tab in two pairs (the first pair listed keeps it), and — when
 * `isOpen` is given — a pair with a pane that is no longer open. The ratio and
 * orientation are repaired rather than dropped. The same record back when
 * nothing changed.
 */
export function normalizeSplitTabs(
  splitTabs: SplitTabs,
  isOpen?: (tabId: string) => boolean
): SplitTabs {
  let next: Record<string, SplitTab> | null = null
  const used = new Set<string>()
  for (const [host, pair] of Object.entries(splitTabs)) {
    const valid =
      pair != null &&
      typeof pair.partner === "string" &&
      pair.partner !== host &&
      !used.has(host) &&
      !used.has(pair.partner) &&
      (!isOpen || (isOpen(host) && isOpen(pair.partner)))
    if (!valid) {
      next = next ?? { ...splitTabs }
      delete next[host]
      continue
    }
    used.add(host)
    used.add(pair.partner)
    const ratio = clampSplitTabRatio(pair.ratio)
    const orientation: SplitTabOrientation =
      pair.orientation === "column" ? "column" : "row"
    if (ratio !== pair.ratio || orientation !== pair.orientation) {
      next = next ?? { ...splitTabs }
      next[host] = { partner: pair.partner, ratio, orientation }
    }
  }
  if (next == null) return splitTabs
  // A host dropped above may have been listed as another pair's partner: a
  // second pass settles the record (it can only shrink).
  return Object.keys(next).length === 0
    ? NO_SPLIT_TABS
    : normalizeSplitTabs(next, isOpen)
}

/**
 * The split tabs both of whose panes are in `tabIds` — the ones a view can
 * show as pairs. While tabs follow the folder, a pair of two folders' tabs
 * shows as two plain tabs, one in each folder. The same record when every
 * pair qualifies.
 */
export function shownSplitTabs(
  splitTabs: SplitTabs,
  tabIds: ReadonlySet<string>
): SplitTabs {
  let next: Record<string, SplitTab> | null = null
  for (const [host, pair] of Object.entries(splitTabs)) {
    if (tabIds.has(host) && tabIds.has(pair.partner)) continue
    next = next ?? { ...splitTabs }
    delete next[host]
  }
  if (next == null) return splitTabs
  return Object.keys(next).length === 0 ? NO_SPLIT_TABS : next
}

/** A strip's entries: its tabs without the second panes. The same array when
 *  there are none to take out. */
export function withoutSplitPartners<T extends { id: string }>(
  tabs: readonly T[],
  splitTabs: SplitTabs
): readonly T[] {
  if (Object.keys(splitTabs).length === 0) return tabs
  const partners = new Set(Object.values(splitTabs).map((p) => p.partner))
  if (!tabs.some((tab) => partners.has(tab.id))) return tabs
  return tabs.filter((tab) => !partners.has(tab.id))
}

/**
 * Back from strip entries to tabs: every split tab's second pane right after
 * its first, taken from `all`. What a strip's reorder writes back, so the
 * store sees every tab it holds and the pair stays together in the manual
 * order.
 */
export function withSplitPartners<T extends { id: string }>(
  entries: readonly T[],
  all: readonly T[],
  splitTabs: SplitTabs
): T[] {
  const out: T[] = []
  for (const entry of entries) {
    out.push(entry)
    const pair = splitTabs[entry.id]
    if (!pair) continue
    const partner = all.find((tab) => tab.id === pair.partner)
    if (partner) out.push(partner)
  }
  return out
}

/** `splitTabs` with the pane `from` replaced by `to` (a tab that took its
 *  place), whichever pane it is. The same record when `from` is in none. */
export function renameSplitTabPane(
  splitTabs: SplitTabs,
  from: string,
  to: string
): SplitTabs {
  const host = splitTabHostOf(splitTabs, from)
  if (host == null || from === to) return splitTabs
  const next: Record<string, SplitTab> = { ...splitTabs }
  if (host === from) {
    const pair = next[host]
    delete next[host]
    next[to] = pair
  } else {
    next[host] = { ...next[host], partner: to }
  }
  return next
}

/** `splitTabs` without the pair `tabId` is in. */
export function withoutSplitTab(
  splitTabs: SplitTabs,
  tabId: string
): SplitTabs {
  const host = splitTabHostOf(splitTabs, tabId)
  if (host == null) return splitTabs
  const next: Record<string, SplitTab> = { ...splitTabs }
  delete next[host]
  return Object.keys(next).length === 0 ? NO_SPLIT_TABS : next
}

// ── Layout ───────────────────────────────────────────────────────────────────

/** A pane's box, in percentages of the tab's content area. */
export interface SplitPaneRect {
  x: number
  y: number
  w: number
  h: number
}

export function splitTabPaneRects(
  pair: Pick<SplitTab, "ratio" | "orientation">
): {
  first: SplitPaneRect
  second: SplitPaneRect
} {
  const at = clampSplitTabRatio(pair.ratio) * 100
  return pair.orientation === "column"
    ? {
        first: { x: 0, y: 0, w: 100, h: at },
        second: { x: 0, y: at, w: 100, h: 100 - at },
      }
    : {
        first: { x: 0, y: 0, w: at, h: 100 },
        second: { x: at, y: 0, w: 100 - at, h: 100 },
      }
}

// ── Persistence ──────────────────────────────────────────────────────────────

/** Version of the stored record (`workspace:split-tabs:v1:*`). */
export const SPLIT_TABS_STORAGE_VERSION = 1

/** One split tab as stored: its panes by restart-stable (canonical) tab id. */
export interface PersistedSplitTab {
  first: string
  second: string
  ratio: number
  orientation: SplitTabOrientation
}

export interface PersistedSplitTabs {
  v: typeof SPLIT_TABS_STORAGE_VERSION
  tabs: PersistedSplitTab[]
}

/**
 * The stored record read back, whatever is there: nothing, an unreadable
 * value or a later version all read as no split tabs (the tabs themselves
 * come back as plain tabs either way), and a malformed entry is skipped.
 */
export function readPersistedSplitTabs(value: unknown): SplitTabs {
  if (typeof value !== "object" || value === null) return NO_SPLIT_TABS
  const record = value as Record<string, unknown>
  if (record.v !== SPLIT_TABS_STORAGE_VERSION) return NO_SPLIT_TABS
  if (!Array.isArray(record.tabs)) return NO_SPLIT_TABS
  const out: Record<string, SplitTab> = {}
  for (const entry of record.tabs) {
    if (typeof entry !== "object" || entry === null) continue
    const e = entry as Record<string, unknown>
    if (typeof e.first !== "string" || e.first.length === 0) continue
    if (typeof e.second !== "string" || e.second.length === 0) continue
    out[e.first] = {
      partner: e.second,
      ratio: typeof e.ratio === "number" ? e.ratio : DEFAULT_SPLIT_TAB_RATIO,
      orientation: e.orientation === "column" ? "column" : "row",
    }
  }
  const normalized = normalizeSplitTabs(out)
  return Object.keys(normalized).length === 0 ? NO_SPLIT_TABS : normalized
}

/** The record to store: each pair by its panes' canonical ids (`canonical`
 *  returns null for a tab a restart does not bring back, whose pair is then
 *  not kept). */
export function persistSplitTabs(
  splitTabs: SplitTabs,
  canonical: (tabId: string) => string | null
): PersistedSplitTabs {
  const tabs: PersistedSplitTab[] = []
  for (const [host, pair] of Object.entries(splitTabs)) {
    const first = canonical(host)
    const second = canonical(pair.partner)
    if (first == null || second == null) continue
    tabs.push({
      first,
      second,
      ratio: Math.round(clampSplitTabRatio(pair.ratio) * 1000) / 1000,
      orientation: pair.orientation,
    })
  }
  return { v: SPLIT_TABS_STORAGE_VERSION, tabs }
}
