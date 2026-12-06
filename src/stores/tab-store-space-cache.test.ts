import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import * as api from "@/lib/api"
import * as spacesApi from "@/lib/spaces-api"
import { resetClosedTabStackForTests } from "@/lib/closed-tab-stack"
import {
  __resetWorkspaceWindowForTests,
  type TabSetRef,
} from "@/lib/workspace-window"
import { windowTabsKey } from "@/lib/tab-set-backend"
import {
  cachedTabSet,
  fetchTabSet,
  forgetCachedTabSet,
  noteServerTabSet,
  pruneCachedSpaces,
} from "@/lib/tab-set-cache"
import { parkedTabRow, useParkedTabViews } from "./parked-tab-views-store"
import {
  __resetTabViewMountGateForTests,
  useTabViewMountGate,
} from "@/lib/tab-view-mount-gate"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "./app-workspace-store"
import { useFolderTabsStore } from "./folder-tabs-store"
import {
  flushTabSet,
  reloadTabSet,
  resetTabStore,
  useTabStore,
  type TabItemInternal,
} from "./tab-store"
import type { FolderDetail, OpenedTab } from "@/lib/types"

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

vi.mock("@/lib/window-bus", () => ({
  windowBusKey: () => "web-self",
  postWindowMessage: vi.fn(async () => {}),
}))

const folder = (id: number) =>
  ({ id, name: `repo${id}`, path: `/repo${id}` }) as unknown as FolderDetail

const id = (conversationId: number) => `conv-1-claude_code-${conversationId}`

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

const store = () => useTabStore.getState()
const ids = () => store().rawTabs.map((t) => t.id)
const space = (spaceId: number): TabSetRef => ({ kind: "space", spaceId })

function seed(tabs: TabItemInternal[], activeTabId = tabs[0].id) {
  useTabStore.setState({ rawTabs: tabs, activeTabId, tabsHydrated: true })
}

async function hydrate() {
  store().hydrate()
  await vi.waitFor(() => expect(store().tabsHydrated).toBe(true))
}

function onTabSet(ref: TabSetRef, windowId: number | null = null) {
  __resetWorkspaceWindowForTests(windowId, ref)
  resetTabStore()
}

