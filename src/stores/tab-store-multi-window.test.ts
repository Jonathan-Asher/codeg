import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import * as api from "@/lib/api"
import * as spacesApi from "@/lib/spaces-api"
import {
  popClosedTab,
  resetClosedTabStackForTests,
} from "@/lib/closed-tab-stack"
import {
  __resetWorkspaceWindowForTests,
  currentScope,
  currentTabSet,
  type TabSetRef,
} from "@/lib/workspace-window"
import {
  LEGACY_TAB_GROUPS_KEY,
  LEGACY_TAB_GROUPS_MIGRATED_AT_KEY,
  forgetWindowRecords,
  manualGroupsKey,
  pruneClosedWindowRecords,
  tabGroupsKey,
  windowTabsKey,
} from "@/lib/tab-set-backend"
import type { TabTransfer } from "@/lib/window-handoff"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "./app-workspace-store"
import { useFolderTabsStore } from "./folder-tabs-store"
import {
  currentTabSetEpoch,
  flushTabSet,
  reloadTabSet,
  resetTabStore,
  setCrossWindowOpenHandler,
  useTabStore,
  type TabItemInternal,
} from "./tab-store"
import type { FolderDetail, OpenedTab } from "@/lib/types"

const remote = vi.hoisted(() => ({ id: null as number | null }))
const bus = vi.hoisted(() => ({ posts: [] as unknown[] }))

vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(),
  saveOpenedTabs: vi.fn(async () => ({ accepted: true, version: 2, tabs: [] })),
  getFolderConversation: vi.fn(),
}))

vi.mock("@/lib/spaces-api", () => ({
  listSpaceTabs: vi.fn(async () => ({ version: 0, items: [] })),
  saveSpaceTabs: vi.fn(async () => ({ accepted: true, version: 1, tabs: [] })),
}))

vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(),
  onTransportReconnect: vi.fn(),
}))

vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  getActiveRemoteConnectionId: () => remote.id,
}))

vi.mock("@/lib/window-bus", () => ({
  windowBusKey: () => "web-self",
  postWindowMessage: vi.fn(async (message: unknown) => {
    bus.posts.push(message)
  }),
}))

const folder = (id: number) =>
  ({ id, name: `repo${id}`, path: `/repo${id}` }) as unknown as FolderDetail

const id = (conversationId: number, folderId = 1) =>
  `conv-${folderId}-claude_code-${conversationId}`

function conversationTab(
  conversationId: number,
  over: Partial<TabItemInternal> = {}
): TabItemInternal {
  return {
    id: id(conversationId, over.folderId ?? 1),
    kind: "conversation",
    folderId: 1,
    conversationId,
    agentType: "claude_code",
    title: `Session ${conversationId}`,
    isPinned: true,
    ...over,
  }
}

function opened(conversationId: number, over: Partial<OpenedTab> = {}) {
  return {
    id: conversationId,
    folder_id: 1,
    conversation_id: conversationId,
    agent_type: "claude_code",
    position: 0,
    is_active: false,
    is_pinned: true,
    ...over,
  } as OpenedTab
}

const movedTab = (conversationId: number) => ({
  folderId: 1,
  conversationId,
  agentType: "claude_code" as const,
  title: `S${conversationId}`,
  isPinned: true,
  isAnchored: false,
})

/** The user's tab groups as names → member tab ids, for comparing. */
function manualGroupsByName(): Record<string, string[]> {
  const { manualGroups } = store()
  const out: Record<string, string[]> = {}
  for (const group of Object.values(manualGroups.groups)) {
    out[group.name] = Object.entries(manualGroups.members)
      .filter(([, g]) => g === group.id)
      .map(([tabId]) => tabId)
      .sort()
  }
  return out
}

function transfer(over: Partial<TabTransfer> = {}): TabTransfer {
  return {
    transferId: "t-1",
    source: "main",
    serverKey: "local",
    tabs: [
      {
        folderId: 1,
        conversationId: 7,
        agentType: "claude_code",
        title: "Seven",
        isPinned: true,
        isAnchored: false,
      },
    ],
    splits: [],
    activeIndex: 0,
    ...over,
  }
}

