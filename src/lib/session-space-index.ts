/**
 * Which of the server's spaces hold each session as a tab, as this window
 * knows it: what the ⌘K switcher marks a row with when its session lives in
 * another space.
 *
 * Read from the server once started (every space's set: `list_space_tabs`,
 * the Default space's through `list_opened_tabs`), then kept in step with the
 * server's broadcasts of each set (`space-tabs://changed`, `tabs://changed`)
 * and with the list of spaces; read again after a reconnect. A broadcast that
 * only moves the tab in front changes nothing here, so nothing re-renders.
 *
 * It only labels rows: picking one still asks the server where the session is
 * (`open-session-in-space`). A window's untitled set is no space, and its
 * sessions are in none here.
 */

import { useSyncExternalStore } from "react"

import { listOpenedTabs } from "@/lib/api"
import { onTransportReconnect, subscribe } from "@/lib/platform"
import { listSpaceTabs } from "@/lib/spaces-api"
import {
  SPACE_TABS_CHANGED_EVENT,
  TABS_CHANGED_EVENT,
  type OpenedTab,
  type Space,
  type SpaceTabsChanged,
  type TabsChanged,
} from "@/lib/types"
import { defaultSpace, useSpacesStore } from "@/stores/spaces-store"

/** Conversation id → the ids of the spaces that hold it, in no order. */
export type SessionSpaces = ReadonlyMap<number, readonly number[]>

interface SpaceSet {
  version: number
  ids: ReadonlySet<number>
}

const EMPTY: SessionSpaces = new Map()

// Space id → its set as last read or broadcast.
const sets = new Map<number, SpaceSet>()
let snapshot: SessionSpaces = EMPTY
const listeners = new Set<() => void>()

function rebuild() {
  const next = new Map<number, number[]>()
  for (const [spaceId, set] of sets) {
    for (const id of set.ids) {
      const list = next.get(id)
      if (list) list.push(spaceId)
      else next.set(id, [spaceId])
    }
  }
  snapshot = next
  for (const listener of [...listeners]) listener()
}

function sameIds(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false
  for (const id of a) if (!b.has(id)) return false
  return true
}

function conversationIds(tabs: readonly OpenedTab[]): Set<number> {
  const ids = new Set<number>()
  for (const tab of tabs) {
    if (tab.conversation_id != null) ids.add(tab.conversation_id)
  }
  return ids
}

/** Take `tabs` as space `spaceId`'s set at `version`, unless a later one is
 *  in. Re-renders only when the sessions it holds changed. */
function applySet(
  spaceId: number,
  version: number,
  tabs: readonly OpenedTab[]
) {
  const known = sets.get(spaceId)
  if (known && version < known.version) return
  const ids = conversationIds(tabs)
  sets.set(spaceId, { version, ids })
  if (!known || !sameIds(known.ids, ids)) rebuild()
}

function dropSpace(spaceId: number) {
  if (sets.delete(spaceId)) rebuild()
}

// Bumped whenever the index stops: an answer for an earlier run is dropped.
let generation = 0
// How many callers keep it (see `startSessionSpaceIndex`), and the teardown
// of the run they share.
let holders = 0
let teardown: (() => void) | null = null

function loadSpace(space: Pick<Space, "id" | "isDefault">) {
  const run = generation
  const read = space.isDefault ? listOpenedTabs() : listSpaceTabs(space.id)
  void read
    .then((answer) => {
      if (run !== generation) return
      // Gone from the list while it was read.
      if (!useSpacesStore.getState().spaces.some((s) => s.id === space.id)) {
        return
      }
      const items = Array.isArray(answer?.items) ? answer.items : []
      applySet(space.id, answer?.version ?? 0, items)
    })
    .catch((err: unknown) => {
      console.warn("[spaces] reading a space's tabs failed:", err)
    })
}

/** Read the spaces not read yet (all of them with `reloadAll`), and forget
 *  those gone from the list. */
function syncSpaces(spaces: readonly Space[], reloadAll = false) {
  const listed = new Set(spaces.map((space) => space.id))
  for (const spaceId of [...sets.keys()]) {
    if (!listed.has(spaceId)) dropSpace(spaceId)
  }
  for (const space of spaces) {
    if (reloadAll || !sets.has(space.id)) loadSpace(space)
  }
}

function startRun(): () => void {
  const run = generation
  let disposed = false
  const offs: Array<() => void> = []
  const keep = (dispose: () => void) => {
    if (disposed) dispose()
    else offs.push(dispose)
  }

  syncSpaces(useSpacesStore.getState().spaces, true)
  offs.push(
    useSpacesStore.subscribe((state, prev) => {
      if (state.spaces !== prev.spaces) syncSpaces(state.spaces)
    })
  )
  void subscribe<SpaceTabsChanged>(SPACE_TABS_CHANGED_EVENT, (change) => {
    if (run !== generation || typeof change?.spaceId !== "number") return
    const { spaces } = useSpacesStore.getState()
    if (!spaces.some((space) => space.id === change.spaceId)) return
    applySet(change.spaceId, change.version ?? 0, change.tabs ?? [])
  })
    .then(keep)
    .catch(() => {})
  void subscribe<TabsChanged>(TABS_CHANGED_EVENT, (change) => {
    if (run !== generation) return
    const space = defaultSpace(useSpacesStore.getState().spaces)
    if (!space) return
    applySet(space.id, change?.version ?? 0, change?.tabs ?? [])
  })
    .then(keep)
    .catch(() => {})
  const offReconnect = onTransportReconnect(
    () => syncSpaces(useSpacesStore.getState().spaces, true),
    { key: "session-space-index" }
  )
  if (offReconnect) offs.push(offReconnect)

  return () => {
    disposed = true
    for (const off of offs) off()
    generation += 1
    sets.clear()
    if (snapshot !== EMPTY) {
      snapshot = EMPTY
      for (const listener of [...listeners]) listener()
    }
  }
}

/**
 * Keep the index until the returned function is called (the switcher does,
 * against a server with spaces). The callers share one run; once the last
 * one lets go it is dropped, and the next start reads it all again.
 */
export function startSessionSpaceIndex(): () => void {
  holders += 1
  if (holders === 1) teardown = startRun()
  let released = false
  return () => {
    if (released) return
    released = true
    holders -= 1
    if (holders === 0) {
      teardown?.()
      teardown = null
    }
  }
}

/** The index as it stands. */
export function sessionSpaces(): SessionSpaces {
  return snapshot
}

function subscribeIndex(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The index; re-renders when the sessions a space holds change. */
export function useSessionSpaces(): SessionSpaces {
  return useSyncExternalStore(subscribeIndex, sessionSpaces, () => EMPTY)
}

/** Test-only. */
export function __resetSessionSpaceIndexForTests(): void {
  teardown?.()
  teardown = null
  holders = 0
  generation += 1
  sets.clear()
  snapshot = EMPTY
}
