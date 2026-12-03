import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  posts: [] as Array<Record<string, unknown>>,
  toastError: vi.fn(),
  desktop: false,
  dropTarget: null as unknown,
  calls: [] as Array<{ command: string; args: unknown }>,
}))

vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(async () => ({ version: 0, items: [] })),
  saveOpenedTabs: vi.fn(async () => ({ accepted: true, version: 1, tabs: [] })),
  getFolderConversation: vi.fn(),
}))
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(),
  onTransportReconnect: vi.fn(),
}))
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { error: h.toastError }),
}))
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  isDesktop: () => h.desktop,
  getShellTransport: () => ({
    call: async (command: string, args?: unknown) => {
      h.calls.push({ command, args })
      return command === "resolve_tab_drop" ? h.dropTarget : null
    },
  }),
}))
vi.mock("@/lib/window-bus", () => ({
  windowBusKey: () => "web-self",
  postWindowMessage: vi.fn(async (message: Record<string, unknown>) => {
    h.posts.push(message)
  }),
}))

import {
  resetTabStore,
  useTabStore,
  type TabItemInternal,
} from "@/stores/tab-store"
import { resetClosedTabStackForTests } from "@/lib/closed-tab-stack"
import { __resetWorkspaceWindowForTests } from "./workspace-window"
import {
  TRANSFER_ACK_TIMEOUT_MS,
  __resetWindowMovesForTests,
  canMoveTabToWindow,
  handleTransferAck,
  moveTabToNewWindow,
  moveTabToWindow,
} from "./window-moves"
import { isOutsideViewport, windowTearOffHandler } from "./tab-drag-out"
import type { TabTearOffRequest } from "./tab-tear-off"
import type { TabTransfer } from "./window-handoff"

const id = (conversationId: number) => `conv-1-claude_code-${conversationId}`
const tab = (conversationId: number): TabItemInternal => ({
  id: id(conversationId),
  kind: "conversation",
  folderId: 1,
  conversationId,
  agentType: "claude_code",
  title: `S${conversationId}`,
  isPinned: true,
})
const ids = () => useTabStore.getState().rawTabs.map((t) => t.id)

function seed(tabs: TabItemInternal[]) {
  useTabStore.setState({
    rawTabs: tabs,
    activeTabId: tabs[0]?.id ?? null,
    tabsHydrated: true,
  })
}

function lastTransfer(): TabTransfer {
  const transfers = h.posts.filter((p) => p.type === "transfer")
  return transfers[transfers.length - 1].transfer as TabTransfer
}

beforeEach(() => {
  h.posts = []
  h.calls = []
  h.desktop = false
  h.dropTarget = null
  h.toastError.mockClear()
  localStorage.clear()
  __resetWorkspaceWindowForTests(null)
  resetTabStore()
  resetClosedTabStackForTests()
})

