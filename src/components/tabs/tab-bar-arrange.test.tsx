import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { TabItemInternal } from "@/stores/tab-store"
import type { FolderDetail } from "@/lib/types"

const h = vi.hoisted(() => ({
  openConversations: vi.fn(),
}))

// The strip reads the workspace view for its maximize control, which is not
// under test here: a plain unsplit conversation layout, not maximized.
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
import { useTabStore } from "@/stores/tab-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  SESSION_OPEN_MODE_KEY,
  SORT_HOLDS_KEY,
  useTabArrangeStore,
} from "@/stores/tab-arrangement-store"
import {
  resetForkPlaceholderStore,
  useForkPlaceholderStore,
} from "@/stores/fork-placeholder-store"
import { dragSlotBy, dragSlotTo } from "./strip-drag-test-utils"

function tab(
  id: string,
  folderId: number,
  title: string = id,
  status: TabItemInternal["status"] = "completed"
): TabItemInternal {
  return {
    id,
    kind: "conversation",
    folderId,
    conversationId: Number(id.replace(/\D/g, "")) + folderId * 100,
    agentType: "claude_code",
    title,
    isPinned: true,
    status,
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

function seed(tabs: TabItemInternal[], activeTabId = tabs[0]?.id ?? null) {
  useTabStore.setState({
    rawTabs: tabs,
    tabs,
    activeTabId,
    manualGroups: { groups: {}, members: {} },
  })
}

/** The manual order, as the store holds it. */
const manualOrder = () => useTabStore.getState().rawTabs.map((tab) => tab.id)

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
    </NextIntlClientProvider>
  )
}

const shownIds = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("[data-tab-id]")).map((el) =>
    el.getAttribute("data-tab-id")
  )
const labelKeys = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("[data-tab-group-label]")).map((el) =>
    el.getAttribute("data-tab-group-label")
  )

// Manual order interleaves three folders: a = 1, b = 2, c = 3.
const TABS = [
  tab("a1", 1, "zulu"),
  tab("b1", 2, "mike"),
  tab("a2", 1, "alpha"),
  tab("c1", 3, "kilo"),
  tab("b2", 2, "bravo"),
]

beforeEach(() => {
  window.localStorage.clear()
  useAppWorkspaceStore.setState({
    allFolders: [
      folder(1, "alpha-repo"),
      folder(2, "beta-repo"),
      folder(3, "gamma-repo"),
    ],
    branches: new Map(),
  })
  seed(TABS)
  setView()
})

afterEach(() => cleanup())

function openMenu() {
  const trigger = document.querySelector("[data-tab-arrange-trigger]")!
  fireEvent.keyDown(trigger, { key: "Enter" })
}

describe("TabBar view menu", () => {
  it("offers grouping and sorting as two separate choices", () => {
    renderBar()
    openMenu()
    expect(screen.getByText("Group by")).toBeTruthy()
    expect(screen.getByText("Sort")).toBeTruthy()
    const groupBys = Array.from(
      document.querySelectorAll("[data-tab-group-by]")
    ).map((el) => el.getAttribute("data-tab-group-by"))
    const sorts = Array.from(document.querySelectorAll("[data-tab-sort]")).map(
      (el) => el.getAttribute("data-tab-sort")
    )
    expect(groupBys).toEqual(["none", "folder", "status"])
    expect(sorts).toEqual(["manual", "status", "recent", "name"])
  })

  it("sets each independently and stays open between picks", () => {
    renderBar()
    openMenu()
    fireEvent.click(document.querySelector('[data-tab-group-by="folder"]')!)
    expect(useTabArrangeStore.getState().groupBy).toBe("folder")
    fireEvent.click(document.querySelector('[data-tab-sort="name"]')!)
    expect(useTabArrangeStore.getState().sort).toBe("name")
    expect(useTabArrangeStore.getState().groupBy).toBe("folder")
  })

  it("disables the status sort while grouped by status", () => {
    setView({ groupBy: "status" })
    renderBar()
    openMenu()
    const status = document.querySelector('[data-tab-sort="status"]')!
    expect(status.hasAttribute("data-disabled")).toBe(true)
    expect(status.textContent).toContain("Already grouped by status")
    // Manual is the sort that applies.
    expect(
      document
        .querySelector('[data-tab-sort="manual"]')!
        .getAttribute("data-state")
    ).toBe("checked")
  })
})

