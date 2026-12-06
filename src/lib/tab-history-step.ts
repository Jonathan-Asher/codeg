/**
 * Back and forward "here": in the tab under a point, or in the pane the user
 * is in — a conversation tab's sessions (`lib/tab-history`), a built-in
 * browser tab's pages. The workspace's chrome controller, which knows the
 * panes, installs the handler; the mouse's side buttons and the app menu's
 * Back / Forward ask through it.
 */

import type { TabHistoryDirection } from "@/lib/tab-history"

/** A point of the page, CSS px from its top left. */
export interface TabHistoryPoint {
  x: number
  y: number
}

export type TabHistoryStepHandler = (
  direction: TabHistoryDirection,
  at?: TabHistoryPoint
) => boolean

let handler: TabHistoryStepHandler | null = null

export function setTabHistoryStepHandler(
  next: TabHistoryStepHandler | null
): void {
  handler = next
}

/** Back (-1) or forward (1) where the user is; false when nothing moved. */
export function stepTabHistory(
  direction: TabHistoryDirection,
  at?: TabHistoryPoint
): boolean {
  return handler?.(direction, at) ?? false
}

/** The app menu's Back / Forward, sent to the workspace window it was used
 *  in. Mirrored by `TAB_HISTORY_EVENT` in `app_menu.rs`. */
export const TAB_HISTORY_MENU_EVENT = "app://tab-history"

export interface TabHistoryMenuPayload {
  /** The workspace window: every webview hears the event. */
  window: string
  direction: "back" | "forward"
  /** The built-in browser surface that had keyboard focus, by backend tab
   *  id: its page goes back or forward. */
  surfaceTabId: string | null
}

/** Marks a conversation tab's view with its tab id (`data-tab-view-id`). */
export const TAB_VIEW_ATTRIBUTE = "data-tab-view-id"

/** The conversation tab whose view holds `element`, if one does. */
export function tabViewIdAt(element: Element | null): string | null {
  return (
    element
      ?.closest(`[${TAB_VIEW_ATTRIBUTE}]`)
      ?.getAttribute(TAB_VIEW_ATTRIBUTE) ?? null
  )
}
