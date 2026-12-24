import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { TurnBusyError } from "@/lib/turn-busy"
import type { ImageInputAttachment } from "@/components/chat/message-input-attachments"

// A fake connection store standing in for `AcpConnectionsProvider`: one entry
// under the Quick Ask key, subscribers notified on every change. The hook
// re-reads `useConnection` on each render, so tests `rerender()` after moving
// the connection along.
const h = vi.hoisted(() => {
  type FakeConn = {
    connectionId: string
    agentType: string
    workingDir: string | null
    status: string
    nativeSteering: boolean
    awaitingBackground: boolean
    sessionId: string | null
    isViewer: boolean
    error: string | null
    liveMessage: unknown
    configOptions: null
    promptCapabilities: {
      image: boolean
      audio: boolean
      embedded_context: boolean
    }
  }
  const state: {
    conn: FakeConn | undefined
    connectedStatus: string
    nativeSteering: boolean
    caps: FakeConn["promptCapabilities"]
    listeners: Set<() => void>
  } = {
    conn: undefined,
    connectedStatus: "connected",
    nativeSteering: false,
    caps: { image: true, audio: false, embedded_context: true },
    listeners: new Set(),
  }
  const emit = () => state.listeners.forEach((l) => l())
  const store = {
    getConnection: () => state.conn,
    getConnectPending: () => undefined,
    getConnectError: () => undefined,
    getActiveKey: () => null,
    subscribeKey: (_key: string, cb: () => void) => {
      state.listeners.add(cb)
      return () => state.listeners.delete(cb)
    },
    subscribeActiveKey: () => () => {},
  }
  const actions = {
    connect: vi.fn(
      async (
        _key: string,
        agentType: string,
        workingDir?: string,
        sessionId?: string
      ) => {
        state.conn = {
          connectionId: "conn-1",
          agentType,
          workingDir: workingDir ?? null,
          status: state.connectedStatus,
          nativeSteering: state.nativeSteering,
          awaitingBackground: false,
          sessionId: sessionId ?? "sess-new",
          isViewer: false,
          error: null,
          liveMessage: null,
          configOptions: null,
          promptCapabilities: state.caps,
        }
        emit()
      }
    ),
    disconnect: vi.fn(async () => {
      state.conn = undefined
      emit()
      return true
    }),
    disconnectIfIdle: vi.fn(async () => {}),
    sendPrompt: vi.fn(async () => {}),
    setConfigOption: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    registerLiveSurfaceKeys: vi.fn(),
  }
  const api = {
    createChatDir: vi.fn(async () => ({
      path: "/data/chat-sessions/2026-09-29/0123456789abcdef0123456789abcdef",
    })),
    createConversation: vi.fn(async () => 77),
    discardPrivateQuickAsk: vi.fn(async (dir: string) => ({
      removed: [dir],
      failed: [],
    })),
    submitSessionFeedback: vi.fn(async () => ({ id: "note-1" })),
    acpGetSessionSnapshot: vi.fn(async () => ({
      native_steering_available: false,
      feedback_tool_available: false,
    })),
  }
  return { state, emit, store, actions, api }
})

vi.mock("@/contexts/acp-connections-context", () => ({
  useAcpActions: () => h.actions,
  useConnectionStore: () => h.store,
}))
vi.mock("@/hooks/use-connection", () => ({
  useConnection: () => ({
    status: h.state.conn?.status ?? null,
    agentType: h.state.conn?.agentType ?? null,
    configOptions: null,
    awaitingBackground: h.state.conn?.awaitingBackground ?? false,
    nativeSteering: h.state.conn?.nativeSteering ?? false,
  }),
}))
vi.mock("@/lib/api", () => h.api)

import {
  insertReplyBeforeQueued,
  quickAskContextKey,
  useQuickAskSession,
  type QueuedQuestion,
  type QuickAskTurn,
  type UseQuickAskSessionArgs,
} from "./use-quick-ask-session"

/** The key of the window's first question. */
const QUICK_ASK_CONTEXT_KEY = quickAskContextKey(0)

/** A pasted / dropped image as the composer's attachment hook stages it. */
const SQUARE: ImageInputAttachment = {
  id: "image:1",
  type: "image",
  data: "iVBORw0KGgo=",
  uri: "file:///uploads/quick-ask-0123/square.png",
  name: "square.png",
  mimeType: "image/png",
}

const SQUARE_BLOCK = {
  type: "image",
  data: SQUARE.data,
  mime_type: "image/png",
  uri: SQUARE.uri,
}

const PRIVATE_DIR =
  "/data/chat-sessions/2026-09-29/0123456789abcdef0123456789abcdef"

function setup(overrides: Partial<UseQuickAskSessionArgs>) {
  const args: UseQuickAskSessionArgs = {
    target: "new",
    agentType: "claude_code",
    folder: { id: 5, path: "/work/project", name: "project" },
    session: null,
    configValues: { model: "haiku", effort: "low" },
    onFolderUsed: vi.fn(),
    onSessionUsed: vi.fn(),
    ...overrides,
  }
  const hook = renderHook(
    (props: UseQuickAskSessionArgs) => useQuickAskSession(props),
    { initialProps: args }
  )
  return { ...hook, args }
}

