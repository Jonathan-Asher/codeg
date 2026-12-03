import { act, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({ posts: [] as Array<Record<string, unknown>> }))

vi.mock("next-intl", () => {
  const t = (key: string) => key
  return { useTranslations: () => t }
})
vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(async () => ({ version: 0, items: [] })),
  saveOpenedTabs: vi.fn(async () => ({ accepted: true, version: 1, tabs: [] })),
  getFolderConversation: vi.fn(),
}))
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(async () => () => {}),
  onTransportReconnect: vi.fn(),
}))
vi.mock("@/lib/window-bus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/window-bus")>()),
  postWindowMessage: vi.fn(async (message: Record<string, unknown>) => {
    h.posts.push(message)
  }),
}))

import {
  __deliverWindowMessageForTests,
  __resetWindowBusForTests,
  windowBusKey,
} from "@/lib/window-bus"
import {
  __resetWindowRegistryForTests,
  windowShowingConversation,
} from "@/lib/window-registry"
import { __resetWorkspaceWindowForTests } from "@/lib/workspace-window"
import {
  resetTabStore,
  useTabStore,
  type TabItemInternal,
} from "@/stores/tab-store"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import type { FolderDetail } from "@/lib/types"
import type { TabTransfer } from "@/lib/window-handoff"
import { WorkspaceWindowBridge, dropTargetAt } from "./workspace-window-bridge"

const id = (conversationId: number, folderId = 1) =>
  `conv-${folderId}-claude_code-${conversationId}`
const tab = (conversationId: number): TabItemInternal => ({
  id: id(conversationId),
  kind: "conversation",
  folderId: 1,
  conversationId,
  agentType: "claude_code",
  title: `S${conversationId}`,
  isPinned: true,
})
const folder = (fid: number) =>
  ({
    id: fid,
    name: `repo${fid}`,
    path: `/repo${fid}`,
  }) as unknown as FolderDetail
const ids = () => useTabStore.getState().rawTabs.map((t) => t.id)
/** This window's bus address (drawn per page in a browser). */
const self = () => windowBusKey()

function transfer(over: Partial<TabTransfer> = {}): TabTransfer {
  return {
    transferId: "t-9",
    source: "web-other",
    serverKey: "local",
    tabs: [
      {
        folderId: 1,
        conversationId: 9,
        agentType: "claude_code",
        title: "Nine",
        isPinned: true,
        isAnchored: false,
      },
    ],
    split: null,
    activeIndex: 0,
    ...over,
  }
}

async function mount() {
  const view = render(<WorkspaceWindowBridge />)
  // The bus subscription resolves asynchronously.
  await act(async () => {
    await Promise.resolve()
  })
  return view
}

beforeEach(() => {
  h.posts = []
  localStorage.clear()
  __resetWindowBusForTests()
  __resetWindowRegistryForTests()
  __resetWorkspaceWindowForTests(null)
  resetTabStore()
  resetAppWorkspaceStore()
  useAppWorkspaceStore.setState({
    folders: [folder(1), folder(2)],
    allFolders: [folder(1), folder(2)],
    conversationsLoading: false,
    foldersHydrated: true,
  })
  useTabStore.setState({
    rawTabs: [tab(1), tab(2)],
    activeTabId: id(1),
    tabsHydrated: true,
  })
})

afterEach(() => {
  __resetWorkspaceWindowForTests()
})

