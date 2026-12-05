import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { TabItemInternal } from "@/stores/tab-store"
import type { FolderDetail } from "@/lib/types"
import type { ManualTabGroups } from "@/lib/manual-tab-groups"

const h = vi.hoisted(() => ({
  openConversations: vi.fn(),
  toast: vi.fn(),
}))
vi.mock("sonner", () => ({
  toast: Object.assign(h.toast, { error: vi.fn(), dismiss: vi.fn() }),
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
import { useTabStore } from "@/stores/tab-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabArrangeStore } from "@/stores/tab-arrangement-store"
import { dragSlotBy, dragSlotTo, layoutStrip } from "./strip-drag-test-utils"
import { setTabTearOffHandler } from "@/lib/tab-tear-off"

function tab(id: string, title = id, isAnchored = false): TabItemInternal {
  return {
    id,
    kind: "conversation",
    folderId: Number(id.replace(/\D/g, "").slice(0, 1)) || 1,
    conversationId: Number(id.replace(/\D/g, "")) + 100,
    agentType: "claude_code",
    title,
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

// Manual order: a1 [Work: b1 b2] c1 [unnamed: d1] e1.
const TABS = ["a1", "b1", "b2", "c1", "d1", "e1"].map((id) => tab(id))
const GROUPS: ManualTabGroups = {
  groups: {
    work: { id: "work", name: "Work", color: "blue", collapsed: false },
    misc: { id: "misc", name: "", color: "green", collapsed: false },
  },
  members: { b1: "work", b2: "work", d1: "misc" },
}

function seed(
  tabs: TabItemInternal[] = TABS,
  manualGroups: ManualTabGroups = GROUPS,
  activeTabId = tabs[0].id
) {
  useTabStore.setState({
    rawTabs: tabs,
    tabs,
    activeTabId,
    manualGroups,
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
    </NextIntlClientProvider>
  )
}

/** The strip as shown: tab ids, and `[name]` for a group's chip. */
const strip = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("[data-strip-slot]")).map((el) => {
    const chip = el.getAttribute("data-manual-group-chip")
    if (chip) return `[${chip}]`
    const label = el.getAttribute("data-tab-group-label")
    return label ? `[${label}]` : el.getAttribute("data-tab-id")
  })
const order = () => useTabStore.getState().rawTabs.map((t) => t.id)
const members = () => useTabStore.getState().manualGroups.members
const groups = () => useTabStore.getState().manualGroups.groups
const chip = (container: HTMLElement, id: string) =>
  container.querySelector<HTMLElement>(
    `[data-manual-group-chip="${id}"] [data-tab-group-toggle]`
  )!
const tabEl = (container: HTMLElement, id: string) =>
  container.querySelector<HTMLElement>(`[data-tab-id="${id}"] [role="tab"]`)!

beforeEach(() => {
  window.localStorage.clear()
  h.toast.mockReset()
  useAppWorkspaceStore.setState({
    allFolders: [folder(1, "alpha-repo")],
    folders: [folder(1, "alpha-repo")],
    branches: new Map(),
  })
  seed()
  setView()
})

afterEach(() => cleanup())

describe("the user's tab groups on the strip", () => {
  it("show as a colored chip ahead of their tabs, the tabs in its color", () => {
    const { container } = renderBar()
    expect(strip(container)).toEqual([
      "a1",
      "[work]",
      "b1",
      "b2",
      "c1",
      "[misc]",
      "d1",
      "e1",
    ])
    expect(chip(container, "work").textContent).toBe("Work")
    expect(chip(container, "work")).toHaveAttribute(
      "aria-label",
      "Collapse Work (2 tabs)"
    )
    // No name: just the color, named for screen readers.
    expect(chip(container, "misc").textContent).toBe("")
    expect(chip(container, "misc")).toHaveAttribute(
      "aria-label",
      "Collapse Unnamed group (1 tabs)"
    )
    const b1 = container.querySelector('[data-tab-id="b1"]')!
    expect(b1.querySelector('[data-tab-accent="group"]')).not.toBeNull()
    const a1 = container.querySelector('[data-tab-id="a1"]')!
    expect(a1.querySelector("[data-tab-accent]")).toBeNull()
  })

  it("fold to their chip on a click, keeping the tab in use", () => {
    seed(TABS, GROUPS, "b2")
    const { container } = renderBar()
    fireEvent.click(chip(container, "work"))
    expect(groups().work.collapsed).toBe(true)
    expect(strip(container)).toEqual([
      "a1",
      "[work]",
      "b2",
      "c1",
      "[misc]",
      "d1",
      "e1",
    ])
    expect(chip(container, "work").textContent).toContain("2")
    fireEvent.click(chip(container, "work"))
    expect(groups().work.collapsed).toBe(false)
  })

  it("step aside while the strip is grouped by folder, and show again after", () => {
    setView({ groupBy: "folder" })
    const { container } = renderBar()
    expect(container.querySelector("[data-manual-group-chip]")).toBeNull()
    act(() => setView({ groupBy: "none" }))
    expect(container.querySelector("[data-manual-group-chip]")).not.toBeNull()
  })
})

describe("the tab menu's group items", () => {
  function menuOf(container: HTMLElement, id: string) {
    fireEvent.contextMenu(tabEl(container, id))
  }

  it("adds a tab to a new group and asks for its name", async () => {
    const { container } = renderBar()
    menuOf(container, "c1")
    fireEvent.click(screen.getByText("Add tab to new group"))
    const id = members().c1
    expect(id).toBeTruthy()
    expect(groups()[id].color).toBe("grey")
    const input = await vi.waitFor(() => {
      const el = container.querySelector<HTMLInputElement>(
        "[data-group-name-input]"
      )
      expect(el).not.toBeNull()
      return el!
    })
    fireEvent.change(input, { target: { value: "Review" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(groups()[id].name).toBe("Review")
    expect(container.querySelector("[data-group-name-input]")).toBeNull()
  })

  it("adds a tab to an existing group, at its end", () => {
    const { container } = renderBar()
    menuOf(container, "e1")
    fireEvent.keyDown(document.querySelector("[data-tab-add-to-group]")!, {
      key: "ArrowRight",
    })
    const options = Array.from(
      document.querySelectorAll("[data-tab-group-option]")
    ).map((el) => el.textContent)
    expect(options).toEqual(["Work", "Unnamed group"])
    fireEvent.click(document.querySelector('[data-tab-group-option="work"]')!)
    expect(members().e1).toBe("work")
    expect(order()).toEqual(["a1", "b1", "b2", "e1", "c1", "d1"])
  })

  it("takes a tab out of its group, to just after it", () => {
    const { container } = renderBar()
    menuOf(container, "b1")
    fireEvent.click(screen.getByText("Remove from group"))
    expect(members().b1).toBeUndefined()
    expect(strip(container).slice(0, 4)).toEqual(["a1", "[work]", "b2", "b1"])
  })

  it("turns automatic grouping off so a new group shows, and says so", () => {
    setView({ groupBy: "folder" })
    const { container } = renderBar()
    menuOf(container, "a1")
    fireEvent.click(screen.getByText("Add tab to new group"))
    expect(useTabArrangeStore.getState().groupBy).toBe("none")
    expect(h.toast).toHaveBeenCalledWith(
      "Group by is now None",
      expect.anything()
    )
    expect(container.querySelector("[data-manual-group-chip]")).not.toBeNull()
  })
})

describe("the chip's menu", () => {
  function chipMenu(container: HTMLElement, id: string) {
    fireEvent.contextMenu(chip(container, id))
  }

  it("recolors, moves, ungroups and closes the group", () => {
    const { container } = renderBar()
    chipMenu(container, "work")
    fireEvent.keyDown(document.querySelector("[data-group-color-menu]")!, {
      key: "ArrowRight",
    })
    fireEvent.click(document.querySelector('[data-group-color="purple"]')!)
    expect(groups().work.color).toBe("purple")

    chipMenu(container, "work")
    fireEvent.click(screen.getByText("Move group right"))
    expect(strip(container).slice(0, 5)).toEqual([
      "a1",
      "c1",
      "[work]",
      "b1",
      "b2",
    ])
    chipMenu(container, "work")
    fireEvent.click(screen.getByText("Move group left"))
    chipMenu(container, "work")
    fireEvent.click(screen.getByText("Move group left"))
    expect(strip(container).slice(0, 3)).toEqual(["[work]", "b1", "b2"])
    chipMenu(container, "work")
    expect(document.querySelector("[data-group-move-left]")).toHaveAttribute(
      "data-disabled"
    )

    fireEvent.click(screen.getByText("Ungroup"))
    expect(groups().work).toBeUndefined()
    expect(order()).toEqual(["b1", "b2", "a1", "c1", "d1", "e1"])

    chipMenu(container, "misc")
    fireEvent.click(screen.getByText("Close group"))
    expect(order()).toEqual(["b1", "b2", "a1", "c1", "e1"])
    expect(groups()).toEqual({})
  })

  it("renames in place from the menu, and Escape keeps the old name", async () => {
    const { container } = renderBar()
    chipMenu(container, "work")
    fireEvent.click(screen.getByText("Rename group"))
    const input = container.querySelector<HTMLInputElement>(
      "[data-group-name-input]"
    )!
    expect(input.value).toBe("Work")
    fireEvent.change(input, { target: { value: "Other" } })
    fireEvent.keyDown(input, { key: "Escape" })
    expect(groups().work.name).toBe("Work")
  })
})

describe("dragging and the groups", () => {
  it("puts a tab dropped between two of a group's tabs into the group", () => {
    const { container } = renderBar()
    dragSlotTo(container, "tab:e1", "tab:b2")
    expect(members().e1).toBe("work")
    expect(order()).toEqual(["a1", "b1", "e1", "b2", "c1", "d1"])
  })

  it("takes a tab dragged out past its group's end out of it", () => {
    const { container } = renderBar()
    // b1 dropped between c1 and the next chip.
    dragSlotTo(container, "tab:b1", "run:manual-misc")
    expect(members().b1).toBeUndefined()
    expect(strip(container)).toEqual([
      "a1",
      "[work]",
      "b2",
      "c1",
      "b1",
      "[misc]",
      "d1",
      "e1",
    ])
  })

  it("says what the drop would do while it is held", async () => {
    const { container } = renderBar()
    const boxes = layoutStrip(container)
    const e1 = boxes.get("tab:e1")!
    const b2 = boxes.get("tab:b2")!
    const el = container.querySelector('[data-strip-slot="tab:e1"]')!
    const at = (x: number) => ({
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      buttons: 1,
      clientX: x,
      clientY: 20,
    })
    const x0 = e1.left + 50
    act(() => {
      fireEvent.pointerDown(el, at(x0))
      fireEvent.pointerMove(window, at(x0 - 10))
      fireEvent.pointerMove(window, at(x0 + (b2.left - e1.left)))
    })
    const badge = await vi.waitFor(() => {
      const found = document.querySelector("[data-tab-drop-badge]")
      expect(found).not.toBeNull()
      return found!
    })
    expect(badge.getAttribute("data-tab-drop-badge")).toBe("join")
    expect(badge.textContent).toBe("Add to Work")
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" })
    })
    expect(document.querySelector("[data-tab-drop-badge]")).toBeNull()
    expect(members().e1).toBeUndefined()
  })

  it("moves a whole group by its chip", () => {
    const { container } = renderBar()
    // [work] b1 b2 (240px) dragged to the front.
    dragSlotBy(container, "run:manual-work", -100)
    expect(strip(container).slice(0, 4)).toEqual(["[work]", "b1", "b2", "a1"])
    expect(order()).toEqual(["b1", "b2", "a1", "c1", "d1", "e1"])
  })

  it("pins a group's tab dropped among the pinned tabs, out of its group", () => {
    seed([tab("p1", "p1", true), ...TABS])
    const { container } = renderBar()
    dragSlotTo(container, "tab:b2", "tab:p1")
    expect(useTabStore.getState().rawTabs[0]).toMatchObject({
      id: "b2",
      isAnchored: true,
    })
    expect(members().b2).toBeUndefined()
  })
})

describe("the keyboard", () => {
  it("moves along tabs and chips with the arrows, from the tab in front", () => {
    const { container } = renderBar()
    const a1 = tabEl(container, "a1")
    expect(a1).toHaveAttribute("tabindex", "0")
    expect(tabEl(container, "b1")).toHaveAttribute("tabindex", "-1")
    a1.focus()
    fireEvent.keyDown(a1, { key: "ArrowRight" })
    expect(document.activeElement).toBe(chip(container, "work"))
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" })
    expect(document.activeElement).toBe(tabEl(container, "b1"))
    fireEvent.keyDown(document.activeElement!, { key: "End" })
    expect(document.activeElement).toBe(tabEl(container, "e1"))
    fireEvent.keyDown(document.activeElement!, { key: "Enter" })
    expect(useTabStore.getState().activeTabId).toBe("e1")
  })

  it("opens a tab's or a chip's menu with Shift+F10", () => {
    const { container } = renderBar()
    const a1 = tabEl(container, "a1")
    a1.focus()
    fireEvent.keyDown(a1, { key: "F10", shiftKey: true })
    expect(screen.getByText("Add tab to new group")).toBeTruthy()
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })

    const work = chip(container, "work")
    work.focus()
    fireEvent.keyDown(work, { key: "ContextMenu" })
    expect(screen.getByText("Move group right")).toBeTruthy()
  })
})

describe("dragging out of the window", () => {
  it("hands the tab to the tear-off handler, and leaves the strip as it was", () => {
    const drop = vi.fn()
    const move = vi.fn()
    const remove = setTabTearOffHandler({ drop, move })
    try {
      const { container } = renderBar()
      // c1 pulled up past the window's top edge and let go there.
      dragSlotBy(container, "tab:c1", 0, -400)
      expect(drop).toHaveBeenCalledTimes(1)
      expect(drop.mock.calls[0][0]).toMatchObject({
        kind: "tab",
        tabIds: ["c1"],
        title: "c1",
        stripGroupId: null,
      })
      expect(move).toHaveBeenCalled()
      expect(order()).toEqual(["a1", "b1", "b2", "c1", "d1", "e1"])

      // A group's chip hands over the whole group.
      dragSlotBy(container, "run:manual-work", 0, -400)
      expect(drop.mock.calls[1][0]).toMatchObject({
        kind: "group",
        tabIds: ["b1", "b2"],
        title: "Work",
      })
    } finally {
      remove()
    }
  })

  it("puts the tab back when nothing takes it", () => {
    const { container } = renderBar()
    dragSlotBy(container, "tab:c1", 0, -400)
    expect(order()).toEqual(["a1", "b1", "b2", "c1", "d1", "e1"])
    expect(members().c1).toBeUndefined()
  })
})
