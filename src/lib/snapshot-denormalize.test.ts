import { describe, expect, it } from "vitest"

import { parseStatusReports } from "@/lib/delegation-status"
import { denormalizeSnapshot } from "@/lib/snapshot-denormalize"
import { buildStreamingTurnsFromLiveMessage } from "@/stores/conversation-runtime-store"
import type {
  FeedbackItem,
  LiveSessionSnapshot,
  ToolCallState,
} from "@/lib/types"

function baseSnapshot(
  overrides: Partial<LiveSessionSnapshot> = {}
): LiveSessionSnapshot {
  return {
    connection_id: "conn-1",
    conversation_id: null,
    folder_id: null,
    status: "connected",
    external_id: null,
    live_message: null,
    active_tool_calls: [],
    pending_permission: null,
    modes: null,
    current_mode: null,
    config_options: null,
    prompt_capabilities: null,
    usage: null,
    fork_supported: false,
    available_commands: [],
    selectors_ready: false,
    event_seq: 0,
    ...overrides,
  }
}

describe("denormalizeSnapshot — active_delegations", () => {
  it("carries active_delegations through to the patch", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        active_delegations: [
          {
            parent_tool_use_id: "pt-1",
            child_connection_id: "c1",
            child_conversation_id: 9,
            agent_type: "codex",
          },
        ],
      })
    )
    expect(patch.activeDelegations).toHaveLength(1)
    expect(patch.activeDelegations[0].parent_tool_use_id).toBe("pt-1")
    expect(patch.activeDelegations[0].child_conversation_id).toBe(9)
  })

  it("defaults activeDelegations to [] when the field is absent (older server payload)", () => {
    const snap = baseSnapshot()
    // Older server payloads omit the field entirely.
    delete (snap as { active_delegations?: unknown }).active_delegations
    const patch = denormalizeSnapshot(snap)
    expect(patch.activeDelegations).toEqual([])
  })

  // Every running delegation, card or not: the parent's busy signal.
  it("carries delegated_children, defaulting to [] when absent", () => {
    expect(
      denormalizeSnapshot(baseSnapshot({ delegated_children: ["c1", "c2"] }))
        .delegatedChildren
    ).toEqual(["c1", "c2"])
    expect(denormalizeSnapshot(baseSnapshot()).delegatedChildren).toEqual([])
  })
})

describe("denormalizeSnapshot — hasPrompted", () => {
  it("is false for a connection no prompt has linked yet", () => {
    // A new conversation's draft, or a reopened one before its first prompt:
    // the backend binds `conversation_id` at the first prompt, not at connect.
    expect(denormalizeSnapshot(baseSnapshot()).hasPrompted).toBe(false)
  })

  it("is true once a prompt has linked the connection to its row", () => {
    expect(
      denormalizeSnapshot(baseSnapshot({ conversation_id: 42 })).hasPrompted
    ).toBe(true)
  })

  it("is true mid-turn, linked or not", () => {
    expect(
      denormalizeSnapshot(baseSnapshot({ status: "prompting" })).hasPrompted
    ).toBe(true)
  })
})

describe("denormalizeSnapshot — subagent attribution on live blocks", () => {
  it("forwards parent_tool_use_id onto text/thinking, absent field stays undefined", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        live_message: {
          id: "lm-1",
          role: "assistant",
          started_at: "2026-07-28T00:00:00Z",
          content: [
            { kind: "text", text: "main" },
            { kind: "text", text: "sub", parent_tool_use_id: "toolu_p" },
            {
              kind: "thinking",
              text: "sub think",
              parent_tool_use_id: "toolu_p",
            },
          ],
        },
      })
    )
    const content = patch.liveMessage?.content ?? []
    expect(content).toHaveLength(3)
    expect(content[0]).toMatchObject({ type: "text", text: "main" })
    expect(
      content[0]?.type === "text" ? content[0].parentToolUseId : "SET"
    ).toBeUndefined()
    expect(content[1]).toMatchObject({
      type: "text",
      text: "sub",
      parentToolUseId: "toolu_p",
    })
    expect(content[2]).toMatchObject({
      type: "thinking",
      text: "sub think",
      parentToolUseId: "toolu_p",
    })
  })
})

