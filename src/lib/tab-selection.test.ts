import { describe, expect, it } from "vitest"
import {
  normalizeSelection,
  sameSelection,
  selectRangeTo,
  selectionInOrder,
  selectionRange,
  toggleSelected,
} from "./tab-selection"

// A strip as shown: two pinned tabs, a loose tab, a group's two tabs, and
// the rest. The order is all these functions see.
const ORDER = ["p1", "p2", "a1", "b1", "b2", "c1", "d1"]

describe("selectionRange", () => {
  it("runs from the anchor to the target, either way, both included", () => {
    expect(selectionRange(ORDER, "a1", "c1")).toEqual(["a1", "b1", "b2", "c1"])
    expect(selectionRange(ORDER, "c1", "p2")).toEqual([
      "p2",
      "a1",
      "b1",
      "b2",
      "c1",
    ])
    expect(selectionRange(ORDER, "b1", "b1")).toEqual(["b1"])
  })

  it("is empty without an anchor or a target on the strip", () => {
    expect(selectionRange(ORDER, null, "c1")).toEqual([])
    expect(selectionRange(ORDER, "zz", "c1")).toEqual([])
    expect(selectionRange(ORDER, "a1", "zz")).toEqual([])
  })
})

describe("normalizeSelection", () => {
  it("keeps the anchor in, drops duplicates, and one tab is none", () => {
    expect(normalizeSelection(["c1", "b1", "c1"], "a1")).toEqual([
      "a1",
      "c1",
      "b1",
    ])
    expect(normalizeSelection(["a1"], "a1")).toEqual([])
    expect(normalizeSelection([], "a1")).toEqual([])
  })
})

describe("selectRangeTo (Shift+click)", () => {
  it("replaces the selection with the range from the anchor", () => {
    expect(selectRangeTo(["a1", "d1"], ORDER, "a1", "b2")).toEqual([
      "a1",
      "b1",
      "b2",
    ])
  })

  it("adds the range with ⌘/Ctrl held too", () => {
    expect(selectRangeTo(["a1", "d1"], ORDER, "a1", "b1", true)).toEqual([
      "a1",
      "d1",
      "b1",
    ])
  })

  it("selects nothing on the anchor itself", () => {
    expect(selectRangeTo(["a1", "c1"], ORDER, "a1", "a1")).toEqual([])
  })
})

describe("toggleSelected (⌘/Ctrl+click)", () => {
  it("adds a tab, with the anchor", () => {
    expect(toggleSelected([], "a1", "c1")).toEqual(["a1", "c1"])
    expect(toggleSelected(["a1", "c1"], "a1", "p1")).toEqual(["a1", "c1", "p1"])
  })

  it("takes a tab out, and the last one out ends the selection", () => {
    expect(toggleSelected(["a1", "c1", "p1"], "a1", "c1")).toEqual(["a1", "p1"])
    expect(toggleSelected(["a1", "c1"], "a1", "c1")).toEqual([])
  })

  it("leaves the anchor where it is", () => {
    expect(toggleSelected(["a1", "c1"], "a1", "a1")).toEqual(["a1", "c1"])
    expect(toggleSelected([], "a1", "a1")).toEqual([])
  })
})

describe("selectionInOrder", () => {
  it("lists the selected tabs in strip order, leaving out what isn't shown", () => {
    expect(selectionInOrder(ORDER, ["c1", "zz", "p1", "a1"])).toEqual([
      "p1",
      "a1",
      "c1",
    ])
    expect(selectionInOrder(ORDER, [])).toEqual([])
  })
})

describe("sameSelection", () => {
  it("compares entries and their order", () => {
    expect(sameSelection(["a1", "b1"], ["a1", "b1"])).toBe(true)
    expect(sameSelection(["a1", "b1"], ["b1", "a1"])).toBe(false)
    expect(sameSelection(["a1"], ["a1", "b1"])).toBe(false)
  })
})
