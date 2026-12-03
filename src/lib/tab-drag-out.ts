/**
 * A tab released outside its window's viewport — the one hook the tab strip's
 * drag code calls (`handleTabDragEnd` in `tab-bar.tsx`). Everything else about
 * the drag (reordering, cross-group moves, split drops) stays in the strip.
 *
 * Desktop only: the app says what is under the cursor (`resolve_tab_drop`). A
 * workspace window of the same server takes the tab where it was dropped;
 * nothing of ours there opens a new window at the drop point. A window of
 * another server, or this one again, leaves the tab where it was.
 *
 * WebKit keeps delivering pointer events to the page a drag started in while
 * the pointer is outside it (implicit capture), which is how the release out
 * there is seen at all.
 */

import { toast } from "sonner"
import { getShellTransport, isDesktop } from "@/lib/transport"
import {
  canMoveTabsToWindow,
  moveTabsToNewWindow,
  moveTabsToWindow,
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
 *  a release on the edge itself is a reorder that overshot. */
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

/**
 * Called by the strip when a drag of `tabId` ended at client point (x, y).
 * True when the release was outside the window and this took it over (the
 * strip then does nothing else with it).
 */
export function onTabDraggedOutOfWindow(
  tabId: string,
  x: number,
  y: number
): boolean {
  if (!isDesktop() || !isOutsideViewport(x, y)) return false
  dropTabsOutsideWindow([tabId])
  return true
}

/** Whether these tabs may be dragged out (a tear-off handler's `accepts`):
 *  desktop only, and sessions only. */
export function canDragTabsOut(tabIds: readonly string[]): boolean {
  return isDesktop() && canMoveTabsToWindow(tabIds)
}

/**
 * Tabs released outside the window (a strip entry, or a tab group's tabs):
 * the window under the cursor takes them, or a new one opens there. A
 * tear-off handler's `drop` (see the strip's drag) calls this.
 */
export function dropTabsOutsideWindow(tabIds: readonly string[]): void {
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
        moveTabsToWindow(tabIds, target.label, {
          x: target.clientX,
          y: target.clientY,
          scale: target.scaleFactor,
        })
        return
      case "outside":
        moveTabsToNewWindow(tabIds, {
          x: target.screenX,
          y: target.screenY,
        })
        return
      case "otherServer":
        toast(otherServerMessage)
        return
      case "self":
        return
    }
  })()
}
