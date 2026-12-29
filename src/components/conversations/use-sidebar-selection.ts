"use client"

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react"
import {
  clearSidebarSelection,
  setSidebarSelection,
  useSidebarSelectionStore,
} from "@/stores/sidebar-selection-store"
import { isMacShortcutPlatform } from "@/lib/keyboard-shortcuts"
import type { DbConversationSummary } from "@/lib/types"
import type {
  ConversationRow,
  SidebarRow,
} from "./sidebar-conversation-grouping"
import {
  pruneSelection,
  selectionAfterOpen,
  selectRangeTo,
  sessionRowByKey,
  toggleSession,
} from "./sidebar-selection"
import {
  isSessionNavBlocked,
  type SessionNavSelection,
} from "./sidebar-session-nav"

/** Marks a session's row in the list; its value is the row's key
 *  (`sessionRowKey`), so the two rows of a session listed twice differ. */
export const SESSION_ROW_ATTR = "data-session-row"

/** What a click in the list can land on without being on empty space. */
const NOT_EMPTY_SPACE = [
  `[${SESSION_ROW_ATTR}]`,
  "button, a, input, textarea, select, label",
  '[role="button"], [role="treeitem"], [role="menuitem"]',
  "[data-folder-id]",
  ".os-scrollbar",
].join(", ")

/** The session row an event landed on, or null (React also bubbles events
 *  from a row's menus, hover card and dialogs, which live outside the list). */
export function sessionRowOfEvent(
  event: { target: EventTarget; currentTarget: EventTarget },
  rows: readonly SidebarRow[]
): { element: Element; row: ConversationRow } | null {
  const { target, currentTarget } = event
  if (!(target instanceof Element)) return null
  if (!(currentTarget as Element).contains(target)) return null
  const element = target.closest(`[${SESSION_ROW_ATTR}]`)
  const key = element?.getAttribute(SESSION_ROW_ATTR)
  if (!element || !key) return null
  const row = sessionRowByKey(rows, key)
  return row ? { element, row } : null
}

/** ⌘, or Ctrl where that is not the right button (on a Mac it is). */
function toggles(event: ReactMouseEvent): boolean {
  return event.metaKey || (event.ctrlKey && !isMacShortcutPlatform())
}

/** The modifiers that make a click select. */
function selects(event: ReactMouseEvent): boolean {
  return event.shiftKey || toggles(event)
}

/** Handlers for the element around the list (see {@link useSidebarSelection}). */
export interface SidebarSelectionHandlers {
  onMouseDownCapture: (event: ReactMouseEvent) => void
  onClickCapture: (event: ReactMouseEvent) => void
  onAuxClickCapture: (event: ReactMouseEvent) => void
  onDoubleClickCapture: (event: ReactMouseEvent) => void
}

/**
 * The clicks that select sessions in the sidebar, taken on the element around
 * the list before the row under them sees them: a selecting click never opens
 * the session, nor lands on the row's own quick actions (pin, complete), which
 * sit where a hurried ⇧-click can hit them. Every other click goes on to the
 * row as before.
 *
 * - ⌘/Ctrl-click takes a session in or out, ⇧-click the range from the anchor,
 *   both the range on top of what is selected.
 * - A click that opens a session lets the selection go; so do a click on empty
 *   list space and Escape.
 * - Middle click opens the session in a new tab and leaves the selection as it
 *   is.
 *
 * Enter on a focused row is a click too, by the keyboard: it always opens, and
 * its modifiers still say where (`intentFromModifiers`).
 *
 * The list passes its rows and is never rendered by a click: the selection is
 * in its own store, read by the rows it marks.
 */
