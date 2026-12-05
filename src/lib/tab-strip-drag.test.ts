import { describe, expect, it } from "vitest"
import {
  gapAnchor,
  gapPositions,
  laneOrderAfterDrop,
  orderAfterDrop,
  planRunDrag,
  planTabDrag,
  slotShifts,
  type SlotBox,
  type StripDragRules,
  type StripSlot,
} from "./tab-strip-drag"

/**
 * A strip row: `p:x` a pinned tab (60px), `t:x` a tab (100px), `t:x@g` a tab
 * in group g, `c:g` group g's chip (40px), `cz:g` a folded group's chip,
 * `t:x@g!` a tab of a folded group, `t:x#r` a tab in run r (automatic
 * grouping), `c#r` run r's label, `o:x` a fork placeholder (100px).
 */
function row(...spec: string[]): { slots: StripSlot[]; boxes: SlotBox[] } {
  const slots: StripSlot[] = []
  const boxes: SlotBox[] = []
  let x = 0
  for (const s of spec) {
    let slot: StripSlot
    let width = 100
    if (s.startsWith("p:")) {
      slot = {
        key: s,
        kind: "tab",
        tabId: s.slice(2),
        anchored: true,
        runKey: "anchored",
      }
      width = 60
    } else if (s.startsWith("c#")) {
      slot = { key: s, kind: "chip", runKey: s.slice(2) }
      width = 40
    } else if (s.startsWith("c:") || s.startsWith("cz:")) {
      const id = s.slice(s.indexOf(":") + 1)
      slot = {
        key: s,
        kind: "chip",
        runKey: `manual-${id}`,
        manualGroupId: id,
        collapsed: s.startsWith("cz:"),
      }
      width = 40
    } else if (s.startsWith("o:")) {
      slot = { key: s, kind: "other" }
    } else {
      const body = s.slice(2)
      const [idAndGroup, run] = body.split("#")
      const folded = idAndGroup.endsWith("!")
      const [id, group] = idAndGroup.replace("!", "").split("@")
      slot = {
        key: s,
        kind: "tab",
        tabId: id,
        runKey: run ?? (group ? `manual-${group}` : "loose"),
        manualGroupId: group,
        collapsed: folded || undefined,
      }
    }
    slots.push(slot)
    boxes.push({ left: x, width })
    x += width
  }
  return { slots, boxes }
}

const FREE: StripDragRules = { free: true, tabsDrag: true }
const LANES: StripDragRules = { free: false, tabsDrag: true }
const SORTED: StripDragRules = { free: false, tabsDrag: false }

describe("gap positions", () => {
  it("are where the remaining slots would start, the lifted one taken out", () => {
    const { boxes } = row("t:a", "t:b", "t:c", "c:g", "t:d@g")
    // b lifted: a at 0, c at 100, the chip at 200, d at 240, the end at 340.
    expect(gapPositions(boxes, 1, 1)).toEqual([0, 100, 200, 240, 340])
    // The chip and its tab lifted together.
    expect(gapPositions(boxes, 3, 2)).toEqual([0, 100, 200, 300])
  })
})