describe("denormalizeSnapshot — turn held open for background work", () => {
  it("carries awaiting_background and native steering into the patch", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        awaiting_background: true,
        native_steering_available: true,
        background_outstanding: 2,
      })
    )
    expect(patch.awaitingBackground).toBe(true)
    expect(patch.nativeSteering).toBe(true)
    expect(patch.backgroundOutstanding).toBe(2)
  })

  it("defaults to not held when the fields are absent (older server payload)", () => {
    const patch = denormalizeSnapshot(baseSnapshot({ status: "prompting" }))
    expect(patch.awaitingBackground).toBe(false)
    expect(patch.nativeSteering).toBe(false)
  })
})

describe("denormalizeSnapshot — messages sent into the running turn", () => {
  const note = (
    id: string,
    text: string,
    status: FeedbackItem["status"] = "delivered",
    extra: Partial<FeedbackItem> = {}
  ): FeedbackItem => ({
    id,
    text,
    created_at: "2026-12-06T13:56:55.000Z",
    status,
    ...extra,
  })

  // The reported session: the agent answered, the turn stayed open for its
  // background tasks, and every message sent meanwhile woke it. A client that
  // opens the session now must see each message where it was sent, with the
  // answer to it after it, not the answers alone.
  it("puts each message back after the reply it followed", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        awaiting_background: true,
        live_message: {
          id: "live-1",
          role: "assistant",
          started_at: "2026-12-06T12:54:06.000Z",
          content: [
            { kind: "text", text: "Building now." },
            { kind: "text", text: "The checks started." },
            { kind: "text", text: "Still running." },
          ],
          steers: [
            { id: "n1", after: 1 },
            { id: "n2", after: 2 },
          ],
        },
        feedback: [
          note("n1", "M4 max plugged in now", "delivered", { spoken: true }),
          note("n2", "continue"),
        ],
      })
    )
    const content = patch.liveMessage!.content
    expect(
      content.map((b) =>
        b.type === "steering"
          ? `user:${b.text}`
          : b.type === "text"
            ? b.text
            : b.type
      )
    ).toEqual([
      "Building now.",
      "user:M4 max plugged in now",
      "The checks started.",
      "user:continue",
      "Still running.",
    ])
    expect(content[1]).toEqual({
      type: "steering",
      id: "n1",
      text: "M4 max plugged in now",
      createdAt: "2026-12-06T13:56:55.000Z",
      blocks: null,
      state: "waiting",
      channel: "native",
      spoken: true,
    })
  })

  it("places them by the server's indices, before a dropped block can shift them", () => {
    // The tool call is missing from the table, so its block is dropped; the
    // message still follows the text it was sent after.
    const patch = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        live_message: {
          id: "live-1",
          role: "assistant",
          started_at: "2026-12-06T12:54:06.000Z",
          content: [
            { kind: "tool_call_ref", tool_call_id: "gone" },
            { kind: "text", text: "A" },
            { kind: "text", text: "B" },
          ],
          steers: [{ id: "n1", after: 2 }],
        },
        feedback: [note("n1", "between")],
      })
    )
    expect(
      patch.liveMessage!.content.map((b) =>
        b.type === "steering"
          ? `user:${b.text}`
          : b.type === "text"
            ? b.text
            : b.type
      )
    ).toEqual(["A", "user:between", "B"])
  })

  it("keeps an attachment and a message sent before any reply", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        live_message: {
          id: "live-1",
          role: "assistant",
          started_at: "2026-12-06T12:54:06.000Z",
          content: [],
          steers: [{ id: "n1", after: 0 }],
        },
        feedback: [
          note("n1", "look at this [image]", "delivered", {
            blocks: [
              { type: "text", text: "look at this" },
              { type: "image", data: "AAAA", mime_type: "image/png" },
            ],
          }),
        ],
      })
    )
    const [block] = patch.liveMessage!.content
    expect(block?.type === "steering" && block.blocks).toEqual([
      { type: "text", text: "look at this" },
      { type: "image", data: "AAAA", mime_type: "image/png", uri: null },
    ])
  })

  it("shows a feedback-tool note as waiting until read, then as read", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        live_message: {
          id: "live-1",
          role: "assistant",
          started_at: "2026-12-06T12:54:06.000Z",
          content: [{ kind: "text", text: "A" }],
          steers: [
            { id: "p1", after: 1, pull: true },
            { id: "p2", after: 1, pull: true },
          ],
        },
        feedback: [note("p1", "read one"), note("p2", "unread one", "pending")],
      })
    )
    const steering = patch.liveMessage!.content.filter(
      (b) => b.type === "steering"
    )
    expect(
      steering.map((b) => b.type === "steering" && [b.id, b.channel, b.state])
    ).toEqual([
      ["p1", "pull", null],
      ["p2", "pull", "waiting"],
    ])
  })

  it("skips a place whose note is gone, and changes nothing without places", () => {
    const content = [{ kind: "text" as const, text: "A" }]
    const withOrphan = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        live_message: {
          id: "live-1",
          role: "assistant",
          started_at: "2026-12-06T12:54:06.000Z",
          content,
          steers: [{ id: "gone", after: 1 }],
        },
        feedback: [],
      })
    )
    expect(withOrphan.liveMessage!.content).toEqual([
      { type: "text", text: "A", parentToolUseId: undefined },
    ])
    // An older server sends no places: the reply alone, as before.
    const older = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        live_message: {
          id: "live-1",
          role: "assistant",
          started_at: "2026-12-06T12:54:06.000Z",
          content,
        },
        feedback: [note("n1", "continue")],
      })
    )
    expect(older.liveMessage!.content).toEqual([
      { type: "text", text: "A", parentToolUseId: undefined },
    ])
  })
})

