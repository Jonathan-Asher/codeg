/**
 * Tabs released outside their window: the strip's tear-off handler (see
 * `lib/tab-tear-off`, registered by the workspace's window bridge). The strip
 * owns the drag up to the window's edge (reordering, other split groups, the
 * split drop); past it, the strip asks `accepts` once each time the pointer
 * goes out and calls `drop` on release, with the tab (both panes of a split
 * tab) or a tab group's tabs when its chip was dragged. Neither waits on the
 * app while the pointer moves: `accepts` reads only the tab store, and the
 * app is asked once, on the drop.
 *
 * Desktop only: the app says what is under the cursor (`resolve_tab_drop`). A
 * workspace window of the same server takes the tabs where they were dropped;
 * nothing of ours there opens a new window at the drop point. A window of
 * another server, or this one again, leaves the tabs where they were. A tab
 * group dragged out arrives as a group; a tab dragged out of a group arrives
 * on its own (and leaves the group here once the other window has it).
 *
 * WebKit keeps delivering pointer events to the page a drag started in while
 * the pointer is outside it (implicit capture), which is how the release out
 * there is seen at all.
 */

import { toast } from "sonner"
import { getShellTransport, isDesktop } from "@/lib/transport"
import {
  isOutsideViewport,
  type TabTearOffHandler,
  type TabTearOffPreview,
} from "@/lib/tab-tear-off"
import {
  canMoveTabsToWindow,
  moveTabsToNewWindow,
  moveTabsToWindow,
  type MoveOptions,
} from "@/lib/window-moves"
import { windowAtScreenPoint, type WindowPresence } from "@/lib/window-registry"
import { currentServerKey } from "@/lib/workspace-window"
import { useSpacesStore } from "@/stores/spaces-store"

export { isOutsideViewport }

/** What `resolve_tab_drop` reports: mirror of the Rust `TabDropTarget`. */
export type TabDropTarget =
  | {
      kind: "window"
      label: string
      clientX: number
      clientY: number
      scaleFactor: number
    }
  | { kind: "outside"; screenX: number; screenY: number }
  | { kind: "otherServer"; label: string }
  | { kind: "self" }

let otherServerMessage = "That window belongs to another server"

export function setDragOutMessages(next: { otherServer: string }): void {
  otherServerMessage = next.otherServer
}

/** Whether these tabs may be dragged out (a tear-off handler's `accepts`):
 *  desktop only, and sessions only. */
export function canDragTabsOut(tabIds: readonly string[]): boolean {
  return isDesktop() && canMoveTabsToWindow(tabIds)
}

/**
 * Tabs released outside the window (a strip entry, or a tab group's tabs):
 * the window under the cursor takes them, or a new one opens there. Resolves
 * to whether they were handed to a window (they leave this one once it has
 * them) or stay here.
 */
export function dropTabsOutsideWindow(
  tabIds: readonly string[],
  opts?: MoveOptions
): Promise<boolean> {
  if (!isDesktop() || !canMoveTabsToWindow(tabIds)) {
    return Promise.resolve(false)
  }
  return (async () => {
    let target: TabDropTarget
    try {
      target = await getShellTransport().call<TabDropTarget>("resolve_tab_drop")
    } catch (err) {
      console.warn("[tab-drag-out] resolving the drop failed:", err)
      return false
    }
    switch (target.kind) {
      case "window":
        return moveTabsToWindow(
          tabIds,
          target.label,
          {
            x: target.clientX,
            y: target.clientY,
            scale: target.scaleFactor,
          },
          opts
        )
      case "outside":
        return moveTabsToNewWindow(
          tabIds,
          {
            x: target.screenX,
            y: target.screenY,
          },
          opts
        )
      case "otherServer":
        toast(otherServerMessage)
        return false
      case "self":
        return false
    }
    return false
  })()
}

/** What a window is called on a dragged tab's card: the space it shows when
 *  the server has more than one, else its title. */
function windowName(presence: WindowPresence): string {
  const spaces = useSpacesStore.getState()
  if (
    presence.spaceId != null &&
    spaces.supported === true &&
    spaces.spaces.length > 1
  ) {
    const space = spaces.spaces.find((s) => s.id === presence.spaceId)
    if (space?.name) return space.name
  }
  return presence.title || presence.key
}

/**
 * What a release at the screen point `(screenX, screenY)` would do, from what
 * the other windows' presence says (where they are, which server): read every
 * frame of a drag outside the window, so it never asks the app. The drop
 * itself still asks the app (`resolve_tab_drop`), which has the last word.
 */
export function previewTabsOutsideWindow(
  screenX: number,
  screenY: number
): TabTearOffPreview {
  const { window: hit, unknown } = windowAtScreenPoint(screenX, screenY)
  if (hit) {
    return hit.serverKey === currentServerKey()
      ? { kind: "window", name: windowName(hit) }
      : { kind: "other-server", name: windowName(hit) }
  }
  return unknown ? { kind: "out" } : { kind: "new-window" }
}

/**
 * The strip's tear-off handler (`setTabTearOffHandler`): a release clearly
 * past the window's edge (`isOutsideViewport`; one on the edge is a drag that
 * overshot, and goes back) of tabs that can move. A group's chip takes the
 * group along.
 */
export const windowTearOffHandler: TabTearOffHandler = {
  accepts: (request) =>
    isOutsideViewport(request.clientX, request.clientY) &&
    canDragTabsOut(request.tabIds),
  preview: (request) =>
    previewTabsOutsideWindow(request.screenX, request.screenY),
  drop: (request) =>
    dropTabsOutsideWindow(request.tabIds, {
      withGroups: request.kind === "group",
    }),
}