/** Move the fake connection to `status` (optionally with a reply, and any
 *  other connection fields) and let the hook see it. Leaving `prompting`
 *  ends the hold for background work, as the reducer does. */
function moveTo(
  rerender: (props: UseQuickAskSessionArgs) => void,
  args: UseQuickAskSessionArgs,
  status: string,
  liveMessage?: unknown,
  patch: Partial<NonNullable<typeof h.state.conn>> = {}
) {
  act(() => {
    h.state.conn = {
      ...h.state.conn!,
      status,
      awaitingBackground: false,
      ...(liveMessage !== undefined ? { liveMessage } : {}),
      ...patch,
    }
    h.emit()
    rerender({ ...args })
  })
}

const reply = (text: string) => ({
  id: `live-${text}`,
  role: "assistant",
  content: [{ type: "text", text }],
  startedAt: 1,
})

describe("insertReplyBeforeQueued", () => {
  const q = (id: string, state: "sent" | "queued"): QuickAskTurn => ({
    id,
    role: "user",
    text: id,
    state,
  })
  const r = (id: string) =>
    ({
      id,
      role: "assistant",
      message: { id, role: "assistant", content: [], startedAt: 0 },
      durationMs: 1,
    }) as QuickAskTurn

  it("puts a reply ahead of the questions queued while it was written", () => {
    const out = insertReplyBeforeQueued(
      [q("q1", "sent"), q("q2", "queued"), q("q3", "queued")],
      r("r1")
    )
    expect(out.map((t) => t.id)).toEqual(["q1", "r1", "q2", "q3"])
  })

  it("appends when nothing is queued", () => {
    const out = insertReplyBeforeQueued([q("q1", "sent")], r("r1"))
    expect(out.map((t) => t.id)).toEqual(["q1", "r1"])
  })
})