const store = () => useTabStore.getState()
const ids = () => store().rawTabs.map((t) => t.id)

function seed(tabs: TabItemInternal[], activeTabId = tabs[0].id) {
  useTabStore.setState({ rawTabs: tabs, activeTabId, tabsHydrated: true })
}

async function hydrate() {
  store().hydrate()
  await vi.waitFor(() => expect(store().tabsHydrated).toBe(true))
}

/** Become an extra window (`?win=…`) or the primary one, as the store sees it
 *  from module load. */
function asWindow(windowId: number | null) {
  __resetWorkspaceWindowForTests(windowId)
  resetTabStore()
}

beforeEach(() => {
  remote.id = null
  bus.posts = []
  localStorage.clear()
  vi.mocked(api.listOpenedTabs).mockReset()
  vi.mocked(api.saveOpenedTabs).mockClear()
  vi.mocked(spacesApi.listSpaceTabs).mockReset()
  vi.mocked(spacesApi.listSpaceTabs).mockResolvedValue({
    version: 0,
    items: [],
  })
  vi.mocked(spacesApi.saveSpaceTabs).mockReset()
  vi.mocked(spacesApi.saveSpaceTabs).mockResolvedValue({
    accepted: true,
    version: 1,
    tabs: [],
  })
  asWindow(null)
  resetAppWorkspaceStore()
  resetClosedTabStackForTests()
  useFolderTabsStore.setState({ enabled: false, scope: "global" })
  useAppWorkspaceStore.setState({
    folders: [folder(1), folder(2)],
    allFolders: [folder(1), folder(2)],
    conversationsLoading: false,
  })
})

afterEach(() => {
  setCrossWindowOpenHandler(null)
  __resetWorkspaceWindowForTests()
  vi.useRealTimers()
})

describe("an extra window keeps its own tab set on this device", () => {
  it("restores from its record, never from the server's set", async () => {
    asWindow(41)
    localStorage.setItem(
      windowTabsKey("local:w41"),
      JSON.stringify({
        version: 3,
        items: [
          opened(5, { position: 0 }),
          opened(6, { position: 1, is_active: true }),
        ],
      })
    )
    await hydrate()
    expect(api.listOpenedTabs).not.toHaveBeenCalled()
    expect(ids()).toEqual([id(5), id(6)])
    expect(store().activeTabId).toBe(id(6))
  })

  it("saves to its record without touching the server", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    asWindow(41)
    await hydrate()
    seed([conversationTab(8), conversationTab(9)], id(9))
    store().runSaveEffect()
    await vi.advanceTimersByTimeAsync(600)
    expect(api.saveOpenedTabs).not.toHaveBeenCalled()
    const stored = JSON.parse(localStorage.getItem(windowTabsKey("local:w41"))!)
    expect(stored.items.map((t: OpenedTab) => t.conversation_id)).toEqual([
      8, 9,
    ])
    expect(
      stored.items.find((t: OpenedTab) => t.is_active)?.conversation_id
    ).toBe(9)
  })

  it("ignores the server's tab set changing", async () => {
    asWindow(41)
    await hydrate()
    seed([conversationTab(8)])
    store().handleTabsChanged({
      version: 99,
      origin: "other-client",
      tabs: [opened(1), opened(2)],
    })
    await store().refetchTabs()
    expect(ids()).toEqual([id(8)])
    expect(api.listOpenedTabs).not.toHaveBeenCalled()
  })

  it("the primary window still syncs with the server", async () => {
    vi.mocked(api.listOpenedTabs).mockResolvedValue({
      version: 1,
      items: [opened(3)],
    })
    await hydrate()
    expect(api.listOpenedTabs).toHaveBeenCalledTimes(1)
    expect(ids()).toEqual([id(3)])
  })

  it("closes the tabs of a deleted session, and its sub-agent tabs", () => {
    seed([
      conversationTab(8),
      conversationTab(9),
      {
        id: "sub-9-x",
        kind: "subagent",
        folderId: 1,
        conversationId: null,
        agentType: "claude_code",
        title: "Explore",
        isPinned: true,
        subagent: { parentConversationId: 9, toolCallId: "x" },
      },
    ])
    store().closeTabsOfDeletedConversation(9)
    expect(ids()).toEqual([id(8)])
    // Gone for good: not offered back by "reopen closed tab".
    expect(popClosedTab()).toBeNull()
  })
})

