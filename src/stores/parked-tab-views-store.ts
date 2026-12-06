/**
 * The views of the tab sets this window showed last, kept mounted and hidden
 * after it moved to another set in place (a space switched), so coming back
 * shows each tab as it was left: the transcript painted and scrolled where it
 * was, the composer as it was, the session still connected. Without it every
 * switch mounted the arriving space's views afresh: the transcript painted
 * from the top and scrolled down, code blocks highlighted again, and the
 * session connected again ("Connecting to …") before the composer was usable.
 *
 * The tab store parks the set on screen as the window leaves it
 * (`reloadTabSet`) and takes a set back as it arrives (`restoreTabSetSnapshot`),
 * in the same synchronous step that puts the arriving tabs in place, so a view
 * goes from parked to live (or back) within one render and React keeps it: the
 * detail panel renders a parked view in the group shell it had, under its tab
 * id, hidden like any background tab. A tab open in the set on screen is never
 * also rendered parked: its live view is the one.
 *
 * Bounded: the last `MAX_PARKED_SETS` sets, `MAX_PARKED_VIEWS` views in all
 * (the tab in front of each set first), each set for `PARKED_SET_TTL_MS`
 * after it was left. A parked view that goes (evicted, its tab closed on the
 * server meanwhile, its space deleted or shown by another window) unmounts as
 * a closed tab's does: its connection is released and its transcript kept in
 * the recently-left cache. While parked, the session of each set's tab in
 * front — what shows first on coming back — is held like an open tab's (the
 * panel registers it as a live surface); the other parked sessions are let go
 * by the idle sweep like any session nothing shows, which bounds the agents
 * kept running for spaces not on screen.
 *
 * Only views that were mounted stay mounted: the panel ignores a parked tab
 * whose view had not mounted yet (a hidden tab still held back by the mount
 * gate when the window left).
 */

import { create } from "zustand"
import type { TabItem } from "@/stores/tab-store"

export interface ParkedTabView {
  tab: TabItem
  /** The group shell its view renders in (`shellGroupOfTab` as it left). */
  shell: string
}

export interface ParkedTabSet {
  /** The set's key within the window's server (`tabSetKey`). */
  key: string
  /** Its tabs, the one in front first. */
  views: ParkedTabView[]
  /** When the window left it (`Date.now()`). */
  leftAt: number
}

interface ParkedTabViewsState {
  /** The most recently left set first. */
  sets: ParkedTabSet[]
}

/** How many sets stay parked besides the one on screen. */
export const MAX_PARKED_SETS = 2
/** How many views stay parked in all. */
export const MAX_PARKED_VIEWS = 24
/** How long a set stays parked after the window left it. */
export const PARKED_SET_TTL_MS = 20 * 60 * 1000

const NO_SETS: ParkedTabSet[] = []

export const useParkedTabViews = create<ParkedTabViewsState>()(() => ({
  sets: NO_SETS,
}))

let expiryTimer: ReturnType<typeof setTimeout> | null = null

function now(): number {
  return Date.now()
}

/** Keep `sets` within the bounds: the newest first, at most
 *  `MAX_PARKED_SETS`, at most `MAX_PARKED_VIEWS` views (a set past the budget
 *  keeps its first views: the one in front leads). */
function bounded(sets: ParkedTabSet[]): ParkedTabSet[] {
  const out: ParkedTabSet[] = []
  let budget = MAX_PARKED_VIEWS
  for (const set of sets) {
    if (out.length >= MAX_PARKED_SETS || budget <= 0) break
    const views =
      set.views.length > budget ? set.views.slice(0, budget) : set.views
    if (views.length === 0) continue
    budget -= views.length
    out.push(views === set.views ? set : { ...set, views })
  }
  return out
}

function commit(sets: ParkedTabSet[]) {
  const prev = useParkedTabViews.getState().sets
  const next = sets.length === 0 ? NO_SETS : sets
  if (next.length === prev.length && next.every((set, i) => set === prev[i])) {
    return
  }
  useParkedTabViews.setState({ sets: next })
  scheduleExpiry()
}

function scheduleExpiry() {
  if (expiryTimer) {
    clearTimeout(expiryTimer)
    expiryTimer = null
  }
  const sets = useParkedTabViews.getState().sets
  if (sets.length === 0 || typeof setTimeout !== "function") return
  const oldest = Math.min(...sets.map((set) => set.leftAt))
  const wait = Math.max(0, oldest + PARKED_SET_TTL_MS - now()) + 50
  expiryTimer = setTimeout(() => {
    expiryTimer = null
    expireParkedTabSets()
  }, wait)
}

/**
 * The window is leaving the set `key` for the set `arrivingKey`: keep the
 * views of `tabs` (the one in front, `activeTabId`, first), each in its group
 * shell (`shellOf`). Replaces an older parking of the same set. The arriving
 * set, if parked, is never what makes room: it is about to be shown, and
 * taken back (`unparkTabSet`) as its tabs are in.
 */
