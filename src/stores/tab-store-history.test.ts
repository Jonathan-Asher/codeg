import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  popClosedTab,
  resetClosedTabStackForTests,
} from "@/lib/closed-tab-stack"
import { setOpenMessageEdit } from "@/lib/open-message-edits"
import {
  __resetTabHistoryForTests,
  readTabHistory,
  tabHistoryKey,
  writeTabHistory,
  type TabHistory,
  type TabHistoryEntry,
} from "@/lib/tab-history"
import {
  __resetWorkspaceWindowForTests,
  setCurrentTabSet,
} from "@/lib/workspace-window"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "./app-workspace-store"
import { useFolderTabsStore } from "./folder-tabs-store"
import {
  resetTabStore,
  tabHistoryTarget,
  useTabStore,
  type TabItemInternal,
} from "./tab-store"
import type { FolderDetail } from "@/lib/types"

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

const page = (conversationId: number): TabHistoryEntry => ({
  folderId: 1,
  conversationId,
  agentType: "claude_code",
  title: `Session ${conversationId}`,
})

function seed(tabs: TabItemInternal[], activeTabId = tabs[0].id) {
  useTabStore.setState({ rawTabs: tabs, activeTabId, tabsHydrated: true })
}

const store = () => useTabStore.getState()
const ids = () => store().rawTabs.map((t) => t.id)
const tab = (tabId: string) => store().rawTabs.find((t) => t.id === tabId)
const key = (conversationId: number) =>
  tabHistoryKey("claude_code", conversationId)
const history = (conversationId: number) => {
  const h: TabHistory = readTabHistory(key(conversationId))
  return {
    back: h.back.map((e) => e.conversationId),
    forward: h.forward.map((e) => e.conversationId),
  }
}
const replace = (tabId: string, conversationId: number, pin = true) =>
  store().replaceTabWithConversation(tabId, 1, conversationId, "claude_code", {
    pin,
  })
const back = (tabId: string) => store().navigateTabHistory(tabId, -1)
const forward = (tabId: string) => store().navigateTabHistory(tabId, 1)

beforeEach(() => {
  remote.id = null
  __resetWorkspaceWindowForTests()
  resetTabStore()
  resetAppWorkspaceStore()
  resetClosedTabStackForTests()
  localStorage.clear()
  __resetTabHistoryForTests()
  useFolderTabsStore.setState({ enabled: false, scope: "global" })
  useAppWorkspaceStore.setState({
    folders: [folder(1), folder(2)],
    allFolders: [folder(1), folder(2)],
    conversationsLoading: false,
  })
})

afterEach(() => {
  resetClosedTabStackForTests()
  __resetWorkspaceWindowForTests()
})

describe("a tab's pages", () => {
  it("go back to the session a replacement took the place of, in the same slot, and forward again", () => {
    seed([conversationTab(1), conversationTab(5)])
    replace(id(1), 2)
    expect(ids()).toEqual([id(2), id(5)])
    expect(history(2)).toEqual({ back: [1], forward: [] })

    expect(back(id(2))).toBe(true)
    expect(ids()).toEqual([id(1), id(5)])
    expect(store().activeTabId).toBe(id(1))
    expect(history(1)).toEqual({ back: [], forward: [2] })
    // Nothing further back.
    expect(back(id(1))).toBe(false)

    expect(forward(id(1))).toBe(true)
    expect(ids()).toEqual([id(2), id(5)])
    expect(history(2)).toEqual({ back: [1], forward: [] })
  })

  it("lose their forward pages once the tab goes somewhere new", () => {
    seed([conversationTab(1)])
    replace(id(1), 2)
    replace(id(2), 3)
    expect(history(3)).toEqual({ back: [1, 2], forward: [] })
    back(id(3))
    back(id(2))
    expect(history(1)).toEqual({ back: [], forward: [2, 3] })
    replace(id(1), 4)
    expect(history(4)).toEqual({ back: [1], forward: [] })
    expect(forward(id(4))).toBe(false)
  })

  it("include the sidebar's preview tab taking the next session", () => {
    seed([conversationTab(1, { isPinned: false })])
    store().openTab(1, 2, "claude_code", false)
    expect(ids()).toEqual([id(2)])
    expect(history(2)).toEqual({ back: [1], forward: [] })
    expect(back(id(2))).toBe(true)
    // Still the preview: the tab's own state is kept.
    expect(tab(id(1))?.isPinned).toBe(false)
  })

  it("keep a pinned tab pinned and a kept tab kept", () => {
    seed([conversationTab(2, { isAnchored: true }), conversationTab(7)])
    writeTabHistory(key(2), { back: [page(1)], forward: [] })
    expect(back(id(2))).toBe(true)
    expect(tab(id(1))).toMatchObject({ isPinned: true, isAnchored: true })
  })

  it("start empty for a session opened in a tab of its own", () => {
    seed([conversationTab(5)])
    writeTabHistory(key(2), { back: [page(1)], forward: [] })
    store().openTab(1, 2, "claude_code", true)
    expect(history(2)).toEqual({ back: [], forward: [] })
  })

  it("leave a draft that became a session nothing to go back to", () => {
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
    replace("new-1", 2)
    expect(ids()).toEqual([id(2)])
    expect(history(2)).toEqual({ back: [], forward: [] })
  })

  it("keep the tab's place in a split tab", () => {
    seed([conversationTab(1), conversationTab(9)])
    expect(store().splitTabWithConversation(id(1), 1, 2, "claude_code")).toBe(
      true
    )
    const partner = () => store().splitTabs[id(1)]?.partner
    expect(partner()).toBe(id(2))
    replace(id(2), 3)
    expect(partner()).toBe(id(3))
    expect(back(id(3))).toBe(true)
    expect(partner()).toBe(id(2))
  })
})