describe("a window opened to hold moved tabs", () => {
  it("starts from the handed-over tabs, not from a stale record, and acks", async () => {
    asWindow(77)
    localStorage.setItem(
      windowTabsKey("local:w77"),
      JSON.stringify({ version: 1, items: [opened(1)] })
    )
    localStorage.setItem(
      "workspace:window-handoff:77",
      JSON.stringify(transfer({ source: "web-source" }))
    )
    await hydrate()
    expect(ids()).toEqual([id(7)])
    expect(store().activeTabId).toBe(id(7))
    // Taken once.
    expect(localStorage.getItem("workspace:window-handoff:77")).toBeNull()
    expect(bus.posts).toContainEqual(
      expect.objectContaining({
        type: "transfer-ack",
        to: "web-source",
        transferId: "t-1",
        accepted: true,
      })
    )
  })

  it("makes a handed-over split tab again", async () => {
    asWindow(78)
    localStorage.setItem(
      "workspace:window-handoff:78",
      JSON.stringify(
        transfer({
          tabs: [
            {
              folderId: 1,
              conversationId: 7,
              agentType: "claude_code",
              title: "Seven",
              isPinned: true,
              isAnchored: false,
            },
            {
              folderId: 2,
              conversationId: 8,
              agentType: "claude_code",
              title: "Eight",
              isPinned: true,
              isAnchored: false,
            },
          ],
          splits: [{ first: 0, second: 1, ratio: 0.3, orientation: "column" }],
          activeIndex: 1,
        })
      )
    )
    await hydrate()
    expect(ids()).toEqual([id(7), id(8, 2)])
    expect(store().splitTabs).toEqual({
      [id(7)]: { partner: id(8, 2), ratio: 0.3, orientation: "column" },
    })
    expect(store().activeTabId).toBe(id(8, 2))
  })

  it("makes a tab group dragged out whole a group again", async () => {
    asWindow(79)
    localStorage.setItem(
      "workspace:window-handoff:79",
      JSON.stringify(
        transfer({
          tabs: [movedTab(7), movedTab(8), movedTab(9)],
          groups: [
            { name: "Work", color: "purple", collapsed: true, tabs: [0, 1] },
          ],
          activeIndex: 2,
        })
      )
    )
    await hydrate()
    expect(ids()).toEqual([id(7), id(8), id(9)])
    expect(manualGroupsByName()).toEqual({ Work: [id(7), id(8)] })
    const [group] = Object.values(store().manualGroups.groups)
    expect(group).toMatchObject({ color: "purple", collapsed: true })
    // Kept as this window's own record.
    await vi.waitFor(() =>
      expect(localStorage.getItem(manualGroupsKey("local:w79"))).toContain(
        "Work"
      )
    )
    expect(localStorage.getItem(manualGroupsKey("local"))).toBeNull()
  })
})

