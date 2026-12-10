import { describe, expect, it } from "vitest"
import {
  collectFindMatches,
  extractFindableText,
  findTextId,
  MAX_FIND_MATCHES,
} from "./find-in-chat"
import type { ThreadRenderItem } from "./message-list-view"

function turnItem(
  parts: { type: string; text?: string; [k: string]: unknown }[],
  role: "user" | "assistant" = "assistant"
): ThreadRenderItem {
  return {
    key: `turn-${role}-${Math.random().toString(36).slice(2)}`,
    kind: "turn",
    group: {
      id: "g1",
      role,
      parts: parts as never,
      resources: [],
      images: [],
    },
    phase: "persisted",
    isResponseComplete: true,
    showStats: false,
    isRoleTransition: false,
    previousUserIndex: null,
    isLastAssistantRun: false,
    isThreadTail: false,
    sourceTurns: [],
  } as unknown as ThreadRenderItem
}

describe("extractFindableText", () => {
  it("joins text parts and ignores tool calls and reasoning", () => {
    const item = turnItem([
      { type: "text", text: "first paragraph" },
      { type: "tool-call", toolCallId: "t1", toolName: "bash" },
      { type: "reasoning", content: "thinking hard", isStreaming: false },
      { type: "text", text: "second paragraph" },
    ])
    expect(extractFindableText(item)).toBe("first paragraph\nsecond paragraph")
  })

  it("returns empty string for non-turn items", () => {
    expect(extractFindableText({ key: "typing", kind: "typing" })).toBe("")
    expect(
      extractFindableText({ key: "compaction", kind: "compaction", meta: null })
    ).toBe("")
  })

  it("returns empty string for a turn with no text parts", () => {
    const item = turnItem([{ type: "tool-call", toolCallId: "t1" }])
    expect(extractFindableText(item)).toBe("")
  })
})

describe("collectFindMatches", () => {
  it("numbers each part's matches on their own and names the part", () => {
    const user = turnItem(
      [{ type: "text", text: "Is PETG ok for petg cups?" }],
      "user"
    )
    const reply = turnItem([
      { type: "text", text: "Checking the petg profile." },
      { type: "tool-call", toolCallId: "t1", toolName: "bash", input: "petg" },
      { type: "text", text: "PETG prints at 240 °C; petg is fine." },
    ])
    const { matches, rows } = collectFindMatches([user, reply], " petg ")
    expect(
      matches.map(({ threadIndex, part, occ }) => [threadIndex, part, occ])
    ).toEqual([
      [0, 0, 1],
      [0, 0, 2],
      [1, 0, 1],
      [1, 2, 1],
      [1, 2, 2],
    ])
    expect(matches[3]!.key).toBe(reply.key)
    // The tool call's input is not prose: no part, no count.
    expect(rows.get(reply.key)).toEqual([
      { part: 0, id: findTextId("Checking the petg profile."), count: 1 },
      {
        part: 2,
        id: findTextId("PETG prints at 240 °C; petg is fine."),
        count: 2,
      },
    ])
  })

  it("leaves out text the thread draws as something else", () => {
    const marker = turnItem([{ type: "text", text: "petg retry" }], "user")
    const failed = turnItem([
      { type: "text", text: "API Error: 529 Overloaded (petg)" },
    ])
    const { matches } = collectFindMatches([marker, failed], "petg", {
      hidden: (item) => item === marker,
    })
    expect(matches).toEqual([])
  })

  it("stops counting at the cap", () => {
    const item = turnItem([{ type: "text", text: "e".repeat(600) }])
    const { matches, rows } = collectFindMatches([item], "e")
    expect(matches).toHaveLength(MAX_FIND_MATCHES)
    expect(rows.get(item.key)?.[0]?.count).toBe(MAX_FIND_MATCHES)
  })

  it("finds nothing for a blank query", () => {
    const item = turnItem([{ type: "text", text: "anything" }])
    expect(collectFindMatches([item], "  ").matches).toEqual([])
  })
})

describe("findTextId", () => {
  it("tells texts apart and gives the same text the same id", () => {
    expect(findTextId("a petg cup")).toBe(findTextId("a petg cup"))
    expect(findTextId("a petg cup")).not.toBe(findTextId("a PETG cup"))
    expect(findTextId("")).not.toBe(findTextId(" "))
  })
})
