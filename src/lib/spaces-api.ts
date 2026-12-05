/**
 * The server's spaces as the tab store and the Spaces UI use them: the
 * backend's wrappers (`api.ts`) and types (`types.ts`), with a space's tab
 * set read back in the shape the tab store reads every set in
 * (`OpenedTabsSnapshot`). One module for those callers, and for their tests
 * to stand in for.
 *
 * A server that predates spaces answers `list_spaces` as an unknown command
 * (`isUnsupportedCommandError`); the window then works exactly as before,
 * with no Spaces UI.
 */

import {
  appendSpaceTabs as appendSpaceTabsCall,
  createSpace,
  deleteSpace,
  findConversationSpaces,
  listSpaceTabs as listSpaceTabsCall,
  listSpaces,
  reorderSpaces,
  saveSpaceTabs,
  updateSpace,
} from "@/lib/api"
import type { OpenedTab, OpenedTabsSnapshot } from "@/lib/types"

export {
  SPACES_CHANGED_EVENT,
  SPACE_TABS_CHANGED_EVENT,
  type Space,
  type SpaceTabsChanged,
  type SpacesChanged,
} from "@/lib/types"

export {
  createSpace,
  deleteSpace,
  findConversationSpaces,
  listSpaces,
  reorderSpaces,
  saveSpaceTabs,
  updateSpace,
}

/** A space's set as `{version, items}`, whichever name the server gave the
 *  list (`tabs`, as `list_space_tabs` answers, or `items`). */
function readSnapshot(raw: unknown): OpenedTabsSnapshot {
  const value = (raw ?? {}) as {
    version?: unknown
    items?: unknown
    tabs?: unknown
  }
  const items = Array.isArray(value.tabs)
    ? value.tabs
    : Array.isArray(value.items)
      ? value.items
      : []
  return {
    version: typeof value.version === "number" ? value.version : 0,
    items: items as OpenedTab[],
  }
}

export async function listSpaceTabs(
  spaceId: number
): Promise<OpenedTabsSnapshot> {
  return readSnapshot(await listSpaceTabsCall(spaceId))
}

/** Add tabs to a space no window of this device shows; tabs it already has
 *  are skipped, the rest go to its end. */
export async function appendSpaceTabs(
  spaceId: number,
  tabs: OpenedTab[]
): Promise<OpenedTabsSnapshot> {
  return readSnapshot(await appendSpaceTabsCall(spaceId, tabs))
}