export function parkTabSet(
  key: string,
  tabs: readonly TabItem[],
  activeTabId: string | null,
  shellOf: (tabId: string) => string,
  arrivingKey: string | null = null
): void {
  const views: ParkedTabView[] = []
  const front = tabs.find((tab) => tab.id === activeTabId)
  if (front) views.push({ tab: front, shell: shellOf(front.id) })
  for (const tab of tabs) {
    if (tab === front) continue
    views.push({ tab, shell: shellOf(tab.id) })
  }
  const others = useParkedTabViews
    .getState()
    .sets.filter((set) => set.key !== key)
  const arriving =
    arrivingKey != null
      ? (others.find((set) => set.key === arrivingKey) ?? null)
      : null
  const rest = others.filter((set) => set !== arriving)
  const kept = bounded(
    views.length > 0 ? [{ key, views, leftAt: now() }, ...rest] : rest
  )
  commit(arriving ? [...kept, arriving] : kept)
}

/**
 * The window is showing the set `key` again: its views are live from now on.
 * Returns what was parked of it (null: nothing), so the arriving rows can take
 * back what only the view knew (a draft-started session's runtime key).
 */
export function unparkTabSet(key: string): ParkedTabSet | null {
  const sets = useParkedTabViews.getState().sets
  const parked = sets.find((set) => set.key === key) ?? null
  if (parked) commit(sets.filter((set) => set !== parked))
  return parked
}

/** Let go of the set `key`'s views (its space was deleted, or another window
 *  shows it now). */
export function forgetParkedTabSet(key: string): void {
  commit(useParkedTabViews.getState().sets.filter((set) => set.key !== key))
}

/** Keep only the parked sets `keep` says yes to (the spaces still listed). */
export function pruneParkedTabSets(keep: (key: string) => boolean): void {
  commit(useParkedTabViews.getState().sets.filter((set) => keep(set.key)))
}

/**
 * The server's newer snapshot of the set `key`: a parked session tab it no
 * longer holds was closed meanwhile (in another window, on another device),
 * and its view goes. Drafts and sub-agent tabs live on this device only and
 * stay.
 */
export function keepParkedSessionsOf(
  key: string,
  holds: (tab: TabItem) => boolean
): void {
  const sets = useParkedTabViews.getState().sets
  let changed = false
  const next = sets.map((set) => {
    if (set.key !== key) return set
    const views = set.views.filter(
      (view) =>
        view.tab.kind !== "conversation" ||
        view.tab.conversationId == null ||
        holds(view.tab)
    )
    if (views.length === set.views.length) return set
    changed = true
    return { ...set, views }
  })
  if (changed) commit(next.filter((set) => set.views.length > 0))
}

/** Let go of every parked session view `shownElsewhere` says another window
 *  shows now: that window's view is the one. */
export function releaseParkedSessions(
  shownElsewhere: (tab: TabItem) => boolean
): void {
  const sets = useParkedTabViews.getState().sets
  let changed = false
  const next = sets.map((set) => {
    const views = set.views.filter(
      (view) =>
        view.tab.kind !== "conversation" ||
        view.tab.conversationId == null ||
        !shownElsewhere(view.tab)
    )
    if (views.length === set.views.length) return set
    changed = true
    return { ...set, views }
  })
  if (changed) commit(next.filter((set) => set.views.length > 0))
}

/** Drop the sets left longer ago than `PARKED_SET_TTL_MS`. */
export function expireParkedTabSets(at: number = now()): void {
  commit(
    useParkedTabViews
      .getState()
      .sets.filter((set) => at - set.leftAt < PARKED_SET_TTL_MS)
  )
}

/**
 * The parked views to render beside `liveTabIds` (the set on screen): one per
 * tab, from the most recently left set that has it, none for a tab that is
 * live.
 */
export function parkedViewsBeside(
  sets: readonly ParkedTabSet[],
  liveTabIds: ReadonlySet<string>
): ParkedTabView[] {
  const out: ParkedTabView[] = []
  const seen = new Set<string>()
  for (const set of sets) {
    for (const view of set.views) {
      const id = view.tab.id
      if (liveTabIds.has(id) || seen.has(id)) continue
      seen.add(id)
      out.push(view)
    }
  }
  return out
}

/** Each parked set's tab in front (its first view): the one shown first when
 *  the window comes back to it. */
export function parkedFrontTabIds(sets: readonly ParkedTabSet[]): string[] {
  return sets.flatMap((set) => (set.views[0] ? [set.views[0].tab.id] : []))
}

/** The row of a parked tab (the most recently left set's), or null. The
 *  object parked: a view reading its row through this sees no change. */
export function parkedTabRow(tabId: string): TabItem | null {
  for (const set of useParkedTabViews.getState().sets) {
    for (const view of set.views) if (view.tab.id === tabId) return view.tab
  }
  return null
}

/** Forget every parked set (a backend reset, tests). */
export function resetParkedTabViews(): void {
  if (expiryTimer) {
    clearTimeout(expiryTimer)
    expiryTimer = null
  }
  useParkedTabViews.setState({ sets: NO_SETS })
}
