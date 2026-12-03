import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import * as api from "@/lib/api"
import { resetClosedTabStackForTests } from "@/lib/closed-tab-stack"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "./app-workspace-store"
import { useFolderTabsStore } from "./folder-tabs-store"
import { resetTabStore, useTabStore, type TabItemInternal } from "./tab-store"
import type { FolderDetail, OpenedTab } from "@/lib/types"

const remote = vi.hoisted(() => ({ id: null as number | null }))

vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(),
  saveOpenedTabs: vi.fn(async () => ({ accepted: true, version: 2, tabs: [] })),
  getFolderConversation: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(),
  onTransportReconnect: vi.fn(),
}))

vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  getActiveRemoteConnectionId: () => remote.id,
}))

const LOCAL_KEY = "workspace:manual-tab-groups:v1:local"

const folder = (id: number) =>
  ({ id, name: `repo${id}`, path: `/repo${id}` }) as unknown as FolderDetail

const id = (conversationId: number) => `conv-1-claude_code-${conversationId}`

function conversationTab(
  conversationId: number,
  over: Partial<TabItemInternal> = {}
): TabItemInternal {
  return {
    id: id(conversationId),
    kind: "conversation",
    folderId: 1,
    conversationId,
    agentType: "claude_code",
    title: `Session ${conversationId}`,
    isPinned: true,
    ...over,
  }
}

function seed(tabs: TabItemInternal[], activeTabId = tabs[0].id) {
  useTabStore.setState({ rawTabs: tabs, activeTabId, tabsHydrated: true })
}

const store = () => useTabStore.getState()
const ids = () => store().rawTabs.map((t) => t.id)
const groupOf = (tabId: string) => store().manualGroups.members[tabId] ?? null
const pinned = () =>
  store()
    .rawTabs.filter((t) => t.isAnchored === true)
    .map((t) => t.id)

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

async function hydrateFrom(items: OpenedTab[]) {
  resetTabStore()
  vi.mocked(api.listOpenedTabs).mockResolvedValue({
    version: 1,
    items,
  } as never)
  store().hydrate()
  await vi.waitFor(() => expect(store().tabsHydrated).toBe(true))
}

beforeEach(() => {
  remote.id = null
  resetTabStore()
  resetAppWorkspaceStore()
  resetClosedTabStackForTests()
  localStorage.clear()
  useFolderTabsStore.setState({ enabled: false, scope: "global" })
  useAppWorkspaceStore.setState({
    folders: [folder(1)],
    allFolders: [folder(1)],
    conversationsLoading: false,
  })
})

afterEach(() => {
  resetClosedTabStackForTests()
})

describe("making a group", () => {
  it("holds the tab where it is, in the next color, with no name yet", () => {
    seed([conversationTab(1), conversationTab(2), conversationTab(3)])
    const gid = store().createManualTabGroup(id(2))!
    expect(groupOf(id(2))).toBe(gid)
    expect(store().manualGroups.groups[gid]).toEqual({
      id: gid,
      name: "",
      color: "grey",
      collapsed: false,
    })
    expect(ids()).toEqual([id(1), id(2), id(3)])
    // The next one gets the next color.
    const second = store().createManualTabGroup(id(3))!
    expect(store().manualGroups.groups[second].color).toBe("blue")
  })

  it("unpins a pinned tab first: pinned tabs are in no group", () => {
    seed([
      conversationTab(1, { isAnchored: true }),
      conversationTab(2),
      conversationTab(3),
    ])
    const gid = store().createManualTabGroup(id(1))!
    expect(pinned()).toEqual([])
    expect(groupOf(id(1))).toBe(gid)
  })

  it("takes a split tab's two panes in together", () => {
    seed([conversationTab(1), conversationTab(2), conversationTab(3)])
    store().splitTabWithTab(id(1), id(2))
    const gid = store().createManualTabGroup(id(2))!
    expect(groupOf(id(1))).toBe(gid)
    expect(groupOf(id(2))).toBe(gid)
  })
})

describe("adding to and taking out of a group", () => {
  beforeEach(() => {
    seed([1, 2, 3, 4, 5].map((n) => conversationTab(n)))
  })

  it("moves an added tab to right after the group's last tab", () => {
    const gid = store().createManualTabGroup(id(2))!
    store().addTabToManualGroup(id(5), gid)
    expect(groupOf(id(5))).toBe(gid)
    expect(ids()).toEqual([id(1), id(2), id(5), id(3), id(4)])
  })

  it("moves a tab taken out to right after what is left of its group", () => {
    const gid = store().createManualTabGroup(id(2))!
    store().addTabToManualGroup(id(3), gid)
    store().addTabToManualGroup(id(4), gid)
    store().removeTabFromManualGroup(id(2))
    expect(groupOf(id(2))).toBe(null)
    expect(ids()).toEqual([id(1), id(3), id(4), id(2), id(5)])
  })

  it("moves a tab from one group to another", () => {
    const a = store().createManualTabGroup(id(1))!
    const b = store().createManualTabGroup(id(4))!
    store().addTabToManualGroup(id(1), b)
    expect(groupOf(id(1))).toBe(b)
    // `a` lost its only tab.
    expect(store().manualGroups.groups[a]).toBeUndefined()
  })
})