describe("useQuickAskSession", () => {
  beforeEach(() => {
    h.state.conn = undefined
    h.state.connectedStatus = "connected"
    h.state.nativeSteering = false
    h.state.caps = { image: true, audio: false, embedded_context: true }
    h.state.listeners.clear()
    for (const fn of [...Object.values(h.actions), ...Object.values(h.api)]) {
      fn.mockClear()
    }
  })

  describe("new session in a folder", () => {
    it("creates a real conversation and sends linked to it", async () => {
      const { result, args } = setup({ target: "new" })
      await act(async () => {
        await result.current.send("  What does main.rs do?  ")
      })

      // Connected in the folder with Quick Ask's own picks, not the saved
      // per-agent ones.
      expect(h.actions.connect).toHaveBeenCalledWith(
        QUICK_ASK_CONTEXT_KEY,
        "claude_code",
        "/work/project",
        undefined,
        undefined,
        {
          selectorPrefs: {
            modeId: null,
            configValues: { model: "haiku", effort: "low" },
          },
        }
      )
      expect(h.api.createConversation).toHaveBeenCalledWith(
        5,
        "claude_code",
        "What does main.rs do?"
      )
      expect(h.actions.sendPrompt).toHaveBeenCalledWith(
        QUICK_ASK_CONTEXT_KEY,
        [{ type: "text", text: "What does main.rs do?" }],
        expect.objectContaining({ folderId: 5, conversationId: 77 })
      )
      expect(args.onFolderUsed).toHaveBeenCalledWith(5)
      expect(result.current.binding).toMatchObject({
        target: "new",
        folderId: 5,
        conversationId: 77,
      })
      expect(result.current.thread).toEqual([
        expect.objectContaining({ role: "user", state: "sent" }),
      ])
    })

    it("continues the same conversation for a follow-up", async () => {
      const { result, rerender, args } = setup({ target: "new" })
      await act(async () => {
        await result.current.send("first")
      })
      moveTo(rerender, args, "prompting", reply("one"))
      moveTo(rerender, args, "connected")
      await act(async () => {
        await result.current.send("second")
      })
      expect(h.api.createConversation).toHaveBeenCalledTimes(1)
      expect(h.actions.sendPrompt).toHaveBeenLastCalledWith(
        QUICK_ASK_CONTEXT_KEY,
        [{ type: "text", text: "second" }],
        expect.objectContaining({ folderId: 5, conversationId: 77 })
      )
      // The finished reply was kept in the thread.
      expect(result.current.thread.map((t) => t.role)).toEqual([
        "user",
        "assistant",
        "user",
      ])
    })

    it("starts the next question on a fresh connection, leaving a busy one to finish", async () => {
      const { result, rerender, args } = setup({ target: "new" })
      await act(async () => {
        await result.current.send("long question")
      })
      moveTo(rerender, args, "prompting", reply("still writing"))
      await act(async () => {
        await result.current.clear()
      })
      // Released only if idle: a reply still being written lands in its
      // conversation in the background.
      expect(h.actions.disconnectIfIdle).toHaveBeenCalledWith(
        quickAskContextKey(0)
      )
      expect(h.actions.disconnect).not.toHaveBeenCalled()
      expect(result.current.contextKey).toBe(quickAskContextKey(1))

      h.state.conn = undefined
      await act(async () => {
        await result.current.send("next question")
      })
      expect(h.actions.connect).toHaveBeenLastCalledWith(
        quickAskContextKey(1),
        "claude_code",
        "/work/project",
        undefined,
        undefined,
        expect.anything()
      )
      expect(h.actions.disconnect).not.toHaveBeenCalled()
    })

    it("refuses to start without a folder", async () => {
      const { result } = setup({ target: "new", folder: null })
      let accepted = true
      await act(async () => {
        accepted = await result.current.send("hello")
      })
      expect(accepted).toBe(false)
      expect(result.current.error?.code).toBe("no_folder")
      expect(h.actions.connect).not.toHaveBeenCalled()
    })

    it("lets a saved conversation finish in the background on New question", async () => {
      const { result } = setup({ target: "new" })
      await act(async () => {
        await result.current.send("q")
      })
      await act(async () => {
        await result.current.clear()
      })
      expect(h.actions.disconnectIfIdle).toHaveBeenCalledWith(
        QUICK_ASK_CONTEXT_KEY
      )
      expect(h.actions.disconnect).not.toHaveBeenCalled()
      expect(h.api.discardPrivateQuickAsk).not.toHaveBeenCalled()
      expect(result.current.thread).toEqual([])
      expect(result.current.binding).toBeNull()
    })
  })

  describe("existing session", () => {
    const session = {
      id: 12,
      folderId: 4,
      folderPath: "/work/app",
      agentType: "codex",
      externalId: "codex-sess",
      title: "Refactor",
    }

    it("reopens the session with its own selectors and sends into it", async () => {
      const { result, args } = setup({ target: "existing", session })
      await act(async () => {
        await result.current.send("status?")
      })
      // No selector override: the session keeps its own model/effort.
      expect(h.actions.connect).toHaveBeenCalledWith(
        QUICK_ASK_CONTEXT_KEY,
        "codex",
        "/work/app",
        "codex-sess",
        12,
        undefined
      )
      expect(h.actions.sendPrompt).toHaveBeenCalledWith(
        QUICK_ASK_CONTEXT_KEY,
        [{ type: "text", text: "status?" }],
        expect.objectContaining({ folderId: 4, conversationId: 12 })
      )
      expect(h.api.createConversation).not.toHaveBeenCalled()
      expect(args.onSessionUsed).toHaveBeenCalledWith(12)
    })

    it("steers into a busy session that takes mid-turn messages", async () => {
      h.state.connectedStatus = "prompting"
      // Learned from the backend snapshot, as the composer does: a fresh
      // connection's own state reports the channel late.
      h.api.acpGetSessionSnapshot.mockResolvedValueOnce({
        native_steering_available: true,
        feedback_tool_available: false,
      })
      const { result } = setup({
        target: "existing",
        session,
        steeringEnabled: true,
      })
      await act(async () => {
        await result.current.send("also check tests")
      })
      // Two flags are all it wants of the session, not the running turn.
      expect(h.api.acpGetSessionSnapshot).toHaveBeenCalledWith("conn-1", {
        omitLive: true,
      })
      expect(h.api.submitSessionFeedback).toHaveBeenCalledWith(
        "conn-1",
        "also check tests",
        null,
        expect.stringMatching(/^optimistic-/)
      )
      expect(h.actions.sendPrompt).not.toHaveBeenCalled()
      expect(result.current.thread[0]).toMatchObject({ state: "steered" })
    })

    it("queues with live feedback switched off, like the composer", async () => {
      h.state.connectedStatus = "prompting"
      h.state.nativeSteering = true
      const { result } = setup({
        target: "existing",
        session,
        steeringEnabled: false,
      })
      await act(async () => {
        await result.current.send("wait for it")
      })
      expect(h.api.submitSessionFeedback).not.toHaveBeenCalled()
      expect(result.current.thread[0]).toMatchObject({ state: "queued" })
    })

    it("queues behind a busy reply and sends when it ends", async () => {
      h.state.connectedStatus = "prompting"
      const { result, rerender, args } = setup({ target: "existing", session })
      await act(async () => {
        await result.current.send("later please")
      })
      expect(h.actions.sendPrompt).not.toHaveBeenCalled()
      expect(result.current.thread[0]).toMatchObject({ state: "queued" })

      moveTo(rerender, args, "connected")
      await waitFor(() =>
        expect(h.actions.sendPrompt).toHaveBeenCalledWith(
          QUICK_ASK_CONTEXT_KEY,
          [{ type: "text", text: "later please" }],
          expect.objectContaining({ folderId: 4, conversationId: 12 })
        )
      )
      await waitFor(() =>
        expect(result.current.thread[0]).toMatchObject({ state: "sent" })
      )
    })

    it("queues when another client won the race to start a turn", async () => {
      h.actions.sendPrompt.mockRejectedValueOnce(new TurnBusyError())
      const { result } = setup({ target: "existing", session })
      await act(async () => {
        await result.current.send("race")
      })
      expect(result.current.thread[0]).toMatchObject({ state: "queued" })
      expect(result.current.error).toBeNull()
    })
  })

  describe("images", () => {
    const session = {
      id: 12,
      folderId: 4,
      folderPath: "/work/app",
      agentType: "claude_code" as const,
      externalId: "claude-sess",
      title: "Refactor",
    }

    it("go with the question to a new session", async () => {
      const { result } = setup({ target: "new" })
      let accepted = false
      await act(async () => {
        accepted = await result.current.send("what color is this square?", [
          SQUARE,
        ])
      })
      expect(accepted).toBe(true)
      expect(h.api.createConversation).toHaveBeenCalledWith(
        5,
        "claude_code",
        "what color is this square?"
      )
      expect(h.actions.sendPrompt).toHaveBeenCalledWith(
        QUICK_ASK_CONTEXT_KEY,
        [{ type: "text", text: "what color is this square?" }, SQUARE_BLOCK],
        expect.objectContaining({ folderId: 5, conversationId: 77 })
      )
      // The thread keeps them for the question's thumbnails.
      expect(result.current.thread[0]).toMatchObject({
        role: "user",
        images: [SQUARE],
      })
    })

    it("go with the question into an existing session", async () => {
      const { result } = setup({ target: "existing", session })
      await act(async () => {
        await result.current.send("and this?", [SQUARE])
      })
      expect(h.actions.sendPrompt).toHaveBeenCalledWith(
        QUICK_ASK_CONTEXT_KEY,
        [{ type: "text", text: "and this?" }, SQUARE_BLOCK],
        expect.objectContaining({ folderId: 4, conversationId: 12 })
      )
    })

    it("ride along when a question is steered into a running reply", async () => {
      h.state.connectedStatus = "prompting"
      h.state.nativeSteering = true
      const { result } = setup({
        target: "existing",
        session,
        steeringEnabled: true,
      })
      await act(async () => {
        await result.current.send("look at this too", [SQUARE])
      })
      expect(h.api.submitSessionFeedback).toHaveBeenCalledWith(
        "conn-1",
        "look at this too",
        [{ type: "text", text: "look at this too" }, SQUARE_BLOCK],
        expect.stringMatching(/^optimistic-/)
      )
      expect(result.current.thread[0]).toMatchObject({ state: "steered" })
    })

    it("queue with a follow-up and go out when the reply ends", async () => {
      const { result, rerender, args } = setup({ target: "new" })
      await act(async () => {
        await result.current.send("first")
      })
      moveTo(rerender, args, "prompting", reply("one"))
      await act(async () => {
        await result.current.send("now this", [SQUARE])
      })
      const thread = result.current.thread
      expect(thread[thread.length - 1]).toMatchObject({ state: "queued" })
      moveTo(rerender, args, "connected")
      await waitFor(() =>
        expect(h.actions.sendPrompt).toHaveBeenLastCalledWith(
          QUICK_ASK_CONTEXT_KEY,
          [{ type: "text", text: "now this" }, SQUARE_BLOCK],
          expect.objectContaining({ folderId: 5, conversationId: 77 })
        )
      )
    })

    it("can be the whole question, naming the conversation", async () => {
      const { result } = setup({ target: "new" })
      await act(async () => {
        await result.current.send("   ", [SQUARE])
      })
      expect(h.api.createConversation).toHaveBeenCalledWith(
        5,
        "claude_code",
        "square.png"
      )
      expect(h.actions.sendPrompt).toHaveBeenCalledWith(
        QUICK_ASK_CONTEXT_KEY,
        [SQUARE_BLOCK],
        expect.objectContaining({ folderId: 5, conversationId: 77 })
      )
    })

    it("go as embedded resources to an agent that takes no image blocks", async () => {
      h.state.caps = { image: false, audio: false, embedded_context: true }
      const { result } = setup({ target: "private", folder: null })
      await act(async () => {
        await result.current.send("what color?", [SQUARE])
      })
      expect(h.actions.sendPrompt).toHaveBeenCalledWith(
        QUICK_ASK_CONTEXT_KEY,
        [
          { type: "text", text: "what color?" },
          {
            type: "resource",
            uri: SQUARE.uri,
            mime_type: "image/png",
            text: null,
            blob: SQUARE.data,
          },
        ],
        expect.objectContaining({ unlinked: true })
      )
    })

    it("wait a moment for capabilities that trail the connection", async () => {
      h.state.caps = { image: false, audio: false, embedded_context: false }
      const { result } = setup({ target: "new" })
      let sending: Promise<boolean> = Promise.resolve(false)
      act(() => {
        sending = result.current.send("what color?", [SQUARE])
      })
      await waitFor(() => expect(h.state.conn).toBeDefined())
      act(() => {
        h.state.conn = {
          ...h.state.conn!,
          promptCapabilities: {
            image: true,
            audio: false,
            embedded_context: true,
          },
        }
        h.emit()
      })
      let accepted = false
      await act(async () => {
        accepted = await sending
      })
      expect(accepted).toBe(true)
      expect(h.actions.sendPrompt).toHaveBeenCalledWith(
        QUICK_ASK_CONTEXT_KEY,
        [{ type: "text", text: "what color?" }, SQUARE_BLOCK],
        expect.objectContaining({ folderId: 5, conversationId: 77 })
      )
    })

    it("are refused, not dropped, by an agent that cannot read them", async () => {
      h.state.caps = { image: false, audio: false, embedded_context: false }
      const { result } = setup({ target: "new" })
      let accepted = true
      await act(async () => {
        accepted = await result.current.send("what color?", [SQUARE])
      })
      // Handed back to the window, which puts the question back.
      expect(accepted).toBe(false)
      expect(result.current.error).toEqual({
        code: "images_unsupported",
        detail: null,
      })
      expect(result.current.thread).toEqual([])
      expect(h.api.createConversation).not.toHaveBeenCalled()
      expect(h.actions.sendPrompt).not.toHaveBeenCalled()
      expect(result.current.binding).toBeNull()

      // Words alone still go.
      await act(async () => {
        accepted = await result.current.send("what color?")
      })
      expect(accepted).toBe(true)
      expect(h.actions.sendPrompt).toHaveBeenCalledWith(
        QUICK_ASK_CONTEXT_KEY,
        [{ type: "text", text: "what color?" }],
        expect.objectContaining({ folderId: 5, conversationId: 77 })
      )
    })
  })

  describe("private question", () => {
    it("runs unrecorded in a scratch dir with the transcript turned off", async () => {
      const { result } = setup({ target: "private", folder: null })
      await act(async () => {
        await result.current.send("secret question")
      })
      expect(h.api.createChatDir).toHaveBeenCalledTimes(1)
      expect(h.actions.connect).toHaveBeenCalledWith(
        QUICK_ASK_CONTEXT_KEY,
        "claude_code",
        PRIVATE_DIR,
        undefined,
        undefined,
        {
          selectorPrefs: {
            modeId: null,
            configValues: { model: "haiku", effort: "low" },
          },
          ephemeral: true,
        }
      )
      // No conversation row, ever: the prompt goes out unlinked.
      expect(h.api.createConversation).not.toHaveBeenCalled()
      expect(h.actions.sendPrompt).toHaveBeenCalledWith(
        QUICK_ASK_CONTEXT_KEY,
        [{ type: "text", text: "secret question" }],
        expect.objectContaining({ unlinked: true })
      )
      expect(result.current.isPrivate).toBe(true)
    })

    it("deletes everything when the window is cleared", async () => {
      const { result, rerender, args } = setup({
        target: "private",
        folder: null,
      })
      await act(async () => {
        await result.current.send("secret question")
      })
      moveTo(rerender, args, "prompting", reply("42"))
      moveTo(rerender, args, "connected")
      expect(result.current.thread).toHaveLength(2)
      const bucket = result.current.uploadBucket

      let report: unknown = null
      await act(async () => {
        report = await result.current.clear()
      })
      // The agent goes first (so nothing writes after the delete), then the
      // scratch dir, the question's uploads and whatever the agent recorded
      // for its session.
      expect(h.actions.disconnect).toHaveBeenCalledWith(QUICK_ASK_CONTEXT_KEY)
      expect(h.api.discardPrivateQuickAsk).toHaveBeenCalledWith(
        PRIVATE_DIR,
        "claude_code",
        "sess-new",
        bucket
      )
      expect(h.actions.disconnect.mock.invocationCallOrder[0]).toBeLessThan(
        h.api.discardPrivateQuickAsk.mock.invocationCallOrder[0]
      )
      expect(report).toEqual({ removed: [PRIVATE_DIR], failed: [] })
      expect(result.current.thread).toEqual([])
      expect(result.current.lastCleanup).toEqual({
        removed: [PRIVATE_DIR],
        failed: [],
      })
      expect(h.actions.registerLiveSurfaceKeys).toHaveBeenLastCalledWith(
        "quick-ask",
        new Set()
      )
    })

    it("never steers a follow-up while the private reply streams", async () => {
      h.state.nativeSteering = true
      const { result, rerender, args } = setup({
        target: "private",
        folder: null,
        steeringEnabled: true,
      })
      await act(async () => {
        await result.current.send("one")
      })
      moveTo(rerender, args, "prompting", reply("partial"))
      await act(async () => {
        await result.current.send("two")
      })
      expect(h.api.submitSessionFeedback).not.toHaveBeenCalled()
      const thread = result.current.thread
      expect(thread[thread.length - 1]).toMatchObject({ state: "queued" })
    })

    it("deletes the images it uploaded with the rest of the question", async () => {
      const { result, rerender, args } = setup({
        target: "private",
        folder: null,
      })
      const bucket = result.current.uploadBucket
      expect(bucket).toMatch(/^quick-ask-[0-9a-f]{32}$/)
      await act(async () => {
        await result.current.send("what color is this square?", [
          { ...SQUARE, uri: `file:///uploads/${bucket}/square.png` },
        ])
      })
      expect(h.actions.sendPrompt).toHaveBeenCalledWith(
        QUICK_ASK_CONTEXT_KEY,
        [
          { type: "text", text: "what color is this square?" },
          {
            type: "image",
            data: SQUARE.data,
            mime_type: "image/png",
            uri: `file:///uploads/${bucket}/square.png`,
          },
        ],
        expect.objectContaining({ unlinked: true })
      )
      moveTo(rerender, args, "prompting", reply("red"))
      moveTo(rerender, args, "connected")

      await act(async () => {
        await result.current.clear()
      })
      expect(h.api.discardPrivateQuickAsk).toHaveBeenCalledWith(
        PRIVATE_DIR,
        "claude_code",
        "sess-new",
        bucket
      )
      // The next question uploads somewhere new.
      expect(result.current.uploadBucket).not.toBe(bucket)
      expect(result.current.uploadBucket).toMatch(/^quick-ask-[0-9a-f]{32}$/)
    })

    it("takes its uploads along when the window goes away", async () => {
      const { result } = setup({ target: "private", folder: null })
      await act(async () => {
        await result.current.prepare()
      })
      const bucket = result.current.uploadBucket
      act(() => {
        window.dispatchEvent(new Event("pagehide"))
      })
      expect(h.api.discardPrivateQuickAsk).toHaveBeenCalledWith(
        PRIVATE_DIR,
        "claude_code",
        "sess-new",
        bucket
      )
    })

    it("discards a prepared scratch dir when the user switches target first", async () => {
      const { result, rerender, args } = setup({
        target: "private",
        folder: null,
      })
      await act(async () => {
        await result.current.prepare()
      })
      expect(h.api.createChatDir).toHaveBeenCalledTimes(1)
      await act(async () => {
        rerender({ ...args, target: "new" })
      })
      await act(async () => {})
      expect(h.actions.disconnect).toHaveBeenCalledWith(QUICK_ASK_CONTEXT_KEY)
      // No upload bucket: images already attached go with the question to
      // the new target.
      expect(h.api.discardPrivateQuickAsk).toHaveBeenCalledWith(
        PRIVATE_DIR,
        null,
        null
      )
    })

    it("creates one scratch dir however many keystrokes race to prepare it", async () => {
      const { result } = setup({ target: "private", folder: null })
      await act(async () => {
        await Promise.all([
          result.current.prepare(),
          result.current.prepare(),
          result.current.prepare(),
        ])
      })
      expect(h.api.createChatDir).toHaveBeenCalledTimes(1)
    })
  })

  // The queue is the floating window's own: it has to drain on its own, the
  // way the workspace composer's does, whatever the session is doing in
  // another window.
  describe("queue drain", () => {
    const session = {
      id: 12,
      folderId: 4,
      folderPath: "/work/app",
      agentType: "claude_code" as const,
      externalId: "claude-sess",
      title: "Refactor",
    }

    /** The backend's one-turn-at-a-time gate: a prompt sent while a turn
     *  runs is bounced, an accepted one starts a turn. `accepted` is what
     *  actually reached the agent. */
    function backendGate() {
      const gate = { busy: false, accepted: [] as string[] }
      h.actions.sendPrompt.mockImplementation((async (
        _key: string,
        blocks: { type: string; text?: string }[]
      ) => {
        if (gate.busy) throw new TurnBusyError()
        gate.busy = true
        gate.accepted.push(blocks.map((b) => b.text ?? "").join(""))
      }) as unknown as () => Promise<void>)
      return gate
    }

    /** Let timers (the drain's backoff) and the promises they start run. */
    const advance = (ms = 0) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms)
      })

    const states = (thread: QuickAskTurn[]) =>
      thread.flatMap((turn) =>
        turn.role === "user" ? [`${turn.text}:${turn.state}`] : []
      )

    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
      h.actions.sendPrompt.mockImplementation(async () => {})
      h.api.submitSessionFeedback.mockImplementation(async () => ({
        id: "note-1",
      }))
    })

    it("sends every queued question once, in order, as each reply ends", async () => {
      const gate = backendGate()
      const { result, rerender, args } = setup({ target: "existing", session })
      await act(async () => {
        await result.current.send("one")
      })
      moveTo(rerender, args, "prompting", reply("r1"))
      await act(async () => {
        await result.current.send("two")
      })
      await act(async () => {
        await result.current.send("three")
      })
      expect(states(result.current.thread)).toEqual([
        "one:sent",
        "two:queued",
        "three:queued",
      ])

      gate.busy = false
      moveTo(rerender, args, "connected")
      await advance()
      expect(gate.accepted).toEqual(["one", "two"])
      moveTo(rerender, args, "prompting", reply("r2"))
      gate.busy = false
      moveTo(rerender, args, "connected")
      await advance(1000)
      expect(gate.accepted).toEqual(["one", "two", "three"])
      moveTo(rerender, args, "prompting", reply("r3"))
      gate.busy = false
      moveTo(rerender, args, "connected")
      await advance(5000)

      // Nothing bounced and nothing went twice.
      expect(h.actions.sendPrompt).toHaveBeenCalledTimes(3)
      expect(states(result.current.thread)).toEqual([
        "one:sent",
        "two:sent",
        "three:sent",
      ])
    })

    it("sends a question another window's turn bounced, even with no turn end seen here", async () => {
      // The main window holds the same session and started a turn this
      // window has not heard about. By the time the bounce lands, that turn
      // is already over: this window never sees a prompting → idle edge.
      const gate = backendGate()
      const { result } = setup({ target: "existing", session })
      gate.busy = true
      await act(async () => {
        await result.current.send("mine")
      })
      expect(states(result.current.thread)).toEqual(["mine:queued"])
      expect(gate.accepted).toEqual([])

      gate.busy = false
      // Backs off from the bounce instead of retrying at once…
      await advance(500)
      expect(gate.accepted).toEqual([])
      // …then goes out, once.
      await advance(600)
      expect(gate.accepted).toEqual(["mine"])
      await advance(5000)
      expect(gate.accepted).toEqual(["mine"])
      expect(states(result.current.thread)).toEqual(["mine:sent"])
    })

    it("takes turns with the main window on one session: each question goes out exactly once", async () => {
      const gate = backendGate()
      const { result, rerender, args } = setup({ target: "existing", session })
      await act(async () => {
        await result.current.send("q1")
      })
      moveTo(rerender, args, "prompting", reply("r1"))
      await act(async () => {
        await result.current.send("q2")
      })
      await act(async () => {
        await result.current.send("q3")
      })

      // The reply ends, and the main window's own queue gets its message in
      // first: this window's head bounces and keeps its place.
      moveTo(rerender, args, "connected")
      gate.accepted.push("main-window")
      gate.busy = true
      await advance()
      expect(states(result.current.thread)).toEqual([
        "q1:sent",
        "q2:queued",
        "q3:queued",
      ])

      // The main window's turn runs and ends.
      moveTo(rerender, args, "prompting", reply("main"))
      gate.busy = false
      moveTo(rerender, args, "connected")
      await advance(1000)
      moveTo(rerender, args, "prompting", reply("r2"))
      gate.busy = false
      moveTo(rerender, args, "connected")
      await advance(1000)
      moveTo(rerender, args, "prompting", reply("r3"))
      gate.busy = false
      moveTo(rerender, args, "connected")
      await advance(5000)

      expect(gate.accepted).toEqual(["q1", "main-window", "q2", "q3"])
      expect(states(result.current.thread)).toEqual([
        "q1:sent",
        "q2:sent",
        "q3:sent",
      ])
    })

    it("sends what waits once Stop has ended the reply, as the workspace does", async () => {
      const gate = backendGate()
      const { result, rerender, args } = setup({ target: "new" })
      await act(async () => {
        await result.current.send("long one")
      })
      moveTo(rerender, args, "prompting", reply("partial"))
      await act(async () => {
        await result.current.send("actually, do this")
      })
      await act(async () => {
        await result.current.cancel()
      })
      expect(h.actions.cancel).toHaveBeenCalledWith(QUICK_ASK_CONTEXT_KEY)

      gate.busy = false
      moveTo(rerender, args, "connected")
      await advance()
      expect(gate.accepted).toEqual(["long one", "actually, do this"])
      expect(states(result.current.thread)).toEqual([
        "long one:sent",
        "actually, do this:sent",
      ])
    })

    it("delivers queued questions into a turn held open for background work", async () => {
      const gate = backendGate()
      const { result, rerender, args } = setup({
        target: "existing",
        session,
        steeringEnabled: false,
      })
      await act(async () => {
        await result.current.send("start the sub-agents")
      })
      moveTo(rerender, args, "prompting", reply("working"))
      await act(async () => {
        await result.current.send("two")
      })
      await act(async () => {
        await result.current.send("three")
      })
      expect(h.api.submitSessionFeedback).not.toHaveBeenCalled()
      // A message delivered into the held turn wakes the agent: the backend
      // reports the turn as working again until its reply is done.
      h.api.submitSessionFeedback.mockImplementation(async () => {
        h.state.conn = { ...h.state.conn!, awaitingBackground: false }
        h.emit()
        return { id: "note-1" }
      })

      // The agent answered; only its background work holds the turn open.
      moveTo(rerender, args, "prompting", undefined, {
        awaitingBackground: true,
        nativeSteering: true,
      })
      await advance()
      expect(h.api.submitSessionFeedback).toHaveBeenCalledTimes(1)
      expect(h.api.submitSessionFeedback).toHaveBeenLastCalledWith(
        "conn-1",
        "two",
        null,
        expect.stringMatching(/^optimistic-/)
      )
      expect(states(result.current.thread)).toEqual([
        "start the sub-agents:sent",
        "two:steered",
        "three:queued",
      ])

      // That woke the agent; the next question waits for its next idle
      // stretch, then goes in the same way.
      moveTo(rerender, args, "prompting", undefined, {
        awaitingBackground: false,
        nativeSteering: true,
      })
      await advance()
      expect(h.api.submitSessionFeedback).toHaveBeenCalledTimes(1)
      moveTo(rerender, args, "prompting", undefined, {
        awaitingBackground: true,
        nativeSteering: true,
      })
      await advance()
      expect(h.api.submitSessionFeedback).toHaveBeenCalledTimes(2)
      expect(h.api.submitSessionFeedback).toHaveBeenLastCalledWith(
        "conn-1",
        "three",
        null,
        expect.stringMatching(/^optimistic-/)
      )

      // A new question goes straight in, live feedback off or not.
      moveTo(rerender, args, "prompting", undefined, {
        awaitingBackground: true,
        nativeSteering: true,
      })
      await act(async () => {
        await result.current.send("four")
      })
      expect(h.api.submitSessionFeedback).toHaveBeenLastCalledWith(
        "conn-1",
        "four",
        null,
        expect.stringMatching(/^optimistic-/)
      )
      expect(gate.accepted).toEqual(["start the sub-agents"])
      expect(states(result.current.thread)).toEqual([
        "start the sub-agents:sent",
        "two:steered",
        "three:steered",
        "four:steered",
      ])
    })

    it("never sends a question twice when the held turn ends mid-delivery", async () => {
      const gate = backendGate()
      let confirm: () => void = () => {}
      h.api.submitSessionFeedback.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            confirm = () => resolve({ id: "note-1" })
          })
      )
      const { result, rerender, args } = setup({ target: "existing", session })
      await act(async () => {
        await result.current.send("one")
      })
      moveTo(rerender, args, "prompting", reply("r1"))
      await act(async () => {
        await result.current.send("two")
      })
      moveTo(rerender, args, "prompting", undefined, {
        awaitingBackground: true,
        nativeSteering: true,
      })
      await advance()
      expect(h.api.submitSessionFeedback).toHaveBeenCalledTimes(1)

      // The turn ends while the delivery is still on the wire: the question
      // is not also sent as the next prompt.
      gate.busy = false
      moveTo(rerender, args, "connected")
      await advance(5000)
      expect(gate.accepted).toEqual(["one"])

      await act(async () => confirm())
      await advance(5000)
      expect(gate.accepted).toEqual(["one"])
      expect(states(result.current.thread)).toEqual(["one:sent", "two:steered"])
    })

    it("sends a question the held turn refused once that turn ends, and only then", async () => {
      const gate = backendGate()
      h.api.submitSessionFeedback.mockRejectedValueOnce(
        new Error("steering channel closed")
      )
      const { result, rerender, args } = setup({ target: "existing", session })
      await act(async () => {
        await result.current.send("one")
      })
      moveTo(rerender, args, "prompting", reply("r1"))
      await act(async () => {
        await result.current.send("two")
      })
      moveTo(rerender, args, "prompting", undefined, {
        awaitingBackground: true,
        nativeSteering: true,
      })
      await advance(5000)
      // Not retried into the same failure while the turn stays held.
      expect(h.api.submitSessionFeedback).toHaveBeenCalledTimes(1)
      expect(states(result.current.thread)).toEqual(["one:sent", "two:queued"])

      gate.busy = false
      moveTo(rerender, args, "connected")
      await advance()
      expect(gate.accepted).toEqual(["one", "two"])
    })

    it("keeps a private question for the end of a held turn", async () => {
      const gate = backendGate()
      const { result, rerender, args } = setup({
        target: "private",
        folder: null,
        steeringEnabled: true,
      })
      await act(async () => {
        await result.current.send("one")
      })
      moveTo(rerender, args, "prompting", reply("r1"), {
        awaitingBackground: true,
        nativeSteering: true,
      })
      await act(async () => {
        await result.current.send("two")
      })
      await advance(5000)
      expect(h.api.submitSessionFeedback).not.toHaveBeenCalled()
      expect(states(result.current.thread)).toEqual(["one:sent", "two:queued"])

      gate.busy = false
      moveTo(rerender, args, "connected")
      await advance()
      expect(gate.accepted).toEqual(["one", "two"])
      expect(h.actions.sendPrompt).toHaveBeenLastCalledWith(
        QUICK_ASK_CONTEXT_KEY,
        [{ type: "text", text: "two" }],
        expect.objectContaining({ unlinked: true })
      )
    })

    it("says what waits can no longer be sent when the session dies", async () => {
      const gate = backendGate()
      const { result, rerender, args } = setup({ target: "existing", session })
      await act(async () => {
        await result.current.send("one")
      })
      moveTo(rerender, args, "prompting", reply("r1"))
      await act(async () => {
        await result.current.send("two")
      })
      moveTo(rerender, args, "error", undefined, { error: "agent exited" })
      await advance(5000)
      expect(gate.accepted).toEqual(["one"])
      expect(states(result.current.thread)).toEqual(["one:sent", "two:failed"])
      expect(result.current.error).toEqual({
        code: "send_failed",
        detail: "agent exited",
      })
    })

    it("takes a waiting question back out, and never sends it", async () => {
      const gate = backendGate()
      const { result, rerender, args } = setup({ target: "existing", session })
      await act(async () => {
        await result.current.send("one")
      })
      moveTo(rerender, args, "prompting", reply("r1"))
      await act(async () => {
        await result.current.send("never mind")
      })
      const turnId = result.current.thread[1].id
      let taken: QueuedQuestion | null = null
      act(() => {
        taken = result.current.unqueue(turnId)
      })
      expect(taken).toMatchObject({ text: "never mind" })
      expect(states(result.current.thread)).toEqual(["one:sent"])

      gate.busy = false
      moveTo(rerender, args, "connected")
      await advance(5000)
      expect(gate.accepted).toEqual(["one"])
    })

    it("lines a new question up behind ones still waiting to go", async () => {
      const gate = backendGate()
      const { result, rerender, args } = setup({ target: "existing", session })
      gate.busy = true
      await act(async () => {
        await result.current.send("first")
      })
      // Idle again as far as this window can tell, but "first" is still
      // backing off: "second" must not overtake it.
      gate.busy = false
      await act(async () => {
        await result.current.send("second")
      })
      expect(states(result.current.thread)).toEqual([
        "first:queued",
        "second:queued",
      ])
      await advance(1000)
      expect(gate.accepted).toEqual(["first"])
      moveTo(rerender, args, "prompting", reply("r1"))
      gate.busy = false
      moveTo(rerender, args, "connected")
      await advance(1000)
      expect(gate.accepted).toEqual(["first", "second"])
    })
  })
})