describe("dropping a tab, grouping off and the manual sort", () => {
  it("goes to the nearest gap, and changes nothing where it rests", () => {
    const { slots, boxes } = row("t:a", "t:b", "t:c", "t:d")
    const at = (left: number) => planTabDrag(slots, boxes, 1, left, FREE)
    expect(at(100)).toMatchObject({
      target: { gap: 1, anchored: false, groupId: null },
      changed: false,
    })
    // Half a neighbour past it: their places trade.
    expect(at(151).target.gap).toBe(2)
    expect(at(149).target.gap).toBe(1)
    expect(at(260)).toMatchObject({ target: { gap: 3 }, changed: true })
    expect(at(-40).target.gap).toBe(0)
  })

  it("joins a group between two of its tabs, or right after its chip", () => {
    const { slots, boxes } = row("t:a", "c:g", "t:b@g", "t:c@g", "t:d")
    // a lifted: chip at 0, b at 40, c at 140, d at 240.
    const plan = (left: number) => planTabDrag(slots, boxes, 0, left, FREE)
    expect(plan(140).target).toEqual({ gap: 2, anchored: false, groupId: "g" })
    expect(plan(40).target).toEqual({ gap: 1, anchored: false, groupId: "g" })
    // Before the chip: still out of the group.
    expect(plan(0).target).toEqual({ gap: 0, anchored: false, groupId: null })
  })

  it("at a group's end, joins it while its left edge is inside, and stays out past it", () => {
    const { slots, boxes } = row("c:g", "t:b@g", "t:c@g", "t:d", "t:e")
    // e lifted: the gap after c (and before d) is at 240.
    const plan = (left: number) => planTabDrag(slots, boxes, 4, left, FREE)
    expect(plan(230).target).toEqual({ gap: 3, anchored: false, groupId: "g" })
    expect(plan(250).target).toEqual({ gap: 3, anchored: false, groupId: null })
  })

  it("leaves a group's last tab in it when picked up, and takes it out a little way past the edge", () => {
    const { slots, boxes } = row("c:g", "t:b@g", "t:c@g", "t:d")
    // c lifted; its own gap is at 140, the next slot (d) is 100 wide.
    const plan = (left: number) => planTabDrag(slots, boxes, 2, left, FREE)
    expect(plan(140)).toMatchObject({ changed: false })
    expect(plan(160).target.groupId).toBe("g")
    expect(plan(170)).toMatchObject({
      target: { gap: 2, groupId: null },
      changed: true,
    })
  })

  it("leaves the tab after a group out of it when picked up", () => {
    const { slots, boxes } = row("c:g", "t:b@g", "t:d", "t:e")
    // d lifted, resting right after the group's last tab.
    const plan = (left: number) => planTabDrag(slots, boxes, 2, left, FREE)
    expect(plan(140)).toMatchObject({ changed: false })
    expect(plan(130).target.groupId).toBe(null)
    expect(plan(110)).toMatchObject({
      target: { gap: 2, groupId: "g" },
      changed: true,
    })
  })

  it("takes no tab into a folded group", () => {
    // A folded group showing its active tab.
    const { slots, boxes } = row("t:a", "cz:g", "t:b@g!", "t:d")
    const plan = (left: number) => planTabDrag(slots, boxes, 0, left, FREE)
    // Between the chip and its shown tab: no gap; past it, out of the group.
    expect(plan(40).target.gap).not.toBe(1)
    expect(plan(140).target).toEqual({ gap: 2, anchored: false, groupId: null })
    // A folded group showing nothing: right after its chip is past it.
    const bare = row("t:a", "cz:g", "t:d")
    expect(planTabDrag(bare.slots, bare.boxes, 0, 40, FREE).target).toEqual({
      gap: 1,
      anchored: false,
      groupId: null,
    })
  })
})

describe("dropping a tab among the pinned tabs", () => {
  const { slots, boxes } = row("p:x", "p:y", "t:a", "t:b", "t:c")

  it("pins a tab dropped among them, where it was dropped", () => {
    // b lifted: x at 0, y at 60, a at 120.
    const plan = (left: number) => planTabDrag(slots, boxes, 3, left, FREE)
    expect(plan(55).target).toEqual({ gap: 1, anchored: true, groupId: null })
    expect(plan(0).target).toEqual({ gap: 0, anchored: true, groupId: null })
    // At the run's edge: pinned while its left edge is inside the run.
    expect(plan(110).target).toEqual({ gap: 2, anchored: true, groupId: null })
    expect(plan(125).target).toEqual({ gap: 2, anchored: false, groupId: null })
  })

  it("unpins a pinned tab dropped among the rest", () => {
    const plan = (left: number) => planTabDrag(slots, boxes, 0, left, FREE)
    expect(plan(0)).toMatchObject({ changed: false })
    expect(plan(170).target).toEqual({ gap: 2, anchored: false, groupId: null })
    expect(plan(330).target).toEqual({ gap: 4, anchored: false, groupId: null })
  })

  it("can't pin by dragging to the front of a strip with no pinned tab", () => {
    const plain = row("t:a", "t:b")
    expect(planTabDrag(plain.slots, plain.boxes, 1, -50, FREE).target).toEqual({
      gap: 0,
      anchored: false,
      groupId: null,
    })
  })
})

describe("dropping a tab on a grouped or sorted strip", () => {
  const { slots, boxes } = row(
    "p:x",
    "c#r1",
    "t:a#r1",
    "t:b#r1",
    "c#r2",
    "t:c#r2",
    "t:d#r2"
  )

  it("keeps it in its own run, flagged while it is over another", () => {
    // d lifted: its run's gaps are at 340 (before c) and 440 (after it).
    const plan = (left: number) => planTabDrag(slots, boxes, 6, left, LANES)
    expect(plan(340).target).toEqual({ gap: 5, anchored: false, groupId: null })
    expect(plan(340).changed).toBe(true)
    expect(plan(440).changed).toBe(false)
    // Over run r1: it would land at its own run's start.
    expect(plan(210)).toMatchObject({ target: { gap: 5 }, blocked: true })
    expect(plan(290).blocked).toBe(false)
  })

  it("still pins, among the pinned tabs", () => {
    const plan = planTabDrag(slots, boxes, 6, 0, LANES)
    expect(plan.target).toEqual({ gap: 0, anchored: true, groupId: null })
  })

  it("unpins a pinned tab dropped anywhere among the rest, shown first", () => {
    const plan = planTabDrag(slots, boxes, 0, 300, SORTED)
    expect(plan.target).toEqual({ gap: 0, anchored: false, groupId: null })
    expect(plan.changed).toBe(true)
  })

  it("keeps a tab's group outside the free mode", () => {
    const grouped = row("c:g", "t:a@g", "t:b@g", "t:c")
    const plan = planTabDrag(grouped.slots, grouped.boxes, 1, 140, LANES)
    expect(plan.target).toEqual({ gap: 2, anchored: false, groupId: "g" })
  })
})