/** Let promise callbacks queued so far run. */
async function settle() {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

/** A promise answered by hand. */
function deferred<T>() {
  let answer: (value: T) => void = () => {}
  const promise = new Promise<T>((resolve) => {
    answer = resolve
  })
  return { promise, answer }
}

const spaceTabs = vi.mocked(spacesApi.listSpaceTabs)
const saveSpace = vi.mocked(spacesApi.saveSpaceTabs)
const lastSave = () => saveSpace.mock.calls[saveSpace.mock.calls.length - 1]

/** Space `n`'s tabs, as the server lists them. */
function serverSpaces(
  sets: Record<number, { version: number; items: OpenedTab[] }>
) {
  spaceTabs.mockImplementation(async (spaceId: number) => {
    const set = sets[spaceId]
    return set
      ? { version: set.version, items: set.items }
      : { version: 0, items: [] }
  })
}

beforeEach(() => {
  localStorage.clear()
  vi.mocked(api.listOpenedTabs).mockReset()
  vi.mocked(api.listOpenedTabs).mockResolvedValue({ version: 0, items: [] })
  vi.mocked(api.saveOpenedTabs).mockClear()
  spaceTabs.mockReset()
  spaceTabs.mockResolvedValue({ version: 0, items: [] })
  saveSpace.mockReset()
  saveSpace.mockResolvedValue({ accepted: true, version: 1, tabs: [] })
  __resetWorkspaceWindowForTests(null)
  resetTabStore()
  __resetTabViewMountGateForTests()
  resetAppWorkspaceStore()
  resetClosedTabStackForTests()
  useFolderTabsStore.setState({ enabled: false, scope: "global" })
  useAppWorkspaceStore.setState({
    folders: [folder(1)],
    allFolders: [folder(1)],
    conversationsLoading: false,
  })
})

afterEach(() => {
  __resetWorkspaceWindowForTests()
  vi.useRealTimers()
})

describe("a space the window has a copy of", () => {
  it("is on screen in the frame of the switch, without asking the server", async () => {
    serverSpaces({
      3: { version: 2, items: [opened(5, { is_active: true })] },
      4: {
        version: 7,
        items: [opened(9), opened(10, { is_active: true, position: 1 })],
      },
    })
    onTabSet(space(3))
    await hydrate()
    await fetchTabSet(space(4))
    spaceTabs.mockClear()

    expect(reloadTabSet(space(4))).toBe(true)
    // Same task: no empty strip in between, nothing read.
    expect(store().tabsHydrated).toBe(true)
    expect(ids()).toEqual([id(9), id(10)])
    expect(store().activeTabId).toBe(id(10))
    expect(spaceTabs).not.toHaveBeenCalled()
    // The remounted runtime effects' hydration has nothing to do.
    store().hydrate()
    await settle()
    expect(spaceTabs).not.toHaveBeenCalled()
    // Its hidden tabs' views are held back for a moment.
    expect(useTabViewMountGate.getState().deferring).toBe(true)
  })

  it("saves against the version of the copy, and a refusal merges", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    serverSpaces({ 4: { version: 7, items: [opened(9)] } })
    onTabSet(space(3))
    await hydrate()
    await fetchTabSet(space(4))
    reloadTabSet(space(4))
    // The copy was behind: another client added 11 at version 8.
    saveSpace.mockResolvedValueOnce({
      accepted: false,
      version: 8,
      tabs: [opened(9), opened(11, { position: 1 })],
    })
    seed([conversationTab(9), conversationTab(12)], id(12))
    store().runSaveEffect()
    await vi.advanceTimersByTimeAsync(600)
    expect(saveSpace.mock.calls[0][0]).toBe(4)
    expect(saveSpace.mock.calls[0][2]).toBe(7)
    await settle()
    // Theirs adopted, ours kept, and pushed again on top of version 8.
    expect(ids()).toEqual(expect.arrayContaining([id(9), id(11), id(12)]))
    saveSpace.mockResolvedValueOnce({
      accepted: true,
      version: 9,
      tabs: [opened(9), opened(11), opened(12)],
    })
    store().runSaveEffect()
    await vi.advanceTimersByTimeAsync(600)
    const last = lastSave()
    expect(last[0]).toBe(4)
    expect(last[2]).toBe(8)
  })

  it("a refetch after the switch brings a copy that fell behind up to date", async () => {
    serverSpaces({ 4: { version: 7, items: [opened(9)] } })
    onTabSet(space(3))
    await hydrate()
    await fetchTabSet(space(4))
    reloadTabSet(space(4))
    expect(ids()).toEqual([id(9)])
    serverSpaces({ 4: { version: 8, items: [opened(9), opened(11)] } })
    await store().refetchTabs()
    expect(ids()).toEqual([id(9), id(11)])
    expect(cachedTabSet(space(4))?.version).toBe(8)
  })

  it("comes back as the window left it", async () => {
    serverSpaces({
      3: { version: 2, items: [opened(5, { is_active: true })] },
      4: { version: 1, items: [opened(9)] },
    })
    onTabSet(space(3))
    await hydrate()
    reloadTabSet(space(4))
    await hydrate()
    spaceTabs.mockClear()
    expect(reloadTabSet(space(3))).toBe(true)
    expect(store().tabsHydrated).toBe(true)
    expect(ids()).toEqual([id(5)])
    expect(spaceTabs).not.toHaveBeenCalled()
  })
})

