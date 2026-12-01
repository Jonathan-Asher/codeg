import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import * as api from "@/lib/api"
import {
  popClosedTab,
  resetClosedTabStackForTests,
} from "@/lib/closed-tab-stack"
import { withoutSplitPartners } from "@/lib/split-tabs"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "./app-workspace-store"
import { useFolderTabsStore } from "./folder-tabs-store"
import {
  groupOfTab,
  isPreviewTab,
  resetTabStore,
  splitTabFocusTarget,
  useTabStore,
  type TabItemInternal,
} from "./tab-store"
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

function seed(tabs: TabItemInternal[], activeTabId = tabs[0].id) {
  useTabStore.setState({ rawTabs: tabs, activeTabId, tabsHydrated: true })
}

const store = () => useTabStore.getState()
const ids = () => store().rawTabs.map((t) => t.id)
const tab = (tabId: string) => store().rawTabs.find((t) => t.id === tabId)
/** What the strip lists: the tabs without the second panes. */
const entries = () =>
  withoutSplitPartners(store().rawTabs, store().splitTabs).map((t) => t.id)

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
    folders: [folder(1), folder(2)],
    allFolders: [folder(1), folder(2)],
    conversationsLoading: false,
  })
})

afterEach(() => {
  resetClosedTabStackForTests()
})

describe("making a split tab", () => {
  it("opens the picked session in the second pane, right after the first, and focuses it", () => {
    seed([conversationTab(1), conversationTab(2)])
    expect(store().splitTabWithConversation(id(1), 1, 9, "claude_code")).toBe(
      true
    )
    expect(ids()).toEqual([id(1), id(9), id(2)])
    expect(store().splitTabs).toEqual({
      [id(1)]: { partner: id(9), ratio: 0.5, orientation: "row" },
    })
    expect(store().activeTabId).toBe(id(9))
    // One strip tab for the pair.
    expect(entries()).toEqual([id(1), id(2)])
    // Both panes are kept tabs: the next session opened replaces neither.
    expect(isPreviewTab(tab(id(9))!)).toBe(false)
  })

  it("pins a preview that becomes the first pane", () => {
    seed([conversationTab(1, { isPinned: false })])
    store().splitTabWithConversation(id(1), 1, 9, "claude_code")
    expect(tab(id(1))!.isPinned).toBe(true)
  })

  it("moves a session that already has a tab instead of opening a second one", () => {
    seed([conversationTab(1), conversationTab(2), conversationTab(3)])
    store().splitTabWithConversation(id(1), 1, 3, "claude_code")
    expect(ids()).toEqual([id(1), id(3), id(2)])
    expect(store().splitTabs[id(1)].partner).toBe(id(3))
  })

  it("takes the session out of the split tab it was in", () => {
    seed([conversationTab(1), conversationTab(2), conversationTab(3)])
    store().splitTabWithTab(id(2), id(3))
    store().splitTabWithTab(id(1), id(3))
    expect(store().splitTabs).toEqual({
      [id(1)]: expect.objectContaining({ partner: id(3) }),
    })
    expect(entries()).toEqual([id(1), id(2)])
  })

  it("replaces the second pane of a split tab, which gets a tab of its own beside it", () => {
    seed([conversationTab(1), conversationTab(2)])
    store().splitTabWithConversation(id(1), 1, 9, "claude_code")
    store().resizeSplitTab(id(1), 0.3)
    // From either pane.
    store().splitTabWithConversation(id(9), 1, 8, "claude_code")
    expect(ids()).toEqual([id(1), id(8), id(9), id(2)])
    expect(store().splitTabs).toEqual({
      [id(1)]: { partner: id(8), ratio: 0.3, orientation: "row" },
    })
    expect(entries()).toEqual([id(1), id(9), id(2)])
  })

  it("refuses the tab itself", () => {
    seed([conversationTab(1)])
    expect(store().splitTabWithConversation(id(1), 1, 1, "claude_code")).toBe(
      false
    )
    expect(store().splitTabs).toEqual({})
  })

  it("keeps both panes in the first pane's split group", () => {
    seed([conversationTab(1), conversationTab(2), conversationTab(3)])
    store().splitTab(id(3), "right", { move: true })
    const right = groupOfTab(store().groupOf, store().groupLayout, id(3))
    store().splitTabWithTab(id(1), id(2))
    const left = groupOfTab(store().groupOf, store().groupLayout, id(1))
    expect(groupOfTab(store().groupOf, store().groupLayout, id(2))).toBe(left)
    // Moving the pair's tab to another group takes the second pane along.
    store().moveTabToGroup(id(1), right)
    expect(groupOfTab(store().groupOf, store().groupLayout, id(1))).toBe(right)
    expect(groupOfTab(store().groupOf, store().groupLayout, id(2))).toBe(right)
  })

  it("leaves a draft of another group where it is", () => {
    seed([conversationTab(1), conversationTab(2)])
    store().splitTab(id(2), "right", { move: false })
    const draft = store().activeTabId!
    expect(store().splitTabWithTab(id(1), draft)).toBe(false)
  })

  it("pairs only one folder's tabs while tabs follow the folder", () => {
    seed([conversationTab(1)])
    useFolderTabsStore.setState({ enabled: true, scope: 1 })
    expect(store().splitTabWithConversation(id(1), 2, 5, "claude_code")).toBe(
      false
    )
    expect(store().splitTabWithConversation(id(1), 1, 5, "claude_code")).toBe(
      true
    )
  })
})

