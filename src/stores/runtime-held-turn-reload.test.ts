/**
 * A turn held open for background work, opened by a client that was not
 * watching when the user's messages went into it (a reload, a second window, a
 * tab reopened).
 *
 * The agent answered, its background tasks kept the turn open, and every
 * message sent meanwhile woke it: the agent's transcript has each message as a
 * user turn with its answer after it. The client builds the running reply from
 * the server's snapshot, which says where each message sat (`steers`), and the
 * transcript from disk. The thread must read like the session did: each
 * message once, where it was sent, its answer after it.
 */

import { afterEach, describe, expect, it } from "vitest"

import type { LiveMessage } from "@/contexts/acp-connections-context"
import { denormalizeSnapshot } from "@/lib/snapshot-denormalize"
import type {
  DbConversationDetail,
  FeedbackItem,
  LiveSessionSnapshot,
  MessageTurn,
  TurnRole,
} from "@/lib/types"
import {
  getTimelineTurns,
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"

const CID = 334
const PROMPT_AT = "2026-12-06T12:54:06.418Z"
const ANSWER_AT = "2026-12-06T12:57:20.000Z"
/** When the server took each message, then when the agent wrote its copy. */
const N1_AT = "2026-12-06T13:56:55.100Z"
const N1_COPY_AT = "2026-12-06T13:56:55.526Z"
const N1_ANSWER_AT = "2026-12-06T13:57:07.000Z"
const N2_AT = "2026-12-06T13:58:09.900Z"
const N2_COPY_AT = "2026-12-06T13:58:10.099Z"
const N2_ANSWER_AT = "2026-12-06T13:58:28.000Z"

function turn(
  id: string,
  role: TurnRole,
  text: string,
  timestamp: string
): MessageTurn {
  return { id, role, blocks: [{ type: "text", text }], timestamp }
}

/** The agent's own transcript, as a detail fetched mid-turn parses it. */
const transcript = [
  turn("u1", "user", "make codeg use less battery", PROMPT_AT),
  turn("a1", "assistant", "Building now.", ANSWER_AT),
  turn("u2", "user", "M4 max plugged in now", N1_COPY_AT),
  turn("a2", "assistant", "The checks started.", N1_ANSWER_AT),
  turn("u3", "user", "continue", N2_COPY_AT),
  turn("a3", "assistant", "Still running.", N2_ANSWER_AT),
]

function note(id: string, text: string, at: string): FeedbackItem {
  return { id, text, created_at: at, status: "delivered", delivered_at: at }
}

/** The running reply as the snapshot rebuilds it. */
function snapshotLiveMessage(
  steers: { id: string; after: number }[] | undefined
): LiveMessage {
  const patch = denormalizeSnapshot({
    connection_id: "conn-1",
    conversation_id: CID,
    folder_id: null,
    status: "prompting",
    external_id: "sess-1",
    live_message: {
      id: "live-1",
      role: "assistant",
      started_at: PROMPT_AT,
      content: [
        { kind: "text", text: "Building now." },
        { kind: "text", text: "The checks started." },
        { kind: "text", text: "Still running." },
      ],
      ...(steers ? { steers } : {}),
    },
    feedback: [
      note("n1", "M4 max plugged in now", N1_AT),
      note("n2", "continue", N2_AT),
    ],
    awaiting_background: true,
    active_tool_calls: [],
    pending_permission: null,
    modes: null,
    current_mode: null,
    config_options: null,
    prompt_capabilities: null,
    usage: null,
    fork_supported: false,
    available_commands: [],
    selectors_ready: true,
    event_seq: 40,
  } as LiveSessionSnapshot)
  return patch.liveMessage!
}

function seed(liveMessage: LiveMessage, inFlightUserTurnId: string | null) {
  const detail: DbConversationDetail = {
    summary: {
      id: CID,
      folder_id: 1,
      title: "t",
      title_locked: false,
      agent_type: "claude_code",
      status: "in_progress",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: "sess-1",
      message_count: transcript.length,
      child_count: 0,
      created_at: PROMPT_AT,
      updated_at: N2_ANSWER_AT,
      pinned_at: null,
    },
    turns: transcript,
    in_flight_user_turn_id: inFlightUserTurnId,
  }
  const next = new Map(useConversationRuntimeStore.getState().byConversationId)
  next.set(CID, {
    conversationId: CID,
    externalId: "sess-1",
    dbConversationId: CID,
    detail,
    detailLoading: false,
    detailError: null,
    acpLoadError: null,
    localTurns: [],
    backgroundTurns: [],
    pendingBackgroundSettlements: [],
    pendingCancelledTurnReports: null,
    optimisticTurns: [],
    liveMessage,
    syncState: "idle" as const,
    activeTurnToken: null,
    lastTurnOwned: false,
    liveOwnsActiveTurn: false,
    delegationKickoffText: null,
    sessionStats: null,
    historyAssistantBaseline: null,
    batchBoundaryIndex: null,
    batchBoundaryPrefixHash: null,
    loadingOlderTurns: false,
    olderTurnsPrependEpoch: 0,
    pendingOutOfTurnContent: false,
    pendingCleanup: false,
  })
  useConversationRuntimeStore.setState({ byConversationId: next })
}

/** What the thread reads, top to bottom: `role: text`. */
const thread = () =>
  getTimelineTurns(CID).map(
    (t) =>
      `${t.turn.role}: ${t.turn.blocks
        .map((b) => (b.type === "text" ? b.text : `<${b.type}>`))
        .join("")}`
  )

afterEach(() => {
  resetConversationRuntimeStore()
})

describe("a held turn opened from a snapshot", () => {
  const expected = [
    "user: make codeg use less battery",
    "assistant: Building now.",
    "user: M4 max plugged in now",
    "assistant: The checks started.",
    "user: continue",
    "assistant: Still running.",
  ]

  it("shows each message once, where it was sent, with its answer after it", () => {
    seed(
      snapshotLiveMessage([
        { id: "n1", after: 1 },
        { id: "n2", after: 2 },
      ]),
      "u1"
    )
    expect(thread()).toEqual(expected)
  })

  it("does the same when the backend could not stamp the prompt", () => {
    seed(
      snapshotLiveMessage([
        { id: "n1", after: 1 },
        { id: "n2", after: 2 },
      ]),
      null
    )
    expect(thread()).toEqual(expected)
  })
})
