/**
 * Which chat a pointer drag would land in: the composer under the pointer, or
 * the composer of the chat pane under it, transcript and all.
 *
 * Hit-tested by coordinates, not by drop events: in the desktop app HTML5 drops
 * never reach the page (see `use-sidebar-row-drag`). Composers are the ones
 * marked for the file tree's drops ({@link FILE_TREE_DROP_COMPOSER_ATTR}), so a
 * composer that takes no attachments is no target, and neither is one that is
 * mounted but hidden: nothing hidden is ever under the pointer.
 */

import { COMPOSER_SCOPE_ATTR } from "@/lib/card-focus"
import { FILE_TREE_DROP_COMPOSER_ATTR } from "@/lib/file-tree-dnd"
import { TAB_VIEW_ATTRIBUTE } from "@/lib/tab-history-step"

/** On the composer that would receive the drag; it draws the highlight. */
export const CHAT_DROP_TARGET_ATTR = "data-chat-drop-target"

const COMPOSER_SELECTOR = `[${FILE_TREE_DROP_COMPOSER_ATTR}]`
// A split tab's pane also has its own title bar, outside the chat's scope.
const PANE_SELECTOR = `[${COMPOSER_SCOPE_ATTR}], [${TAB_VIEW_ATTRIBUTE}]`

export interface ChatDropTarget {
  /** What the composer's attach events are addressed to. */
  tabId: string
  composer: HTMLElement
  /** The chat pane it was found through; null when hit directly. */
  pane: Element | null
}

/**
 * The chat under `(x, y)`, or null. `last` is what the previous call returned:
 * while the pointer stays over the same pane its composer is not searched for
 * again, which in a long transcript means walking all of it.
 */
export function chatDropTargetAt(
  x: number,
  y: number,
  last: ChatDropTarget | null = null
): ChatDropTarget | null {
  const hit = document.elementFromPoint(x, y)
  if (!hit) return null
  const direct = hit.closest<HTMLElement>(COMPOSER_SELECTOR)
  if (direct) return toTarget(direct, null)
  const pane = hit.closest(PANE_SELECTOR)
  if (!pane) return null
  if (last?.pane === pane && pane.contains(last.composer)) return last
  const composer = pane.querySelector<HTMLElement>(COMPOSER_SELECTOR)
  return composer ? toTarget(composer, pane) : null
}

function toTarget(
  composer: HTMLElement,
  pane: Element | null
): ChatDropTarget | null {
  const tabId = composer.getAttribute(FILE_TREE_DROP_COMPOSER_ATTR)
  return tabId ? { tabId, composer, pane } : null
}

/** Move the highlight to `next` (null: none). On the element itself, so
 *  hovering a chat renders nothing. */
export function markChatDropTarget(
  previous: ChatDropTarget | null,
  next: ChatDropTarget | null
): void {
  if (previous?.composer === next?.composer) return
  previous?.composer.removeAttribute(CHAT_DROP_TARGET_ATTR)
  next?.composer.setAttribute(CHAT_DROP_TARGET_ATTR, "")
}