describe("opening a session that is in a split tab", () => {
  it("focuses its pane instead of opening it again", () => {
    seed([conversationTab(1), conversationTab(2)])
    store().splitTabWithConversation(id(1), 1, 9, "claude_code")
    store().switchTab(id(2))
    store().openTab(1, 9, "claude_code")
    expect(ids()).toEqual([id(1), id(9), id(2)])
    expect(store().activeTabId).toBe(id(9))
    const group = groupOfTab(store().groupOf, store().groupLayout, id(9))
    expect(store().groupSelection[group]).toBe(id(9))
  })

  it("lands on the pane that had the focus when the tab is stepped onto", () => {
    seed([conversationTab(1), conversationTab(2)])
    store().splitTabWithConversation(id(1), 1, 9, "claude_code")
    store().switchTab(id(2))
    expect(splitTabFocusTarget(id(1))).toBe(id(9))
    store().switchTab(id(1))
    store().switchTab(id(2))
    expect(splitTabFocusTarget(id(1))).toBe(id(1))
    expect(splitTabFocusTarget(id(2))).toBe(id(2))
  })

  it("shows a session picked for the pane in front in that pane", () => {
    seed([conversationTab(1)])
    store().splitTabWithConversation(id(1), 1, 9, "claude_code")
    store().replaceTabWithConversation(id(9), 1, 4, "claude_code", {
      pin: false,
    })
    expect(store().splitTabs[id(1)].partner).toBe(id(4))
    expect(tab(id(4))!.isPinned).toBe(true)
    expect(store().activeTabId).toBe(id(4))
  })
})

describe("undoing a split tab", () => {
  it("Unsplit gives the second pane a tab of its own right after the first", () => {
    seed([conversationTab(1), conversationTab(2)])
    store().splitTabWithConversation(id(1), 1, 9, "claude_code")
    // The manual order may have moved the second pane away meanwhile.
    useTabStore.setState({
      rawTabs: [tab(id(1))!, tab(id(2))!, tab(id(9))!],
    })
    store().unsplitTab(id(9))
    expect(store().splitTabs).toEqual({})
    expect(ids()).toEqual([id(1), id(9), id(2)])
    expect(entries()).toEqual([id(1), id(9), id(2)])
    expect(store().activeTabId).toBe(id(1))
  })

  it("closing the focused second pane leaves the first as the tab, focused", () => {
    seed([conversationTab(1), conversationTab(2)])
    store().splitTabWithConversation(id(1), 1, 9, "claude_code")
    store().closeTab(id(9))
    expect(ids()).toEqual([id(1), id(2)])
    expect(store().splitTabs).toEqual({})
    expect(store().activeTabId).toBe(id(1))
  })

  it("closing the first pane leaves the second in the tab's place", () => {
    seed([conversationTab(1), conversationTab(2), conversationTab(3)])
    store().splitTabWithTab(id(2), id(1))
    // [2, 1, 3]; the second pane was moved away in the manual order.
    useTabStore.setState({
      rawTabs: [tab(id(2))!, tab(id(3))!, tab(id(1))!],
      activeTabId: id(2),
    })
    store().closeTab(id(2))
    expect(ids()).toEqual([id(1), id(3)])
    expect(store().activeTabId).toBe(id(1))
    expect(store().splitTabs).toEqual({})
  })

  it("closing the tab closes both panes", () => {
    seed([conversationTab(1), conversationTab(2)])
    store().splitTabWithConversation(id(1), 1, 9, "claude_code")
    store().closeSplitTab(id(1))
    expect(ids()).toEqual([id(2)])
    expect(store().activeTabId).toBe(id(2))
    // Both can be reopened.
    expect(popClosedTab()).toMatchObject({ conversationId: 1 })
    expect(popClosedTab()).toMatchObject({ conversationId: 9 })
  })

  it("Close Others and Close to the Right keep the other pane", () => {
    seed([conversationTab(1), conversationTab(2), conversationTab(3)])
    store().splitTabWithTab(id(1), id(3))
    store().closeTabsToRight(id(1), [id(1), id(3), id(2)])
    expect(ids()).toEqual([id(1), id(3)])
    seed([conversationTab(1), conversationTab(2), conversationTab(3)])
    store().splitTabWithTab(id(2), id(3))
    store().closeOtherTabs(id(2))
    expect(ids()).toEqual([id(2), id(3)])
  })
})

