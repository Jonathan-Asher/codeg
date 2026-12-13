import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { TabItemInternal } from "@/stores/tab-store"
import type { DbConversationSummary, FolderDetail } from "@/lib/types"
import type { ManualTabGroups } from "@/lib/manual-tab-groups"
import type { SplitTabs } from "@/lib/split-tabs"

const h = vi.hoisted(() => ({
  openConversations: vi.fn(),
  toast: vi.fn(),
  archive: vi.fn((conversationId: number, archived: boolean) => {
    void conversationId
    void archived
    return Promise.resolve()
  }),
}))
vi.mock("sonner", () => ({
  toast: Object.assign(h.toast, { error: vi.fn(), dismiss: vi.fn() }),
}))
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  updateConversationArchived: h.archive,
}))
vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceView: () => ({
    mode: "conversation",
    conversationMaximized: false,
  }),
  useWorkspaceActions: () => ({ toggleConversationMaximized: vi.fn() }),
}))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: null }),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ openConversations: h.openConversations }),
}))

import { TabBar } from "./tab-bar"
import { TabDragGhost } from "./tab-drag-ghost"
import { TabDropBadge } from "./tab-drop-badge"
import { reloadTabSet, useTabStore } from "@/stores/tab-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabArrangeStore } from "@/stores/tab-arrangement-store"
import { dragSlotTo, dragSlotBy, layoutStrip } from "./strip-drag-test-utils"
import { setTabTearOffHandler } from "@/lib/tab-tear-off"

let nextConversation = 500
function tab(id: string, isAnchored = false): TabItemInternal {
  return {
    id,
    kind: "conversation",
    folderId: 1,
    conversationId: nextConversation++,
    agentType: "claude_code",
    title: id,
    isPinned: true,
    status: "completed",
    ...(isAnchored ? { isAnchored: true } : {}),
  }
}

function folder(id: number, name: string): FolderDetail {
  return {
    id,
    name,
    alias: null,
    color: "inherit",
    kind: "regular",
    path: `/tmp/${name}`,
  } as unknown as FolderDetail
}

// The strip: p1 (pinned) a1 [Work: b1 b2] c1 d1 e1, a1 in front.
const IDS = ["p1", "a1", "b1", "b2", "c1", "d1", "e1"]
const GROUPS: ManualTabGroups = {
  groups: {
    work: { id: "work", name: "Work", color: "blue", collapsed: false },
  },
  members: { b1: "work", b2: "work" },
}

function seed(
  opts: {
    ids?: string[]
    groups?: ManualTabGroups
    active?: string
    splitTabs?: SplitTabs
  } = {}
) {
  const tabs = (opts.ids ?? IDS).map((id) => tab(id, id.startsWith("p")))
  useTabStore.setState({
    rawTabs: tabs,
    tabs,
    activeTabId: opts.active ?? "a1",
    manualGroups: opts.groups ?? GROUPS,
    splitTabs: opts.splitTabs ?? {},
    selectedTabIds: [],
    tabsHydrated: true,
  })
}

function setView(
  over: Partial<ReturnType<typeof useTabArrangeStore.getState>> = {}
) {
  useTabArrangeStore.setState({
    groupBy: "none",
    sort: "manual",
    groupOrder: { folder: [], status: [] },
    collapsedRuns: new Set(),
    hydrated: true,
    ...over,
  })
}

function renderBar() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <TabBar />
      <TabDragGhost />
      <TabDropBadge />
    </NextIntlClientProvider>
  )
}

const order = () => useTabStore.getState().rawTabs.map((t) => t.id)
const members = () => useTabStore.getState().manualGroups.members
const active = () => useTabStore.getState().activeTabId
/** The tabs shown selected, in strip order. */
const shownSelected = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[data-selected="true"]')).map((el) =>
    el.getAttribute("data-tab-id")
  )
const tabEl = (container: HTMLElement, id: string) =>
  container.querySelector<HTMLElement>(`[data-tab-id="${id}"] [role="tab"]`)!