afterEach(() => {
  __resetWindowMovesForTests()
  __resetWorkspaceWindowForTests()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("moving a tab to another open window", () => {
  it("hands it over, and lets go only once the window has it", () => {
    seed([tab(1), tab(2)])
    expect(moveTabToWindow(id(2), "web-other", { x: 10, y: 20 })).toBe(true)
    expect(h.posts).toContainEqual(
      expect.objectContaining({
        type: "transfer",
        from: "web-self",
        to: "web-other",
        dropPoint: { x: 10, y: 20 },
      })
    )
    // Still here until the other window says it has it.
    expect(ids()).toEqual([id(1), id(2)])
    handleTransferAck(lastTransfer().transferId, true)
    expect(ids()).toEqual([id(1)])
  })

  it("keeps the tab when the move is refused or never answered", () => {
    vi.useFakeTimers()
    seed([tab(1), tab(2)])
    moveTabToWindow(id(2), "web-other")
    handleTransferAck(lastTransfer().transferId, false)
    expect(ids()).toEqual([id(1), id(2)])
    expect(h.toastError).toHaveBeenCalledTimes(1)

    moveTabToWindow(id(2), "web-other")
    vi.advanceTimersByTime(TRANSFER_ACK_TIMEOUT_MS + 1)
    expect(h.toastError).toHaveBeenCalledTimes(2)
    expect(ids()).toEqual([id(1), id(2)])
    // A late answer still completes the move: the other window has it now.
    handleTransferAck(lastTransfer().transferId, true)
    expect(ids()).toEqual([id(1)])
    // And a duplicate answer does nothing.
    handleTransferAck(lastTransfer().transferId, true)
    expect(ids()).toEqual([id(1)])
  })

  it("closes an extra window its last tab left", () => {
    __resetWorkspaceWindowForTests(5)
    const close = vi.spyOn(window, "close").mockImplementation(() => {})
    seed([tab(1)])
    moveTabToWindow(id(1), "web-other")
    handleTransferAck(lastTransfer().transferId, true)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it("does not move drafts", () => {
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
    expect(canMoveTabToWindow("new-1")).toBe(false)
    expect(moveTabToWindow("new-1", "web-other")).toBe(false)
    expect(h.posts).toEqual([])
  })
})

describe("moving a tab to a new browser window", () => {
  it("parks the tab for the new window and opens it with its id", () => {
    seed([tab(1), tab(2)])
    const open = vi
      .spyOn(window, "open")
      .mockImplementation(() => ({}) as Window)
    expect(moveTabToNewWindow(id(2))).toBe(true)
    const url = new URL(String(open.mock.calls[0][0]))
    const win = url.searchParams.get("win")
    expect(win).toMatch(/^[1-9]\d*$/)
    const parked = JSON.parse(
      localStorage.getItem(`workspace:window-handoff:${win}`)!
    ) as TabTransfer
    expect(parked.tabs.map((t) => t.conversationId)).toEqual([2])
    // The tab leaves this window once the new one says it has it.
    expect(ids()).toEqual([id(1), id(2)])
    handleTransferAck(parked.transferId, true)
    expect(ids()).toEqual([id(1)])
  })

  it("keeps the tab when the browser blocks the window", () => {
    seed([tab(1), tab(2)])
    vi.spyOn(window, "open").mockImplementation(() => null)
    expect(moveTabToNewWindow(id(2))).toBe(false)
    expect(h.toastError).toHaveBeenCalledTimes(1)
    expect(ids()).toEqual([id(1), id(2)])
  })
})

function tearOff(over: Partial<TabTearOffRequest> = {}): TabTearOffRequest {
  return {
    kind: "tab",
    tabIds: [id(2)],
    title: "S2",
    stripGroupId: null,
    clientX: -500,
    clientY: -500,
    screenX: 40,
    screenY: 50,
    ...over,
  }
}

describe("a tab released outside its window", () => {
  it("counts only a release clearly past the edge", () => {
    expect(isOutsideViewport(100, 100, 800, 600)).toBe(false)
    expect(isOutsideViewport(-3, 100, 800, 600)).toBe(false)
    expect(isOutsideViewport(-20, 100, 800, 600)).toBe(true)
    expect(isOutsideViewport(100, 640, 800, 600)).toBe(true)
  })

  it("is left to the strip in a browser", () => {
    seed([tab(1), tab(2)])
    expect(windowTearOffHandler.accepts!(tearOff())).toBe(false)
  })

  it("is taken on the desktop for sessions released past the edge", () => {
    h.desktop = true
    seed([tab(1), tab(2)])
    expect(windowTearOffHandler.accepts!(tearOff())).toBe(true)
    // On the edge: an overshoot, not a tear-off.
    expect(
      windowTearOffHandler.accepts!(tearOff({ clientX: -3, clientY: 10 }))
    ).toBe(false)
  })

  it("moves a tab into the window under the pointer, loose", async () => {
    h.desktop = true
    seed([tab(1), tab(2), tab(3)])
    useTabStore.getState().createManualTabGroup(id(2))
    useTabStore
      .getState()
      .addTabToManualGroup(
        id(3),
        useTabStore.getState().manualGroups.members[id(2)]
      )
    h.dropTarget = {
      kind: "window",
      label: "workspace-9",
      clientX: 30,
      clientY: 12,
      scaleFactor: 2,
    }
    windowTearOffHandler.drop(tearOff())
    await vi.waitFor(() =>
      expect(h.posts.some((p) => p.type === "transfer")).toBe(true)
    )
    const sent = lastTransfer()
    expect(sent.tabs.map((t) => t.conversationId)).toEqual([2])
    expect(sent.groups).toBeUndefined()
    expect(h.posts).toContainEqual(
      expect.objectContaining({
        type: "transfer",
        to: "workspace-9",
        dropPoint: { x: 30, y: 12, scale: 2 },
      })
    )
    // Out of its group here once the other window has it; the group keeps
    // the tab that stayed.
    handleTransferAck(sent.transferId, true)
    expect(ids()).toEqual([id(1), id(3)])
    const { manualGroups } = useTabStore.getState()
    expect(manualGroups.members[id(2)]).toBeUndefined()
    expect(manualGroups.members[id(3)]).toBeDefined()
  })

  it("takes a tab group's chip out as the group", async () => {
    h.desktop = true
    seed([tab(1), tab(2), tab(3)])
    const groupId = useTabStore.getState().createManualTabGroup(id(2), {
      name: "Work",
      color: "purple",
    })!
    useTabStore.getState().addTabToManualGroup(id(3), groupId)
    h.dropTarget = { kind: "outside", screenX: 300, screenY: 200 }
    windowTearOffHandler.drop(
      tearOff({ kind: "group", tabIds: [id(2), id(3)], title: "Work" })
    )
    await vi.waitFor(() =>
      expect(h.calls.some((c) => c.command === "open_workspace_window")).toBe(
        true
      )
    )
    const opened = h.calls.find((c) => c.command === "open_workspace_window")!
    const { handoff, at } = opened.args as {
      handoff: TabTransfer
      at: { x: number; y: number }
    }
    expect(at).toEqual({ x: 300, y: 200 })
    expect(handoff.tabs.map((t) => t.conversationId)).toEqual([2, 3])
    expect(handoff.groups).toEqual([
      { name: "Work", color: "purple", collapsed: false, tabs: [0, 1] },
    ])
    // The whole group leaves here once the new window has it.
    handleTransferAck(handoff.transferId, true)
    expect(ids()).toEqual([id(1)])
    expect(useTabStore.getState().manualGroups.groups).toEqual({})
  })
})
