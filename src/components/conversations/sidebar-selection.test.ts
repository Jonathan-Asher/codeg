import { describe, expect, it } from "vitest"
import type { DbConversationSummary } from "@/lib/types"
import type {
  ConversationRow,
  SidebarRow,
} from "./sidebar-conversation-grouping"
import {
  EMPTY_SELECTION,
  pruneSelection,
  selectionAfterOpen,
  selectRangeTo,
  sessionRowByKey,
  sessionRowKey,
  toggleSession,
  type SidebarSelection,
} from "./sidebar-selection"

const summaries = new Map<number, DbConversationSummary>()
function summary(id: number): DbConversationSummary {
  let s = summaries.get(id)
  if (!s) {
    s = {
      id,
      title: `Session ${id}`,
      agent_type: "codex",
      folder_id: 1,
    } as DbConversationSummary
    summaries.set(id, s)
  }
  return s
}
const session = (
  id: number,
  extra: Partial<ConversationRow> = {}
): ConversationRow => ({
  kind: "conversation",
  conversation: summary(id),
  depth: 0,
  ...extra,
})
const folder = (folderId: number) =>
  ({ kind: "folder", folderId }) as unknown as SidebarRow

const ids = (selection: SidebarSelection) => selection.sessions.map((s) => s.id)

// Two open folders, a collapsed one between them (its header only), and
// Recent, which lists 5 and 1 a second time.
const recent5 = session(5, { recent: true })
const recent1 = session(1, { recent: true })
const row = {
  1: session(1),
  2: session(2),
  3: session(3),
  4: session(4),
  5: session(5),
}
const rows: SidebarRow[] = [
  folder(10),
  row[1],
  row[2],
  row[3],
  folder(11),
  folder(12),
  row[4],
  row[5],
  { kind: "section", section: "recent" } as unknown as SidebarRow,
  recent5,
  recent1,
]
const noneOpen = { open: null }

describe("sessionRowKey", () => {
  it("tells the rows of a session listed twice apart", () => {
    const keys = [row[1], recent1, session(1, { recent: true, archived: true })]
      .map(sessionRowKey)
      .concat(sessionRowKey(session(1, { archived: true })))
    expect(new Set(keys).size).toBe(4)
    expect(sessionRowByKey(rows, sessionRowKey(recent1))).toBe(recent1)
    expect(sessionRowByKey(rows, sessionRowKey(row[1]))).toBe(row[1])
    expect(sessionRowByKey(rows, "conv-codex-99")).toBeNull()
  })
})

describe("toggleSession", () => {
  it("takes sessions in and out, in listed order", () => {
    let selection = toggleSession(EMPTY_SELECTION, rows, row[4])
    selection = toggleSession(selection, rows, row[2])
    expect(ids(selection)).toEqual([2, 4])
    selection = toggleSession(selection, rows, row[4])
    expect(ids(selection)).toEqual([2])
  })

  it("counts a session listed twice once, whichever row was clicked", () => {
    const selection = toggleSession(EMPTY_SELECTION, rows, recent1)
    expect(ids(selection)).toEqual([1])
    expect(ids(toggleSession(selection, rows, row[1]))).toEqual([])
  })
})

describe("selectRangeTo", () => {
  it("takes every session from the anchor to the row, either way", () => {
    const down = selectRangeTo(
      selectionAfterOpen(row[2]),
      rows,
      row[4],
      noneOpen
    )
    expect(ids(down)).toEqual([2, 3, 4])
    const up = selectRangeTo(selectionAfterOpen(row[4]), rows, row[2], noneOpen)
    expect(ids(up)).toEqual([2, 3, 4])
  })

  it("moves the end of the range on the next one, from the same anchor", () => {
    let selection = selectRangeTo(
      selectionAfterOpen(row[3]),
      rows,
      row[5],
      noneOpen
    )
    expect(ids(selection)).toEqual([3, 4, 5])
    selection = selectRangeTo(selection, rows, row[1], noneOpen)
    expect(ids(selection)).toEqual([1, 2, 3])
  })

  it("starts at the row last toggled, even one just taken out", () => {
    let selection = toggleSession(EMPTY_SELECTION, rows, row[4])
    selection = toggleSession(selection, rows, row[4])
    expect(ids(selectRangeTo(selection, rows, row[5], noneOpen))).toEqual([
      4, 5,
    ])
  })

  it("replaces the selection, or adds to it", () => {
    let selection = toggleSession(EMPTY_SELECTION, rows, row[1])
    selection = toggleSession(selection, rows, row[4])
    expect(ids(selectRangeTo(selection, rows, row[5], noneOpen))).toEqual([
      4, 5,
    ])
    expect(
      ids(selectRangeTo(selection, rows, row[5], { open: null, extend: true }))
    ).toEqual([1, 4, 5])
  })

  it("without an anchor starts at the open session", () => {
    const open = { id: 2, agentType: "codex" }
    const selection = selectRangeTo(EMPTY_SELECTION, rows, row[4], { open })
    expect(ids(selection)).toEqual([2, 3, 4])
    // Which is the anchor from then on, whatever is opened meanwhile.
    expect(
      ids(
        selectRangeTo(selection, rows, row[3], {
          open: { id: 5, agentType: "codex" },
        })
      )
    ).toEqual([2, 3])
  })

  it("is the row alone with nothing to start from", () => {
    const open = { id: 99, agentType: "codex" }
    const selection = selectRangeTo(EMPTY_SELECTION, rows, row[4], { open })
    expect(ids(selection)).toEqual([4])
    expect(ids(selectRangeTo(selection, rows, row[5], { open }))).toEqual([
      4, 5,
    ])
  })

  it("runs from the copy that was clicked, and counts each session once", () => {
    const selection = selectRangeTo(
      selectionAfterOpen(recent5),
      rows,
      recent1,
      noneOpen
    )
    expect(ids(selection)).toEqual([1, 5])
    // The copy is gone: another row of the same session stands in.
    const withoutRecent = rows.slice(0, 8)
    expect(
      ids(
        selectRangeTo(
          selectionAfterOpen(recent5),
          withoutRecent,
          row[4],
          noneOpen
        )
      )
    ).toEqual([4, 5])
  })
})

describe("pruneSelection", () => {
  const selection = selectRangeTo(
    selectionAfterOpen(row[1]),
    rows,
    row[4],
    noneOpen
  )

  it("is the same object while the rows say the same", () => {
    expect(pruneSelection(selection, [...rows])).toBe(selection)
    expect(pruneSelection(EMPTY_SELECTION, [])).toBe(EMPTY_SELECTION)
  })

  it("drops sessions no longer listed", () => {
    const left = rows.filter((r) => r !== row[2] && r !== row[3])
    expect(ids(pruneSelection(selection, left))).toEqual([1, 4])
    // Still listed under Recent: still there to see, so still selected.
    const collapsed = rows.filter((r) => r !== row[1])
    expect(ids(pruneSelection(selection, collapsed))).toEqual([2, 3, 4, 1])
    expect(ids(pruneSelection(selection, []))).toEqual([])
  })

  it("follows a new order and new summaries", () => {
    const renamed = session(3)
    renamed.conversation = { ...summary(3), title: "Renamed" }
    const next = pruneSelection(selection, [row[4], renamed, row[2], row[1]])
    expect(ids(next)).toEqual([4, 3, 2, 1])
    expect(next.sessions[1].title).toBe("Renamed")
  })
})