const shiftClick = (container: HTMLElement, id: string) =>
  fireEvent.click(tabEl(container, id), { shiftKey: true })
const cmdClick = (container: HTMLElement, id: string) =>
  fireEvent.click(tabEl(container, id), { metaKey: true })

beforeEach(() => {
  window.localStorage.clear()
  h.toast.mockReset()
  h.archive.mockClear()
  useAppWorkspaceStore.setState({
    allFolders: [folder(1, "alpha-repo")],
    folders: [folder(1, "alpha-repo")],
    branches: new Map(),
    conversations: [],
  })
  seed()
  setView()
})

afterEach(() => cleanup())

describe("selecting several tabs", () => {
  it("Shift+click selects the range from the tab in front, across pinned tabs and groups", () => {
    const { container } = renderBar()
    shiftClick(container, "c1")
    expect(shownSelected(container)).toEqual(["a1", "b1", "b2", "c1"])
    // Selecting never switches the tab in front.
    expect(active()).toBe("a1")
    // From the tab in front again, the other way: into the pinned tabs.
    shiftClick(container, "p1")
    expect(shownSelected(container)).toEqual(["p1", "a1"])
  })

  it("leaves out the tabs a folded group hides", () => {
    seed({
      groups: {
        ...GROUPS,
        groups: { work: { ...GROUPS.groups.work, collapsed: true } },
      },
    })
    const { container } = renderBar()
    shiftClick(container, "d1")
    expect(shownSelected(container)).toEqual(["a1", "c1", "d1"])
    expect(useTabStore.getState().selectedTabIds).not.toContain("b1")
  })

  it("counts a split tab as one tab", () => {
    seed({
      ids: ["p1", "a1", "x1", "b1", "b2", "c1"],
      splitTabs: { a1: { partner: "x1", ratio: 0.5, orientation: "row" } },
    })
    const { container } = renderBar()
    shiftClick(container, "c1")
    expect(shownSelected(container)).toEqual(["a1", "b1", "b2", "c1"])
    expect(useTabStore.getState().selectedTabIds).not.toContain("x1")
  })

  it("selects a split tab by a Shift+click on its second half, not focusing that pane", () => {
    seed({
      ids: ["p1", "a1", "b1", "c1", "x1"],
      groups: { groups: {}, members: {} },
      splitTabs: { c1: { partner: "x1", ratio: 0.5, orientation: "row" } },
    })
    const { container } = renderBar()
    fireEvent.click(
      container.querySelector('[data-split-pane-segment="x1"]')!,
      { shiftKey: true }
    )
    expect(shownSelected(container)).toEqual(["a1", "b1", "c1"])
    expect(active()).toBe("a1")
  })

  it("⌘/Ctrl+click adds or removes one tab, and the tab in front stays in", () => {
    const { container } = renderBar()
    cmdClick(container, "c1")
    expect(shownSelected(container)).toEqual(["a1", "c1"])
    cmdClick(container, "e1")
    expect(shownSelected(container)).toEqual(["a1", "c1", "e1"])
    cmdClick(container, "c1")
    expect(shownSelected(container)).toEqual(["a1", "e1"])
    // The anchor stays.
    cmdClick(container, "a1")
    expect(shownSelected(container)).toEqual(["a1", "e1"])
    // Ctrl too; the last other tab out ends the selection.
    fireEvent.click(tabEl(container, "e1"), { ctrlKey: true })
    expect(shownSelected(container)).toEqual([])
    expect(active()).toBe("a1")
  })

  it("⌘/Ctrl+Shift+click adds the range", () => {
    const { container } = renderBar()
    cmdClick(container, "e1")
    fireEvent.click(tabEl(container, "b1"), { shiftKey: true, metaKey: true })
    expect(shownSelected(container)).toEqual(["a1", "b1", "e1"])
  })

  it("a plain click ends the selection and switches", () => {
    const { container } = renderBar()
    shiftClick(container, "c1")
    fireEvent.click(tabEl(container, "b2"))
    expect(shownSelected(container)).toEqual([])
    expect(active()).toBe("b2")
    // On the tab in front too.
    shiftClick(container, "c1")
    fireEvent.click(tabEl(container, "b2"))
    expect(shownSelected(container)).toEqual([])
  })

  it("Escape ends the selection", () => {
    const { container } = renderBar()
    shiftClick(container, "c1")
    // The keyboard stays on the clicked tab.
    expect(document.activeElement).toBe(tabEl(container, "c1"))
    fireEvent.keyDown(tabEl(container, "c1"), { key: "Escape" })
    expect(shownSelected(container)).toEqual([])
    expect(active()).toBe("a1")
  })

  it("ends with a new tab in front, and loses the tabs that close", () => {
    const { container } = renderBar()
    shiftClick(container, "c1")
    act(() => useTabStore.getState().closeTab("b1"))
    expect(shownSelected(container)).toEqual(["a1", "b2", "c1"])
    act(() => useTabStore.getState().switchTab("e1"))
    expect(useTabStore.getState().selectedTabIds).toEqual([])
    expect(shownSelected(container)).toEqual([])
  })

  it("ends when a selected tab folds away in its group, keeping the rest", () => {
    const { container } = renderBar()
    shiftClick(container, "c1")
    act(() =>
      useTabStore.getState().updateManualTabGroup("work", { collapsed: true })
    )
    expect(shownSelected(container)).toEqual(["a1", "c1"])
    expect(useTabStore.getState().selectedTabIds).toEqual(["a1", "c1"])
  })

  it("Shift+→/← extends it from the tab in front, past group chips", () => {
    const { container } = renderBar()
    const a1 = tabEl(container, "a1")
    a1.focus()
    fireEvent.keyDown(a1, { key: "ArrowRight", shiftKey: true })
    expect(shownSelected(container)).toEqual(["a1", "b1"])
    expect(document.activeElement).toBe(tabEl(container, "b1"))
    fireEvent.keyDown(document.activeElement!, {
      key: "ArrowRight",
      shiftKey: true,
    })
    expect(shownSelected(container)).toEqual(["a1", "b1", "b2"])
    fireEvent.keyDown(document.activeElement!, {
      key: "ArrowLeft",
      shiftKey: true,
    })
    expect(shownSelected(container)).toEqual(["a1", "b1"])
    expect(active()).toBe("a1")
  })

  it("starts over on a space switched in", () => {
    renderBar()
    act(() => useTabStore.getState().setTabSelection(["a1", "c1"]))
    act(() => {
      reloadTabSet({ kind: "space", spaceId: 42 })
    })
    expect(useTabStore.getState().selectedTabIds).toEqual([])
    act(() => {
      reloadTabSet({ kind: "default" })
    })
  })
})

