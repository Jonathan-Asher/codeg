/**
 * Tabs released outside their window: the strip's tear-off handler (see
 * `lib/tab-tear-off`, registered by the workspace's window bridge). The strip
 * owns the drag up to the window's edge (reordering, other split groups, the
 * split drop); past it, the strip asks `accepts` while the pointer is out and
 * calls `drop` on release, with the tab (both panes of a split tab) or a tab
 * group's tabs when its chip was dragged.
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
import type { TabTearOffHandler } from "@/lib/tab-tear-off"
import {
  canMoveTabsToWindow,
  moveTabsToNewWindow,
  moveTabsToWindow,
  type MoveOptions,
} from "@/lib/window-moves"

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

/** Pixels a release must be past the viewport's edge to count as outside:
 *  a release on the edge itself is a drag that overshot (the strip puts the
 *  tab back). */
const OUTSIDE_MARGIN = 8

export function isOutsideViewport(
  x: number,
  y: number,
  width: number = typeof window !== "undefined" ? window.innerWidth : 0,
  height: number = typeof window !== "undefined" ? window.innerHeight : 0
): boolean {
  return (
    x < -OUTSIDE_MARGIN ||
    y < -OUTSIDE_MARGIN ||
    x > width + OUTSIDE_MARGIN ||
    y > height + OUTSIDE_MARGIN
  )
}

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
 * the window under the cursor takes them, or a new one opens there.
 */
export function dropTabsOutsideWindow(
  tabIds: readonly string[],
  opts?: MoveOptions
): void {
  if (!isDesktop() || !canMoveTabsToWindow(tabIds)) return
  void (async () => {
    let target: TabDropTarget
    try {
      target = await getShellTransport().call<TabDropTarget>("resolve_tab_drop")
    } catch (err) {
      console.warn("[tab-drag-out] resolving the drop failed:", err)
      return
    }
    switch (target.kind) {
      case "window":
        moveTabsToWindow(
          tabIds,
          target.label,
          {
            x: target.clientX,
            y: target.clientY,
            scale: target.scaleFactor,
          },
          opts
        )
        return
      case "outside":
        moveTabsToNewWindow(
          tabIds,
          {
            x: target.screenX,
            y: target.screenY,
          },
          opts
        )
        return
      case "otherServer":
        toast(otherServerMessage)
        return
      case "self":
        return
    }
  })()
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
  drop: (request) =>
    dropTabsOutsideWindow(request.tabIds, {
      withGroups: request.kind === "group",
    }),
}