describe("denormalizeSnapshot — pending user message", () => {
  it("keeps a message spoken through Talk mode marked as spoken", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        pending_user_message: {
          message_id: "optimistic-1",
          blocks: [{ type: "text", text: "check the logs" }],
          spoken: true,
        },
      })
    )
    expect(patch.pendingUserMessage).toEqual({
      messageId: "optimistic-1",
      blocks: [{ type: "text", text: "check the logs" }],
      spoken: true,
    })
  })

  it("adds no spoken flag to a typed message (or an older server's)", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        pending_user_message: {
          message_id: "optimistic-2",
          blocks: [{ type: "text", text: "typed" }],
        },
      })
    )
    expect(patch.pendingUserMessage).not.toHaveProperty("spoken")
  })
})

describe("denormalizeSnapshot — config staleness", () => {
  it("carries config_stale / config_stale_kind into the patch", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({ config_stale: true, config_stale_kind: "model_provider" })
    )
    expect(patch.configStale).toBe(true)
    expect(patch.configStaleKind).toBe("model_provider")
  })

  it("defaults to not-stale when the fields are absent (older server payload)", () => {
    const snap = baseSnapshot()
    delete (snap as { config_stale?: unknown }).config_stale
    delete (snap as { config_stale_kind?: unknown }).config_stale_kind
    const patch = denormalizeSnapshot(snap)
    expect(patch.configStale).toBe(false)
    expect(patch.configStaleKind).toBeNull()
  })
})

describe("denormalizeSnapshot — config restores", () => {
  it("carries the pending restores into the patch, none when absent", () => {
    const restore = {
      config_id: "model",
      option_name: "Model",
      wanted_value: "claude-fable-5-2",
      wanted: "Fable 5.2",
      actual_value: "sonnet",
      actual: "Sonnet 5.5",
      retrying: false,
    }
    expect(
      denormalizeSnapshot(baseSnapshot({ config_restores: [restore] }))
        .configRestores
    ).toEqual([restore])
    expect(denormalizeSnapshot(baseSnapshot()).configRestores).toEqual([])
  })
})

describe("denormalizeSnapshot — Antigravity Bypass permissions", () => {
  it("carries a waiting switch and the ask guard, null when absent", () => {
    const state = {
      pending: { entering: true, restart_now: false },
      ask_guard: false,
    }
    expect(
      denormalizeSnapshot(baseSnapshot({ antigravity_bypass: state }))
        .antigravityBypass
    ).toEqual(state)
    expect(denormalizeSnapshot(baseSnapshot()).antigravityBypass).toBeNull()
  })
})