describe("where a step may land", () => {
  it("passes over a session open in another tab, and keeps it for later", () => {
    seed([conversationTab(2), conversationTab(1)])
    writeTabHistory(key(2), { back: [page(1)], forward: [] })
    // Session 1 has a tab of its own: a session has one tab.
    expect(tabHistoryTarget(id(2), -1)).toBeNull()
    expect(back(id(2))).toBe(false)
    expect(ids()).toEqual([id(2), id(1)])
    expect(history(2)).toEqual({ back: [1], forward: [] })
    // Once that tab closes, Back goes there.
    store().closeTab(id(1))
    expect(back(id(2))).toBe(true)
    expect(ids()).toEqual([id(1)])
  })

  it("steps over a session open elsewhere to the one before it", () => {
    seed([conversationTab(3), conversationTab(2)])
    writeTabHistory(key(3), { back: [page(1), page(2)], forward: [] })
    expect(tabHistoryTarget(id(3), -1)?.conversationId).toBe(1)
    expect(back(id(3))).toBe(true)
    expect(ids()).toEqual([id(1), id(2)])
    // Session 2 stays between the two pages.
    expect(history(1)).toEqual({ back: [], forward: [2, 3] })
  })

  it("drops a deleted session", () => {
    seed([conversationTab(3)])
    writeTabHistory(key(3), { back: [page(1), page(2)], forward: [] })
    useAppWorkspaceStore.getState().applyConversationRemove(2)
    expect(back(id(3))).toBe(true)
    expect(ids()).toEqual([id(1)])
    expect(history(1)).toEqual({ back: [], forward: [3] })
    // Alone, it is dropped without a step.
    seed([conversationTab(5)])
    writeTabHistory(key(5), { back: [page(4)], forward: [] })
    useAppWorkspaceStore.getState().applyConversationRemove(4)
    expect(back(id(5))).toBe(false)
    expect(history(5)).toEqual({ back: [], forward: [] })
  })

  it("never drops a message being edited", () => {
    seed([conversationTab(2)])
    writeTabHistory(key(2), { back: [page(1)], forward: [] })
    setOpenMessageEdit(id(2), "list", true)
    try {
      expect(back(id(2))).toBe(false)
      expect(ids()).toEqual([id(2)])
    } finally {
      setOpenMessageEdit(id(2), "list", false)
    }
  })

  it("has no pages for a draft", () => {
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
    expect(back("new-1")).toBe(false)
    expect(tabHistoryTarget("new-1", -1)).toBeNull()
  })
})

describe("a closed tab", () => {
  it("takes its pages along, for ⌘⇧T to give back", () => {
    seed([conversationTab(2), conversationTab(9)])
    writeTabHistory(key(2), { back: [page(1)], forward: [page(3)] })
    store().closeTab(id(2))
    // Dropped as it closed…
    expect(history(2)).toEqual({ back: [], forward: [] })
    // …and kept on the reopen stack.
    const closed = popClosedTab()
    expect(closed?.kind).toBe("conversation")
    expect(
      closed?.kind === "conversation" &&
        closed.history?.back.map((e) => e.conversationId)
    ).toEqual([1])
  })

  it("replaced by another session leaves its pages with the tab, not the stack", () => {
    seed([conversationTab(1)])
    replace(id(1), 2)
    const closed = popClosedTab()
    expect(closed?.kind === "conversation" && closed.history).toBeFalsy()
    expect(history(2)).toEqual({ back: [1], forward: [] })
  })
})

describe("a double-click on a sidebar row", () => {
  it("takes the replacement back, and each tab has its own pages again", () => {
    seed([conversationTab(1), conversationTab(9)])
    writeTabHistory(key(1), { back: [page(4)], forward: [] })
    replace(id(1), 2, false)
    expect(history(2)).toEqual({ back: [4, 1], forward: [] })
    expect(store().undoTabReplacement(2, "claude_code")).toBe(true)
    expect(ids()).toEqual([id(1), id(2), id(9)])
    expect(history(1)).toEqual({ back: [4], forward: [] })
    expect(history(2)).toEqual({ back: [], forward: [] })
  })

  it("has nothing to take back once the tab went back by itself", () => {
    seed([conversationTab(1)])
    replace(id(1), 2, false)
    back(id(2))
    expect(store().undoTabReplacement(2, "claude_code")).toBe(false)
    expect(ids()).toEqual([id(1)])
  })
})

describe("spaces and windows", () => {
  it("keep a history each", () => {
    seed([conversationTab(1)])
    replace(id(1), 2)
    expect(history(2)).toEqual({ back: [1], forward: [] })
    setCurrentTabSet({ kind: "space", spaceId: 4 })
    expect(history(2)).toEqual({ back: [], forward: [] })
    setCurrentTabSet({ kind: "default" })
    expect(history(2)).toEqual({ back: [1], forward: [] })
  })
})
