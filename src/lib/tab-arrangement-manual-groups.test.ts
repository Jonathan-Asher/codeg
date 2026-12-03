import { describe, expect, it } from "vitest"
import {
  arrangeTabs,
  isRunCollapsed,
  shownTabs,
  type ManualGroupsView,
  type TabRun,
} from "./tab-arrangement"

interface T {
  id: string
  folderId: number
  conversationId: number | null
  title: string
  isAnchored?: boolean
}

const tab = (id: string, folderId = 1, isAnchored = false): T => ({
  id,
  folderId,
  conversationId: Number(id.replace(/\D/g, "")) || null,
  title: id,
  ...(isAnchored ? { isAnchored } : {}),
})

const NONE = new Map()
const ids = (list: readonly { id: string }[]) => list.map((t) => t.id)
const runs = (list: TabRun<T>[] | null) =>
  (list ?? []).map((run) =>
    run.kind === "manual"
      ? `${run.groupId}:${ids(run.tabs).join(",")}`
      : run.kind === "loose"
        ? `-:${ids(run.tabs).join(",")}`
        : run.key
  )

// Manual order: e1 g1 z1 g2 e2 h1 — g = group g, h = group h.
const TABS = [
  tab("e1"),
  tab("g1"),
  tab("z1"),
  tab("g2"),
  tab("e2"),
  tab("h1"),
]
const GROUPS: ManualGroupsView = {
  members: { g1: "g", g2: "g", h1: "h" },
  groups: { g: { collapsed: false }, h: { collapsed: true } },
}

describe("the user's groups, grouping off", () => {
  it("shows each group together where its first tab is, tabs of none between", () => {
    const arranged = arrangeTabs(
      TABS,
      { groupBy: "none", sort: "manual" },
      NONE,
      { manualGroups: GROUPS }
    )
    expect(runs(arranged.runs)).toEqual([
      "-:e1",
      "g:g1,g2",
      "-:z1,e2",
      "h:h1",
    ])
    expect(ids(arranged.ordered)).toEqual(["e1", "g1", "g2", "z1", "e2", "h1"])
  })

  it("folds a group by its own flag, keeping the tab in use", () => {
    const arranged = arrangeTabs(
      TABS,
      { groupBy: "none", sort: "manual" },
      NONE,
      { manualGroups: GROUPS }
    )
    const h = arranged.runs!.find((run) => run.key === "manual-h")!
    expect(isRunCollapsed(h, new Set())).toBe(true)
    expect(ids(shownTabs(arranged, new Set(), "e1"))).toEqual([
      "e1",
      "g1",
      "g2",
      "z1",
      "e2",
    ])
    expect(ids(shownTabs(arranged, new Set(), "h1"))).toContain("h1")
    // `collapsedRuns` is the automatic groups' and folds no user's group.
    expect(
      ids(shownTabs(arranged, new Set(["manual-g"]), "e1"))
    ).toContain("g1")
  })

  it("sorted, puts the groups first, each sorted inside, then the rest sorted", () => {
    const arranged = arrangeTabs(
      [tab("e9"), tab("g2"), tab("a1"), tab("g1")],
      { groupBy: "none", sort: "name" },
      NONE,
      {
        manualGroups: {
          members: { g1: "g", g2: "g" },
          groups: { g: { collapsed: false } },
        },
      }
    )
    expect(runs(arranged.runs)).toEqual(["g:g1,g2", "-:a1,e9"])
  })

  it("keeps pinned tabs out of every group, ahead of them", () => {
    const arranged = arrangeTabs(
      [tab("g1"), tab("p1", 1, true), tab("g2")],
      { groupBy: "none", sort: "manual" },
      NONE,
      {
        manualGroups: {
          members: { g1: "g", g2: "g", p1: "g" },
          groups: { g: { collapsed: false } },
        },
      }
    )
    expect(ids(arranged.anchored)).toEqual(["p1"])
    expect(runs(arranged.runs)).toEqual(["g:g1,g2"])
  })

  it("is the plain strip when no tab is in a group, or a group is gone", () => {
    const arranged = arrangeTabs(
      TABS,
      { groupBy: "none", sort: "manual" },
      NONE,
      {
        manualGroups: {
          members: { g1: "gone" },
          groups: {},
        },
      }
    )
    expect(arranged.runs).toBeNull()
    expect(arranged.ordered).toBe(TABS)
  })
})

describe("the user's groups, grouped by folder or status", () => {
  it("are left aside: the automatic groups show", () => {
    const arranged = arrangeTabs(
      [tab("a1", 1), tab("b1", 2), tab("a2", 1)],
      { groupBy: "folder", sort: "manual" },
      NONE,
      {
        manualGroups: {
          members: { a1: "g", b1: "g" },
          groups: { g: { collapsed: true } },
        },
      }
    )
    expect(runs(arranged.runs)).toEqual(["folder-1", "folder-2"])
    expect(ids(shownTabs(arranged, new Set(), "a1"))).toEqual([
      "a1",
      "a2",
      "b1",
    ])
  })
})