describe("moving tabs between windows", () => {
  it("exports a tab, or a split tab with both panes", () => {
    seed([conversationTab(1), conversationTab(2), conversationTab(3)], id(2))
    useTabStore.setState({
      splitTabs: {
        [id(2)]: { partner: id(3), ratio: 0.4, orientation: "row" },
      },
    })
    const single = store().exportTabTransfer(id(1))
    expect(single?.tabs.map((t) => t.conversationId)).toEqual([1])
    expect(single?.splits).toEqual([])
    expect(single?.serverKey).toBe("local")
    expect(single?.source).toBe("web-self")

    const pair = store().exportTabTransfer(id(3))
    expect(pair?.tabs.map((t) => t.conversationId)).toEqual([2, 3])
    expect(pair?.splits).toEqual([
      { first: 0, second: 1, ratio: 0.4, orientation: "row" },
    ])
    expect(pair?.activeIndex).toBe(0)
  })

  it("exports several strip entries at once, in strip order, splits kept", () => {
    seed([
      conversationTab(1),
      conversationTab(2),
      conversationTab(3),
      conversationTab(4),
    ])
    useTabStore.setState({
      splitTabs: {
        [id(2)]: { partner: id(3), ratio: 0.6, orientation: "column" },
      },
    })
    const group = store().exportTabsTransfer([id(3), id(1)])
    expect(group?.tabs.map((t) => t.conversationId)).toEqual([1, 2, 3])
    expect(group?.splits).toEqual([
      { first: 1, second: 2, ratio: 0.6, orientation: "column" },
    ])
    // One draft among them and nothing moves.
    seed([
      conversationTab(1),
      {
        id: "new-1",
        kind: "conversation",
        folderId: 1,
        conversationId: null,
        agentType: "claude_code",
        title: "New",
        isPinned: true,
      },
    ])
    expect(store().exportTabsTransfer([id(1), "new-1"])).toBeNull()
  })

  it("does not export drafts or sub-agent tabs", () => {
    seed([
      {
        id: "new-1",
        kind: "conversation",
        folderId: 1,
        conversationId: null,
        agentType: "claude_code",
        title: "New",
        isPinned: true,
      },
    ])
    expect(store().exportTabTransfer("new-1")).toBeNull()
  })

  it("adopts tabs after the active one, focused and kept", () => {
    seed([conversationTab(1), conversationTab(2)], id(1))
    expect(store().adoptTabTransfer(transfer())).toBe(true)
    expect(ids()).toEqual([id(1), id(7), id(2)])
    expect(store().activeTabId).toBe(id(7))
    expect(store().rawTabs[1].isPinned).toBe(true)
  })

  it("adopts at a dropped slot", () => {
    seed([conversationTab(1), conversationTab(2)], id(2))
    store().adoptTabTransfer(transfer(), { index: 0 })
    expect(ids()).toEqual([id(7), id(1), id(2)])
  })

  it("focuses a session it already shows instead of adding a second tab", () => {
    seed([conversationTab(1), conversationTab(7, { isPinned: false })], id(1))
    expect(store().adoptTabTransfer(transfer())).toBe(true)
    expect(ids()).toEqual([id(1), id(7)])
    expect(store().activeTabId).toBe(id(7))
    expect(store().rawTabs[1].isPinned).toBe(true)
  })

  it("adopts a split tab as a split tab", () => {
    seed([conversationTab(1)])
    store().adoptTabTransfer(
      transfer({
        tabs: [
          {
            folderId: 1,
            conversationId: 7,
            agentType: "claude_code",
            title: "Seven",
            isPinned: true,
            isAnchored: false,
          },
          {
            folderId: 1,
            conversationId: 8,
            agentType: "claude_code",
            title: "Eight",
            isPinned: true,
            isAnchored: false,
          },
        ],
        splits: [{ first: 0, second: 1, ratio: 0.7, orientation: "row" }],
      })
    )
    expect(ids()).toEqual([id(1), id(7), id(8)])
    expect(store().splitTabs[id(7)]).toEqual({
      partner: id(8),
      ratio: 0.7,
      orientation: "row",
    })
    expect(store().activeTabId).toBe(id(7))
  })

  it("exports a tab group's tabs with the group only when asked", () => {
    seed([conversationTab(1), conversationTab(2), conversationTab(3)])
    const groupId = store().createManualTabGroup(id(2), {
      name: "Work",
      color: "green",
    })!
    store().addTabToManualGroup(id(3), groupId)
    expect(store().exportTabsTransfer([id(2), id(3)])?.groups).toBeUndefined()
    expect(
      store().exportTabsTransfer([id(2), id(3)], { withGroups: true })?.groups
    ).toEqual([
      { name: "Work", color: "green", collapsed: false, tabs: [0, 1] },
    ])
    // Tabs of no group carry none.
    expect(
      store().exportTabsTransfer([id(1)], { withGroups: true })?.groups
    ).toBeUndefined()
  })

  it("adopts a tab group as a group, with the tabs new here", () => {
    seed([conversationTab(1), conversationTab(8)], id(1))
    const own = store().createManualTabGroup(id(1), { name: "Mine" })!
    store().adoptTabTransfer(
      transfer({
        tabs: [movedTab(7), movedTab(8), movedTab(9)],
        groups: [
          { name: "Work", color: "blue", collapsed: false, tabs: [0, 1, 2] },
        ],
      })
    )
    expect(ids()).toEqual([id(1), id(7), id(9), id(8)])
    // Session 8 was already here and stays loose; this window's own group
    // is untouched.
    expect(manualGroupsByName()).toEqual({
      Mine: [id(1)],
      Work: [id(7), id(9)],
    })
    expect(store().manualGroups.groups[own]).toBeDefined()
  })

  it("ignores malformed groups in a transfer", () => {
    seed([conversationTab(1)])
    store().adoptTabTransfer(
      transfer({
        tabs: [movedTab(7)],
        groups: [
          { name: "Bad", color: "grey", collapsed: false, tabs: [4] },
          "junk" as never,
        ],
      })
    )
    expect(ids()).toEqual([id(1), id(7)])
    expect(store().manualGroups.groups).toEqual({})
  })

  it("lets go of moved tabs without offering them back for reopen", () => {
    seed([conversationTab(1), conversationTab(7)], id(7))
    store().releaseTransferredTabs(transfer())
    expect(ids()).toEqual([id(1)])
    expect(store().activeTabId).toBe(id(1))
    expect(popClosedTab()).toBeNull()
  })
})

