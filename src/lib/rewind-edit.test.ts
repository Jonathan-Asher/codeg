import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  getFolderConversation: vi.fn(),
}))

import { getFolderConversation } from "@/lib/api"
import {
  rewindEditReport,
  sendRewindEdit,
  type RewindSendCallbacks,
} from "@/lib/rewind-edit"
import type { DbConversationDetail, MessageTurn } from "@/lib/types"
import {
  getRuntimeSession,
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"

const mockGetFolderConversation = vi.mocked(getFolderConversation)
const CONVERSATION = 7

function said(
  id: string,
  role: MessageTurn["role"],
  text: string,
  agentMessageId?: string
): MessageTurn {
  return {
    id,
    role,
    blocks: [{ type: "text", text }],
    timestamp: "2026-12-06T10:00:00.000Z",
    ...(agentMessageId ? { agent_message_id: agentMessageId } : {}),
  }
}

/** first question → answer → second question → answer → third → answer. */
const HISTORY = [
  said("turn-0", "user", "first question", "uuid-0"),
  said("turn-1", "assistant", "first answer"),
  said("turn-2", "user", "second question", "uuid-2"),
  said("turn-3", "assistant", "second answer"),
  said("turn-4", "user", "third question", "uuid-4"),
  said("turn-5", "assistant", "third answer"),
]

function detail(turns: MessageTurn[]): DbConversationDetail {
  return {
    summary: {
      id: CONVERSATION,
      folder_id: 1,
      agent_type: "claude_code",
      title: "t",
      title_locked: false,
      status: "completed",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: "sess-1",
      message_count: turns.length,
      child_count: 0,
      created_at: "2026-12-06T10:00:00.000Z",
      updated_at: "2026-12-06T10:00:00.000Z",
      pinned_at: null,
    },
    turns,
    session_stats: null,
  }
}

async function seed(turns: MessageTurn[]) {
  mockGetFolderConversation.mockResolvedValue(detail(turns))
  const applied = await useConversationRuntimeStore
    .getState()
    .actions.refetchDetail(CONVERSATION)
  expect(applied).toBe(true)
}

const session = () => getRuntimeSession(CONVERSATION)
const shownIds = () => [
  ...(session()?.detail?.turns ?? []).map((t) => t.id),
  ...(session()?.localTurns ?? []).map((t) => t.id),
  ...(session()?.optimisticTurns ?? []).map((t) => t.id),
]

/** Edit "second question" (turn-2) into `text`, the send answering with
 *  `answer`. */
function edit(answer: (callbacks: RewindSendCallbacks) => void) {
  const send = vi.fn(async (callbacks: RewindSendCallbacks) => {
    // Sent while the edited message shows, waiting.
    expect(session()?.optimisticTurns.map((t) => t.id)).toEqual([
      "optimistic-new",
    ])
    expect(session()?.syncState).toBe("awaiting_persist")
    answer(callbacks)
  })
  const outcome = sendRewindEdit({
    conversationId: CONVERSATION,
    message: HISTORY[2],
    agentMessageId: "uuid-2",
    edited: said("optimistic-new", "user", "second question, sharper"),
    send,
  })
  return { outcome, send }
}

beforeEach(() => {
  resetConversationRuntimeStore()
  mockGetFolderConversation.mockReset()
})

afterEach(() => {
  resetConversationRuntimeStore()
})

describe("sendRewindEdit", () => {
  it("cuts the view at the edited message once the agent cut its session", async () => {
    await seed(HISTORY)
    const { outcome, send } = edit((callbacks) => callbacks.onAccepted())
    await expect(outcome).resolves.toEqual({ kind: "sent" })
    expect(send).toHaveBeenCalledTimes(1)
    // The message and everything after it are gone; the edited one goes on
    // from where it was.
    expect(shownIds()).toEqual(["turn-0", "turn-1", "optimistic-new"])
    expect(session()?.syncState).toBe("awaiting_persist")
    // Nothing reloads the history it just cut.
    expect(mockGetFolderConversation).toHaveBeenCalledTimes(1)
  })

  it("leaves everything as it was while a turn runs", async () => {
    await seed(HISTORY)
    for (const answer of [
      (c: RewindSendCallbacks) => c.onTurnInProgress(),
      // The agent's own word for it.
      (c: RewindSendCallbacks) => c.onRewindRefused("busy"),
    ]) {
      await expect(edit(answer).outcome).resolves.toEqual({ kind: "busy" })
      expect(shownIds()).toEqual(HISTORY.map((t) => t.id))
      expect(session()?.syncState).toBe("idle")
    }
  })

  it("passes any other refusal on with the agent's reason", async () => {
    await seed(HISTORY)
    await expect(
      edit((c) => c.onRewindRefused("beforeCompaction")).outcome
    ).resolves.toEqual({ kind: "refused", reason: "beforeCompaction" })
    expect(shownIds()).toEqual(HISTORY.map((t) => t.id))
  })

  it("says the pool is full, changing nothing", async () => {
    await seed(HISTORY)
    await expect(
      edit((c) => c.onPoolExhausted({ resumesAt: 1_700_000_000 })).outcome
    ).resolves.toEqual({ kind: "poolWait", resumesAt: 1_700_000_000 })
    expect(shownIds()).toEqual(HISTORY.map((t) => t.id))
  })

  it("reports a failure itself, so the send raises no toast of its own", async () => {
    await seed(HISTORY)
    const error = new Error("The agent's history does not match")
    let shownByCaller: boolean | undefined
    await expect(
      edit((c) => {
        shownByCaller = c.onSendFailed(error)
      }).outcome
    ).resolves.toEqual({ kind: "failed", error })
    expect(shownByCaller).toBe(true)
    expect(shownIds()).toEqual(HISTORY.map((t) => t.id))
  })

  it("treats a send that threw, or never answered, as failed", async () => {
    await seed(HISTORY)
    const thrown = sendRewindEdit({
      conversationId: CONVERSATION,
      message: HISTORY[2],
      agentMessageId: "uuid-2",
      edited: said("optimistic-new", "user", "x"),
      send: () => Promise.reject(new Error("gone")),
    })
    await expect(thrown).resolves.toMatchObject({ kind: "failed" })
    await expect(edit(() => {}).outcome).resolves.toMatchObject({
      kind: "failed",
    })
    expect(shownIds()).toEqual(HISTORY.map((t) => t.id))
  })

  it("reloads the history when the message can't be found to cut at", async () => {
    // A reload renamed it meanwhile and dropped its agent id: the transcript
    // brings the rewound history back instead.
    await seed(HISTORY.map((turn) => ({ ...turn, agent_message_id: null })))
    const rewound = [
      ...HISTORY.slice(0, 2),
      said("turn-2", "user", "second question, sharper", "uuid-9"),
    ]
    mockGetFolderConversation.mockResolvedValue(detail(rewound))
    await expect(
      sendRewindEdit({
        conversationId: CONVERSATION,
        message: said("turn-x", "user", "second question"),
        agentMessageId: "uuid-2",
        edited: said("optimistic-new", "user", "second question, sharper"),
        send: async (c) => c.onAccepted(),
      })
    ).resolves.toEqual({ kind: "sent" })
    await vi.waitFor(() =>
      expect(mockGetFolderConversation).toHaveBeenCalledTimes(2)
    )
    await vi.waitFor(() =>
      expect(session()?.detail?.turns.map((t) => t.id)).toEqual([
        "turn-0",
        "turn-1",
        "turn-2",
      ])
    )
  })
})

describe("rewindEditReport", () => {
  const describeError = (e: unknown) => (e instanceof Error ? e.message : "?")

  it("asks to wait for (or stop) a running turn, offering no fork", () => {
    expect(rewindEditReport({ kind: "busy" }, true, describeError)).toEqual({
      level: "warning",
      title: { key: "editMessageWaitForTurn" },
      offerFork: false,
    })
    expect(
      rewindEditReport(
        { kind: "poolWait", resumesAt: null },
        true,
        describeError
      ).offerFork
    ).toBe(false)
  })

  it("offers no fork where the reply before the message is out of reach too", () => {
    // A forked Codex conversation's inherited message, or its first after the
    // fork point: codex-acp can't fork at the inherited reply before it either.
    for (const reason of ["forkedHistory", "firstTurn"]) {
      expect(
        rewindEditReport({ kind: "refused", reason }, true, describeError)
      ).toEqual({
        level: "warning",
        title: { key: "editMessageRefused", values: { reason } },
        offerFork: false,
      })
    }
    // A history Codex can't rewind still forks.
    expect(
      rewindEditReport(
        { kind: "refused", reason: "notRewindable" },
        true,
        describeError
      ).offerFork
    ).toBe(true)
  })

  it("offers the fork after any other refusal, where a fork can take it", () => {
    expect(
      rewindEditReport(
        { kind: "refused", reason: "beforeCompaction" },
        true,
        describeError
      )
    ).toEqual({
      level: "warning",
      title: {
        key: "editMessageRefused",
        values: { reason: "beforeCompaction" },
      },
      offerFork: true,
    })
    expect(
      rewindEditReport({ kind: "unresolved" }, true, describeError)
    ).toMatchObject({
      title: { key: "editMessageRefused", values: { reason: "unavailable" } },
      offerFork: true,
    })
    expect(
      rewindEditReport({ kind: "unsupported" }, true, describeError)
    ).toMatchObject({
      title: { key: "editMessageRewindUnsupported" },
      offerFork: true,
    })
    expect(
      rewindEditReport(
        { kind: "failed", error: new Error("history does not match") },
        true,
        describeError
      )
    ).toEqual({
      level: "error",
      title: {
        key: "editMessageFailed",
        values: { error: "history does not match" },
      },
      offerFork: true,
    })
  })

  it("offers no fork where none could take the edit", () => {
    for (const outcome of [
      { kind: "refused", reason: "unavailable" } as const,
      { kind: "unresolved" } as const,
      { kind: "failed", error: new Error("x") } as const,
    ]) {
      expect(rewindEditReport(outcome, false, describeError).offerFork).toBe(
        false
      )
    }
  })
})