describe("TabBar grouped strip", () => {
  it("groups by folder in the saved group order, unplaced folders after", () => {
    setView({ groupBy: "folder", groupOrder: { folder: [3], status: [] } })
    const { container } = renderBar()
    expect(labelKeys(container)).toEqual(["folder-3", "folder-1", "folder-2"])
    expect(shownIds(container)).toEqual(["c1", "a1", "a2", "b1", "b2"])
  })

  it("sorts inside each group without moving the groups", () => {
    setView({ groupBy: "folder", sort: "name" })
    const { container } = renderBar()
    expect(labelKeys(container)).toEqual(["folder-1", "folder-2", "folder-3"])
    expect(shownIds(container)).toEqual(["a2", "a1", "b2", "b1", "c1"])
  })

  it("keeps a collapsed group's label, and its active tab", () => {
    setView({ groupBy: "folder", collapsedRuns: new Set(["folder-1"]) })
    seed(TABS, "a2")
    const { container } = renderBar()
    expect(labelKeys(container)).toEqual(["folder-1", "folder-2", "folder-3"])
    expect(shownIds(container)).toEqual(["a2", "b1", "b2", "c1"])
  })

  it("makes group labels movable whenever there is more than one group", () => {
    setView({ groupBy: "folder", sort: "recent" })
    const { container } = renderBar()
    const label = container.querySelector('[data-tab-group-label="folder-2"]')!
    expect(label.className).toContain("cursor-grab")
    expect(
      label.querySelector("[data-tab-group-toggle]")!.getAttribute("title")
    ).toContain("Drag to move the group")
  })

  it("explains why tabs don't drag under a non-manual sort", () => {
    setView({ groupBy: "folder", sort: "name" })
    const { container } = renderBar()
    const item = container.querySelector('[data-tab-id="a1"]')!
    expect(item.className).not.toContain("cursor-grab")
    expect(
      item.querySelector("[title]")?.getAttribute("title") ?? ""
    ).toContain("Switch Sort to Manual to drag")
  })
})

describe("TabBar reorder write-back", () => {
  it("writes an ungrouped manual drag straight to the manual order", () => {
    const { container } = renderBar()
    dragSlotTo(container, "tab:b2", "tab:a1")
    expect(manualOrder()).toEqual(["b2", "a1", "b1", "a2", "c1"])
    expect(shownIds(container)).toEqual(["b2", "a1", "b1", "a2", "c1"])
  })

  it("writes a drag inside a group back among its group-mates only", () => {
    setView({ groupBy: "folder" })
    const { container } = renderBar()
    // Shown: a1 a2 | b1 b2 | c1 — a2 dragged in front of a1.
    dragSlotTo(container, "tab:a2", "tab:a1")
    const written = manualOrder()
    expect(written).toEqual(["a2", "a1", "b1", "c1", "b2"])
    // Other groups keep their relative order.
    expect(written.filter((id) => id.startsWith("b"))).toEqual(["b1", "b2"])
  })

  it("keeps a tab in its own group: pulled into another, it stops at its edge", () => {
    setView({ groupBy: "folder" })
    const { container } = renderBar()
    // a2 (last of folder 1) pulled in among folder 2's tabs.
    dragSlotTo(container, "tab:a2", "tab:b2")
    expect(manualOrder()).toEqual(["a1", "b1", "a2", "c1", "b2"])
    expect(shownIds(container)).toEqual(["a1", "a2", "b1", "b2", "c1"])
  })

  it("doesn't lift a tab under a non-manual sort", () => {
    setView({ sort: "name" })
    const { container } = renderBar()
    dragSlotBy(container, "tab:a1", 250)
    expect(manualOrder()).toEqual(["a1", "b1", "a2", "c1", "b2"])
    expect(
      container.querySelector("[data-strip-lifted], [data-strip-dragging]")
    ).toBeNull()
  })

  it("drags inside status bands under status grouping", () => {
    seed([
      tab("a1", 1, "one", "in_progress"),
      tab("b1", 2, "two", "completed"),
      tab("a2", 1, "three", "in_progress"),
    ])
    setView({ groupBy: "status", sort: "status" })
    const { container } = renderBar()
    expect(shownIds(container)).toEqual(["a1", "a2", "b1"])
    dragSlotTo(container, "tab:a2", "tab:a1")
    expect(manualOrder()).toEqual(["a2", "a1", "b1"])
  })

  it("moves a whole folder group by its label", () => {
    setView({ groupBy: "folder" })
    const { container } = renderBar()
    // folder-3's label (chip 40 + one tab 100) dragged to the front.
    dragSlotBy(container, "run:folder-3", -(2 * 40 + 4 * 100))
    expect(labelKeys(container)).toEqual(["folder-3", "folder-1", "folder-2"])
    expect(useTabArrangeStore.getState().groupOrder.folder).toEqual([3, 1, 2])
    // The manual order is the tabs' own: untouched.
    expect(manualOrder()).toEqual(["a1", "b1", "a2", "c1", "b2"])
  })
})

