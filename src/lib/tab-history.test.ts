import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const remote = vi.hoisted(() => ({ id: null as number | null }))

vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  getActiveRemoteConnectionId: () => remote.id,
}))

import {
  EMPTY_TAB_HISTORY,
  TAB_HISTORY_LIMIT,
  TAB_HISTORY_TABS_LIMIT,
  __resetTabHistoryForTests,
  applyTabHistoryStep,
  boundTabHistory,
  planTabHistoryStep,
  pushTabHistory,
  readTabHistory,
  recordTabReplaced,
  tabHistoryKey,
  takeTabHistory,
  undoTabReplaced,
  useTabHistoryVersion,
  writeTabHistory,
  type TabHistory,
  type TabHistoryEntry,
} from "./tab-history"
import {
  __resetWorkspaceWindowForTests,
  setCurrentTabSet,
} from "./workspace-window"

const page = (conversationId: number): TabHistoryEntry => ({
  folderId: 1,
  conversationId,
  agentType: "claude_code",
  title: `Session ${conversationId}`,
})
const ids = (list: TabHistoryEntry[]) => list.map((e) => e.conversationId)
const key = (conversationId: number) =>
  tabHistoryKey("claude_code", conversationId)
const shape = (h: TabHistory) => ({
  back: ids(h.back),
  forward: ids(h.forward),
})

beforeEach(() => {
  remote.id = null
  localStorage.clear()
  __resetWorkspaceWindowForTests()
  __resetTabHistoryForTests()
})

afterEach(() => {
  __resetWorkspaceWindowForTests()
})

describe("the steps", () => {
  it("pushes the page left on top of Back and empties Forward", () => {
    const h = { back: [page(1)], forward: [page(4)] }
    expect(shape(pushTabHistory(h, page(2)))).toEqual({
      back: [1, 2],
      forward: [],
    })
  })

  it("starts over when a draft is left: it was no page", () => {
    expect(pushTabHistory({ back: [page(1)], forward: [] }, null)).toBe(
      EMPTY_TAB_HISTORY
    )
  })

  it("goes back to the newest page and keeps the one left first on Forward", () => {
    const h = { back: [page(1), page(2)], forward: [page(5)] }
    const index = planTabHistoryStep(h, -1, () => "ok")
    expect(index).toBe(1)
    const step = applyTabHistoryStep(h, page(3), -1, index!)!
    expect(step.target.conversationId).toBe(2)
    expect(shape(step.history)).toEqual({ back: [1], forward: [3, 5] })
  })

  it("goes forward to the nearest page and keeps the one left on top of Back", () => {
    const h = { back: [page(1)], forward: [page(3), page(4)] }
    const index = planTabHistoryStep(h, 1, () => "ok")
    expect(index).toBe(0)
    const step = applyTabHistoryStep(h, page(2), 1, index!)!
    expect(step.target.conversationId).toBe(3)
    expect(shape(step.history)).toEqual({ back: [1, 2], forward: [4] })
  })

  it("round-trips: back then forward is where it started", () => {
    const start = { back: [page(1), page(2)], forward: [] }
    const back = applyTabHistoryStep(start, page(3), -1, 1)!
    const forward = applyTabHistoryStep(back.history, back.target, 1, 0)!
    expect(forward.target.conversationId).toBe(3)
    expect(shape(forward.history)).toEqual(shape(start))
  })

  it("passes over a page it may not land on, and keeps it between the two", () => {
    const h = { back: [page(1), page(2)], forward: [] }
    const use = (e: TabHistoryEntry) => (e.conversationId === 2 ? "skip" : "ok")
    const index = planTabHistoryStep(h, -1, use)
    expect(index).toBe(0)
    const step = applyTabHistoryStep(h, page(3), -1, index!)!
    expect(step.target.conversationId).toBe(1)
    // Session 2 is still there, one Forward away, for when its other tab
    // closes.
    expect(shape(step.history)).toEqual({ back: [], forward: [2, 3] })
  })

  it("drops a page that is gone as it passes over it", () => {
    const h = { back: [page(1), page(2)], forward: [] }
    const use = (e: TabHistoryEntry) =>
      e.conversationId === 2 ? ("gone" as const) : ("ok" as const)
    const index = planTabHistoryStep(h, -1, use)!
    const step = applyTabHistoryStep(
      h,
      page(3),
      -1,
      index,
      (e) => use(e) === "gone"
    )!
    expect(shape(step.history)).toEqual({ back: [], forward: [3] })
  })

  it("has nowhere to go when every page that way is unusable", () => {
    const h = { back: [page(1)], forward: [] }
    expect(planTabHistoryStep(h, -1, () => "skip")).toBeNull()
    expect(planTabHistoryStep(h, 1, () => "ok")).toBeNull()
  })

  it("keeps at most the limit, the oldest back pages first", () => {
    const back = Array.from({ length: TAB_HISTORY_LIMIT }, (_, i) => page(i))
    const h = pushTabHistory({ back, forward: [] }, page(999))
    expect(h.back).toHaveLength(TAB_HISTORY_LIMIT)
    expect(h.back[0].conversationId).toBe(1)
    expect(h.back[h.back.length - 1].conversationId).toBe(999)
    const both = boundTabHistory(
      { back: [page(1), page(2)], forward: [page(3), page(4), page(5)] },
      3
    )
    expect(shape(both)).toEqual({ back: [], forward: [3, 4, 5] })
    const forwardToo = boundTabHistory(
      { back: [page(1)], forward: [page(3), page(4), page(5)] },
      2
    )
    expect(shape(forwardToo)).toEqual({ back: [], forward: [3, 4] })
  })
})