describe("a switch while a save of the set left is on its way", () => {
  it("does not wait for it, and its answer reaches only the set it is for", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    serverSpaces({
      3: { version: 2, items: [opened(5)] },
      4: { version: 1, items: [opened(9)] },
    })
    onTabSet(space(3))
    await hydrate()
    await fetchTabSet(space(4))
    const save = deferred<{
      accepted: boolean
      version: number
      tabs: OpenedTab[]
    }>()
    saveSpace.mockImplementationOnce(() => save.promise)
    // Space 3 gets a tab; its save is armed, then sent by the flush.
    seed([conversationTab(5), conversationTab(6)], id(6))
    store().runSaveEffect()
    await flushTabSet({ wait: false })
    expect(saveSpace).toHaveBeenCalledTimes(1)
    expect(saveSpace.mock.calls[0][0]).toBe(3)

    reloadTabSet(space(4))
    expect(ids()).toEqual([id(9)])

    // Space 3's save is answered while space 4 is on screen.
    save.answer({
      accepted: true,
      version: 3,
      tabs: [opened(5), opened(6, { position: 1, is_active: true })],
    })
    await settle()
    expect(ids()).toEqual([id(9)])
    expect(cachedTabSet(space(3))?.version).toBe(3)

    // Back on space 3: its tabs as saved, its next save against version 3.
    saveSpace.mockClear()
    reloadTabSet(space(3))
    expect(ids()).toEqual([id(5), id(6)])
    expect(store().activeTabId).toBe(id(6))
    store().runSaveEffect()
    await vi.advanceTimersByTimeAsync(600)
    expect(saveSpace).not.toHaveBeenCalled()
    seed([conversationTab(5), conversationTab(6), conversationTab(7)], id(7))
    store().runSaveEffect()
    await vi.advanceTimersByTimeAsync(600)
    expect(lastSave()[0]).toBe(3)
    expect(lastSave()[2]).toBe(3)
  })

  it("coming back before it is answered shows the change, and pushes it again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    serverSpaces({
      3: { version: 2, items: [opened(5), opened(6, { position: 1 })] },
      4: { version: 1, items: [opened(9)] },
    })
    onTabSet(space(3))
    await hydrate()
    await fetchTabSet(space(4))
    const save = deferred<{
      accepted: boolean
      version: number
      tabs: OpenedTab[]
    }>()
    saveSpace.mockImplementationOnce(() => save.promise)
    // Tab 6 closed on space 3.
    seed([conversationTab(5)], id(5))
    store().runSaveEffect()
    await flushTabSet({ wait: false })
    reloadTabSet(space(4))
    reloadTabSet(space(3))
    // The close is still there, not the server's old set.
    expect(ids()).toEqual([id(5)])

    // Not saved yet as far as the window knows: the save effect pushes it
    // again (against the version the server had).
    saveSpace.mockResolvedValueOnce({
      accepted: false,
      version: 3,
      tabs: [opened(5)],
    })
    store().runSaveEffect()
    await vi.advanceTimersByTimeAsync(600)
    expect(saveSpace).toHaveBeenCalledTimes(2)
    expect(saveSpace.mock.calls[1][2]).toBe(2)
    // The first save lands meanwhile; the second's refusal carries the same
    // set: nothing moves, and the window is at version 3.
    save.answer({ accepted: true, version: 3, tabs: [opened(5)] })
    await settle()
    expect(ids()).toEqual([id(5)])
    // (The save effect React runs after that apply's render.)
    store().runSaveEffect()
    seed([conversationTab(5), conversationTab(8)], id(8))
    store().runSaveEffect()
    await vi.advanceTimersByTimeAsync(600)
    expect(lastSave()[2]).toBe(3)
  })

  it("an answer for the set left never lands in the set on screen, even when refused", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    serverSpaces({
      3: { version: 2, items: [opened(5)] },
      4: { version: 1, items: [opened(9)] },
    })
    onTabSet(space(3))
    await hydrate()
    await fetchTabSet(space(4))
    const save = deferred<{
      accepted: boolean
      version: number
      tabs: OpenedTab[]
    }>()
    saveSpace.mockImplementationOnce(() => save.promise)
    seed([conversationTab(5), conversationTab(6)], id(6))
    store().runSaveEffect()
    await flushTabSet({ wait: false })
    reloadTabSet(space(4))
    save.answer({ accepted: false, version: 5, tabs: [opened(13)] })
    await settle()
    expect(ids()).toEqual([id(9)])
    // Space 3's copy is the server's set now.
    expect(cachedTabSet(space(3))).toMatchObject({ version: 5 })
    expect(cachedTabSet(space(3))?.items.map((t) => t.conversation_id)).toEqual(
      [13]
    )
  })
})