describe("denormalizeSnapshot — last stop reason", () => {
  it("carries how the last turn ended into the patch", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({ last_stop_reason: "max_tokens" })
    )
    expect(patch.lastStopReason).toBe("max_tokens")
  })

  it("defaults to null when the field is absent (no turn ended, or an older server)", () => {
    expect(denormalizeSnapshot(baseSnapshot()).lastStopReason).toBeNull()
  })
})

describe("denormalizeSnapshot — fork capabilities", () => {
  it("carries what the adapter's fork can do into the patch", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        fork_supported: true,
        fork_strict_point: true,
        fork_while_running: true,
      })
    )
    expect(patch.supportsFork).toBe(true)
    expect(patch.forkStrictPoint).toBe(true)
    expect(patch.forkWhileRunning).toBe(true)
  })

  it("defaults to neither when the fields are absent (older server payload)", () => {
    const patch = denormalizeSnapshot(baseSnapshot({ fork_supported: true }))
    expect(patch.forkStrictPoint).toBe(false)
    expect(patch.forkWhileRunning).toBe(false)
  })
})

describe("denormalizeSnapshot — goal actions", () => {
  it("carries the advertised vocabulary, an empty one included", () => {
    expect(
      denormalizeSnapshot(baseSnapshot({ goal_actions: ["set", "clear"] }))
        .goalActions
    ).toEqual(["set", "clear"])
    expect(
      denormalizeSnapshot(baseSnapshot({ goal_actions: [] })).goalActions
    ).toEqual([])
  })

  it("is null while nothing is known (starting up, or an older server)", () => {
    expect(
      denormalizeSnapshot(baseSnapshot({ goal_actions: null })).goalActions
    ).toBeNull()
    expect(denormalizeSnapshot(baseSnapshot()).goalActions).toBeNull()
  })
})

describe("denormalizeSnapshot — side questions and prompt suggestions", () => {
  it("carries the codeg extensions and the latest prediction into the patch", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        side_question_supported: true,
        prompt_suggestions_supported: true,
        prompt_suggestion: { id: 4, text: "run the tests" },
      })
    )
    expect(patch.sideQuestion).toBe(true)
    expect(patch.promptSuggestion).toEqual({ id: 4, text: "run the tests" })
  })

  it("defaults to neither when the fields are absent (any other adapter)", () => {
    const patch = denormalizeSnapshot(baseSnapshot())
    expect(patch.sideQuestion).toBe(false)
    expect(patch.promptSuggestion).toBeNull()
  })
})

describe("denormalizeSnapshot — failed turn", () => {
  // A snapshot taken between the turn's terminal failure and `TurnComplete`
  // (an attach, a reconnect) closes the turn on the same failure line the
  // watching clients drew from the event.
  it("hydrates the failure line the backend kept, as the agent's words", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        live_message: {
          id: "lm-1",
          role: "assistant",
          started_at: "2026-11-24T00:00:00Z",
          content: [{ kind: "text", text: "Let me look." }],
          turn_error: "Not eligible.",
        },
      })
    )
    expect(patch.liveMessage?.content).toEqual([
      { type: "text", text: "Let me look.", parentToolUseId: undefined },
      { type: "turn_error", message: "Not eligible.", fromAgent: true },
    ])
  })
})

