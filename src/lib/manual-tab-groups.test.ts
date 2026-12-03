import { describe, expect, it } from "vitest"
import {
  MANUAL_GROUPS_STORAGE_VERSION,
  NO_MANUAL_GROUPS,
  manualGroupOf,
  manualGroupTintVars,
  nextManualGroupColor,
  normalizeManualGroups,
  orderWithGroupMoved,
  orderWithGroupsPermuted,
  orderWithTabAtGroupEnd,
  persistManualGroups,
  readPersistedManualGroups,
  renameManualGroupMember,
  withManualGroupPatch,
  withManualGroupsTogether,
  withNewManualGroup,
  withTabsInManualGroup,
  withoutManualGroup,
  type ManualTabGroup,
  type ManualTabGroups,
} from "./manual-tab-groups"

const group = (
  id: string,
  over: Partial<ManualTabGroup> = {}
): ManualTabGroup => ({
  id,
  name: "",
  color: "blue",
  collapsed: false,
  ...over,
})

/** Two groups: g1 = a, b · g2 = c. */
const TWO: ManualTabGroups = {
  groups: { g1: group("g1", { name: "Work" }), g2: group("g2") },
  members: { a: "g1", b: "g1", c: "g2" },
}

describe("making and changing groups", () => {
  it("creates a group holding the tabs, taken out of any group they were in", () => {
    const next = withNewManualGroup(TWO, group("g3", { color: "red" }), [
      "c",
      "x",
    ])
    expect(next.members).toEqual({ a: "g1", b: "g1", c: "g3", x: "g3" })
    // g2 lost its only tab: it goes.
    expect(Object.keys(next.groups).sort()).toEqual(["g1", "g3"])
    expect(manualGroupOf(next, "x")?.color).toBe("red")
  })

  it("adds and removes tabs; a group left empty goes", () => {
    const added = withTabsInManualGroup(TWO, ["d"], "g2")
    expect(added.members.d).toBe("g2")
    const out = withTabsInManualGroup(added, ["c", "d"], null)
    expect(out.members).toEqual({ a: "g1", b: "g1" })
    expect(out.groups.g2).toBeUndefined()
    // Into a group that doesn't exist: nothing.
    expect(withTabsInManualGroup(TWO, ["a"], "nope")).toBe(TWO)
    // Already there: the same state.
    expect(withTabsInManualGroup(TWO, ["a"], "g1")).toBe(TWO)
  })

  it("renames (trimmed), recolors (palette only), folds and unfolds", () => {
    let next = withManualGroupPatch(TWO, "g2", { name: "  Docs " })
    expect(next.groups.g2.name).toBe("Docs")
    next = withManualGroupPatch(next, "g2", { color: "cyan" })
    expect(next.groups.g2.color).toBe("cyan")
    next = withManualGroupPatch(next, "g2", {
      color: "magenta" as never,
      collapsed: true,
    })
    expect(next.groups.g2).toMatchObject({ color: "cyan", collapsed: true })
    expect(withManualGroupPatch(next, "g2", { collapsed: true })).toBe(next)
    expect(withManualGroupPatch(next, "nope", { name: "x" })).toBe(next)
  })

  it("ungroups: the group goes, its tabs are in none", () => {
    const next = withoutManualGroup(TWO, "g1")
    expect(next.groups.g1).toBeUndefined()
    expect(next.members).toEqual({ c: "g2" })
  })

  it("gives a new group the least used color, in Chrome's order", () => {
    expect(nextManualGroupColor(NO_MANUAL_GROUPS)).toBe("grey")
    const used: ManualTabGroups = {
      groups: {
        g1: group("g1", { color: "grey" }),
        g2: group("g2", { color: "blue" }),
      },
      members: { a: "g1", b: "g2" },
    }
    expect(nextManualGroupColor(used)).toBe("red")
  })

  it("hands a tab's group to the tab that takes its place", () => {
    const next = renameManualGroupMember(TWO, "a", "a2")
    expect(next.members).toEqual({ a2: "g1", b: "g1", c: "g2" })
    expect(renameManualGroupMember(TWO, "zz", "a2")).toBe(TWO)
  })

  it("names each color's tint once, so tabs keep their props", () => {
    expect(manualGroupTintVars("green")).toBe(manualGroupTintVars("green"))
    expect(manualGroupTintVars("green")).toEqual({
      "--folder-title-light": "#188038",
      "--folder-title-dark": "#81c995",
    })
  })
})

describe("what can't stand", () => {
  it("drops closed and pinned tabs, and the groups they leave empty", () => {
    const next = normalizeManualGroups(TWO, {
      isOpen: (id) => id !== "a",
      isAnchored: (id) => id === "c",
    })
    expect(next.members).toEqual({ b: "g1" })
    expect(Object.keys(next.groups)).toEqual(["g1"])
  })

  it("keeps a split tab's second pane in its first pane's group", () => {
    const pairs = { a: { partner: "p" }, c: { partner: "b" } }
    const next = normalizeManualGroups(TWO, { pairs })
    expect(next.members).toEqual({ a: "g1", p: "g1", b: "g2", c: "g2" })
    // A first pane in no group takes its second pane out too.
    const loose = normalizeManualGroups(
      { ...TWO, members: { ...TWO.members, q: "g1" } },
      { pairs: { z: { partner: "q" } } }
    )
    expect(loose.members.q).toBeUndefined()
  })

  it("returns the same state when everything stands", () => {
    expect(
      normalizeManualGroups(TWO, {
        isOpen: () => true,
        isAnchored: () => false,
        pairs: {},
      })
    ).toBe(TWO)
  })
})