describe("the copies stay current", () => {
  it("a broadcast older than the copy does not walk it back", () => {
    noteServerTabSet(space(4), 5, [opened(9)])
    noteServerTabSet(space(4), 4, [opened(1)])
    noteServerTabSet(space(4), 5, [opened(2)])
    expect(cachedTabSet(space(4))?.items.map((t) => t.conversation_id)).toEqual(
      [9]
    )
    noteServerTabSet(space(4), 6, [opened(3)])
    expect(cachedTabSet(space(4))?.items.map((t) => t.conversation_id)).toEqual(
      [3]
    )
  })

  it("a newer broadcast while the window is elsewhere is what the switch shows", async () => {
    onTabSet(space(3))
    await hydrate()
    noteServerTabSet(space(4), 1, [opened(9)])
    noteServerTabSet(space(4), 2, [
      opened(9),
      opened(10, { position: 1, is_active: true }),
    ])
    reloadTabSet(space(4))
    expect(ids()).toEqual([id(9), id(10)])
    expect(store().activeTabId).toBe(id(10))
  })

  it("a slow read answered after a newer broadcast is dropped", async () => {
    const read = deferred<{ version: number; items: OpenedTab[] }>()
    spaceTabs.mockImplementationOnce(() => read.promise)
    const fetching = fetchTabSet(space(4))
    noteServerTabSet(space(4), 6, [opened(9)])
    read.answer({ version: 5, items: [opened(1)] })
    await fetching
    expect(cachedTabSet(space(4))).toMatchObject({ version: 6 })
  })
})

describe("without a copy", () => {
  it("reads the set as before, and keeps it", async () => {
    serverSpaces({ 4: { version: 3, items: [opened(9)] } })
    onTabSet(space(3))
    await hydrate()
    reloadTabSet(space(4))
    expect(store().tabsHydrated).toBe(false)
    expect(ids()).toEqual([])
    await hydrate()
    expect(ids()).toEqual([id(9)])
    expect(cachedTabSet(space(4))).toMatchObject({ version: 3 })
  })

  it("the Default space of a server without spaces is kept the same way", async () => {
    vi.mocked(api.listOpenedTabs).mockResolvedValue({
      version: 4,
      items: [opened(3, { is_active: true })],
    })
    onTabSet({ kind: "loose", windowId: 41 }, 41)
    await hydrate()
    await fetchTabSet({ kind: "default" })
    expect(spacesApi.listSpaceTabs).not.toHaveBeenCalled()
    vi.mocked(api.listOpenedTabs).mockClear()
    reloadTabSet({ kind: "default" })
    expect(ids()).toEqual([id(3)])
    expect(api.listOpenedTabs).not.toHaveBeenCalled()
  })
})

describe("a window's own untitled set", () => {
  it("comes back from this device at once", async () => {
    localStorage.setItem(
      windowTabsKey("local:w41"),
      JSON.stringify({
        version: 2,
        items: [opened(8, { is_active: true })],
      })
    )
    serverSpaces({ 3: { version: 1, items: [opened(5)] } })
    onTabSet(space(3), 41)
    await hydrate()
    reloadTabSet({ kind: "loose", windowId: 41 })
    expect(store().tabsHydrated).toBe(true)
    expect(ids()).toEqual([id(8)])
    // Never cached: the device record is the set.
    expect(cachedTabSet({ kind: "loose", windowId: 41 })).toBeNull()
  })
})

describe("a deleted space", () => {
  it("is not remembered when the window leaves it without a flush", async () => {
    serverSpaces({ 3: { version: 2, items: [opened(5)] } })
    onTabSet(space(3))
    await hydrate()
    seed([conversationTab(5), conversationTab(6)], id(6))
    reloadTabSet({ kind: "default" }, { remember: false })
    // What the window last showed of it is not kept: only the server's read.
    expect(cachedTabSet(space(3))).toEqual({ version: 2, items: [opened(5)] })
  })
})