describe("TabBar: a fork on its way into a new tab", () => {
  const strip = (container: HTMLElement) =>
    Array.from(
      container.querySelectorAll("[data-tab-id], [data-fork-placeholder]")
    ).map((el) => el.getAttribute("data-tab-id") ?? "forking")

  afterEach(() => resetForkPlaceholderStore())

  it("stands a Forking… tab right after the tab it was forked from", () => {
    seed(TABS, "b1")
    const { container } = renderBar()
    act(() => {
      useForkPlaceholderStore.getState().open("b1")
    })
    expect(strip(container)).toEqual(["a1", "b1", "forking", "a2", "c1", "b2"])
    const placeholder = container.querySelector("[data-fork-placeholder]")!
    expect(placeholder).toHaveTextContent(enMessages.Folder.tabs.forking)
    const tabRole = placeholder.querySelector('[role="tab"]')!
    expect(tabRole).toHaveAttribute("aria-busy", "true")
    expect(tabRole).toHaveAttribute("aria-selected", "false")
    // It is the active tab's neighbour now, and the tab after it is not.
    expect(placeholder).toHaveAttribute("data-adjacent-active", "after")
    expect(container.querySelector('[data-tab-id="a2"]')).not.toHaveAttribute(
      "data-adjacent-active"
    )
  })

  it("goes away when the fork settles", () => {
    seed(TABS, "b1")
    const { container } = renderBar()
    let id = ""
    act(() => {
      id = useForkPlaceholderStore.getState().open("b1")
    })
    expect(strip(container)).toContain("forking")
    act(() => useForkPlaceholderStore.getState().close(id))
    expect(strip(container)).toEqual(["a1", "b1", "a2", "c1", "b2"])
  })

  it("shows nowhere when the tab it came from is not on the strip", () => {
    const { container } = renderBar()
    act(() => {
      useForkPlaceholderStore.getState().open("closed-meanwhile")
    })
    expect(strip(container)).toEqual(["a1", "b1", "a2", "c1", "b2"])
  })
})

