import { describe, expect, it } from "vitest"

import type { DbConversationSummary } from "@/lib/types"
import {
  archivedFolderScope,
  buildRows,
  groupArchivedByFolderWithReuse,
  selectArchivedChatsWithReuse,
  selectChatConversationsWithReuse,
  selectPinnedWithReuse,
  selectRecentArchivedWithReuse,
  selectRecentConversationsWithReuse,
  type ArchivedSessionsScope,
  type SidebarRow,
} from "./sidebar-conversation-grouping"

function conv(
  id: number,
  folderId: number,
  overrides: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  const at = new Date(1_700_000_000_000 - id * 60_000).toISOString()
  return {
    id,
    folder_id: folderId,
    title: `conv-${id}`,
    title_locked: false,
    agent_type: "claude_code",
    status: "pending",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: at,
    updated_at: at,
    pinned_at: null,
    archived_at: null,
    ...overrides,
  }
}

/** Archived `minutesAgo` minutes before the fixed clock. */
function archived(minutesAgo: number): Partial<DbConversationSummary> {
  return {
    archived_at: new Date(
      1_700_000_000_000 - minutesAgo * 60_000
    ).toISOString(),
  }
}

/** Rows as short strings: "archived:<scope>:<count>[:open]" and
 *  "conv:<id>[:a][:r]" (listed under an Archived row / a Recent copy). */
function shape(rows: readonly SidebarRow[]): string[] {
  return rows.flatMap((row) => {
    if (row.kind === "archived-sessions") {
      return [
        `archived:${row.scope}:${row.count}${row.expanded ? ":open" : ""}`,
      ]
    }
    if (row.kind === "conversation") {
      return [
        `conv:${row.conversation.id}${row.archived ? ":a" : ""}${row.recent ? ":r" : ""}`,
      ]
    }
    if (row.kind === "empty") return [`empty:${row.folderId}`]
    if (row.kind === "chats-empty") return ["chats-empty"]
    if (row.kind === "recent-empty") return ["recent-empty"]
    if (row.kind === "folder") return [`folder:${row.folderId}`]
    if (row.kind === "section") return [`section:${row.section}`]
    return []
  })
}

const NO_ROWS: DbConversationSummary[] = []

function rowsFor(args: {
  live: Map<number, DbConversationSummary[]>
  archivedByFolder?: Map<number, DbConversationSummary[]>
  totals?: Map<number, number>
  chats?: DbConversationSummary[]
  archivedChats?: DbConversationSummary[]
  recent?: DbConversationSummary[]
  archivedRecent?: DbConversationSummary[]
  expanded?: ArchivedSessionsScope[]
  showRecent?: boolean
}): SidebarRow[] {
  return buildRows({
    pinned: NO_ROWS,
    pinnedExpanded: true,
    orderedFolderIds: [...args.live.keys()],
    byFolder: args.live,
    folderExpanded: {},
    folderTotalCounts:
      args.totals ??
      new Map([...args.live].map(([id, list]) => [id, list.length])),
    foldersExpanded: true,
    chatConversations: args.chats ?? NO_ROWS,
    chatsExpanded: true,
    recentConversations: args.recent ?? NO_ROWS,
    showRecent: args.showRecent ?? false,
    archivedByFolder: args.archivedByFolder,
    archivedChats: args.archivedChats,
    archivedRecent: args.archivedRecent,
    archivedSessionsExpanded: new Set(args.expanded ?? []),
  })
}

