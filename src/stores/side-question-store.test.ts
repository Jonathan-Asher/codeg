import { beforeEach, describe, expect, it } from "vitest"

import type { SideQuestionRecord } from "@/lib/types"

import {
  EMPTY_SIDE_QUESTION_PANEL,
  useSideQuestionStore,
} from "./side-question-store"

const S = "conv:7"

function record(
  id: number,
  question: string,
  askedBy: SideQuestionRecord["askedBy"] = null
): SideQuestionRecord {
  return {
    id,
    conversationId: 7,
    question,
    answer: `answer to ${question}`,
    synthetic: false,
    fallbackNotice: null,
    createdAt: "2026-11-12T10:00:00Z",
    askedBy,
  }
}

const peer = { name: "shell", address: "334@box", machine: "box" }

const panel = () =>
  useSideQuestionStore.getState().panels[S] ?? EMPTY_SIDE_QUESTION_PANEL
const store = () => useSideQuestionStore.getState()

describe("side-question store", () => {
  beforeEach(() => useSideQuestionStore.setState({ panels: {} }))

  it("opens on a question and settles it in place", () => {
    store().addPending(S, "local-1", "why?")
    expect(panel()).toMatchObject({ open: true, index: 0 })
    store().settle(S, "local-1", {
      status: "answered",
      record: record(4, "why?"),
    })
    expect(panel().entries[0]).toMatchObject({
      key: "local-1",
      status: "answered",
      record: { id: 4 },
    })
    store().settle(S, "missing", { status: "failed", error: "x" })
    expect(panel().entries).toHaveLength(1)
  })

  it("puts the stored exchanges first and keeps the shown one on screen", () => {
    store().addPending(S, "local-1", "third?")
    store().loadHistory(S, [record(1, "first?"), record(2, "second?")])
    expect(panel().entries.map((e) => e.question)).toEqual([
      "first?",
      "second?",
      "third?",
    ])
    expect(panel().index).toBe(2)
    expect(panel().historyLoaded).toBe(true)
  })

  it("drops a stand-in whose exchange the history already brought", () => {
    store().addPending(S, "local-1", "second?")
    store().loadHistory(S, [record(1, "first?"), record(2, "second?")])
    store().settle(S, "local-1", {
      status: "answered",
      record: record(2, "second?"),
    })
    expect(panel().entries.map((e) => e.key)).toEqual(["sq-1", "sq-2"])
    expect(panel().index).toBe(1)
  })

  it("does not repeat an exchange it already has", () => {
    store().addPending(S, "local-1", "first?")
    store().settle(S, "local-1", {
      status: "answered",
      record: record(1, "first?"),
    })
    store().loadHistory(S, [record(1, "first?")])
    expect(panel().entries).toHaveLength(1)
  })

  it("clears everything but what is still on its way", () => {
    store().loadHistory(S, [record(1, "first?")])
    store().addPending(S, "local-1", "second?")
    store().clear(S)
    expect(panel().entries.map((e) => e.key)).toEqual(["local-1"])
    expect(panel().index).toBe(0)
  })

  it("keeps each conversation's panel apart", () => {
    store().addPending(S, "local-1", "why?")
    expect(
      useSideQuestionStore.getState().panels["conv:8"] ??
        EMPTY_SIDE_QUESTION_PANEL
    ).toBe(EMPTY_SIDE_QUESTION_PANEL)
    store().close(S)
    expect(panel().open).toBe(false)
  })

  it("keeps what other sessions asked out of the exchanges it steps through", () => {
    store().addPending(S, "local-1", "mine now?")
    store().loadHistory(S, [
      record(1, "mine?"),
      record(2, "theirs?", peer),
      record(3, "mine too?"),
    ])
    expect(panel().entries.map((e) => e.question)).toEqual([
      "mine?",
      "mine too?",
      "mine now?",
    ])
    expect(panel().index).toBe(2)
    expect(panel().fromOthers.map((r) => r.question)).toEqual(["theirs?"])
  })

  it("refreshes what other sessions asked without touching the user's own", () => {
    store().loadHistory(S, [record(1, "mine?"), record(2, "theirs?", peer)])
    store().show(S, 0)
    const before = panel()
    // Same list again: nothing changes.
    store().refreshFromOthers(S, [
      record(1, "mine?"),
      record(2, "theirs?", peer),
    ])
    expect(panel()).toBe(before)
    store().refreshFromOthers(S, [
      record(1, "mine?"),
      record(2, "theirs?", peer),
      record(4, "mine, from another window?"),
      record(5, "theirs again?", peer),
    ])
    expect(panel().fromOthers.map((r) => r.id)).toEqual([2, 5])
    expect(panel().entries.map((e) => e.question)).toEqual(["mine?"])
    expect(panel().index).toBe(0)
  })

  it("clears what other sessions asked with the rest", () => {
    store().loadHistory(S, [record(1, "mine?"), record(2, "theirs?", peer)])
    store().clear(S)
    expect(panel().entries).toEqual([])
    expect(panel().fromOthers).toEqual([])
  })
})
