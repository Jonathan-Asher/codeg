/**
 * The server's spaces: named, colored tab sets (see `workspace-window.ts`).
 *
 * Commands take camelCase arguments; each is a Tauri command and a web POST
 * route of the same name. A server that predates spaces answers the first of
 * them as an unknown command (`isUnsupportedCommandError`), and the window
 * then works exactly as before, with no Spaces UI.
 */

import { getTransport } from "@/lib/transport"
import type {
  OpenedTab,
  OpenedTabsSnapshot,
  SaveTabsOutcome,
} from "@/lib/types"

export interface Space {
  id: number
  name: string
  /** A `THEME_COLORS` preset name, or null for none. */
  color: string | null
  /** An emoji, or null for none. */
  icon: string | null
  sortOrder: number
  /** The Default space: the tab set `list/save_opened_tabs` keep. It cannot
   *  be deleted. */
  isDefault: boolean
  tabsVersion: number
}

/** The whole list, after any change to it. */
export interface SpacesChanged {
  spaces: Space[]
}

/** A named space's tab set changed (never the Default space's, which stays on
 *  `tabs://changed`). */
export interface SpaceTabsChanged {
  spaceId: number
  version: number
  origin: string
  tabs: OpenedTab[]
}

export const SPACES_CHANGED_EVENT = "spaces://changed"
export const SPACE_TABS_CHANGED_EVENT = "space-tabs://changed"

export async function listSpaces(): Promise<Space[]> {
  return getTransport().call("list_spaces")
}

export async function createSpace(input: {
  name: string
  color?: string | null
  icon?: string | null
}): Promise<Space> {
  return getTransport().call("create_space", {
    name: input.name,
    color: input.color ?? null,
    icon: input.icon ?? null,
  })
}

/** `""` clears the color or the icon; an omitted field is left as it is. */
export async function updateSpace(input: {
  id: number
  name?: string
  color?: string
  icon?: string
}): Promise<Space> {
  return getTransport().call("update_space", { ...input })
}

export async function reorderSpaces(orderedIds: number[]): Promise<Space[]> {
  return getTransport().call("reorder_spaces", { orderedIds })
}

/** Deletes the space and closes its tabs. The Default space is refused. */
export async function deleteSpace(id: number): Promise<{ closedTabs: number }> {
  return getTransport().call("delete_space", { id })
}

/** Accepts either spelling of the snapshot: `{version, items}` (the shape
 *  `list_opened_tabs` returns) or `{version, tabs}`. */
function readSnapshot(raw: unknown): OpenedTabsSnapshot {
  const value = (raw ?? {}) as {
    version?: unknown
    items?: unknown
    tabs?: unknown
  }
  const items = Array.isArray(value.items)
    ? value.items
    : Array.isArray(value.tabs)
      ? value.tabs
      : []
  return {
    version: typeof value.version === "number" ? value.version : 0,
    items: items as OpenedTab[],
  }
}

export async function listSpaceTabs(
  spaceId: number
): Promise<OpenedTabsSnapshot> {
  return readSnapshot(
    await getTransport().call<unknown>("list_space_tabs", { spaceId })
  )
}

/** Compare-and-set, like `save_opened_tabs`: a rejected save carries the
 *  server's set. */
export async function saveSpaceTabs(
  spaceId: number,
  tabs: OpenedTab[],
  expectedVersion: number,
  origin: string
): Promise<SaveTabsOutcome> {
  return getTransport().call("save_space_tabs", {
    spaceId,
    tabs,
    // The same list under the name `save_opened_tabs` takes it by.
    items: tabs,
    expectedVersion,
    origin,
  })
}

/** Add tabs to a space no window of this device shows; tabs it already has
 *  are left alone. */
export async function appendSpaceTabs(
  spaceId: number,
  tabs: OpenedTab[]
): Promise<unknown> {
  return getTransport().call("append_space_tabs", {
    spaceId,
    tabs,
    items: tabs,
  })
}