describe("a session another window shows", () => {
  it("is focused there instead of opening here", () => {
    const asked: number[] = []
    setCrossWindowOpenHandler(({ conversationId }) => {
      asked.push(conversationId)
      return conversationId === 9
    })
    seed([conversationTab(1)])
    store().openTab(1, 9, "claude_code", true)
    expect(ids()).toEqual([id(1)])
    expect(asked).toEqual([9])
    // Not shown elsewhere: opens here as before.
    store().openTab(1, 10, "claude_code", true)
    expect(ids()).toEqual([id(1), id(10)])
  })

  it("opens here when this window already shows it, or when asked to", () => {
    const handler = vi.fn(() => true)
    setCrossWindowOpenHandler(handler)
    seed([conversationTab(1), conversationTab(2)], id(2))
    store().openTab(1, 1, "claude_code", true)
    expect(store().activeTabId).toBe(id(1))
    store().openTab(1, 9, "claude_code", true, undefined, { here: true })
    expect(ids()).toContain(id(9))
    expect(handler).not.toHaveBeenCalled()
  })
})

describe("per-window group records", () => {
  it("keeps the local, remote and extra windows' layouts apart", async () => {
    vi.mocked(api.listOpenedTabs).mockResolvedValue({
      version: 1,
      items: [opened(3)],
    })
    await hydrate()
    await vi.waitFor(() =>
      expect(localStorage.getItem(tabGroupsKey("local"))).not.toBeNull()
    )
    expect(localStorage.getItem(LEGACY_TAB_GROUPS_KEY)).toBeNull()

    asWindow(41)
    await hydrate()
    seed([conversationTab(8), conversationTab(9)], id(8))
    store().switchTab(id(9))
    await vi.waitFor(() =>
      expect(localStorage.getItem(tabGroupsKey("local:w41"))).toContain(id(9))
    )
    expect(localStorage.getItem(tabGroupsKey("local"))).not.toContain(id(9))
  })

  it("keeps each window's tab groups apart; the primary keeps its old record", async () => {
    // The primary window's record is the one groups were stored in per
    // server: it reads it as it is.
    localStorage.setItem(
      manualGroupsKey("local"),
      JSON.stringify({
        v: 1,
        groups: [
          {
            id: "tg-old",
            name: "Old",
            color: "red",
            collapsed: false,
            tabs: [id(3)],
          },
        ],
      })
    )
    vi.mocked(api.listOpenedTabs).mockResolvedValue({
      version: 1,
      items: [opened(3, { is_active: true }), opened(4, { position: 1 })],
    })
    await hydrate()
    expect(manualGroupsByName()).toEqual({ Old: [id(3)] })

    // An extra window starts with none, and its groups are its own.
    asWindow(41)
    localStorage.setItem(
      windowTabsKey("local:w41"),
      JSON.stringify({ version: 1, items: [opened(3), opened(4)] })
    )
    await hydrate()
    expect(store().manualGroups.groups).toEqual({})
    store().createManualTabGroup(id(4), { name: "Extra" })
    await vi.waitFor(() =>
      expect(localStorage.getItem(manualGroupsKey("local:w41"))).toContain(
        "Extra"
      )
    )
    const primary = localStorage.getItem(manualGroupsKey("local"))
    expect(primary).toContain("Old")
    expect(primary).not.toContain("Extra")

    // Closing the extra window drops its groups with its other records.
    forgetWindowRecords("local:w41")
    expect(localStorage.getItem(manualGroupsKey("local:w41"))).toBeNull()
    expect(localStorage.getItem(manualGroupsKey("local"))).toBe(primary)

    // And a record of a window that no longer exists is pruned.
    localStorage.setItem(manualGroupsKey("local:w55"), "{}")
    asWindow(null)
    pruneClosedWindowRecords([])
    expect(localStorage.getItem(manualGroupsKey("local:w55"))).toBeNull()
    expect(localStorage.getItem(manualGroupsKey("local"))).toBe(primary)
  })

  it("a primary window starts from the old shared record once", async () => {
    localStorage.setItem(
      LEGACY_TAB_GROUPS_KEY,
      JSON.stringify({
        layout: { type: "group", id: "g-legacy" },
        assignments: {},
        selection: {},
        tileByGroup: { "g-legacy": true },
        drafts: [],
      })
    )
    resetTabStore()
    expect(store().tileByGroup).toEqual({ "g-legacy": true })
    expect(localStorage.getItem(LEGACY_TAB_GROUPS_MIGRATED_AT_KEY)).not.toBe(
      null
    )

    // An extra window never reads it.
    asWindow(41)
    expect(store().tileByGroup).toEqual({})

    // Past the migration window it is gone for any window still without one.
    __resetWorkspaceWindowForTests(null)
    remote.id = 9
    localStorage.setItem(LEGACY_TAB_GROUPS_MIGRATED_AT_KEY, "1")
    resetTabStore()
    expect(store().tileByGroup).toEqual({})
    expect(localStorage.getItem(LEGACY_TAB_GROUPS_KEY)).toBeNull()
  })
})

