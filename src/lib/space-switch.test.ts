import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const platform = vi.hoisted(() => ({
  desktop: false,
  shellCalls: [] as Array<[string, unknown]>,
  claim: { granted: true, owner: null } as {
    granted: boolean
    owner: string | null
  },
}))
const bus = vi.hoisted(() => ({ posts: [] as unknown[] }))

vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(async () => ({ version: 1, items: [] })),
  saveOpenedTabs: vi.fn(async () => ({ accepted: true, version: 2, tabs: [] })),
  getFolderConversation: vi.fn(),
}))

vi.mock("@/lib/spaces-api", () => ({
  listSpaces: vi.fn(async () => []),
  createSpace: vi.fn(),
  updateSpace: vi.fn(),
  reorderSpaces: vi.fn(),
  deleteSpace: vi.fn(),
  listSpaceTabs: vi.fn(async () => ({ version: 0, items: [] })),
  saveSpaceTabs: vi.fn(async () => ({ accepted: true, version: 1, tabs: [] })),
  appendSpaceTabs: vi.fn(async () => ({})),
}))

vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(),
  onTransportReconnect: vi.fn(),
}))

vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  isDesktop: () => platform.desktop,
  getActiveRemoteConnectionId: () => null,
  getShellTransport: () => ({
    call: vi.fn(async (command: string, args: unknown) => {
      platform.shellCalls.push([command, args])
      if (command === "claim_space_window") {
        // Letting go of every space is always granted, as the app does.
        const { spaceKey } = args as { spaceKey: string | null }
        return spaceKey == null
          ? { granted: true, owner: null }
          : platform.claim
      }
      return null
    }),
  }),
}))

vi.mock("@/lib/window-bus", () => ({
  windowBusKey: () => "main",
  postWindowMessage: vi.fn(async (message: unknown) => {
    bus.posts.push(message)
  }),
}))

import * as api from "@/lib/api"
import * as spacesApi from "@/lib/spaces-api"
import type { Space } from "@/lib/spaces-api"
import type { FolderDetail, OpenedTab } from "@/lib/types"
import {
  __resetWorkspaceWindowForTests,
  currentTabSet,
  subscribeTabSet,
  type TabSetRef,
} from "@/lib/workspace-window"
import {
  __resetWindowThemeForTests,
  windowHasSpaceTint,
} from "@/lib/window-theme"
import {
  manualGroupsKey,
  tabGroupsKey,
  windowTabsKey,
} from "@/lib/tab-set-backend"
import {
  __resetWindowRegistryForTests,
  notePresence,
} from "@/lib/window-registry"
import {
  popClosedTab,
  resetClosedTabStackForTests,
} from "@/lib/closed-tab-stack"
import { __resetWindowMovesForTests } from "@/lib/window-moves"
import {
  __resetTabPreviewForTests,
  cachedTabPreview,
} from "@/lib/space-swipe/tab-preview"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import { resetSpacesStore, useSpacesStore } from "@/stores/spaces-store"
import {
  resetTabStore,
  useTabStore,
  type TabItemInternal,
} from "@/stores/tab-store"
import {
  __resetSpaceSwitchForTests,
  leaveDeletedSpace,
  moveTabsToSpace,
  saveWindowAsSpace,
  spaceBarTabSets,
  stepWindowSpace,
  switchSpaceAtIndex,
  switchWindowToSpace,
  switchWindowToTabSet,
} from "./space-switch"

const id = (conversationId: number) => `conv-1-claude_code-${conversationId}`

