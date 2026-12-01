import { describe, expect, it } from "vitest"

import {
  NO_SPLIT_TABS,
  clampSplitTabRatio,
  isSplitTabPartner,
  normalizeSplitTabs,
  persistSplitTabs,
  readPersistedSplitTabs,
  renameSplitTabPane,
  shownSplitTabs,
  splitTabHostOf,
  splitTabOtherPane,
  splitTabPaneRects,
  withSplitPartners,
  withoutSplitPartners,
  withoutSplitTab,
  type SplitTabs,
} from "./split-tabs"

const pair = (partner: string, over: Partial<SplitTabs[string]> = {}) => ({
  partner,
  ratio: 0.5,
  orientation: "row" as const,
  ...over,
})

describe("finding a split tab's panes", () => {
  const tabs: SplitTabs = { a: pair("b") }

  it("knows each pane's split tab and the other pane", () => {
    expect(splitTabHostOf(tabs, "a")).toBe("a")
    expect(splitTabHostOf(tabs, "b")).toBe("a")
    expect(splitTabHostOf(tabs, "c")).toBeNull()
    expect(splitTabHostOf(tabs, null)).toBeNull()
    expect(splitTabOtherPane(tabs, "a")).toBe("b")
    expect(splitTabOtherPane(tabs, "b")).toBe("a")
    expect(splitTabOtherPane(tabs, "c")).toBeNull()
    expect(isSplitTabPartner(tabs, "b")).toBe(true)
    expect(isSplitTabPartner(tabs, "a")).toBe(false)
  })
})

describe("normalizeSplitTabs", () => {
  it("keeps a sound record as it is", () => {
    const tabs: SplitTabs = { a: pair("b"), c: pair("d") }
    expect(normalizeSplitTabs(tabs, () => true)).toBe(tabs)
  })

  it("drops a pair whose pane is no longer open", () => {
    const tabs: SplitTabs = { a: pair("b"), c: pair("d") }
    expect(normalizeSplitTabs(tabs, (id) => id !== "d")).toEqual({
      a: pair("b"),
    })
    expect(normalizeSplitTabs({ a: pair("b") }, () => false)).toBe(
      NO_SPLIT_TABS
    )
  })

  it("drops a tab paired with itself and a tab in two pairs", () => {
    expect(normalizeSplitTabs({ a: pair("a") })).toBe(NO_SPLIT_TABS)
    expect(normalizeSplitTabs({ a: pair("b"), c: pair("b") })).toEqual({
      a: pair("b"),
    })
    expect(normalizeSplitTabs({ a: pair("b"), b: pair("c") })).toEqual({
      a: pair("b"),
    })
  })

  it("repairs a ratio or orientation out of range", () => {
    expect(
      normalizeSplitTabs({
        a: { partner: "b", ratio: 0.01, orientation: "diagonal" as never },
      })
    ).toEqual({ a: { partner: "b", ratio: 0.2, orientation: "row" } })
  })
})

describe("the strip's entries", () => {
  const tabs = [{ id: "a" }, { id: "x" }, { id: "b" }, { id: "y" }]

  it("leave the second panes out, and put them back after their first", () => {
    const split: SplitTabs = { a: pair("b") }
    const entries = withoutSplitPartners(tabs, split)
    expect(entries.map((t) => t.id)).toEqual(["a", "x", "y"])
    const reordered = [entries[2], entries[0], entries[1]]
    expect(withSplitPartners(reordered, tabs, split).map((t) => t.id)).toEqual([
      "y",
      "a",
      "b",
      "x",
    ])
  })

  it("are the very array when nothing is split", () => {
    expect(withoutSplitPartners(tabs, NO_SPLIT_TABS)).toBe(tabs)
    expect(withoutSplitPartners(tabs, { q: pair("r") })).toBe(tabs)
  })

  it("show a split tab only when both its panes are on screen", () => {
    const split: SplitTabs = { a: pair("b"), x: pair("z") }
    expect(shownSplitTabs(split, new Set(["a", "b", "x"]))).toEqual({
      a: pair("b"),
    })
    expect(shownSplitTabs(split, new Set(["a", "b", "x", "z"]))).toBe(split)
  })
})

describe("changing a split tab", () => {
  it("hands a pane to the tab that took its place", () => {
    const split: SplitTabs = { a: pair("b", { ratio: 0.3 }) }
    expect(renameSplitTabPane(split, "b", "c")).toEqual({
      a: pair("c", { ratio: 0.3 }),
    })
    expect(renameSplitTabPane(split, "a", "c")).toEqual({
      c: pair("b", { ratio: 0.3 }),
    })
    expect(renameSplitTabPane(split, "q", "c")).toBe(split)
  })

  it("forgets a split tab by either pane", () => {
    expect(withoutSplitTab({ a: pair("b") }, "b")).toBe(NO_SPLIT_TABS)
    const split: SplitTabs = { a: pair("b") }
    expect(withoutSplitTab(split, "q")).toBe(split)
  })

  it("keeps each pane at least a fifth of the tab", () => {
    expect(clampSplitTabRatio(0.05)).toBe(0.2)
    expect(clampSplitTabRatio(0.95)).toBe(0.8)
    expect(clampSplitTabRatio(0.4)).toBe(0.4)
    expect(clampSplitTabRatio(Number.NaN)).toBe(0.5)
  })

  it("lays the panes out side by side or stacked", () => {
    expect(splitTabPaneRects({ ratio: 0.4, orientation: "row" })).toEqual({
      first: { x: 0, y: 0, w: 40, h: 100 },
      second: { x: 40, y: 0, w: 60, h: 100 },
    })
    expect(splitTabPaneRects({ ratio: 0.4, orientation: "column" })).toEqual({
      first: { x: 0, y: 0, w: 100, h: 40 },
      second: { x: 0, y: 40, w: 100, h: 60 },
    })
  })
})

describe("the stored record", () => {
  it("round-trips by restart-stable ids", () => {
    const split: SplitTabs = {
      "new-1": pair("conv-live", { ratio: 0.3333, orientation: "column" }),
    }
    const stored = persistSplitTabs(split, (id) =>
      id === "conv-live" ? "conv-1-claude_code-7" : id
    )
    expect(stored).toEqual({
      v: 1,
      tabs: [
        {
          first: "new-1",
          second: "conv-1-claude_code-7",
          ratio: 0.333,
          orientation: "column",
        },
      ],
    })
    expect(readPersistedSplitTabs(JSON.parse(JSON.stringify(stored)))).toEqual({
      "new-1": {
        partner: "conv-1-claude_code-7",
        ratio: 0.333,
        orientation: "column",
      },
    })
  })

  it("leaves out a pair with a pane a restart does not bring back", () => {
    expect(
      persistSplitTabs({ a: pair("sub") }, (id) => (id === "sub" ? null : id))
        .tabs
    ).toEqual([])
  })

  it("reads anything else as no split tabs", () => {
    expect(readPersistedSplitTabs(null)).toBe(NO_SPLIT_TABS)
    expect(readPersistedSplitTabs("junk")).toBe(NO_SPLIT_TABS)
    expect(readPersistedSplitTabs({ v: 2, tabs: [] })).toBe(NO_SPLIT_TABS)
    expect(readPersistedSplitTabs({ v: 1, tabs: "x" })).toBe(NO_SPLIT_TABS)
    expect(
      readPersistedSplitTabs({
        v: 1,
        tabs: [{ first: "a" }, 3, { first: "c", second: "d", ratio: "x" }],
      })
    ).toEqual({ c: pair("d") })
  })
})