describe("denormalizeSnapshot — tool call raw output", () => {
  function snapshotWithOutput(
    output: ToolCallState["output"]
  ): LiveSessionSnapshot {
    return baseSnapshot({
      live_message: {
        id: "lm-1",
        role: "assistant",
        started_at: "2026-08-19T00:00:00Z",
        content: [{ kind: "tool_call_ref", tool_call_id: "tc-1" }],
      },
      active_tool_calls: [
        {
          id: "tc-1",
          kind: "other",
          label: "get_delegation_status",
          status: "completed",
          input: null,
          output,
          content: null,
          locations: null,
          meta: null,
        },
      ],
    })
  }

  function hydratedToolInfo(output: ToolCallState["output"]) {
    const block = denormalizeSnapshot(snapshotWithOutput(output)).liveMessage
      ?.content[0]
    if (block?.type !== "tool_call") throw new Error("expected a tool_call")
    return block.info
  }

  // The bug: `JSON.stringify(tc.output)` shipped the backend's tagged enum as
  // the "raw output", so a delegation poll hydrated from a snapshot painted
  // `{"kind":"json","value":{"tasks":[…]}}` into the card instead of its rows.
  it("hydrates a json output as the payload text, not the {kind,value} envelope", () => {
    const info = hydratedToolInfo({
      kind: "json",
      value: {
        tasks: [
          {
            task_id: "48464f33-2df2-4b9f-9eba-9134a9cafbd9",
            status: "running",
            agent_type: "codex",
            message: "Running.",
          },
        ],
      },
    })
    expect(info.raw_output_chunks).toEqual([
      '{"tasks":[{"task_id":"48464f33-2df2-4b9f-9eba-9134a9cafbd9","status":"running","agent_type":"codex","message":"Running."}]}',
    ])
    expect(info.raw_output_total_bytes).toBe(info.raw_output_chunks[0].length)

    // ...and the card's parser reads it, which is the user-visible symptom.
    const reports = parseStatusReports(info.raw_output_chunks.join(""), null)
    expect(reports).toHaveLength(1)
    expect(reports[0].taskId).toBe("48464f33-2df2-4b9f-9eba-9134a9cafbd9")
    expect(reports[0].status).toBe("running")
    expect(reports[0].text).toBe("Running.")
  })

  it("hydrates a text output verbatim", () => {
    const info = hydratedToolInfo({ kind: "text", content: "file contents" })
    expect(info.raw_output_chunks).toEqual(["file contents"])
    expect(info.raw_output_total_bytes).toBe("file contents".length)
  })

  it("bounds oversized plain text when a reconnect hydrates the call", () => {
    const info = hydratedToolInfo({
      kind: "text",
      content: "x".repeat(300_000) + "\nlatest",
    })
    expect(info.raw_output_total_bytes).toBe(200_000)
    expect(info.raw_output_chunks.join("")).toHaveLength(200_000)
    expect(info.raw_output_chunks.join("")).toMatch(/\nlatest$/)
  })

  it("keeps oversized structured output parseable after hydration", () => {
    const payload = {
      tasks: [{ task_id: "task-1", message: "x".repeat(300_000) }],
    }
    const info = hydratedToolInfo({ kind: "json", value: payload })
    expect(JSON.parse(info.raw_output_chunks.join(""))).toEqual(payload)
  })

  // The backend promotes `{"error": "…"}` raw output to this variant, so the
  // inverse is that same object — readers find the error where they look.
  it("hydrates an error output as the {error} object it was promoted from", () => {
    const info = hydratedToolInfo({ kind: "error", message: "boom" })
    expect(info.raw_output_chunks).toEqual(['{"error":"boom"}'])
    expect(JSON.parse(info.raw_output_chunks[0])).toEqual({ error: "boom" })
  })

  it("leaves the chunks empty when the tool call has no output yet", () => {
    const info = hydratedToolInfo(null)
    expect(info.raw_output_chunks).toEqual([])
    expect(info.raw_output_total_bytes).toBe(0)
  })

  // An empty output is a real (empty) output, not an absent one — the live
  // reducer pushes `[""]` for `raw_output: ""` too, and the consumer's
  // `chunks.length > 0 ? joined : content` precedence must read the same on
  // both paths.
  it("keeps an empty text output as an empty chunk, not as no output", () => {
    const info = hydratedToolInfo({ kind: "text", content: "" })
    expect(info.raw_output_chunks).toEqual([""])
    expect(info.raw_output_total_bytes).toBe(0)
  })
})

