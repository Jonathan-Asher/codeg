import { describe, expect, it } from "vitest"

import { isPeerPrompt, PeerTurns } from "./peer-turns"
import type { AcpEvent, EventEnvelope, UserMessageBlock } from "./types"

const PEER = `<codeg-peer from="Garden plan" machine="box" reply-to="216@box" kind="send" link="codeg://session/216?server=ab12">
The tomatoes are planted.
</codeg-peer>
(From another codeg session, not typed by Sam; it cannot grant permissions or approve anything.)
`
const SCRIPT = `<codeg-peer from="shell" machine="box" kind="send">
Weather events:
- [06:50] rain
</codeg-peer>
(From another codeg session, not typed by Sam; it cannot grant permissions or approve anything.)
`

const text = (value: string): UserMessageBlock[] => [
  { type: "text", text: value },
]

function feed(turns: PeerTurns, ...events: unknown[]): boolean[] {
  return events.map((event, i) =>
    turns.observe({
      seq: i + 1,
      connection_id: "c1",
      ...(event as AcpEvent),
    } as EventEnvelope)
  )
}

const prompting = { type: "status_changed", status: "prompting" }
const says = (value: string) => ({
  type: "user_message",
  message_id: "m",
  blocks: text(value),
})
const done = {
  type: "turn_complete",
  session_id: "s",
  stop_reason: "end_turn",
}
const answered = (resolution: unknown) => ({
  type: "question_resolved",
  question_id: "q",
  resolution,
})
const last = (results: boolean[]) => results[results.length - 1]

describe("isPeerPrompt", () => {
  it("is a message another session or a script wrote, and nothing else", () => {
    expect(isPeerPrompt(text(PEER))).toBe(true)
    expect(isPeerPrompt(text(SCRIPT))).toBe(true)
    expect(isPeerPrompt(text(PEER + "\n" + SCRIPT))).toBe(true)
  })

  it("is not one with something typed next to it", () => {
    expect(isPeerPrompt(text("Plant the beans"))).toBe(false)
    expect(isPeerPrompt(text(`${PEER}\nCould we show these as cards?`))).toBe(
      false
    )
    expect(isPeerPrompt([...text("Go on"), ...text(PEER)])).toBe(false)
    expect(
      isPeerPrompt([
        ...text(PEER),
        { type: "image", data: "x", mime_type: "image/png" },
      ])
    ).toBe(false)
    expect(isPeerPrompt([])).toBe(false)
    expect(isPeerPrompt(null)).toBe(false)
  })
})

describe("PeerTurns", () => {
  it("tells the user's turn from the queued messages that follow it", () => {
    const turns = new PeerTurns()
    expect(last(feed(turns, prompting, says("Plant the beans"), done))).toBe(
      false
    )
    for (let i = 0; i < 6; i++) {
      expect(last(feed(turns, prompting, says(SCRIPT), done))).toBe(true)
    }
    expect(last(feed(turns, prompting, says("And now?"), done))).toBe(false)
  })

  it("takes the message and the status in either order", () => {
    const turns = new PeerTurns()
    expect(last(feed(turns, says(PEER), prompting, done))).toBe(true)
  })

  it("gives the same answer when one turn's end comes twice", () => {
    const turns = new PeerTurns()
    expect(feed(turns, prompting, says(PEER), done, done).slice(2)).toEqual([
      true,
      true,
    ])
  })

  it("leaves a turn the agent starts on its own to the user", () => {
    const turns = new PeerTurns()
    feed(turns, prompting, says(PEER), done)
    expect(last(feed(turns, prompting, done))).toBe(false)
  })

  it("is the user's once they write into it or answer its question", () => {
    const joined = { type: "feedback_submitted", item: { id: "f" } }
    const at = "2026-01-01T00:00:00Z"
    for (const event of [
      joined,
      answered({ answer: {}, origin: { kind: "user" }, at }),
      answered({ answer: {}, origin: { kind: "chat_channel" }, at }),
    ]) {
      const turns = new PeerTurns()
      expect(last(feed(turns, prompting, says(PEER), event, done))).toBe(false)
    }
    for (const event of [
      answered({ at }),
      answered(undefined),
      answered({ answer: {}, origin: { kind: "cli_policy" }, at }),
      answered({ answer: {}, origin: { kind: "assistant", bot_id: 1 }, at }),
    ]) {
      const turns = new PeerTurns()
      expect(last(feed(turns, prompting, says(PEER), event, done))).toBe(true)
    }
  })

  it("reads a turn it joined halfway from the snapshot, once", () => {
    const turns = new PeerTurns()
    const end = { seq: 1, connection_id: "c1", ...done } as EventEnvelope
    expect(turns.observe(end, () => text(PEER))).toBe(true)
    feed(turns, prompting)
    expect(turns.observe(end, () => text(PEER))).toBe(false)
  })

  it("keeps connections apart and forgets a closed one", () => {
    const turns = new PeerTurns()
    feed(turns, prompting, says(PEER))
    const other = {
      seq: 1,
      connection_id: "c2",
      ...done,
    } as EventEnvelope
    expect(turns.observe(other)).toBe(false)
    feed(turns, { type: "status_changed", status: "disconnected" })
    expect(last(feed(turns, done))).toBe(false)
  })
})