describe("per-session archive — selecting the lists", () => {
  it("keeps archived sessions out of Pinned, Chat and Recent", () => {
    const pinnedThenArchived = conv(1, 10, {
      pinned_at: new Date().toISOString(),
      ...archived(1),
    })
    const archivedChat = conv(2, 99, { kind: "chat", ...archived(1) })
    const liveChat = conv(3, 99, { kind: "chat" })
    const archivedFolderSession = conv(4, 10, archived(2))
    const live = conv(5, 10)
    const all = [
      pinnedThenArchived,
      archivedChat,
      liveChat,
      archivedFolderSession,
      live,
    ]

    expect(selectPinnedWithReuse(all, [])).toEqual([])
    expect(
      selectChatConversationsWithReuse(all, true, []).map((c) => c.id)
    ).toEqual([3])
    expect(
      selectRecentConversationsWithReuse(all, true, new Set([10]), []).map(
        (c) => c.id
      )
    ).toEqual([3, 5])
  })

  it("keeps an archived session waiting on the user in Recent", () => {
    const waiting = conv(1, 10, archived(1))
    const quiet = conv(2, 10, archived(1))
    const recent = selectRecentConversationsWithReuse(
      [waiting, quiet],
      true,
      new Set([10]),
      [],
      "all",
      undefined,
      new Set([1])
    )
    expect(recent.map((c) => c.id)).toEqual([1])
  })

  it("groups archived folder sessions by display bucket, newest archive first", () => {
    const sessions = [
      conv(1, 10, archived(30)),
      conv(2, 11, archived(5)), // a worktree of 10
      conv(3, 10, archived(10)),
      conv(4, 10), // not archived
      conv(5, 99, { kind: "chat", ...archived(1) }), // chats have their own row
      conv(6, 20, archived(1)),
    ]
    const grouped = groupArchivedByFolderWithReuse(
      sessions,
      new Map(),
      new Map([[11, 10]])
    )
    expect([...grouped.keys()].sort()).toEqual([10, 20])
    expect(grouped.get(10)!.map((c) => c.id)).toEqual([2, 3, 1])
    expect(grouped.get(20)!.map((c) => c.id)).toEqual([6])

    // An unrelated change keeps each bucket's array.
    const again = groupArchivedByFolderWithReuse(
      [...sessions, conv(7, 10)],
      grouped,
      new Map([[11, 10]])
    )
    expect(again.get(10)).toBe(grouped.get(10))
  })

  it("lists archived chats and the archived sessions Recent reaches", () => {
    const sessions = [
      conv(1, 99, { kind: "chat", ...archived(5) }),
      conv(2, 99, { kind: "chat", ...archived(1) }),
      conv(3, 10, archived(3)),
      conv(4, 12, archived(2)), // folder 12 is closed
      conv(5, 10),
    ]
    expect(selectArchivedChatsWithReuse(sessions, []).map((c) => c.id)).toEqual(
      [2, 1]
    )
    expect(
      selectRecentArchivedWithReuse(sessions, new Set([10]), []).map(
        (c) => c.id
      )
    ).toEqual([2, 3, 1])
    expect(
      selectRecentArchivedWithReuse(sessions, new Set([10]), [], "chats").map(
        (c) => c.id
      )
    ).toEqual([2, 1])
  })
})

describe("per-session archive — rows", () => {
  it("ends a folder's list in a collapsed Archived row", () => {
    const rows = rowsFor({
      live: new Map([[10, [conv(1, 10), conv(2, 10)]]]),
      archivedByFolder: new Map([[10, [conv(3, 10, archived(1))]]]),
    })
    expect(shape(rows)).toEqual([
      "section:folders",
      "folder:10",
      "conv:1",
      "conv:2",
      "archived:folder:10:1",
      "section:chats",
      "chats-empty",
    ])
  })

  it("lists the archived sessions under the row once it is open", () => {
    const rows = rowsFor({
      live: new Map([[10, [conv(1, 10)]]]),
      archivedByFolder: new Map([
        [10, [conv(3, 10, archived(1)), conv(4, 10, archived(2))]],
      ]),
      expanded: [archivedFolderScope(10)],
    })
    expect(shape(rows).slice(1, 6)).toEqual([
      "folder:10",
      "conv:1",
      "archived:folder:10:2:open",
      "conv:3:a",
      "conv:4:a",
    ])
  })

  it("shows only the Archived row for a folder whose every session is archived", () => {
    const rows = rowsFor({
      live: new Map([[10, []]]),
      totals: new Map([[10, 0]]),
      archivedByFolder: new Map([[10, [conv(3, 10, archived(1))]]]),
    })
    expect(shape(rows).slice(1, 3)).toEqual([
      "folder:10",
      "archived:folder:10:1",
    ])
  })

  it("keeps the empty hint when other sessions are only hidden as completed", () => {
    const rows = rowsFor({
      live: new Map([[10, []]]),
      totals: new Map([[10, 2]]),
      archivedByFolder: new Map([[10, [conv(3, 10, archived(1))]]]),
    })
    expect(shape(rows).slice(1, 4)).toEqual([
      "folder:10",
      "empty:10",
      "archived:folder:10:1",
    ])
  })

  it("ends the Chat and Recent sections in their own Archived rows", () => {
    const archivedChat = conv(5, 99, { kind: "chat", ...archived(1) })
    const archivedSession = conv(6, 10, archived(2))
    const rows = rowsFor({
      live: new Map([[10, [conv(1, 10)]]]),
      archivedByFolder: new Map([[10, [archivedSession]]]),
      archivedChats: [archivedChat],
      recent: [conv(1, 10)],
      archivedRecent: [archivedChat, archivedSession],
      showRecent: true,
      expanded: ["recent"],
    })
    expect(shape(rows)).toEqual([
      "section:folders",
      "folder:10",
      "conv:1",
      "archived:folder:10:1",
      "section:chats",
      // No "No chats yet" above an archived chat.
      "archived:chats:1",
      "section:recent",
      "conv:1:r",
      "archived:recent:2:open",
      "conv:5:a:r",
      "conv:6:a:r",
    ])
  })

  it("emits nothing new without archived sessions", () => {
    const rows = rowsFor({ live: new Map([[10, [conv(1, 10)]]]) })
    expect(rows.some((r) => r.kind === "archived-sessions")).toBe(false)
  })
})