describe("the tab menu on a selected tab", () => {
  function select(container: HTMLElement, ...ids: string[]) {
    for (const id of ids) cmdClick(container, id)
  }
  const menuOf = (container: HTMLElement, id: string) =>
    fireEvent.contextMenu(tabEl(container, id))

  it("closes all of them, the one in front last", () => {
    const { container } = renderBar()
    select(container, "c1", "e1")
    menuOf(container, "c1")
    fireEvent.click(screen.getByText("Close 3 tabs"))
    expect(order()).toEqual(["p1", "b1", "b2", "d1"])
    // The tab in front handed over to a neighbour that stays.
    expect(order()).toContain(active())
    expect(useTabStore.getState().selectedTabIds).toEqual([])
  })

  it("keeps the selection when Escape closes the menu", () => {
    const { container } = renderBar()
    select(container, "c1")
    menuOf(container, "c1")
    const item = screen.getByText("Close 2 tabs")
    fireEvent.keyDown(item, { key: "Escape" })
    expect(useTabStore.getState().selectedTabIds).toEqual(["a1", "c1"])
  })

  it("is the single tab's menu on a tab that isn't selected", () => {
    const { container } = renderBar()
    select(container, "c1")
    menuOf(container, "e1")
    expect(screen.queryByText("Close 2 tabs")).toBeNull()
    expect(screen.getByText("Close")).toBeTruthy()
  })

  it("pins them in order, and unpins them once all are pinned", () => {
    const { container } = renderBar()
    select(container, "c1")
    menuOf(container, "c1")
    fireEvent.click(screen.getByText("Pin 2 tabs"))
    expect(order()).toEqual(["p1", "a1", "c1", "b1", "b2", "d1", "e1"])
    const pinned = () =>
      useTabStore
        .getState()
        .rawTabs.filter((t) => t.isAnchored === true)
        .map((t) => t.id)
    expect(pinned()).toEqual(["p1", "a1", "c1"])
    // Still selected: one menu later they come out, in order.
    cleanup()
    const again = renderBar()
    menuOf(again.container, "c1")
    fireEvent.click(screen.getByText("Unpin 2 tabs"))
    expect(pinned()).toEqual(["p1"])
    expect(order()).toEqual(["p1", "a1", "c1", "b1", "b2", "d1", "e1"])
  })

  it("puts them in a new group together", () => {
    const { container } = renderBar()
    select(container, "c1", "e1")
    menuOf(container, "e1")
    fireEvent.click(screen.getByText("Add 3 tabs to new group"))
    const id = members().a1
    expect(id).toBeTruthy()
    expect(id).not.toBe("work")
    expect(members().c1).toBe(id)
    expect(members().e1).toBe(id)
    expect(order()).toEqual(["p1", "a1", "c1", "e1", "b1", "b2", "d1"])
  })

  it("adds them to one of the strip's groups, at its end", () => {
    const { container } = renderBar()
    select(container, "d1")
    menuOf(container, "d1")
    fireEvent.keyDown(
      document.querySelector("[data-tab-selection-add-to-group]")!,
      { key: "ArrowRight" }
    )
    fireEvent.click(
      document.querySelector('[data-tab-selection-group-option="work"]')!
    )
    expect(members().a1).toBe("work")
    expect(members().d1).toBe("work")
    expect(order()).toEqual(["p1", "b1", "b2", "a1", "d1", "c1", "e1"])
  })

  it("closes the others, keeping them and the pinned tabs", () => {
    const { container } = renderBar()
    select(container, "c1")
    menuOf(container, "c1")
    fireEvent.click(screen.getByText("Close Others"))
    expect(order()).toEqual(["p1", "a1", "c1"])
    expect(active()).toBe("a1")
  })

  it("offers moving them to a new window, counting the sessions only", () => {
    // A draft (no session yet) stays in its window.
    const draft: TabItemInternal = {
      ...tab("n1"),
      conversationId: null,
      title: "New",
    }
    const tabs = [...useTabStore.getState().rawTabs, draft]
    useTabStore.setState({ rawTabs: tabs, tabs })
    const { container } = renderBar()
    select(container, "c1", "n1")
    menuOf(container, "c1")
    expect(screen.getByText("Close 3 tabs")).toBeTruthy()
    expect(
      document.querySelector("[data-tab-selection-move-new-window]")
        ?.textContent
    ).toBe("Move 2 Tabs to New Window")
  })

  const conversationOf = (tabId: string) =>
    useTabStore.getState().rawTabs.find((t) => t.id === tabId)!.conversationId!
  const summary = (id: number, over: Partial<DbConversationSummary> = {}) =>
    ({
      id,
      folder_id: 1,
      agent_type: "claude_code",
      kind: "regular",
      status: "completed",
      title: `session ${id}`,
      created_at: "2026-12-01T10:00:00.000Z",
      updated_at: "2026-12-01T10:00:00.000Z",
      pinned_at: null,
      archived_at: null,
      ...over,
    }) as DbConversationSummary

  it("archives their sessions (codeg only), closing their tabs", () => {
    const [a, c] = [conversationOf("a1"), conversationOf("c1")]
    useAppWorkspaceStore.setState({
      conversations: [summary(a), summary(c, { pinned_at: "2026-12-02" })],
    })
    const { container } = renderBar()
    select(container, "c1")
    menuOf(container, "c1")
    fireEvent.click(screen.getByText("Archive 2 sessions"))
    expect(h.archive).toHaveBeenCalledTimes(2)
    expect(h.archive).toHaveBeenCalledWith(a, true)
    expect(h.archive).toHaveBeenCalledWith(c, true)
    // At once: archived, unpinned, and their tabs gone.
    const rows = useAppWorkspaceStore.getState().conversations
    expect(rows.every((row) => row.archived_at != null)).toBe(true)
    expect(rows.every((row) => row.pinned_at == null)).toBe(true)
    expect(order()).toEqual(["p1", "b1", "b2", "d1", "e1"])
  })

  it("unarchives them once every one is archived, keeping their tabs", () => {
    const [a, c] = [conversationOf("a1"), conversationOf("c1")]
    const archivedAt = "2026-12-03T10:00:00.000Z"
    useAppWorkspaceStore.setState({
      conversations: [
        summary(a, { archived_at: archivedAt }),
        summary(c, { archived_at: archivedAt }),
      ],
    })
    const { container } = renderBar()
    select(container, "c1")
    menuOf(container, "c1")
    fireEvent.click(screen.getByText("Unarchive 2 sessions"))
    expect(h.archive).toHaveBeenCalledWith(a, false)
    expect(h.archive).toHaveBeenCalledWith(c, false)
    expect(
      useAppWorkspaceStore
        .getState()
        .conversations.every((row) => row.archived_at == null)
    ).toBe(true)
    expect(order()).toEqual(IDS)
  })

  it("leaves a sub-session out of the archive item", () => {
    const [a, c] = [conversationOf("a1"), conversationOf("c1")]
    useAppWorkspaceStore.setState({
      conversations: [summary(a), summary(c, { parent_id: a })],
    })
    const { container } = renderBar()
    select(container, "c1")
    menuOf(container, "c1")
    expect(
      document.querySelector("[data-tab-selection-archive]")?.textContent
    ).toBe("Archive session")
  })
})

