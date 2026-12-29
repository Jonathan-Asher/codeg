"use client"

import { create } from "zustand"
import {
  EMPTY_SELECTION,
  type SidebarSelection,
} from "@/components/conversations/sidebar-selection"
import { registerBackendScopedStoreReset } from "./backend-scoped-store-reset"

/**
 * The sessions selected in this window's sidebar (see `sidebar-selection` for
 * what each click does to them).
 *
 * A store rather than state of the list: a click changes a few rows out of
 * hundreds, so each row reads its own mark from here and the list itself never
 * renders for it.
 */
interface SidebarSelectionState extends SidebarSelection {
  ids: ReadonlySet<number>
}

const NO_IDS: ReadonlySet<number> = new Set()

export const useSidebarSelectionStore = create<SidebarSelectionState>()(() => ({
  ...EMPTY_SELECTION,
  ids: NO_IDS,
}))

/** Keep `next`; the same object as now is a no-op. */
export function setSidebarSelection(next: SidebarSelection): void {
  const current = useSidebarSelectionStore.getState()
  if (next.sessions === current.sessions && next.anchor === current.anchor) {
    return
  }
  useSidebarSelectionStore.setState({
    sessions: next.sessions,
    anchor: next.anchor,
    ids:
      next.sessions.length === 0
        ? NO_IDS
        : new Set(next.sessions.map((session) => session.id)),
  })
}

/** Let the selection go, and its anchor with it. */
export function clearSidebarSelection(): void {
  setSidebarSelection(EMPTY_SELECTION)
}

/** Whether the session is selected together with others: what a drag, or a
 *  menu, opened on its row acts on is then the whole selection. */
export function isInSidebarMultiSelection(id: number): boolean {
  const { ids } = useSidebarSelectionStore.getState()
  return ids.size > 1 && ids.has(id)
}

registerBackendScopedStoreReset(clearSidebarSelection)