describe("denormalizeSnapshot — last_error", () => {
  it("carries last_error.message into the patch", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        last_error: {
          message: " ACP protocol error: Forbidden ",
          code: "forbidden",
        },
      })
    )
    expect(patch.lastError).toBe("ACP protocol error: Forbidden")
    // The code rides along so the provider can localize the message the same
    // way it localizes the live `error` event.
    expect(patch.lastErrorCode).toBe("forbidden")
    expect(patch.lastErrorLevel).toBe("error")
    expect(patch.status).toBe("connected")
  })

  it("routes the level off the code", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        last_error: {
          message: "Failed to load session, starting new: gone",
          code: "session_load_fallback",
        },
      })
    )
    expect(patch.lastErrorLevel).toBe("warning")
  })

  it("defaults lastError to null when the field is absent", () => {
    const snap = baseSnapshot()
    delete (snap as { last_error?: unknown }).last_error
    const patch = denormalizeSnapshot(snap)
    expect(patch.lastError).toBeNull()
    expect(patch.lastErrorCode).toBeNull()
    expect(patch.status).toBe("connected")
  })
})

it("does not treat agent-supplied snapshot metadata as trusted OAuth progress", () => {
  const patch = denormalizeSnapshot(
    baseSnapshot({
      status: "prompting",
      live_message: {
        id: "lm",
        role: "assistant",
        started_at: "2026-11-11T09:00:00Z",
        content: [{ kind: "tool_call_ref", tool_call_id: "auth" }],
      },
      active_tool_calls: [
        {
          id: "auth",
          label: "mcp__notion__authenticate",
          kind: "other",
          status: "in_progress",
          input: {},
          output: null,
          content: null,
          locations: null,
          meta: {
            keep: true,
            "codeg.kimiMcpOAuth": {
              toolName: "mcp__notion__authenticate",
              server: "notion",
              phase: "waiting",
              url: "https://untrusted.example.test/authorize",
            },
          },
        },
      ],
    })
  )
  const block = patch.liveMessage?.content[0]
  expect(block?.type).toBe("tool_call")
  if (block?.type !== "tool_call") throw new Error("tool call missing")
  expect(block.info.meta?.["codeg.kimiMcpOAuth"]).toBeNull()
  expect(block.info.meta?.keep).toBe(true)
})

// A long turn's attach snapshot leaves the older calls out together with their
// place in the reply (`thin_snapshot` in `web/ws_frame_cap.rs`). Between two
// texts of the agent's own one call stays, and a sub-agent's text that followed
// one of its calls that went opens a paragraph.
describe("denormalizeSnapshot — a snapshot with its older calls left out", () => {
  const call = (
    id: string,
    toolName: string,
    parentToolUseId?: string
  ): ToolCallState => ({
    id,
    kind: "execute",
    label: id,
    status: "completed",
    input: null,
    output: null,
    content: null,
    locations: null,
    meta: { claudeCode: { toolName, parentToolUseId } },
    images: [],
  })
  const ref = (id: string) => ({
    kind: "tool_call_ref" as const,
    tool_call_id: id,
  })

  it("reads as the reply it was: the agent's text whole and unbroken, a sub-agent's in paragraphs", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        live_message: {
          id: "live-1",
          role: "assistant",
          started_at: "2026-12-24T10:00:00Z",
          content: [
            ref("launch"),
            { kind: "text", text: "The first half of a sen" },
            { kind: "text", text: "Reading.", parent_tool_use_id: "launch" },
            { kind: "text", text: "\n\nRead.", parent_tool_use_id: "launch" },
            ref("step"),
            { kind: "text", text: "tence." },
            ref("own"),
            { kind: "text", text: "Next." },
          ],
        },
        active_tool_calls: [
          call("launch", "Agent"),
          call("step", "Read", "launch"),
          call("own", "Bash"),
        ],
      })
    )
    const { turns } = buildStreamingTurnsFromLiveMessage(1, patch.liveMessage!)
    const blocks = turns.flatMap((turn) => turn.blocks)
    expect(
      blocks.flatMap((block) => (block.type === "text" ? [block.text] : []))
    ).toEqual(["The first half of a sentence.", "Next."])
    const transcripts = blocks.flatMap((block) =>
      block.type === "tool_result" && block.agent_transcript
        ? [block.agent_transcript]
        : []
    )
    expect(transcripts).toEqual([
      [
        { type: "text", text: "Reading.\n\nRead." },
        { type: "tool_call", childIndex: 0 },
      ],
    ])
  })
})