describe("dragging selected tabs", () => {
  it("drags them together: they land in order where it is dropped", () => {
    const { container } = renderBar()
    cmdClick(container, "c1")
    dragSlotTo(container, "tab:c1", "tab:e1")
    expect(order()).toEqual(["p1", "b1", "b2", "d1", "a1", "c1", "e1"])
    // Still selected after the drop.
    expect(shownSelected(container)).toEqual(["a1", "c1"])
  })

  it("takes them into the group it is dropped in", () => {
    const { container } = renderBar()
    cmdClick(container, "e1")
    dragSlotTo(container, "tab:e1", "tab:b2")
    expect(order()).toEqual(["p1", "b1", "a1", "e1", "b2", "c1", "d1"])
    expect(members().a1).toBe("work")
    expect(members().e1).toBe("work")
  })

  it("pins them all when dropped among the pinned tabs", () => {
    const { container } = renderBar()
    cmdClick(container, "c1")
    dragSlotTo(container, "tab:c1", "tab:p1")
    expect(order().slice(0, 3)).toEqual(["a1", "c1", "p1"])
    const st = useTabStore.getState()
    expect(
      st.rawTabs.filter((t) => t.isAnchored === true).map((t) => t.id)
    ).toEqual(["a1", "c1", "p1"])
  })

  it("gathers them beside the dragged one even where it started", () => {
    const { container } = renderBar()
    cmdClick(container, "e1")
    dragSlotBy(container, "tab:a1", 10)
    expect(order()).toEqual(["p1", "a1", "e1", "b1", "b2", "c1", "d1"])
  })

  it("dims the ones taken along while dragging, and says how many go", async () => {
    const { container } = renderBar()
    cmdClick(container, "c1")
    const boxes = layoutStrip(container)
    const box = boxes.get("tab:c1")!
    const el = container.querySelector('[data-strip-slot="tab:c1"]')!
    const at = (x: number) => ({
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      buttons: 1,
      clientX: x,
      clientY: 20,
    })
    const x0 = box.left + box.width / 2
    act(() => {
      fireEvent.pointerDown(el, at(x0))
    })
    act(() => {
      fireEvent.pointerMove(window, at(x0 + 8))
    })
    expect(
      container
        .querySelector('[data-strip-slot="tab:a1"]')!
        .hasAttribute("data-strip-along")
    ).toBe(true)
    await vi.waitFor(() =>
      expect(
        document.querySelector("[data-tab-drop-badge]")?.textContent
      ).toContain("2 tabs")
    )
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" })
    })
    expect(
      container
        .querySelector('[data-strip-slot="tab:a1"]')!
        .hasAttribute("data-strip-along")
    ).toBe(false)
    expect(order()).toEqual(IDS)
  })

  it("moves only the dragged tab while the strip is grouped", () => {
    setView({ groupBy: "folder" })
    seed({ groups: { groups: {}, members: {} } })
    const { container } = renderBar()
    cmdClick(container, "c1")
    dragSlotTo(container, "tab:c1", "tab:e1")
    expect(order().indexOf("a1")).toBe(1)
  })

  it("hands them all to the tear-off handler, as loose tabs in strip order", () => {
    const drop = vi.fn()
    const remove = setTabTearOffHandler({ drop })
    try {
      const { container } = renderBar()
      cmdClick(container, "e1")
      cmdClick(container, "b1")
      dragSlotBy(container, "tab:e1", 0, -400)
      expect(drop).toHaveBeenCalledTimes(1)
      expect(drop.mock.calls[0][0]).toMatchObject({
        kind: "tab",
        tabIds: ["a1", "b1", "e1"],
        title: "3 tabs",
      })
      expect(order()).toEqual(IDS)
    } finally {
      remove()
    }
  })

  it("keeps a group's first tab where it is when it is dragged out before the group's chip", () => {
    const { container } = renderBar()
    dragSlotTo(container, "tab:b1", "run:manual-work")
    expect(order()).toEqual(IDS)
    expect(members().b1).toBeUndefined()
    expect(members().b2).toBe("work")
  })

  it("drags a single tab as before when it isn't selected", () => {
    const { container } = renderBar()
    cmdClick(container, "c1")
    dragSlotTo(container, "tab:d1", "tab:a1")
    expect(order()).toEqual(["p1", "d1", "a1", "b1", "b2", "c1", "e1"])
  })
})

describe("closing the selection (⌘W)", () => {
  it("closes the selected tabs, and says false with none", () => {
    renderBar()
    expect(useTabStore.getState().closeSelectedTabs()).toBe(false)
    expect(order()).toEqual(IDS)
    act(() => useTabStore.getState().setTabSelection(["a1", "b2", "d1"]))
    let closed = false
    act(() => {
      closed = useTabStore.getState().closeSelectedTabs()
    })
    expect(closed).toBe(true)
    expect(order()).toEqual(["p1", "b1", "c1", "e1"])
    expect(useTabStore.getState().selectedTabIds).toEqual([])
  })

  it("closes a selected split tab as one", () => {
    seed({
      ids: ["p1", "a1", "b1", "x1", "c1"],
      groups: { groups: {}, members: {} },
      splitTabs: { b1: { partner: "x1", ratio: 0.5, orientation: "row" } },
    })
    renderBar()
    act(() => useTabStore.getState().setTabSelection(["a1", "b1"]))
    act(() => {
      useTabStore.getState().closeSelectedTabs()
    })
    expect(order()).toEqual(["p1", "c1"])
  })
})