function conversationTab(conversationId: number): TabItemInternal {
  return {
    id: id(conversationId),
    kind: "conversation",
    folderId: 1,
    conversationId,
    agentType: "claude_code",
    title: `Session ${conversationId}`,
    isPinned: true,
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

function spaceRow(spaceId: number, over: Partial<Space> = {}): Space {
  return {
    id: spaceId,
    name: `Space ${spaceId}`,
    color: null,
    icon: null,
    sortOrder: spaceId,
    isDefault: false,
    tabsVersion: 0,
    ...over,
  }
}

const store = () => useTabStore.getState()
const ids = () => store().rawTabs.map((t) => t.id)

async function hydrate() {
  store().hydrate()
  await vi.waitFor(() => expect(store().tabsHydrated).toBe(true))
}

function seed(tabs: TabItemInternal[]) {
  useTabStore.setState({
    rawTabs: tabs,
    activeTabId: tabs[0]?.id ?? null,
    tabsHydrated: true,
  })
}

/** Open this page as the window `url` shows, on `tabSet`. */
function asWindow(url: string, windowId: number | null, tabSet?: TabSetRef) {
  window.history.replaceState({}, "", url)
  __resetWorkspaceWindowForTests(windowId, tabSet)
  resetTabStore()
}

function presence(key: string, tabSet: string) {
  notePresence({
    from: key,
    serverKey: "local",
    scope: `local:${tabSet}`,
    tabSet,
    title: key,
    conversations: [],
  })
}

beforeEach(() => {
  platform.desktop = false
  platform.shellCalls = []
  platform.claim = { granted: true, owner: null }
  bus.posts = []
  localStorage.clear()
  vi.mocked(api.listOpenedTabs).mockClear()
  vi.mocked(api.saveOpenedTabs).mockClear()
  vi.mocked(spacesApi.listSpaceTabs).mockReset()
  vi.mocked(spacesApi.listSpaceTabs).mockResolvedValue({
    version: 0,
    items: [],
  })
  vi.mocked(spacesApi.saveSpaceTabs).mockClear()
  vi.mocked(spacesApi.appendSpaceTabs).mockClear()
  vi.mocked(spacesApi.createSpace).mockReset()
  __resetWindowRegistryForTests()
  __resetWindowMovesForTests()
  __resetTabPreviewForTests()
  __resetSpaceSwitchForTests()
  resetClosedTabStackForTests()
  resetSpacesStore()
  resetAppWorkspaceStore()
  useAppWorkspaceStore.setState({
    folders: [{ id: 1, name: "repo", path: "/repo" } as FolderDetail],
    allFolders: [{ id: 1, name: "repo", path: "/repo" } as FolderDetail],
    conversationsLoading: false,
  })
  asWindow("/workspace", null)
})

afterEach(() => {
  __resetWorkspaceWindowForTests()
  window.history.replaceState({}, "", "/")
})

describe("switching a window to a space", () => {
  it("wears the arriving space's color in the same step as its tabs", async () => {
    __resetWindowThemeForTests()
    const colored = spaceRow(3, { color: "#3b82f6;vivid" })
    useSpacesStore.setState({
      supported: true,
      spaces: [spaceRow(1, { isDefault: true }), colored],
    })
    await hydrate()
    const seen: boolean[] = []
    const off = subscribeTabSet(() =>
      // The end of the step that moved the window: before anything renders.
      queueMicrotask(() => seen.push(windowHasSpaceTint()))
    )
    await switchWindowToSpace(colored)
    off()
    expect(seen[0]).toBe(true)
    await switchWindowToSpace(spaceRow(1, { isDefault: true }))
    expect(windowHasSpaceTint()).toBe(false)
    __resetWindowThemeForTests()
    document.documentElement.removeAttribute("style")
  })

  it("claims it, shows it in place and names it in the URL", async () => {
    platform.desktop = true
    await hydrate()
    const outcome = await switchWindowToSpace(spaceRow(3))
    expect(outcome).toEqual({ kind: "switched" })
    expect(currentTabSet()).toEqual({ kind: "space", spaceId: 3 })
    expect(platform.shellCalls).toContainEqual([
      "claim_space_window",
      { serverKey: "local", spaceKey: "s3" },
    ])
    expect(new URLSearchParams(window.location.search).get("space")).toBe("3")
    expect(store().tabsHydrated).toBe(false)

    // The Default space again: a primary window's natural set needs no param.
    await switchWindowToSpace(spaceRow(1, { isDefault: true }))
    expect(currentTabSet()).toEqual({ kind: "default" })
    expect(window.location.search).toBe("")
  })

  it("writes what the window held before it leaves", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      await hydrate()
      seed([conversationTab(5)])
      store().runSaveEffect()
      expect(api.saveOpenedTabs).not.toHaveBeenCalled()
      await switchWindowToSpace(spaceRow(3))
      expect(api.saveOpenedTabs).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(600)
      expect(api.saveOpenedTabs).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps a picture of the strip it leaves, each tab with its session", async () => {
    await hydrate()
    const tab: TabItemInternal = {
      ...conversationTab(5),
      status: "in_progress",
    }
    useTabStore.setState({ rawTabs: [tab], tabs: [tab], activeTabId: tab.id })
    // A dot click, not a swipe: the next swipe back still finds the strip,
    // with the session each tab shows (its status mark is drawn from it).
    await switchWindowToSpace(spaceRow(3))
    expect(cachedTabPreview({ kind: "default" })).toEqual([
      expect.objectContaining({
        title: "Session 5",
        active: true,
        conversationId: 5,
        status: "in_progress",
      }),
    ])
  })

  it("brings forward the window that already shows it, and stays put (desktop)", async () => {
    platform.desktop = true
    platform.claim = { granted: false, owner: "workspace-7" }
    await hydrate()
    const outcome = await switchWindowToSpace(spaceRow(3))
    expect(outcome).toEqual({
      kind: "elsewhere",
      owner: "workspace-7",
      focused: true,
    })
    expect(platform.shellCalls).toContainEqual([
      "focus_workspace_window",
      { label: "workspace-7" },
    ])
    expect(currentTabSet()).toEqual({ kind: "default" })
    expect(store().tabsHydrated).toBe(true)
  })

  it("refuses a space another browser tab shows (web, best effort)", async () => {
    presence("web-other", "s3")
    await hydrate()
    const outcome = await switchWindowToSpace(spaceRow(3))
    expect(outcome).toEqual({
      kind: "elsewhere",
      owner: "web-other",
      focused: false,
    })
    expect(currentTabSet()).toEqual({ kind: "default" })
    // Another space is free.
    expect(await switchWindowToSpace(spaceRow(4))).toEqual({
      kind: "switched",
    })
  })

  it("is a no-op for the space on screen", async () => {
    await hydrate()
    expect(await switchWindowToSpace(spaceRow(1, { isDefault: true }))).toEqual(
      { kind: "same" }
    )
    expect(store().tabsHydrated).toBe(true)
  })

  it("lets an extra window go back to its own set, and no other window's", async () => {
    platform.desktop = true
    asWindow("/workspace?win=41", 41)
    await hydrate()
    await switchWindowToSpace(spaceRow(3))
    expect(new URLSearchParams(window.location.search).get("win")).toBe("41")
    expect(await switchWindowToTabSet({ kind: "loose", windowId: 99 })).toEqual(
      { kind: "unavailable" }
    )
    expect(await switchWindowToTabSet({ kind: "loose", windowId: 41 })).toEqual(
      { kind: "switched" }
    )
    // Letting go of the space it held.
    expect(platform.shellCalls[platform.shellCalls.length - 1]).toEqual([
      "claim_space_window",
      { serverKey: "local", spaceKey: null },
    ])
    expect(window.location.search).toBe("?win=41")
    // The Default space in an extra window is named.
    await switchWindowToTabSet({ kind: "default" })
    expect(new URLSearchParams(window.location.search).get("space")).toBe(
      "default"
    )
  })

  it("⌃1–9 picks the space at that place, and only when there is one", async () => {
    await hydrate()
    expect(switchSpaceAtIndex(0)).toBe(false)
    useSpacesStore
      .getState()
      .applyList([
        spaceRow(1, { isDefault: true, sortOrder: 0 }),
        spaceRow(7, { sortOrder: 1 }),
      ])
    expect(switchSpaceAtIndex(2)).toBe(false)
    expect(switchSpaceAtIndex(1)).toBe(true)
    await vi.waitFor(() =>
      expect(currentTabSet()).toEqual({ kind: "space", spaceId: 7 })
    )
  })
})

describe("stepping through the space bar (⌘⌥← / ⌘⌥→, the swipe)", () => {
  const three = () =>
    useSpacesStore
      .getState()
      .applyList([
        spaceRow(1, { isDefault: true, sortOrder: 0 }),
        spaceRow(7, { sortOrder: 1 }),
        spaceRow(9, { sortOrder: 2 }),
      ])

  it("goes to the next and the previous space, in bar order", async () => {
    await hydrate()
    expect(stepWindowSpace(1, { wrap: true })).toBe(false)
    three()
    expect(stepWindowSpace(1, { wrap: false })).toBe(true)
    await vi.waitFor(() =>
      expect(currentTabSet()).toEqual({ kind: "space", spaceId: 7 })
    )
    expect(stepWindowSpace(-1, { wrap: false })).toBe(true)
    await vi.waitFor(() => expect(currentTabSet()).toEqual({ kind: "default" }))
  })

  it("goes round from either end only when asked to (the keys, not the swipe)", async () => {
    await hydrate()
    three()
    expect(stepWindowSpace(-1, { wrap: false })).toBe(false)
    expect(currentTabSet()).toEqual({ kind: "default" })
    expect(stepWindowSpace(-1, { wrap: true })).toBe(true)
    await vi.waitFor(() =>
      expect(currentTabSet()).toEqual({ kind: "space", spaceId: 9 })
    )
    expect(stepWindowSpace(1, { wrap: false })).toBe(false)
  })

  it("walks on from where a step is heading when pressed again quickly", async () => {
    await hydrate()
    three()
    expect(stepWindowSpace(1, { wrap: false })).toBe(true)
    expect(stepWindowSpace(1, { wrap: false })).toBe(true)
    await vi.waitFor(() =>
      expect(currentTabSet()).toEqual({ kind: "space", spaceId: 9 })
    )
  })

  it("passes over a space another window shows", async () => {
    presence("workspace-4", "s7")
    await hydrate()
    three()
    expect(stepWindowSpace(1, { wrap: false })).toBe(true)
    await vi.waitFor(() =>
      expect(currentTabSet()).toEqual({ kind: "space", spaceId: 9 })
    )
    // Nothing free that way.
    presence("workspace-5", "default")
    expect(stepWindowSpace(-1, { wrap: false })).toBe(false)
  })

  it("puts an extra window's untitled set first, as the bar does", async () => {
    asWindow("/workspace?win=12", 12)
    await hydrate()
    three()
    expect(spaceBarTabSets()).toEqual([
      { kind: "loose", windowId: 12 },
      { kind: "default" },
      { kind: "space", spaceId: 7 },
      { kind: "space", spaceId: 9 },
    ])
    expect(stepWindowSpace(1, { wrap: false })).toBe(true)
    await vi.waitFor(() => expect(currentTabSet()).toEqual({ kind: "default" }))
    // Back: the untitled set is still in the bar while the window is away,
    // as long as it holds tabs; an empty one drops out.
    expect(spaceBarTabSets()[0]).toEqual({ kind: "default" })
  })
})

describe("moving tabs to a space", () => {
  beforeEach(async () => {
    await hydrate()
    seed([conversationTab(5), conversationTab(6)])
  })

  it("hands them to the window that shows it", async () => {
    presence("workspace-9", "s4")
    expect(await moveTabsToSpace([id(5)], spaceRow(4))).toBe("sent")
    expect(spacesApi.appendSpaceTabs).not.toHaveBeenCalled()
    expect(bus.posts).toContainEqual(
      expect.objectContaining({ type: "transfer", to: "workspace-9" })
    )
    // Still here until that window says it has them.
    expect(ids()).toContain(id(5))
  })

  it("adds them to a space no window shows, then lets them go here", async () => {
    expect(await moveTabsToSpace([id(5)], spaceRow(4))).toBe("moved")
    expect(spacesApi.appendSpaceTabs).toHaveBeenCalledWith(4, [
      expect.objectContaining({
        folder_id: 1,
        conversation_id: 5,
        agent_type: "claude_code",
      }),
    ])
    expect(ids()).toEqual([id(6)])
    expect(popClosedTab()).toBeNull()
  })

  it("keeps them here when the server refuses", async () => {
    vi.mocked(spacesApi.appendSpaceTabs).mockRejectedValueOnce(
      new Error("offline")
    )
    await expect(moveTabsToSpace([id(5)], spaceRow(4))).rejects.toThrow()
    expect(ids()).toContain(id(5))
  })

  it("never moves a draft, or to the space on screen", async () => {
    seed([
      {
        id: "new-draft",
        kind: "conversation",
        folderId: 1,
        conversationId: null,
        agentType: "claude_code",
        title: "New",
        isPinned: true,
      },
      conversationTab(5),
    ])
    expect(await moveTabsToSpace(["new-draft"], spaceRow(4))).toBe("refused")
    expect(
      await moveTabsToSpace([id(5)], spaceRow(1, { isDefault: true }))
    ).toBe("refused")
    expect(spacesApi.appendSpaceTabs).not.toHaveBeenCalled()
  })
})

describe("a deleted space", () => {
  // The window had the space in its list: it was deleted while shown.
  beforeEach(() => {
    useSpacesStore
      .getState()
      .applyList([spaceRow(1, { isDefault: true }), spaceRow(3), spaceRow(4)])
  })

  it("sends the window showing it to the Default space, and drops its records", async () => {
    asWindow("/workspace?space=3", null)
    localStorage.setItem(tabGroupsKey("local:s3"), "{}")
    await hydrate()
    await leaveDeletedSpace(3)
    expect(currentTabSet()).toEqual({ kind: "default" })
    expect(localStorage.getItem(tabGroupsKey("local:s3"))).toBeNull()
    // Nothing was written to the space that is gone.
    expect(spacesApi.saveSpaceTabs).not.toHaveBeenCalled()
  })

  it("sends an extra window to its own set while another shows the Default space", async () => {
    platform.desktop = true
    asWindow("/workspace?win=41&space=3", 41)
    await hydrate()
    platform.claim = { granted: false, owner: "main" }
    await leaveDeletedSpace(3)
    expect(currentTabSet()).toEqual({ kind: "loose", windowId: 41 })
    // It did not pull the other window forward.
    expect(
      platform.shellCalls.some(
        ([command]) => command === "focus_workspace_window"
      )
    ).toBe(false)
  })

  it("sends an extra window to the Default space when no other window shows it", async () => {
    platform.desktop = true
    asWindow("/workspace?win=41&space=3", 41)
    await hydrate()
    await leaveDeletedSpace(3)
    expect(currentTabSet()).toEqual({ kind: "default" })
  })

  it("leaves other windows alone", async () => {
    asWindow("/workspace?space=4", null)
    await hydrate()
    await leaveDeletedSpace(3)
    expect(currentTabSet()).toEqual({ kind: "space", spaceId: 4 })
  })
})

describe("a space gone before the window opened on it (a restore, a link)", () => {
  // The first list the window has does not have it.
  beforeEach(() => {
    useSpacesStore
      .getState()
      .applyList([spaceRow(1, { isDefault: true }), spaceRow(4)])
  })

  it("sends an extra window back to its own set, even with the Default space free", async () => {
    platform.desktop = true
    asWindow("/workspace?win=41&space=3", 41)
    localStorage.setItem(tabGroupsKey("local:s3"), "{}")
    await hydrate()
    await leaveDeletedSpace(3)
    expect(currentTabSet()).toEqual({ kind: "loose", windowId: 41 })
    expect(localStorage.getItem(tabGroupsKey("local:s3"))).toBeNull()
    expect(spacesApi.saveSpaceTabs).not.toHaveBeenCalled()
  })

  it("sends a primary window to the Default space, even while another shows it", async () => {
    platform.desktop = true
    asWindow("/workspace?space=3", null)
    await hydrate()
    platform.claim = { granted: false, owner: "workspace-7" }
    await leaveDeletedSpace(3)
    expect(currentTabSet()).toEqual({ kind: "default" })
    expect(
      platform.shellCalls.some(
        ([command]) => command === "focus_workspace_window"
      )
    ).toBe(false)
  })
})

describe("saving an untitled window as a space", () => {
  it("uploads its tabs, carries its layout over and shows the new space", async () => {
    asWindow("/workspace?win=41", 41)
    localStorage.setItem(
      windowTabsKey("local:w41"),
      JSON.stringify({
        version: 2,
        items: [opened(5, { is_active: true }), opened(6, { position: 1 })],
      })
    )
    localStorage.setItem(manualGroupsKey("local:w41"), '{"v":1,"groups":[]}')
    localStorage.setItem(tabGroupsKey("local:w41"), '{"layout":1}')
    await hydrate()
    vi.mocked(spacesApi.createSpace).mockResolvedValue(
      spaceRow(8, { name: "Clients", tabsVersion: 0 })
    )
    const created = await saveWindowAsSpace({ name: "Clients", color: "blue" })
    expect(created.id).toBe(8)
    expect(spacesApi.createSpace).toHaveBeenCalledWith({
      name: "Clients",
      color: "blue",
    })
    const [spaceId, items, expected] = vi.mocked(spacesApi.saveSpaceTabs).mock
      .calls[0]
    expect(spaceId).toBe(8)
    expect(expected).toBe(0)
    expect(items.map((t) => t.conversation_id)).toEqual([5, 6])
    expect(localStorage.getItem(manualGroupsKey("local:s8"))).toBe(
      '{"v":1,"groups":[]}'
    )
    expect(localStorage.getItem(windowTabsKey("local:w41"))).toBeNull()
    expect(currentTabSet()).toEqual({ kind: "space", spaceId: 8 })
    expect(useSpacesStore.getState().spaces.map((s) => s.id)).toContain(8)
  })
})