describe("a group's tabs stay together in the order", () => {
  const members = { b: "g1", d: "g1", c: "g2" }

  it("draws a group's later tabs back to its first one", () => {
    const tabs = ["a", "b", "c", "d", "e"].map((id) => ({ id }))
    expect(withManualGroupsTogether(tabs, members).map((t) => t.id)).toEqual([
      "a",
      "b",
      "d",
      "c",
      "e",
    ])
    const together = ["a", "b", "d", "c"].map((id) => ({ id }))
    expect(withManualGroupsTogether(together, members)).toBe(together)
  })

  it("puts a tab added to a group right after the group's last tab", () => {
    expect(
      orderWithTabAtGroupEnd(["x", "b", "d", "y"], members, ["x"], "g1")
    ).toEqual(["b", "d", "x", "y"])
    // A split tab moves with both panes.
    expect(
      orderWithTabAtGroupEnd(["x", "x2", "b", "y"], members, ["x", "x2"], "g1")
    ).toEqual(["b", "x", "x2", "y"])
    expect(orderWithTabAtGroupEnd(["b", "d", "x"], members, ["x"], "g1")).toBe(
      null
    )
  })

  it("moves a group past the tab or group beside it", () => {
    const order = ["p", "a", "b", "d", "c", "e"]
    const isAnchored = (id: string) => id === "p"
    expect(
      orderWithGroupMoved(order, members, "g1", -1, { isAnchored })
    ).toEqual(["p", "b", "d", "a", "c", "e"])
    expect(
      orderWithGroupMoved(order, members, "g1", 1, { isAnchored })
    ).toEqual(["p", "a", "c", "b", "d", "e"])
    // Never past the pinned tabs.
    expect(
      orderWithGroupMoved(["p", "b", "d"], members, "g1", -1, { isAnchored })
    ).toBe(null)
    // Sorted: only past another group.
    expect(
      orderWithGroupMoved(["b", "d", "x", "c"], members, "g1", 1, {
        skipLoose: true,
      })
    ).toEqual(["c", "x", "b", "d"])
  })

  it("permutes the groups among their own places", () => {
    expect(
      orderWithGroupsPermuted(["b", "d", "x", "c", "y"], members, ["g2", "g1"])
    ).toEqual(["c", "x", "b", "d", "y"])
    expect(
      orderWithGroupsPermuted(["b", "d", "c"], members, ["g1", "g2"])
    ).toBe(null)
  })
})

describe("stored per server", () => {
  const canonical = (id: string) =>
    id.startsWith("preview") ? null : `conv-${id}`

  it("stores each group with its tabs by restart id, without the tabs a restart drops", () => {
    const state: ManualTabGroups = {
      groups: {
        g1: group("g1", { name: "Work", color: "red", collapsed: true }),
        g2: group("g2"),
      },
      members: { a: "g1", b: "g1", preview1: "g2" },
    }
    expect(persistManualGroups(state, canonical)).toEqual({
      v: MANUAL_GROUPS_STORAGE_VERSION,
      groups: [
        {
          id: "g1",
          name: "Work",
          color: "red",
          collapsed: true,
          tabs: ["conv-a", "conv-b"],
        },
      ],
    })
  })

  it("reads back what it stored", () => {
    const stored = persistManualGroups(TWO, (id) => id)
    const back = readPersistedManualGroups(JSON.parse(JSON.stringify(stored)))
    expect(back).toEqual(TWO)
  })

  it("reads nothing, junk, another version or a record from before groups as no groups", () => {
    for (const value of [
      undefined,
      null,
      "x",
      42,
      [],
      {},
      { v: 2, groups: [] },
      { v: 1 },
      { v: 1, groups: "nope" },
      { v: 1, groups: [] },
    ]) {
      expect(readPersistedManualGroups(value)).toBe(NO_MANUAL_GROUPS)
    }
  })

  it("skips a malformed group or tab, and reads a color it doesn't know as grey", () => {
    const back = readPersistedManualGroups({
      v: 1,
      groups: [
        null,
        { id: "", tabs: ["a"] },
        { id: "g0", tabs: [] },
        { id: "g1", name: 7, color: "teal", tabs: ["a", 3, "", "b"] },
        // A tab can be in one group: the first keeps it.
        {
          id: "g2",
          name: "Docs",
          color: "green",
          collapsed: true,
          tabs: ["a"],
        },
        { id: "g1", tabs: ["c"] },
      ],
    })
    expect(back).toEqual({
      groups: { g1: group("g1", { color: "grey" }) },
      members: { a: "g1", b: "g1" },
    })
  })
})