describe("changing a group", () => {
  beforeEach(() => {
    seed([1, 2, 3, 4].map((n) => conversationTab(n)))
  })

  it("renames, recolors, folds; ungroups; closes its tabs", () => {
    const gid = store().createManualTabGroup(id(2))!
    store().addTabToManualGroup(id(3), gid)
    store().updateManualTabGroup(gid, {
      name: "Release",
      color: "green",
      collapsed: true,
    })
    expect(store().manualGroups.groups[gid]).toMatchObject({
      name: "Release",
      color: "green",
      collapsed: true,
    })
    store().ungroupManualTabGroup(gid)
    expect(store().manualGroups.groups).toEqual({})
    expect(ids()).toEqual([id(1), id(2), id(3), id(4)])

    const again = store().createManualTabGroup(id(2))!
    store().addTabToManualGroup(id(3), again)
    store().closeManualTabGroup(again)
    expect(ids()).toEqual([id(1), id(4)])
    expect(store().manualGroups.groups).toEqual({})
  })

  it("moves a group left and right past a tab or a group", () => {
    const gid = store().createManualTabGroup(id(2))!
    store().addTabToManualGroup(id(3), gid)
    store().moveManualTabGroup(gid, -1)
    expect(ids()).toEqual([id(2), id(3), id(1), id(4)])
    store().moveManualTabGroup(gid, -1)
    expect(ids()).toEqual([id(2), id(3), id(1), id(4)])
    store().moveManualTabGroup(gid, 1)
    store().moveManualTabGroup(gid, 1)
    expect(ids()).toEqual([id(1), id(4), id(2), id(3)])
  })
})

describe("a group's tabs going away", () => {
  beforeEach(() => {
    seed([1, 2, 3].map((n) => conversationTab(n)))
  })

  it("loses a closed tab, and goes with its last", () => {
    const gid = store().createManualTabGroup(id(1))!
    store().addTabToManualGroup(id(2), gid)
    store().closeTab(id(1))
    expect(groupOf(id(1))).toBe(null)
    expect(groupOf(id(2))).toBe(gid)
    store().closeTab(id(2))
    expect(store().manualGroups.groups).toEqual({})
  })

  it("loses a tab that is pinned", () => {
    const gid = store().createManualTabGroup(id(1))!
    store().addTabToManualGroup(id(2), gid)
    store().setTabAnchored(id(2), true)
    expect(groupOf(id(2))).toBe(null)
    expect(groupOf(id(1))).toBe(gid)
  })

  it("keeps its place for the session a preview tab shows next", () => {
    seed([conversationTab(1), conversationTab(2, { isPinned: false })], id(2))
    const gid = store().createManualTabGroup(id(2))!
    store().openTab(1, 7, "claude_code")
    expect(ids()).toEqual([id(1), id(7)])
    expect(groupOf(id(7))).toBe(gid)
  })
})

describe("a drop on the strip", () => {
  beforeEach(() => {
    seed([1, 2, 3, 4].map((n) => conversationTab(n)))
  })

  it("writes the new order, the pin and the group in one go", () => {
    const gid = store().createManualTabGroup(id(1))!
    const byId = new Map(store().rawTabs.map((t) => [t.id, t]))
    const order = [id(1), id(4), id(2), id(3)].map((tabId) => byId.get(tabId)!)
    store().commitTabStripDrop({
      ordered: order,
      tabId: id(4),
      manualGroupId: gid,
    })
    expect(ids()).toEqual([id(1), id(4), id(2), id(3)])
    expect(groupOf(id(4))).toBe(gid)

    store().commitTabStripDrop({ tabId: id(4), anchored: true })
    expect(pinned()).toEqual([id(4)])
    // Pinned: out of the group.
    expect(groupOf(id(4))).toBe(null)
  })

  it("turns down an order that isn't the strip's tabs", () => {
    const byId = new Map(store().rawTabs.map((t) => [t.id, t]))
    store().commitTabStripDrop({
      ordered: [byId.get(id(2))!, byId.get(id(1))!],
      tabId: id(2),
    })
    expect(ids()).toEqual([id(1), id(2), id(3), id(4)])
  })
})