describe("TabBar recent-activity drag", () => {
  const BASE = Date.parse("2026-11-01T10:00:00Z")
  // Activity: c1 newest, then b2, b1, a2, a1 (oldest).
  const AT: Record<string, number> = { a1: 1, a2: 2, b1: 3, b2: 4, c1: 5 }
  function conversations(at: Record<string, number>) {
    return TABS.map((t) => ({
      id: t.conversationId!,
      folder_id: t.folderId,
      title: t.title,
      title_locked: false,
      agent_type: "claude_code",
      status: "completed",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: null,
      message_count: 1,
      child_count: 0,
      created_at: new Date(BASE).toISOString(),
      updated_at: new Date(BASE + at[t.id] * 60_000).toISOString(),
      pinned_at: null,
    })) as unknown as ReturnType<
      typeof useAppWorkspaceStore.getState
    >["conversations"]
  }
  const storedHolds = () =>
    JSON.parse(window.localStorage.getItem(SORT_HOLDS_KEY) ?? "{}") as Record<
      string,
      unknown
    >

  beforeEach(() => {
    useAppWorkspaceStore.setState({ conversations: conversations(AT) })
    seed(TABS)
    useTabStore.setState({ tabsHydrated: true })
    setView({ sort: "recent", sortHolds: {} })
  })

  afterEach(() => {
    cleanup()
    useAppWorkspaceStore.setState({ conversations: [] })
    useTabStore.setState({ tabsHydrated: false })
    setView({ sortHolds: {} })
  })

  it("lets its tabs drag", () => {
    const { container } = renderBar()
    const item = container.querySelector('[data-tab-id="a1"]')!
    expect(item.className).toContain("cursor-grab")
  })

  it("holds a dropped tab where it was dropped, without touching the manual order", () => {
    const { container } = renderBar()
    expect(shownIds(container)).toEqual(["c1", "b2", "b1", "a2", "a1"])
    dragSlotTo(container, "tab:a1", "tab:c1")
    expect(shownIds(container)).toEqual(["a1", "c1", "b2", "b1", "a2"])
    expect(manualOrder()).toEqual(["a1", "b1", "a2", "c1", "b2"])
    // Kept with the other tab view prefs, so a restart keeps the order.
    expect(Object.keys(storedHolds())).toEqual(["a1"])
  })

  it("keeps it there while other tabs sort by activity around it", () => {
    const { container } = renderBar()
    dragSlotTo(container, "tab:a1", "tab:b1")
    expect(shownIds(container)).toEqual(["c1", "b2", "a1", "b1", "a2"])
    // b1 gets new activity: to the front, past the held a1.
    act(() =>
      useAppWorkspaceStore.setState({
        conversations: conversations({ ...AT, b1: 10 }),
      })
    )
    expect(shownIds(container)).toEqual(["b1", "c1", "b2", "a1", "a2"])
  })

  it("lets go once the held tab's session has new activity", () => {
    const { container } = renderBar()
    dragSlotTo(container, "tab:c1", "tab:a1")
    expect(shownIds(container)).toEqual(["b2", "b1", "a2", "c1", "a1"])
    act(() =>
      useAppWorkspaceStore.setState({
        conversations: conversations({ ...AT, c1: 20 }),
      })
    )
    expect(shownIds(container)).toEqual(["c1", "b2", "b1", "a2", "a1"])
    expect(useTabArrangeStore.getState().sortHolds).toEqual({})
    expect(storedHolds()).toEqual({})
  })

  it("holds a drag inside a folder group, and keeps a tab out of another group", () => {
    setView({ groupBy: "folder", sort: "recent", sortHolds: {} })
    const { container } = renderBar()
    // Folder 1: a2, a1 · folder 2: b2, b1 · folder 3: c1.
    expect(shownIds(container)).toEqual(["a2", "a1", "b2", "b1", "c1"])
    dragSlotTo(container, "tab:a1", "tab:a2")
    expect(shownIds(container)).toEqual(["a1", "a2", "b2", "b1", "c1"])
    // b1 pulled into folder 1: it stops at its own group's edge.
    dragSlotTo(container, "tab:b1", "tab:a2")
    expect(shownIds(container)).toEqual(["a1", "a2", "b1", "b2", "c1"])
    expect(labelKeys(container)).toEqual(["folder-1", "folder-2", "folder-3"])
    expect(Object.keys(useTabArrangeStore.getState().sortHolds).sort()).toEqual(
      ["a1", "b1"]
    )
  })

  it("forgets the holds when the sort changes", () => {
    const { container } = renderBar()
    dragSlotTo(container, "tab:a1", "tab:c1")
    act(() => useTabArrangeStore.getState().setSort("name"))
    expect(useTabArrangeStore.getState().sortHolds).toEqual({})
  })
})

describe("TabBar: where a session opens", () => {
  it("offers the three choices beside the view and saves the pick", () => {
    useTabArrangeStore.setState({ sessionOpenMode: "smart" })
    renderBar()
    openMenu()
    const modes = Array.from(
      document.querySelectorAll("[data-session-open-mode]")
    ).map((el) => el.getAttribute("data-session-open-mode"))
    expect(modes).toEqual(["smart", "new_tab", "replace"])
    expect(screen.getByText("When you open a session")).toBeTruthy()
    fireEvent.click(
      document.querySelector('[data-session-open-mode="replace"]')!
    )
    expect(useTabArrangeStore.getState().sessionOpenMode).toBe("replace")
    expect(window.localStorage.getItem(SESSION_OPEN_MODE_KEY)).toBe("replace")
  })
})