describe("the records", () => {
  it("are kept per tab set on this device, and survive a reload", () => {
    writeTabHistory(key(2), { back: [page(1)], forward: [] })
    __resetTabHistoryForTests()
    expect(shape(readTabHistory(key(2)))).toEqual({ back: [1], forward: [] })
    expect(localStorage.getItem("codeg-tab-history:v1:local")).toContain(
      "claude_code:2"
    )
  })

  it("are separate for each space, window and server", () => {
    writeTabHistory(key(2), { back: [page(1)], forward: [] })
    setCurrentTabSet({ kind: "space", spaceId: 7 })
    expect(readTabHistory(key(2))).toBe(EMPTY_TAB_HISTORY)
    writeTabHistory(key(2), { back: [page(9)], forward: [] })
    expect(shape(readTabHistory(key(2)))).toEqual({ back: [9], forward: [] })
    setCurrentTabSet({ kind: "default" })
    expect(shape(readTabHistory(key(2)))).toEqual({ back: [1], forward: [] })
    // An extra window's own set.
    __resetWorkspaceWindowForTests(42)
    expect(readTabHistory(key(2))).toBe(EMPTY_TAB_HISTORY)
    // Another server.
    __resetWorkspaceWindowForTests()
    remote.id = 3
    expect(readTabHistory(key(2))).toBe(EMPTY_TAB_HISTORY)
    expect(localStorage.getItem("codeg-tab-history:v1:local:s7")).toContain(
      "claude_code:2"
    )
  })

  it("move with the tab when it shows another session, and undo", () => {
    writeTabHistory(key(2), { back: [page(1)], forward: [page(4)] })
    const undo = recordTabReplaced(key(2), page(2), key(3))
    expect(readTabHistory(key(2))).toBe(EMPTY_TAB_HISTORY)
    expect(shape(readTabHistory(key(3)))).toEqual({ back: [1, 2], forward: [] })
    undoTabReplaced(undo)
    expect(shape(readTabHistory(key(2)))).toEqual({ back: [1], forward: [4] })
    expect(readTabHistory(key(3))).toBe(EMPTY_TAB_HISTORY)
  })

  it("are taken by a closing tab, once", () => {
    writeTabHistory(key(2), { back: [page(1)], forward: [] })
    expect(shape(takeTabHistory(key(2))!)).toEqual({ back: [1], forward: [] })
    expect(takeTabHistory(key(2))).toBeNull()
  })

  it("keep only the most recently changed tabs of a set", () => {
    for (let i = 0; i <= TAB_HISTORY_TABS_LIMIT; i++) {
      vi.spyOn(Date, "now").mockReturnValue(1000 + i)
      writeTabHistory(key(10_000 + i), { back: [page(i)], forward: [] })
    }
    vi.restoreAllMocks()
    expect(readTabHistory(key(10_000))).toBe(EMPTY_TAB_HISTORY)
    expect(readTabHistory(key(10_001)).back).toHaveLength(1)
  })

  it("tell the menus when they change", () => {
    const before = useTabHistoryVersion.getState().version
    writeTabHistory(key(2), { back: [page(1)], forward: [] })
    expect(useTabHistoryVersion.getState().version).toBe(before + 1)
  })

  it("read a damaged record as no history", () => {
    localStorage.setItem("codeg-tab-history:v1:local", "{not json")
    expect(readTabHistory(key(2))).toBe(EMPTY_TAB_HISTORY)
    __resetTabHistoryForTests()
    localStorage.setItem(
      "codeg-tab-history:v1:local",
      JSON.stringify({ [key(2)]: { back: [{ bogus: true }, page(1)] } })
    )
    expect(shape(readTabHistory(key(2)))).toEqual({ back: [1], forward: [] })
  })
})