describe("a split tab's pane controls", () => {
  it("moves the focus to the other pane", () => {
    seed([conversationTab(1)])
    expect(store().focusOtherSplitPane()).toBe(false)
    store().splitTabWithConversation(id(1), 1, 9, "claude_code")
    expect(store().focusOtherSplitPane()).toBe(true)
    expect(store().activeTabId).toBe(id(1))
    expect(store().focusOtherSplitPane()).toBe(true)
    expect(store().activeTabId).toBe(id(9))
  })

  it("resizes within bounds and turns side by side into stacked", () => {
    seed([conversationTab(1)])
    store().splitTabWithConversation(id(1), 1, 9, "claude_code")
    store().resizeSplitTab(id(9), 0.02)
    expect(store().splitTabs[id(1)].ratio).toBe(0.2)
    store().toggleSplitTabOrientation(id(1))
    expect(store().splitTabs[id(1)].orientation).toBe("column")
  })

  it("pins and unpins the pair as one", () => {
    seed([
      conversationTab(1, { isAnchored: true }),
      conversationTab(2),
      conversationTab(3),
    ])
    store().splitTabWithTab(id(3), id(2))
    store().setTabAnchored(id(3), true)
    expect(ids()).toEqual([id(1), id(3), id(2)])
    expect(tab(id(3))!.isAnchored).toBe(true)
    expect(tab(id(2))!.isAnchored).toBe(true)
    store().setTabAnchored(id(2), false)
    expect(ids()).toEqual([id(1), id(3), id(2)])
    expect(tab(id(3))!.isAnchored).toBe(false)
    expect(tab(id(2))!.isAnchored).toBe(false)
  })
})

describe("split tabs survive a restart", () => {
  const LOCAL_KEY = "workspace:split-tabs:v1:local"

  it("stores a split tab by its panes' restart ids and brings it back", async () => {
    await hydrateFrom([
      opened(1, { is_active: true }),
      opened(2, { position: 1 }),
    ])
    store().splitTabWithTab(id(1), id(2))
    store().resizeSplitTab(id(1), 0.35)
    store().toggleSplitTabOrientation(id(1))
    expect(JSON.parse(localStorage.getItem(LOCAL_KEY)!)).toEqual({
      v: 1,
      tabs: [
        {
          first: id(1),
          second: id(2),
          ratio: 0.35,
          orientation: "column",
        },
      ],
    })

    await hydrateFrom([opened(1, { is_active: true }), opened(2)])
    expect(store().splitTabs).toEqual({
      [id(1)]: { partner: id(2), ratio: 0.35, orientation: "column" },
    })
    expect(entries()).toEqual([id(1)])
  })

  it("keeps a draft's split tab, which lives on this device", async () => {
    await hydrateFrom([opened(1, { is_active: true })])
    const draft = store().openNewConversationTab(1, "/repo1").tabId
    store().splitTabWithTab(draft, id(1))
    await hydrateFrom([opened(1)])
    expect(store().splitTabs).toEqual({
      [draft]: expect.objectContaining({ partner: id(1) }),
    })
  })

  it("drops a split tab whose pane was closed elsewhere, once the tabs are known", async () => {
    localStorage.setItem(
      LOCAL_KEY,
      JSON.stringify({
        v: 1,
        tabs: [{ first: id(1), second: id(2), ratio: 0.5, orientation: "row" }],
      })
    )
    await hydrateFrom([opened(1, { is_active: true })])
    expect(store().splitTabs).toEqual({})
    expect(localStorage.getItem(LOCAL_KEY)).toBeNull()
  })

  it("keeps the stored split tabs when the tab list can't be read", async () => {
    const stored = JSON.stringify({
      v: 1,
      tabs: [{ first: id(1), second: id(2), ratio: 0.5, orientation: "row" }],
    })
    localStorage.setItem(LOCAL_KEY, stored)
    resetTabStore()
    vi.mocked(api.listOpenedTabs).mockRejectedValue(new Error("offline"))
    store().hydrate()
    await vi.waitFor(() => expect(store().tabsHydrated).toBe(true))
    expect(localStorage.getItem(LOCAL_KEY)).toBe(stored)
  })

  it("loads tab state saved before split tabs, and an unreadable record, as plain tabs", async () => {
    // A group blob from before split tabs, and no split-tab record at all.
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
    await hydrateFrom([opened(1, { is_active: true }), opened(2)])
    expect(ids()).toEqual([id(1), id(2)])
    expect(store().splitTabs).toEqual({})

    localStorage.setItem(LOCAL_KEY, "{not json")
    await hydrateFrom([opened(1, { is_active: true }), opened(2)])
    expect(ids()).toEqual([id(1), id(2)])
    expect(store().splitTabs).toEqual({})
  })

  it("keeps a remote server window's split tabs apart from the local ones", async () => {
    remote.id = 7
    await hydrateFrom([opened(1, { is_active: true }), opened(2)])
    store().splitTabWithTab(id(1), id(2))
    expect(localStorage.getItem("workspace:split-tabs:v1:remote-7")).not.toBe(
      null
    )
    expect(localStorage.getItem(LOCAL_KEY)).toBeNull()

    remote.id = null
    await hydrateFrom([opened(1, { is_active: true }), opened(2)])
    expect(store().splitTabs).toEqual({})

    remote.id = 7
    await hydrateFrom([opened(1, { is_active: true }), opened(2)])
    expect(store().splitTabs[id(1)]?.partner).toBe(id(2))
  })
})
