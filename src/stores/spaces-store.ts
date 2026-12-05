"use client"

/**
 * The server's spaces, as this window knows them: the list (kept in step
 * with `spaces://changed`), whether the server has spaces at all, and the
 * commands that change them.
 *
 * A server that predates spaces answers `list_spaces` as an unknown command;
 * `supported` is then false and the window shows no Spaces UI at all. Any
 * other failure leaves it unknown (null) until the next try (a reconnect).
 */

import { create } from "zustand"
import { registerBackendScopedStoreReset } from "@/stores/backend-scoped-store-reset"
import { isUnsupportedCommandError } from "@/lib/harness/errors"
import {
  createSpace,
  deleteSpace,
  listSpaces,
  reorderSpaces,
  updateSpace,
  type Space,
} from "@/lib/spaces-api"
import type { TabSetRef } from "@/lib/workspace-window"

interface SpacesState {
  /** True once the server listed its spaces, false when it has none (an
   *  older server), null while unknown. */
  supported: boolean | null
  /** In the server's order (`sortOrder`), the Default space among them. */
  spaces: Space[]
  /** Read the list from the server. */
  load: () => Promise<void>
  /** A list the server sent (`spaces://changed`) or answered with. */
  applyList: (spaces: Space[]) => void
  create: (input: {
    name: string
    color?: string | null
    icon?: string | null
  }) => Promise<Space>
  update: (input: {
    id: number
    name?: string
    color?: string
    icon?: string
  }) => Promise<Space>
  reorder: (orderedIds: number[]) => Promise<void>
  remove: (id: number) => Promise<{ closedTabs: number }>
}

function sortSpaces(spaces: Space[]): Space[] {
  return [...spaces].sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id)
}

function withSpace(spaces: Space[], space: Space): Space[] {
  const next = spaces.filter((s) => s.id !== space.id)
  next.push(space)
  return sortSpaces(next)
}

// Answers to `load` older than the latest one are dropped.
let loadGeneration = 0

// Every space this window has seen in a list of the server's (see
// `wasSpaceListed`).
const listedIds = new Set<number>()

function noteListed(spaces: readonly Space[]) {
  for (const space of spaces) listedIds.add(space.id)
}

/**
 * Whether `id` was in a list of spaces this window has had. A space the
 * window shows that is missing from the list was deleted while it showed it
 * when this is true; when false, the window opened on a space that was gone
 * already (it was restored onto it, or a link named it).
 */
export function wasSpaceListed(id: number): boolean {
  return listedIds.has(id)
}

export const useSpacesStore = create<SpacesState>()((set, get) => ({
  supported: null,
  spaces: [],

  load: async () => {
    const generation = ++loadGeneration
    try {
      const spaces = await listSpaces()
      if (generation !== loadGeneration) return
      noteListed(spaces)
      set({ supported: true, spaces: sortSpaces(spaces) })
    } catch (err) {
      if (generation !== loadGeneration) return
      if (isUnsupportedCommandError(err)) {
        set({ supported: false, spaces: [] })
        return
      }
      console.warn("[spaces] listing the spaces failed:", err)
    }
  },

  applyList: (spaces) => {
    // A list pushed by the server supersedes any read still on its way.
    loadGeneration += 1
    noteListed(spaces)
    set({ supported: true, spaces: sortSpaces(spaces) })
  },

  create: async (input) => {
    const space = await createSpace(input)
    noteListed([space])
    set({ spaces: withSpace(get().spaces, space) })
    return space
  },

  update: async (input) => {
    const space = await updateSpace(input)
    set({ spaces: withSpace(get().spaces, space) })
    return space
  },

  reorder: async (orderedIds) => {
    const before = get().spaces
    // Shown at once; the server's answer (or its broadcast) settles it.
    const byId = new Map(before.map((s) => [s.id, s]))
    const optimistic = orderedIds.flatMap((id, index) => {
      const space = byId.get(id)
      return space ? [{ ...space, sortOrder: index }] : []
    })
    if (optimistic.length === before.length) set({ spaces: optimistic })
    try {
      const spaces = await reorderSpaces(orderedIds)
      if (Array.isArray(spaces)) get().applyList(spaces)
    } catch (err) {
      set({ spaces: before })
      throw err
    }
  },

  remove: async (id) => {
    const result = await deleteSpace(id)
    set({ spaces: get().spaces.filter((s) => s.id !== id) })
    return result
  },
}))

export function resetSpacesStore() {
  loadGeneration += 1
  listedIds.clear()
  useSpacesStore.setState({ supported: null, spaces: [] })
}
registerBackendScopedStoreReset(resetSpacesStore)

/** The server's Default space, once listed. */
export function defaultSpace(spaces: readonly Space[]): Space | null {
  return spaces.find((s) => s.isDefault) ?? null
}

/** The space a tab set is, if it is one (a loose set is none). */
export function spaceOfTabSet(
  spaces: readonly Space[],
  ref: TabSetRef
): Space | null {
  switch (ref.kind) {
    case "default":
      return defaultSpace(spaces)
    case "space":
      return spaces.find((s) => s.id === ref.spaceId) ?? null
    case "loose":
      return null
  }
}

/** The tab set a space is shown as: the Default space through the old
 *  commands, the others by id. */
export function tabSetOfSpace(
  space: Pick<Space, "id" | "isDefault">
): TabSetRef {
  return space.isDefault
    ? { kind: "default" }
    : { kind: "space", spaceId: space.id }
}