export function useSidebarSelection({
  rows,
  openSessionRef,
  sidebarRef,
  onOpenInNewTab,
}: {
  /** The rows on screen. */
  rows: readonly SidebarRow[]
  /** The session the active tab shows, refreshed every render. */
  openSessionRef: RefObject<SessionNavSelection | null>
  /** An element inside the sidebar. */
  sidebarRef: RefObject<HTMLElement | null>
  onOpenInNewTab: (conversation: DbConversationSummary) => void
}): SidebarSelectionHandlers {
  const rowsRef = useRef(rows)
  const onOpenInNewTabRef = useRef(onOpenInNewTab)
  // Before paint: a session that left the list is not counted even for a frame.
  useLayoutEffect(() => {
    rowsRef.current = rows
    setSidebarSelection(
      pruneSelection(useSidebarSelectionStore.getState(), rows)
    )
  }, [rows])
  useEffect(() => {
    onOpenInNewTabRef.current = onOpenInNewTab
  }, [onOpenInNewTab])

  // With the sidebar closed there is nothing left to see selected.
  useEffect(() => clearSidebarSelection, [])

  useEffect(() => {
    const clearable = (event: KeyboardEvent) =>
      !event.defaultPrevented &&
      useSidebarSelectionStore.getState().sessions.length > 0
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return
      if (!clearable(event)) return
      const anchor = sidebarRef.current
      if (isSessionNavBlocked(event.target, document, anchor)) return
      const aside = anchor?.closest("aside") ?? anchor
      if (event.target instanceof Node && aside?.contains(event.target)) {
        event.preventDefault()
        clearSidebarSelection()
        return
      }
      // Pressed somewhere else, it is anybody's first: read-aloud, say, stops
      // on it. Ours only once every listener had its turn and left it alone.
      setTimeout(() => {
        if (clearable(event)) clearSidebarSelection()
      }, 0)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [sidebarRef])

  return useMemo<SidebarSelectionHandlers>(() => {
    const claim = (event: ReactMouseEvent) => {
      event.preventDefault()
      event.stopPropagation()
    }
    const openInNewTab = (event: ReactMouseEvent) => {
      const hit = sessionRowOfEvent(event, rowsRef.current)
      if (!hit) return
      claim(event)
      onOpenInNewTabRef.current(hit.row.conversation)
    }
    return {
      onMouseDownCapture: (event) => {
        const middle = event.button === 1
        if (!middle && !(event.button === 0 && selects(event))) return
        if (!sessionRowOfEvent(event, rowsRef.current)) return
        // ⇧-click would stretch a text selection elsewhere on the page to
        // here, and a middle press starts autoscroll on Windows.
        event.preventDefault()
        // That also keeps the focus from moving, so let go of it: the next
        // Escape is the sidebar's, not that of the message being written.
        if (!middle && document.activeElement instanceof HTMLElement) {
          document.activeElement.blur()
        }
      },
      onClickCapture: (event) => {
        // The middle button is `auxclick`; engines before it said `click`.
        if (event.button === 1) {
          openInNewTab(event)
          return
        }
        if (event.button !== 0) return
        const hit = sessionRowOfEvent(event, rowsRef.current)
        if (!hit) {
          const target = event.target as Element
          if (
            event.currentTarget.contains(target) &&
            !target.closest(NOT_EMPTY_SPACE)
          ) {
            clearSidebarSelection()
          }
          return
        }
        const selection = useSidebarSelectionStore.getState()
        const byKeyboard = event.detail === 0
        if (selects(event) && !byKeyboard) {
          claim(event)
          setSidebarSelection(
            event.shiftKey
              ? selectRangeTo(selection, rowsRef.current, hit.row, {
                  open: openSessionRef.current,
                  extend: toggles(event),
                })
              : toggleSession(selection, rowsRef.current, hit.row)
          )
          return
        }
        // The row's body opens the session; its own buttons don't.
        if ((event.target as Element).closest("[data-conversation-id]")) {
          setSidebarSelection(selectionAfterOpen(hit.row))
        }
      },
      onAuxClickCapture: (event) => {
        if (event.button === 1) openInNewTab(event)
      },
      onDoubleClickCapture: (event) => {
        // Two quick ⌘-clicks are two toggles, not a double click.
        if (selects(event) && sessionRowOfEvent(event, rowsRef.current)) {
          claim(event)
        }
      },
    }
  }, [openSessionRef])
}