/** Start the window on `ref`, as the store sees it from module load. */
function onTabSet(ref: TabSetRef, windowId: number | null = null) {
  __resetWorkspaceWindowForTests(windowId, ref)
  resetTabStore()
}

const space = (spaceId: number): TabSetRef => ({ kind: "space", spaceId })

/** Let promise callbacks queued so far run. */
async function settle() {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe("switching a window's tab set in place", () => {
  it("reloading the set on screen is a no-op", async () => {
    vi.mocked(api.listOpenedTabs).mockResolvedValue({
      version: 4,
      items: [opened(3)],
    })
    await hydrate()
    const before = store()
    const epoch = currentTabSetEpoch()
    expect(reloadTabSet({ kind: "default" })).toBe(false)
    expect(currentTabSetEpoch()).toBe(epoch)
    expect(store().rawTabs).toBe(before.rawTabs)
    expect(store().tabsHydrated).toBe(true)
    expect(api.listOpenedTabs).toHaveBeenCalledTimes(1)

    onTabSet(space(3))
    await hydrate()
    expect(reloadTabSet(space(3))).toBe(false)
    expect(store().tabsHydrated).toBe(true)
  })

  it("reads the arriving space from the server and its records from this device", async () => {
    localStorage.setItem(
      manualGroupsKey("local:s4"),
      JSON.stringify({
        v: 1,
        groups: [
          {
            id: "tg-4",
            name: "Four",
            color: "blue",
            collapsed: false,
            tabs: [id(9)],
          },
        ],
      })
    )
    vi.mocked(api.listOpenedTabs).mockResolvedValue({
      version: 2,
      items: [opened(3, { is_active: true })],
    })
    await hydrate()
    store().createManualTabGroup(id(3), { name: "Default's" })
    await vi.waitFor(() =>
      expect(localStorage.getItem(manualGroupsKey("local"))).toContain(
        "Default's"
      )
    )

    vi.mocked(spacesApi.listSpaceTabs).mockResolvedValue({
      version: 7,
      items: [opened(9, { is_active: true })],
    })
    expect(reloadTabSet(space(4))).toBe(true)
    expect(currentScope()).toBe("local:s4")
    expect(store().tabsHydrated).toBe(false)
    expect(store().rawTabs).toEqual([])
    await hydrate()
    expect(spacesApi.listSpaceTabs).toHaveBeenCalledWith(4)
    expect(ids()).toEqual([id(9)])
    expect(store().activeTabId).toBe(id(9))
    expect(manualGroupsByName()).toEqual({ Four: [id(9)] })
    // The Default space's records are where it left them.
    expect(localStorage.getItem(manualGroupsKey("local"))).toContain(
      "Default's"
    )

    // And back: the Default space comes back as it was.
    expect(reloadTabSet({ kind: "default" })).toBe(true)
    await hydrate()
    expect(ids()).toEqual([id(3)])
    expect(manualGroupsByName()).toEqual({ "Default's": [id(3)] })
  })

  it("an in-flight save of one space cannot land in another", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTabSet(space(3))
    vi.mocked(spacesApi.listSpaceTabs).mockResolvedValue({
      version: 1,
      items: [opened(5)],
    })
    await hydrate()
    let answer: (value: unknown) => void = () => {}
    vi.mocked(spacesApi.saveSpaceTabs).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve as (value: unknown) => void
        })
    )
    seed([conversationTab(5), conversationTab(6)], id(6))
    store().runSaveEffect()
    await vi.advanceTimersByTimeAsync(600)
    expect(spacesApi.saveSpaceTabs).toHaveBeenCalledTimes(1)
    expect(vi.mocked(spacesApi.saveSpaceTabs).mock.calls[0][0]).toBe(3)

    vi.mocked(spacesApi.listSpaceTabs).mockResolvedValue({
      version: 7,
      items: [opened(9)],
    })
    reloadTabSet(space(4))
    await hydrate()
    expect(ids()).toEqual([id(9)])

    // Space 3's save answers now, rejected with space 3's set: nothing of it
    // reaches space 4.
    answer({
      accepted: false,
      version: 2,
      tabs: [opened(5), opened(6, { position: 1 })],
    })
    await settle()
    expect(ids()).toEqual([id(9)])

    // Space 4 saves against its own version, not space 3's.
    seed([conversationTab(9), conversationTab(10)], id(10))
    store().runSaveEffect()
    await vi.advanceTimersByTimeAsync(600)
    const calls = vi.mocked(spacesApi.saveSpaceTabs).mock.calls
    const last = calls[calls.length - 1]
    expect(last[0]).toBe(4)
    expect(last[2]).toBe(7)
  })

  it("a save armed before the switch never runs", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTabSet(space(3))
    await hydrate()
    seed([conversationTab(5)])
    store().runSaveEffect()
    reloadTabSet(space(4))
    await vi.advanceTimersByTimeAsync(600)
    expect(spacesApi.saveSpaceTabs).not.toHaveBeenCalled()
  })

  it("a refetch or a hydration answered after the switch is dropped", async () => {
    onTabSet(space(3))
    await hydrate()
    let answer: (value: unknown) => void = () => {}
    vi.mocked(spacesApi.listSpaceTabs).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve as (value: unknown) => void
        })
    )
    const refetch = store().refetchTabs()
    vi.mocked(spacesApi.listSpaceTabs).mockResolvedValue({
      version: 2,
      items: [opened(9)],
    })
    reloadTabSet(space(4))
    await hydrate()
    answer({ version: 50, items: [opened(5), opened(6)] })
    await refetch
    expect(ids()).toEqual([id(9)])

    // A hydration of space 5 still on its way when the window moves on.
    vi.mocked(spacesApi.listSpaceTabs).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve as (value: unknown) => void
        })
    )
    reloadTabSet(space(5))
    store().hydrate()
    vi.mocked(spacesApi.listSpaceTabs).mockResolvedValue({
      version: 1,
      items: [opened(11)],
    })
    reloadTabSet(space(6))
    await hydrate()
    answer({ version: 9, items: [opened(5)] })
    await settle()
    expect(ids()).toEqual([id(11)])
  })

  it("flushTabSet writes the armed save at once and waits for it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTabSet(space(3))
    await hydrate()
    seed([conversationTab(5)])
    store().runSaveEffect()
    expect(spacesApi.saveSpaceTabs).not.toHaveBeenCalled()
    let answered = false
    vi.mocked(spacesApi.saveSpaceTabs).mockImplementationOnce(async () => {
      await Promise.resolve()
      answered = true
      return { accepted: true, version: 2, tabs: [opened(5)] }
    })
    await flushTabSet()
    expect(spacesApi.saveSpaceTabs).toHaveBeenCalledTimes(1)
    expect(answered).toBe(true)
    // Nothing left armed.
    await vi.advanceTimersByTimeAsync(600)
    expect(spacesApi.saveSpaceTabs).toHaveBeenCalledTimes(1)
  })

  it("follows its own space's channel and no other", async () => {
    onTabSet(space(3))
    vi.mocked(spacesApi.listSpaceTabs).mockResolvedValue({
      version: 1,
      items: [opened(5)],
    })
    await hydrate()
    store().handleSpaceTabsChanged({
      spaceId: 4,
      version: 9,
      origin: "other",
      tabs: [opened(7)],
    })
    store().handleTabsChanged({
      version: 9,
      origin: "other",
      tabs: [opened(8)],
    })
    expect(ids()).toEqual([id(5)])
    store().handleSpaceTabsChanged({
      spaceId: 3,
      version: 9,
      origin: "other",
      tabs: [opened(6)],
    })
    expect(ids()).toEqual([id(6)])
  })

  it("keeps each space's closed tabs apart", async () => {
    onTabSet(space(3))
    await hydrate()
    seed([conversationTab(5), conversationTab(6)], id(6))
    store().closeTab(id(5))
    reloadTabSet(space(4))
    await hydrate()
    expect(popClosedTab()).toBeNull()
    reloadTabSet(space(3))
    await hydrate()
    expect(popClosedTab()).toMatchObject({ conversationId: 5 })
  })

  it("an extra window goes back to its own set, kept on this device", async () => {
    onTabSet({ kind: "loose", windowId: 41 }, 41)
    await hydrate()
    seed([conversationTab(8)])
    store().runSaveEffect()
    await flushTabSet()
    reloadTabSet(space(3))
    await hydrate()
    expect(ids()).toEqual([])
    expect(
      JSON.parse(localStorage.getItem(windowTabsKey("local:w41"))!).items
    ).toHaveLength(1)
    reloadTabSet({ kind: "loose", windowId: 41 })
    await hydrate()
    expect(currentTabSet()).toEqual({ kind: "loose", windowId: 41 })
    expect(ids()).toEqual([id(8)])
  })
})