describe("the views of a set left (parked)", () => {
  const parkedKeys = () =>
    useParkedTabViews.getState().sets.map((set) => set.key)
  const parkedIds = (key: string) =>
    useParkedTabViews
      .getState()
      .sets.find((set) => set.key === key)
      ?.views.map((view) => view.tab.id) ?? null

  async function onSpaceThree() {
    serverSpaces({
      3: {
        version: 2,
        items: [opened(5), opened(6, { is_active: true, position: 1 })],
      },
      4: { version: 7, items: [opened(9, { is_active: true })] },
      5: { version: 1, items: [opened(11, { is_active: true })] },
    })
    onTabSet(space(3))
    await hydrate()
    await fetchTabSet(space(4))
    await fetchTabSet(space(5))
  }

  it("are kept as the window leaves, the tab in front first", async () => {
    await onSpaceThree()
    reloadTabSet(space(4))
    expect(parkedKeys()).toEqual(["s3"])
    expect(parkedIds("s3")).toEqual([id(6), id(5)])
  })

  it("come back with the very rows the views hold, in the step of the switch", async () => {
    await onSpaceThree()
    const before = store().tabs
    reloadTabSet(space(4))
    // Parked: the row reads as the object the view was given.
    expect(parkedTabRow(id(6))).toBe(before[1])
    reloadTabSet(space(3))
    expect(parkedKeys()).toEqual(["s4"])
    expect(store().tabs[0]).toBe(before[0])
    expect(store().tabs[1]).toBe(before[1])
    expect(store().activeTabId).toBe(id(6))
  })

  it("a session started here as a draft keeps its runtime key", async () => {
    await onSpaceThree()
    useTabStore.setState({
      rawTabs: store().rawTabs.map((tab) =>
        tab.id === id(5) ? { ...tab, runtimeConversationId: -42 } : tab
      ),
    })
    useTabStore.setState({ tabs: store().rawTabs })
    reloadTabSet(space(4))
    // The server changed the row meanwhile (unpinned it): a new row, with
    // the key the view is still on.
    noteServerTabSet(space(3), 3, [
      opened(5, { is_pinned: false }),
      opened(6, { is_active: true, position: 1 }),
    ])
    reloadTabSet(space(3))
    const row = store().rawTabs.find((tab) => tab.id === id(5))
    expect(row?.isPinned).toBe(false)
    expect(row?.runtimeConversationId).toBe(-42)
  })

  it("the space arriving at is never the one that makes room", async () => {
    await onSpaceThree()
    const three = store().tabs
    reloadTabSet(space(4)) // parked: s3
    reloadTabSet(space(5)) // parked: s4, s3
    expect(parkedKeys()).toEqual(["s4", "s3"])
    reloadTabSet(space(3)) // s5 left, s3 back: s4 stays
    expect(parkedKeys()).toEqual(["s5", "s4"])
    // Taken back, not made room with: its views (their rows) are the same.
    expect(store().tabs).toEqual(three)
    expect(store().tabs[1]).toBe(three[1])
    reloadTabSet(space(4)) // s3 left, s4 back: s5 stays
    expect(parkedKeys()).toEqual(["s3", "s5"])
  })

  it("a session closed elsewhere while its space is left goes", async () => {
    await onSpaceThree()
    reloadTabSet(space(4))
    noteServerTabSet(space(3), 5, [opened(6, { is_active: true })])
    expect(parkedIds("s3")).toEqual([id(6)])
  })

  it("a deleted space's views go, and those of a space no longer listed", async () => {
    await onSpaceThree()
    reloadTabSet(space(4))
    reloadTabSet(space(5))
    forgetCachedTabSet(space(4))
    expect(parkedKeys()).toEqual(["s3"])
    pruneCachedSpaces([4, 5])
    expect(parkedKeys()).toEqual([])
  })

  it("a set that is gone (left without a flush) is not parked", async () => {
    await onSpaceThree()
    reloadTabSet(space(4), { remember: false })
    expect(parkedKeys()).toEqual([])
  })

  it("leave the saves alone: the set on screen saves only its own tabs", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await onSpaceThree()
    reloadTabSet(space(4))
    saveSpace.mockClear()
    store().openTab(1, 12, "claude_code", true, "Session 12")
    store().runSaveEffect()
    await vi.advanceTimersByTimeAsync(1000)
    await settle()
    const call = lastSave()
    expect(call?.[0]).toBe(4)
    const saved = (call?.[1] as OpenedTab[]).map((t) => t.conversation_id)
    expect(saved).toEqual([9, 12])
  })
})
