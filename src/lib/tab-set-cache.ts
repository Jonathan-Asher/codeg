/**
 * This window's copy of the server's tab sets — the Default space's and every
 * named space's — so moving the window to another space shows that space's
 * tabs in the very frame of the switch, from memory, instead of after a
 * round trip to the server (`reloadTabSet`). The server is still asked; its
 * answer reconciles what is on screen the way any snapshot does (the
 * subscription's refetch, compare-and-set saves).
 *
 * An entry is filled by reading the set (on intent: the spaces list loading,
 * a pointer resting on a space, a swipe starting), kept current by the
 * server's broadcasts (`tabs://changed`, `space-tabs://changed`) and by the
 * answers to this window's own saves, and written by the tab store when the
 * window leaves a set (what it showed then, with the server version it was
 * based on). A loose set needs none: it is kept on this device already.
 *
 * Versions only move forward: a server snapshot replaces an entry only when
 * it is strictly newer, so a slow answer can never walk an entry back, and an
 * entry the window wrote when it left (its own unsaved intent at version v)
 * survives an older or equal read of the server. A stale entry is harmless:
 * what it puts on screen is reconciled by the next snapshot, and a save based
 * on its version is refused by the server and merged (never overwrites).
 *
 * In memory only, per window; a reload of the page reads the sets again.
 */

import { loadTabSet } from "@/lib/tab-set-backend"
import { perfMark } from "@/lib/perf-marks"
import {
  forgetParkedTabSet,
  keepParkedSessionsOf,
  pruneParkedTabSets,
} from "@/stores/parked-tab-views-store"
import type { OpenedTab } from "@/lib/types"
import {
  currentServerKey,
  tabSetKey,
  type TabSetRef,
} from "@/lib/workspace-window"

export interface CachedTabSet {
  /** The server's version of the set this entry is based on. */
  version: number
  /** The tabs, as the server sent them or as this window left them. */
  items: OpenedTab[]
  /**
   * The conversation tabs the SERVER held at `version`, as the tab store's
   * sync keys (the three-way merge's ancestor). Absent when `items` is the
   * server's own snapshot (the ancestor is then `items` itself); present when
   * the window left the set with changes the server may not have yet.
   */
  serverKeys?: string[]
}

const entries = new Map<string, CachedTabSet>()
const inFlight = new Map<string, Promise<void>>()
// Bumped by `clearTabSetCache`: reads started before it are dropped.
let generation = 0

function keyOf(ref: TabSetRef, serverKey = currentServerKey()): string {
  return `${serverKey}|${tabSetKey(ref)}`
}

function isServerSet(ref: TabSetRef): boolean {
  return ref.kind !== "loose"
}

/** The copy of `ref`, if this window has one. */
export function cachedTabSet(ref: TabSetRef): CachedTabSet | null {
  if (!isServerSet(ref)) return null
  return entries.get(keyOf(ref)) ?? null
}

/**
 * A snapshot of `ref` from the server (a read, a broadcast, a save's answer).
 * Kept when it is newer than the copy, or when there is none.
 */
export function noteServerTabSet(
  ref: TabSetRef,
  version: number,
  items: OpenedTab[]
): void {
  if (!isServerSet(ref)) return
  const key = keyOf(ref)
  const known = entries.get(key)
  if (known && version <= known.version) return
  entries.set(key, { version, items: [...items] })
  // A session tab the server no longer holds was closed meanwhile: a view
  // this window kept of it since it left the set goes too.
  keepParkedSessionsOf(tabSetKey(ref), (tab) =>
    items.some(
      (item) =>
        item.conversation_id === tab.conversationId &&
        item.agent_type === tab.agentType
    )
  )
}

/**
 * What the window showed of `ref` as it left it: replaces the copy unless the
 * copy is already based on a newer server version (then the server moved on
 * past what the window knew, and its snapshot is the better start).
 */
export function rememberLeftTabSet(ref: TabSetRef, entry: CachedTabSet): void {
  if (!isServerSet(ref)) return
  const key = keyOf(ref)
  const known = entries.get(key)
  if (known && known.version > entry.version) return
  entries.set(key, {
    version: entry.version,
    items: [...entry.items],
    ...(entry.serverKeys ? { serverKeys: [...entry.serverKeys] } : {}),
  })
}

/** Drop the copy of `ref` (its space was deleted), and the views kept of it. */
export function forgetCachedTabSet(ref: TabSetRef): void {
  entries.delete(keyOf(ref))
  forgetParkedTabSet(tabSetKey(ref))
}

/** Drop the copies of spaces that are no longer listed (`liveSpaceIds`). */
export function pruneCachedSpaces(liveSpaceIds: Iterable<number>): void {
  const live = new Set<string>()
  for (const id of liveSpaceIds) live.add(keyOf({ kind: "space", spaceId: id }))
  const prefix = `${currentServerKey()}|s`
  for (const key of [...entries.keys()]) {
    if (key.startsWith(prefix) && !live.has(key)) entries.delete(key)
  }
  pruneParkedTabSets(
    (setKey) =>
      !setKey.startsWith("s") || live.has(`${currentServerKey()}|${setKey}`)
  )
}

/**
 * Read `ref` from the server into the copy. With `refresh`, even when a copy
 * exists (after a reconnect: broadcasts may have been missed). One read per
 * set at a time. Never throws.
 */
export function fetchTabSet(
  ref: TabSetRef,
  { refresh = false }: { refresh?: boolean } = {}
): Promise<void> {
  if (!isServerSet(ref)) return Promise.resolve()
  const key = keyOf(ref)
  if (!refresh && entries.has(key)) return Promise.resolve()
  const running = inFlight.get(key)
  if (running) return running
  const startedIn = generation
  perfMark("tabset:fetch:start", { set: tabSetKey(ref) })
  const request = loadTabSet(ref)
    .then((snap) => {
      if (startedIn !== generation) return
      noteServerTabSet(ref, snap.version, snap.items)
      perfMark("tabset:fetch:end", { set: tabSetKey(ref), ok: true })
    })
    .catch(() => {
      perfMark("tabset:fetch:end", { set: tabSetKey(ref), ok: false })
    })
    .finally(() => {
      if (inFlight.get(key) === request) inFlight.delete(key)
    })
  inFlight.set(key, request)
  return request
}

/** `fetchTabSet` for several sets, one after another (a quiet background
 *  fill: no burst of reads competing with whatever the window is doing). */
export async function fetchTabSets(
  refs: readonly TabSetRef[],
  options?: { refresh?: boolean }
): Promise<void> {
  for (const ref of refs) await fetchTabSet(ref, options)
}

/** Forget every copy (a backend reset, tests). */
export function clearTabSetCache(): void {
  generation += 1
  entries.clear()
  inFlight.clear()
}
