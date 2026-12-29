/**
 * Several sessions selected in the sidebar, as in a file list: ⌘/Ctrl-click
 * takes one in or out, ⇧-click takes the range from the anchor, and a plain
 * click opens the session and lets the selection go.
 *
 * Everything here runs over the sidebar's flat rows, which hold what is listed
 * whether or not it is scrolled into view: a collapsed folder contributes only
 * its header, so its sessions are never taken in by a range. A selection holds
 * listed sessions only, each once and in the order the sidebar lists them, so
 * what is counted, dragged and inserted is what the rows show.
 *
 * Pure: the store (`stores/sidebar-selection-store`) keeps the result and
 * `use-sidebar-selection` turns clicks into these calls.
 */

import type { DbConversationSummary } from "@/lib/types"
import {
  flatIndexOfConversation,
  type ConversationRow,
  type SidebarRow,
} from "./sidebar-conversation-grouping"
import type { SessionNavSelection } from "./sidebar-session-nav"

/**
 * One row of a session. A session can be listed more than once (in its folder
 * and under Recent), and a range runs from the copy that was clicked.
 */
export interface SelectionAnchor {
  id: number
  key: string
}

export interface SidebarSelection {
  /** In the order the sidebar lists them, each session once. */
  readonly sessions: readonly DbConversationSummary[]
  /** The last row clicked or ⌘-clicked: the end every ⇧-click starts from.
   *  Null: the session that is open stands in for it. */
  readonly anchor: SelectionAnchor | null
}

export const EMPTY_SELECTION: SidebarSelection = { sessions: [], anchor: null }

/** Identifies a session's row among all rows of the list. */
export function sessionRowKey(
  row: Pick<ConversationRow, "conversation" | "recent" | "archived">
): string {
  // An archived session waiting on the user is listed twice in Recent: in its
  // rows and under its "Archived" row.
  const prefix = `${row.recent ? "recent-" : ""}${row.archived ? "archived-" : ""}`
  return `${prefix}conv-${row.conversation.agent_type}-${row.conversation.id}`
}

/** The session row `key` names, or null when it is not listed (any more). */
export function sessionRowByKey(
  rows: readonly SidebarRow[],
  key: string
): ConversationRow | null {
  const row = rows[sessionRowIndex(rows, key)]
  return row?.kind === "conversation" ? row : null
}

function sessionRowIndex(rows: readonly SidebarRow[], key: string): number {
  return rows.findIndex(
    (row) => row.kind === "conversation" && sessionRowKey(row) === key
  )
}

function anchorOf(row: ConversationRow): SelectionAnchor {
  return { id: row.conversation.id, key: sessionRowKey(row) }
}

/** The listed sessions among `ids`, each once, in listed order. */
function listedSessions(
  rows: readonly SidebarRow[],
  ids: ReadonlySet<number>
): DbConversationSummary[] {
  const left = new Set(ids)
  const sessions: DbConversationSummary[] = []
  for (const row of rows) {
    if (left.size === 0) break
    if (row.kind !== "conversation") continue
    if (left.delete(row.conversation.id)) sessions.push(row.conversation)
  }
  return sessions
}

/** The anchor's row: the copy that was clicked, or another one of the session
 *  once that copy is gone. -1 when the session is not listed. */
function anchorIndex(
  rows: readonly SidebarRow[],
  anchor: SelectionAnchor
): number {
  const same = sessionRowIndex(rows, anchor.key)
  if (same >= 0) return same
  return rows.findIndex(
    (row) => row.kind === "conversation" && row.conversation.id === anchor.id
  )
}

/** A click that opens the session: nothing stays selected, and the row is
 *  where the next range starts. */
export function selectionAfterOpen(row: ConversationRow): SidebarSelection {
  return { sessions: [], anchor: anchorOf(row) }
}

/** ⌘/Ctrl-click: the session in or out of the selection. */
export function toggleSession(
  selection: SidebarSelection,
  rows: readonly SidebarRow[],
  row: ConversationRow
): SidebarSelection {
  const ids = new Set(selection.sessions.map((session) => session.id))
  if (!ids.delete(row.conversation.id)) ids.add(row.conversation.id)
  return { sessions: listedSessions(rows, ids), anchor: anchorOf(row) }
}

/**
 * ⇧-click: every session listed from the anchor to `row`, in place of the
 * selection, or added to it (`extend`: ⌘ held too). The anchor stays, so the
 * next ⇧-click moves the end of the range. Without one the open session
 * stands in; when that is not listed either, the range is the row alone.
 */
export function selectRangeTo(
  selection: SidebarSelection,
  rows: readonly SidebarRow[],
  row: ConversationRow,
  opts: { open: SessionNavSelection | null; extend?: boolean }
): SidebarSelection {
  const target = sessionRowIndex(rows, sessionRowKey(row))
  if (target < 0) return selection
  let from = selection.anchor ? anchorIndex(rows, selection.anchor) : -1
  if (from < 0 && opts.open) {
    from = flatIndexOfConversation(rows, opts.open.id, opts.open.agentType)
  }
  if (from < 0) from = target

  const ids = new Set(
    opts.extend ? selection.sessions.map((session) => session.id) : []
  )
  for (let i = Math.min(from, target); i <= Math.max(from, target); i++) {
    const inside = rows[i]
    if (inside.kind === "conversation") ids.add(inside.conversation.id)
  }
  const anchorRow = rows[from]
  return {
    sessions: listedSessions(rows, ids),
    anchor:
      anchorRow.kind === "conversation"
        ? anchorOf(anchorRow)
        : selection.anchor,
  }
}

/**
 * The selection after the list changed: sessions no longer listed drop out,
 * and the rest take their current order and summaries. The same object when
 * nothing changed.
 */
export function pruneSelection(
  selection: SidebarSelection,
  rows: readonly SidebarRow[]
): SidebarSelection {
  if (selection.sessions.length === 0) return selection
  const sessions = listedSessions(
    rows,
    new Set(selection.sessions.map((session) => session.id))
  )
  const unchanged =
    sessions.length === selection.sessions.length &&
    sessions.every((session, i) => session === selection.sessions[i])
  return unchanged ? selection : { ...selection, sessions }
}