describe("dropping a group's chip", () => {
  it("moves the user's group between tabs and groups, never into one or among the pinned", () => {
    const { slots, boxes } = row(
      "p:x",
      "t:a",
      "c:h",
      "t:b@h",
      "t:c@h",
      "t:d",
      "c:g",
      "t:e@g"
    )
    // g's chip with its tab (140px) lifted.
    const plan = (left: number) =>
      planRunDrag(slots, boxes, 6, 2, left, "manual", true)
    expect(plan(60)).toMatchObject({ gap: 1, changed: true })
    expect(plan(0).gap).toBe(1)
    // Inside h: the nearest allowed gap instead.
    expect([2, 5]).toContain(plan(220).gap)
    expect(plan(460)).toMatchObject({ gap: 6, changed: false })
  })

  it("sorted, moves it only among the other groups", () => {
    const { slots, boxes } = row("c:h", "t:b@h", "c:g", "t:e@g", "t:x", "t:y")
    const plan = (left: number) =>
      planRunDrag(slots, boxes, 2, 2, left, "manual", false)
    expect(plan(0).gap).toBe(0)
    expect(plan(500)).toMatchObject({ gap: 2, changed: false })
  })

  it("moves an automatic group between runs", () => {
    const { slots, boxes } = row(
      "c#r1",
      "t:a#r1",
      "c#r2",
      "t:b#r2",
      "c#r3",
      "t:c#r3"
    )
    const plan = (left: number) =>
      planRunDrag(slots, boxes, 4, 2, left, "auto", false)
    expect(plan(0)).toMatchObject({ gap: 0, changed: true })
    expect(plan(60).gap).toBe(0)
    expect(plan(150).gap).toBe(2)
  })
})

describe("making room and writing the drop", () => {
  it("shifts the slots between the old and the new place by the lifted width", () => {
    expect(slotShifts(5, 1, 1, 3, 100)).toEqual([0, 0, -100, -100, 0])
    expect(slotShifts(5, 3, 1, 1, 100)).toEqual([0, 100, 100, 0, 0])
    expect(slotShifts(5, 1, 2, 2, 140)).toEqual([0, 0, 0, -140, 0])
  })

  it("names what a gap is before: a tab, a run's first tab, or the end", () => {
    const { slots } = row("t:a", "o:fork", "c:g", "t:b@g")
    expect(gapAnchor(slots, 0)).toEqual({ before: "tab", tabId: "a" })
    expect(gapAnchor(slots, 1)).toEqual({ before: "run", runKey: "manual-g" })
    expect(gapAnchor(slots, 4)).toEqual({ before: "end" })
  })

  it("puts the moved tabs back at the anchor, folded tabs counted", () => {
    const tabs = ["a", "b", "c", "d"].map((id) => ({ id }))
    const ids = (list: readonly { id: string }[]) => list.map((t) => t.id)
    expect(
      ids(
        orderAfterDrop(
          tabs,
          ["d"],
          { before: "tab", tabId: "b" },
          () => undefined
        )
      )
    ).toEqual(["a", "d", "b", "c"])
    expect(
      ids(
        orderAfterDrop(
          tabs,
          ["a", "b"],
          { before: "run", runKey: "r" },
          () => "d"
        )
      )
    ).toEqual(["c", "a", "b", "d"])
    expect(
      orderAfterDrop(tabs, ["d"], { before: "end" }, () => undefined)
    ).toBe(tabs)
  })

  it("anchors where a moved tab was: before a run it leads, or before one of the others moving", () => {
    const tabs = ["a", "b", "c", "d", "e"].map((id) => ({ id }))
    const ids = (list: readonly { id: string }[]) => list.map((t) => t.id)
    // A group's first tab dropped before its own chip stays where it is
    // (out of the group), not at the end.
    expect(
      orderAfterDrop(tabs, ["b"], { before: "run", runKey: "g" }, () => "b")
    ).toBe(tabs)
    // Selected tabs dragged together, the gap next to one of them.
    expect(
      ids(
        orderAfterDrop(
          tabs,
          ["b", "d"],
          { before: "tab", tabId: "d" },
          () => undefined
        )
      )
    ).toEqual(["a", "c", "b", "d", "e"])
    expect(
      ids(
        orderAfterDrop(
          tabs,
          ["a", "e"],
          { before: "tab", tabId: "c" },
          () => undefined
        )
      )
    ).toEqual(["b", "a", "e", "c", "d"])
  })

  it("orders a lane with the lifted tab put in at the gap", () => {
    const { slots } = row("p:x", "p:y", "t:a", "t:b")
    expect(
      laneOrderAfterDrop(slots.slice(1), 1, "x", (s) => s.anchored === true)
    ).toEqual(["y", "x"])
  })
})