describe("groups survive a restart, per server", () => {
  it("stores each group by its tabs' restart ids and brings it back", async () => {
    await hydrateFrom([
      opened(1, { is_active: true }),
      opened(2, { position: 1 }),
      opened(3, { position: 2 }),
    ])
    const gid = store().createManualTabGroup(id(2))!
    store().addTabToManualGroup(id(3), gid)
    store().updateManualTabGroup(gid, { name: "Docs", collapsed: true })
    expect(JSON.parse(localStorage.getItem(LOCAL_KEY)!)).toEqual({
      v: 1,
      groups: [
        {
          id: gid,
          name: "Docs",
          color: "grey",
          collapsed: true,
          tabs: [id(2), id(3)],
        },
      ],
    })

    await hydrateFrom([
      opened(1, { is_active: true }),
      opened(2, { position: 1 }),
      opened(3, { position: 2 }),
    ])
    expect(store().manualGroups.groups[gid]).toMatchObject({
      name: "Docs",
      collapsed: true,
    })
    expect(groupOf(id(2))).toBe(gid)
    expect(groupOf(id(3))).toBe(gid)
  })

  it("keeps a draft's place in a group, which lives on this device", async () => {
    await hydrateFrom([opened(1, { is_active: true })])
    const draft = store().openNewConversationTab(1, "/repo1").tabId
    const gid = store().createManualTabGroup(draft)!
    await hydrateFrom([opened(1)])
    expect(groupOf(draft)).toBe(gid)
  })

  it("drops a tab closed elsewhere once the tabs are known, and a group left empty", async () => {
    localStorage.setItem(
      LOCAL_KEY,
      JSON.stringify({
        v: 1,
        groups: [
          {
            id: "g1",
            name: "A",
            color: "red",
            collapsed: false,
            tabs: [id(1), id(2)],
          },
          {
            id: "g2",
            name: "B",
            color: "blue",
            collapsed: false,
            tabs: [id(9)],
          },
        ],
      })
    )
    await hydrateFrom([opened(1, { is_active: true })])
    expect(store().manualGroups.members).toEqual({ [id(1)]: "g1" })
    expect(Object.keys(store().manualGroups.groups)).toEqual(["g1"])
    expect(JSON.parse(localStorage.getItem(LOCAL_KEY)!).groups).toHaveLength(1)
  })

  it("keeps the stored groups when the tab list can't be read", async () => {
    const stored = JSON.stringify({
      v: 1,
      groups: [
        { id: "g1", name: "", color: "red", collapsed: false, tabs: [id(1)] },
      ],
    })
    localStorage.setItem(LOCAL_KEY, stored)
    resetTabStore()
    vi.mocked(api.listOpenedTabs).mockRejectedValue(new Error("offline"))
    store().hydrate()
    await vi.waitFor(() => expect(store().tabsHydrated).toBe(true))
    expect(localStorage.getItem(LOCAL_KEY)).toBe(stored)
  })

  it("loads state saved before tab groups, and an unreadable record, as plain tabs", async () => {
    // What an older build left: the split-group blob and split tabs, no
    // group record.
    localStorage.setItem(
      "workspace:tab-groups:v1",
      JSON.stringify({
        layout: { type: "group", id: "g-main" },
        assignments: { [id(1)]: "g-main", [id(2)]: "g-main" },
        selection: { "g-main": id(1) },
        tileByGroup: {},
        drafts: [],
        activeDraft: null,
      })
    )
    localStorage.setItem(
      "workspace:split-tabs:v1:local",
      JSON.stringify({ v: 1, tabs: [] })
    )
    await hydrateFrom([opened(1, { is_active: true }), opened(2)])
    expect(ids()).toEqual([id(1), id(2)])
    expect(store().manualGroups.groups).toEqual({})

    for (const junk of ["{not json", '{"v":2,"groups":[]}', "[]"]) {
      localStorage.setItem(LOCAL_KEY, junk)
      await hydrateFrom([opened(1, { is_active: true }), opened(2)])
      expect(ids()).toEqual([id(1), id(2)])
      expect(store().manualGroups.groups).toEqual({})
    }
  })

  it("keeps a remote server window's groups apart from the local ones", async () => {
    remote.id = 7
    await hydrateFrom([opened(1, { is_active: true }), opened(2)])
    store().createManualTabGroup(id(1))
    expect(
      localStorage.getItem("workspace:manual-tab-groups:v1:remote-7")
    ).not.toBe(null)
    expect(localStorage.getItem(LOCAL_KEY)).toBeNull()

    remote.id = null
    await hydrateFrom([opened(1, { is_active: true }), opened(2)])
    expect(groupOf(id(1))).toBe(null)

    remote.id = 7
    await hydrateFrom([opened(1, { is_active: true }), opened(2)])
    expect(groupOf(id(1))).not.toBe(null)
  })
})