describe("the window bridge", () => {
  it("says hello and what it shows", async () => {
    await mount()
    expect(h.posts).toContainEqual({ type: "hello", from: self() })
    expect(h.posts).toContainEqual(
      expect.objectContaining({
        type: "presence",
        from: self(),
        serverKey: "local",
        conversations: [
          [1, "claude_code"],
          [2, "claude_code"],
        ],
      })
    )
  })

  it("keeps the other windows' presence for lookups", async () => {
    await mount()
    act(() =>
      __deliverWindowMessageForTests({
        type: "presence",
        from: "workspace-4",
        serverKey: "local",
        scope: "local:w4",
        title: "Other",
        conversations: [[7, "claude_code"]],
      })
    )
    expect(windowShowingConversation("local", 7, "claude_code")?.key).toBe(
      "workspace-4"
    )
    act(() =>
      __deliverWindowMessageForTests({ type: "gone", from: "workspace-4" })
    )
    expect(windowShowingConversation("local", 7, "claude_code")).toBeNull()
  })

  it("takes tabs handed to it and says so", async () => {
    await mount()
    act(() =>
      __deliverWindowMessageForTests({
        type: "transfer",
        from: "web-other",
        to: self(),
        transfer: transfer(),
        dropPoint: null,
      })
    )
    expect(ids()).toEqual([id(1), id(9), id(2)])
    expect(useTabStore.getState().activeTabId).toBe(id(9))
    expect(h.posts).toContainEqual({
      type: "transfer-ack",
      from: self(),
      to: "web-other",
      transferId: "t-9",
      accepted: true,
    })
  })

  it("refuses tabs of another server", async () => {
    await mount()
    act(() =>
      __deliverWindowMessageForTests({
        type: "transfer",
        from: "web-other",
        to: self(),
        transfer: transfer({ serverKey: "remote-3" }),
        dropPoint: null,
      })
    )
    expect(ids()).toEqual([id(1), id(2)])
    expect(h.posts).toContainEqual(
      expect.objectContaining({ type: "transfer-ack", accepted: false })
    )
  })

  it("ignores messages meant for another window", async () => {
    await mount()
    act(() =>
      __deliverWindowMessageForTests({
        type: "transfer",
        from: "web-other",
        to: "web-third",
        transfer: transfer(),
        dropPoint: null,
      })
    )
    expect(ids()).toEqual([id(1), id(2)])
  })

  it("focuses a session another window asked it to", async () => {
    await mount()
    act(() =>
      __deliverWindowMessageForTests({
        type: "focus-conversation",
        from: "web-other",
        to: self(),
        folderId: 1,
        conversationId: 2,
        agentType: "claude_code",
      })
    )
    expect(useTabStore.getState().activeTabId).toBe(id(2))
  })

  it("in an extra window, closes the tabs of a folder closed elsewhere", async () => {
    __resetWorkspaceWindowForTests(5)
    await mount()
    act(() => {
      useTabStore.setState({
        rawTabs: [tab(1), { ...tab(3), id: id(3, 2), folderId: 2 }],
        activeTabId: id(1),
      })
      useAppWorkspaceStore.setState({ folders: [folder(1)] })
    })
    expect(ids()).toEqual([id(1)])
  })
})

describe("where dropped tabs land", () => {
  it("before the strip entry right of the drop, in that strip's group", () => {
    useTabStore.setState({ rawTabs: [tab(1), tab(2)], activeTabId: id(1) })
    document.body.innerHTML = `
      <div data-conv-group-strip="g-2">
        <div data-tab-id="${id(1)}"></div>
        <div data-tab-id="${id(2)}"></div>
      </div>`
    const strip = document.querySelector("[data-conv-group-strip]")!
    const [first, second] = Array.from(strip.querySelectorAll("[data-tab-id]"))
    const box = (left: number) =>
      ({ left, width: 100, top: 0, height: 30 }) as DOMRect
    first.getBoundingClientRect = () => box(0)
    second.getBoundingClientRect = () => box(100)
    document.elementFromPoint = () => first
    expect(dropTargetAt({ x: 120, y: 10 })).toEqual({
      index: 1,
      groupId: "g-2",
    })
    expect(dropTargetAt({ x: 10, y: 10 })).toEqual({ index: 0, groupId: "g-2" })
    expect(dropTargetAt({ x: 260, y: 10 })).toEqual({
      index: 2,
      groupId: "g-2",
    })
    document.elementFromPoint = () => document.body
    expect(dropTargetAt({ x: 10, y: 10 })).toEqual({})
    expect(dropTargetAt(null)).toEqual({})
  })
})
