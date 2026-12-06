import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  MAX_PARKED_SETS,
  MAX_PARKED_VIEWS,
  PARKED_SET_TTL_MS,
  expireParkedTabSets,
  forgetParkedTabSet,
  keepParkedSessionsOf,
  parkTabSet,
  parkedFrontTabIds,
  parkedTabRow,
  parkedViewsBeside,
  pruneParkedTabSets,
  releaseParkedSessions,
  resetParkedTabViews,
  unparkTabSet,
  useParkedTabViews,
} from "./parked-tab-views-store"
import type { TabItem } from "./tab-store"

function tab(conversationId: number | null, over: Partial<TabItem> = {}) {
  return {
    id:
      conversationId != null
        ? `conv-1-claude_code-${conversationId}`
        : `new-${Math.random()}`,
    kind: "conversation",
    folderId: 1,
    conversationId,
    agentType: "claude_code",
    title: `Session ${conversationId}`,
    isPinned: true,
    ...over,
  } as TabItem
}

const sets = () => useParkedTabViews.getState().sets
const keys = () => sets().map((set) => set.key)
const viewIds = (key: string) =>
  sets()
    .find((set) => set.key === key)
    ?.views.map((view) => view.tab.id) ?? null
const shell = () => "g-main"

beforeEach(() => {
  resetParkedTabViews()
})

afterEach(() => {
  vi.useRealTimers()
  resetParkedTabViews()
})

describe("parking the set a window leaves", () => {
  it("keeps its tabs, the one in front first, each in its shell", () => {
    const [a, b, c] = [tab(1), tab(2), tab(3)]
    parkTabSet("s3", [a, b, c], b.id, (id) => (id === c.id ? "g-2" : "g-main"))
    expect(keys()).toEqual(["s3"])
    expect(sets()[0].views).toEqual([
      { tab: b, shell: "g-main" },
      { tab: a, shell: "g-main" },
      { tab: c, shell: "g-2" },
    ])
  })

  it("keeps the most recently left sets, newest first, and no more", () => {
    parkTabSet("s1", [tab(1)], null, shell)
    parkTabSet("s2", [tab(2)], null, shell)
    parkTabSet("s3", [tab(3)], null, shell)
    expect(MAX_PARKED_SETS).toBe(2)
    expect(keys()).toEqual(["s3", "s2"])
    // Left again: it moves to the front, once.
    parkTabSet("s2", [tab(2)], null, shell)
    expect(keys()).toEqual(["s2", "s3"])
  })

  it("never makes room with the set the window is arriving at", () => {
    parkTabSet("s1", [tab(1)], null, shell)
    parkTabSet("s2", [tab(2)], null, shell)
    // Leaving s3 for s1: s2 stays, s1 is about to be taken back.
    parkTabSet("s3", [tab(3)], null, shell, "s1")
    expect(keys()).toEqual(["s3", "s2", "s1"])
    expect(unparkTabSet("s1")?.key).toBe("s1")
    expect(keys()).toEqual(["s3", "s2"])
  })

  it("keeps no more views than the budget, the front tabs first", () => {
    const big = Array.from({ length: MAX_PARKED_VIEWS + 5 }, (_, i) =>
      tab(100 + i)
    )
    const front = big[7]
    parkTabSet("s1", [tab(1)], null, shell)
    parkTabSet("s9", big, front.id, shell)
    // The newest set takes the whole budget; the older one goes.
    expect(keys()).toEqual(["s9"])
    expect(viewIds("s9")).toHaveLength(MAX_PARKED_VIEWS)
    expect(viewIds("s9")?.[0]).toBe(front.id)
  })

  it("parks nothing for an empty set, and drops an older parking of it", () => {
    parkTabSet("s1", [tab(1)], null, shell)
    parkTabSet("s1", [], null, shell)
    expect(keys()).toEqual([])
  })
})

describe("taking a set back", () => {
  it("returns what was parked and lets go of it", () => {
    const a = tab(1)
    parkTabSet("s1", [a], a.id, shell)
    expect(unparkTabSet("s2")).toBeNull()
    const parked = unparkTabSet("s1")
    expect(parked?.views[0].tab).toBe(a)
    expect(keys()).toEqual([])
  })

  it("names each set's tab in front, the session kept connected", () => {
    const [a, b, c] = [tab(1), tab(2), tab(3)]
    parkTabSet("s1", [a, b], b.id, shell)
    parkTabSet("s2", [c], null, shell)
    expect(parkedFrontTabIds(sets())).toEqual([c.id, b.id])
  })

  it("reads a parked tab's row as the very object parked", () => {
    const a = tab(1)
    parkTabSet("s1", [a], a.id, shell)
    expect(parkedTabRow(a.id)).toBe(a)
    expect(parkedTabRow("conv-1-claude_code-404")).toBeNull()
  })
})

describe("what goes", () => {
  it("a set left longer ago than the TTL", () => {
    vi.useFakeTimers()
    parkTabSet("s1", [tab(1)], null, shell)
    vi.advanceTimersByTime(PARKED_SET_TTL_MS / 2)
    parkTabSet("s2", [tab(2)], null, shell)
    vi.advanceTimersByTime(PARKED_SET_TTL_MS / 2 + 100)
    expect(keys()).toEqual(["s2"])
    vi.advanceTimersByTime(PARKED_SET_TTL_MS / 2 + 100)
    expect(keys()).toEqual([])
  })

  it("expires on demand too", () => {
    parkTabSet("s1", [tab(1)], null, shell)
    expireParkedTabSets(Date.now() + PARKED_SET_TTL_MS + 1)
    expect(keys()).toEqual([])
  })

  it("a session the server no longer lists in its set; drafts stay", () => {
    const draft = tab(null)
    parkTabSet("s1", [tab(1), tab(2), draft], null, shell)
    parkTabSet("s2", [tab(2)], null, shell)
    keepParkedSessionsOf("s1", (t) => t.conversationId === 1)
    expect(viewIds("s1")).toEqual([tab(1).id, draft.id])
    // Another set's views are not touched.
    expect(viewIds("s2")).toEqual([tab(2).id])
    // A set left with nothing parked goes whole.
    keepParkedSessionsOf("s2", () => false)
    expect(keys()).toEqual(["s1"])
  })

  it("a session another window shows", () => {
    parkTabSet("s1", [tab(1), tab(2)], null, shell)
    releaseParkedSessions((t) => t.conversationId === 2)
    expect(viewIds("s1")).toEqual([tab(1).id])
  })

  it("a deleted space's set, and the sets of spaces no longer listed", () => {
    parkTabSet("default", [tab(1)], null, shell)
    parkTabSet("s2", [tab(2)], null, shell)
    forgetParkedTabSet("s2")
    expect(keys()).toEqual(["default"])
    parkTabSet("s3", [tab(3)], null, shell)
    pruneParkedTabSets((key) => key !== "s3")
    expect(keys()).toEqual(["default"])
  })
})

describe("the views rendered beside the set on screen", () => {
  it("one per tab, from the most recent set, none for a live tab", () => {
    const a1 = tab(1)
    const a1older = tab(1, { title: "older" })
    parkTabSet("s1", [a1older, tab(2)], null, shell)
    parkTabSet("s2", [a1, tab(3)], null, shell)
    const views = parkedViewsBeside(sets(), new Set([tab(3).id]))
    expect(views.map((view) => view.tab)).toEqual([a1, sets()[1].views[1].tab])
  })
})
