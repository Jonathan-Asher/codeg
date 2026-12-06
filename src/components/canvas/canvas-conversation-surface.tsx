"use client"

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslations } from "next-intl"
import { AgentSelector } from "@/components/chat/agent-selector"
import { ConversationShell } from "@/components/chat/conversation-shell"
import type { ConversationFolderPickerOverride } from "@/components/chat/conversation-context-bar"
import {
  MessageListView,
  type LiveRunsSource,
} from "@/components/message/message-list-view"
import { useAcpActions } from "@/contexts/acp-connections-context"
import { useAcpAgents } from "@/hooks/use-acp-agents"
import { useConnectionLifecycle } from "@/hooks/use-connection-lifecycle"
import { useConversationDetail } from "@/hooks/use-conversation-detail"
import {
  newClientMessageId,
  useMessageQueue,
  type QueuedMessage,
  type RequeueOptions,
} from "@/hooks/use-message-queue"
import { durableSendCallbacks } from "@/lib/durable-send"
import { outboxStorageKey } from "@/lib/outbox-storage"
import { nextSendFailure, type SendFailure } from "@/lib/send-failure"
import { useQueueAutoSend } from "@/hooks/use-queue-auto-send"
import { useSideQuestion } from "@/hooks/use-side-question"
import {
  acpReportPromptSuggestion,
  acpStopAsyncTask,
  createChatConversation,
  createConversation,
  createChatDir,
  submitSessionFeedback,
} from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import {
  backgroundTaskCount as countBackgroundTasks,
  canDeliverIntoHeldTurn,
} from "@/lib/background-idle"
import { notify } from "@/lib/notify"
<<<<<<< HEAD
import {
  isConnectionReady,
  newChatComposerStatus,
  shouldQueueDirectSend,
} from "@/lib/queue-flush"
=======
import { isConnectionReady } from "@/lib/queue-flush"
>>>>>>> upstream/main
import { getAgentLabel } from "@/lib/custom-agents"
import { usePoolHold } from "@/hooks/use-pool-hold"
import { useQueueNotice } from "@/hooks/use-queue-notice"
import { useWaitingLimitPause } from "@/components/conversations/limit-pause"
import { useAttachPhaseLabel } from "@/hooks/use-attach-phase-label"
import type { PoolHold } from "@/lib/pool-hold"
import {
  extractUserImagesFromDraft,
  getPromptDraftDisplayText,
  promptDraftTitleSeed,
} from "@/lib/prompt-draft"
import {
  getSavedModeId,
  saveModePreference,
  useSavedSelectorPrefs,
} from "@/lib/selector-prefs-storage"
import {
  selectorValuesFromRecord,
  type SelectorValues,
} from "@/lib/selector-display"
import type {
  AgentType,
  ContentBlock,
  MessageTurn,
  PlanApprovalAnswer,
  PromptDraft,
  PromptInputBlock,
  PromptSuggestionAction,
  QuestionAnswer,
} from "@/lib/types"
import { cn, randomUUID } from "@/lib/utils"
import { userPromptHistory } from "@/lib/composer-history"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  getTimelineTurns,
  useConversationRuntimeActions,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"
import { useShallow } from "zustand/react/shallow"

/**
 * A live conversation rendered INSIDE a canvas card: transcript, composer,
 * streaming reply, permission / question / plan-approval prompts, and the
 * mode & config selectors.
 *
 * It is deliberately NOT `ConversationTabView` (conversation-detail-panel.tsx),
 * which is welded to the tab store — it resolves its folder from its own tab
 * row, binds drafts through `bindConversationTab`, and pins/closes tabs. A
 * canvas card has no tab. Instead this composes the SAME primitives that view
 * is built from, so the behaviour that matters is shared code rather than a
 * copy:
 *
 *   `useConnectionLifecycle`  connect / send / cancel / respond-permission
 *   `useConversationDetail`   the persisted transcript
 *   `registerLiveMessageSink` streaming deltas → the runtime store
 *   `MessageListView`         the transcript (reads turns by conversation id)
 *   `ConversationShell`       composer + the three interrupt dialogs
 *   `useMessageQueue`,        messages sent while the agent is busy: they
 *   `useQueueAutoSend`        wait above the composer and go out in order,
 *                             as in a workspace tab
 *
 * What it deliberately leaves out: live-feedback steering, transcript export
 * and the welcome-page quick actions. Those belong to the full workspace
 * surface, which the card's "open in workspace" menu entry is one click away
 * from.
 *
 * `contextKey` is the ACP connection key and must be STABLE for the card's
 * lifetime; when this conversation is also open in a workspace tab, the two
 * keys differ and the second one attaches to the first's connection as a
 * co-controlling viewer (see the discovery gate in `acp-connections-context`).
 */

// Matches the repo's other pre-paint effects (`agent-selector`,
// `use-reference-search`): the same hook, minus the warning under the static
// export's prerender, where there is no layout to read.
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect

/** Where an unsent draft card will create its conversation. */
export type CanvasDraftTarget =
  | { kind: "folder"; folderId: number; workingDir: string }
  | { kind: "chat" }

interface CanvasConversationSurfaceProps {
  contextKey: string
  /** Persisted conversation, or `null` for a draft that hasn't been sent yet. */
  conversationId: number | null
  agentType: AgentType
  /** Draft cards let the user switch agents before the first send. */
  onAgentTypeChange?: (agentType: AgentType) => void
  /** Draft cards only — where the conversation will be created. */
  draftTarget?: CanvasDraftTarget
  /**
   * Fired once the draft's first send created the row, so the canvas can
   * persist the card as a real `kind=conversation` node and drop the draft.
   */
  onConversationCreated?: (conversationId: number, folderId: number) => void
  /**
   * Replaces how a `kind: "folder"` draft creates its row on the first send
   * (`createConversation` otherwise) — the ask drawer creates an ask
   * conversation linked to its main one. Resolves to the new row and the folder
   * it landed in.
   */
  createDraftConversation?: (
    agentType: AgentType,
    title: string | undefined
  ) => Promise<{ conversationId: number; folderId: number }>
  /**
   * A message to send on its own as soon as the connection is ready — the
   * first message of an ask written before this surface existed. Sent once;
   * `onInitialSendConsumed` fires when it has been handed over (sent, or put
   * back into the composer because the connection failed). MUST stay the same
   * object until then.
   */
  initialSend?: { draft: PromptDraft; modeId: string | null } | null
  onInitialSendConsumed?: () => void
  /**
   * True while the first send is minting the conversation row. The draft card
   * hides its discard button for that window — the row and the prompt are
   * already in flight and cannot be recalled.
   */
  onCreatingChange?: (creating: boolean) => void
  /** Keep a text selection from this card's transcript as a note on the board.
   *  Omitted where the caller has no geometry to place one (draft cards), and
   *  the bubble then simply doesn't offer it. MUST be referentially stable. */
  onSaveSelectionAsNote?: (text: string) => void
  /**
   * Identity + switching for the folder chip under the composer. A canvas card
   * has no tab, and without this the chip resolves the workspace's ACTIVE tab
   * instead — every card showed that tab's folder and switching moved that tab.
   */
  folderPickerOverride?: ConversationFolderPickerOverride
  /** The surface is the ask drawer's: a check's "how it was checked" opens
   *  in that drawer too (`MessageListView.checksOpenInDrawer`). A canvas card
   *  has no drawer beside it and opens a tab. */
  checksOpenInDrawer?: boolean
  /** Focus/priority hint for the connection lifecycle and the transcript. */
  isActive?: boolean
  className?: string
}

/**
 * Stable negative runtime key for a draft (mirrors `ConversationTabView`'s
 * `buildVirtualConversationId`): the runtime session must exist before the row
 * does, and it must not move when the row arrives.
 *
 * Seeded on the CONTEXT KEY rather than on the draft's own id because the two
 * cards involved in a first send are not the same card. The draft's transcript
 * — the optimistic user turn, the reply in flight, `awaiting_persist` — lives
 * under this id, and the pinned card that replaces it mounts on the real
 * conversation id. That card INHERITS the draft's context key (see
 * `materializeDraft`), so this function is how the hand-off names the session
 * it has to carry over. Exported for exactly that one caller.
 */
export function draftRuntimeConversationId(contextKey: string): number {
  let hash = 0
  for (let i = 0; i < contextKey.length; i += 1) {
    hash = (hash * 31 + contextKey.charCodeAt(i)) | 0
  }
  return -(Math.abs(hash) + 1)
}

function buildOptimisticUserTurn(
  draft: PromptDraft,
  fallback: string,
  // The message's client id, which the server's echo carries back.
  id: string = `optimistic-${randomUUID()}`
) {
  const text = getPromptDraftDisplayText(draft, fallback)
  const blocks: ContentBlock[] = []
  for (const image of extractUserImagesFromDraft(draft)) {
    blocks.push({
      type: "image",
      data: image.data,
      mime_type: image.mime_type,
      uri: image.uri ?? null,
    })
  }
  blocks.push({ type: "text", text })
  return {
    id,
    role: "user",
    blocks,
    timestamp: new Date().toISOString(),
  } satisfies MessageTurn
}

export function CanvasConversationSurface({
  contextKey,
  conversationId,
  agentType,
  onAgentTypeChange,
  draftTarget,
  onConversationCreated,
  createDraftConversation,
  initialSend,
  onInitialSendConsumed,
  onCreatingChange,
  onSaveSelectionAsNote,
  folderPickerOverride,
  checksOpenInDrawer = false,
  isActive = true,
  className,
}: CanvasConversationSurfaceProps) {
  const t = useTranslations("Canvas")
  const sharedT = useTranslations("Folder.chat.shared")
  const tComposer = useTranslations("Folder.chat.messageInput")
  const tAsyncTasks = useTranslations("Folder.chat.asyncTasks")
  const acpActions = useAcpActions()
  const {
    appendOptimisticTurn,
    removeOptimisticTurn,
    completeTurn,
    migrateConversation,
    refetchDetail,
    setDbConversationId,
    setExternalId,
    setLiveMessage,
    setSyncState,
    syncTurnMetadata,
  } = useConversationRuntimeActions()
  const refreshConversations = useAppWorkspaceStore(
    (s) => s.refreshConversations
  )
  const upsertFolder = useAppWorkspaceStore((s) => s.upsertFolder)

  // Fixed at mount, like the tab view's: a draft streams under a virtual id and
  // must keep it after the real row lands, or the live turn loses its session.
  const [effectiveConversationId] = useState(
    () => conversationId ?? draftRuntimeConversationId(contextKey)
  )
  // Whether this card is RE-ENTERING a runtime session some earlier surface
  // already loaded, rather than opening one cold — see the repair effect below.
  // Read at mount, before the hand-off effect can create one, so a card
  // arriving from a draft (whose session is still filed under the draft's
  // virtual id) correctly reads false and is left alone.
  const [reEnteringSession] = useState(
    () =>
      conversationId != null &&
      useConversationRuntimeStore
        .getState()
        .byConversationId.get(conversationId)?.detail != null
  )
  const [createdConversationId, setCreatedConversationId] = useState<
    number | null
  >(null)
  const dbConversationId = conversationId ?? createdConversationId
  const dbConversationIdRef = useRef(dbConversationId)
  useEffect(() => {
    dbConversationIdRef.current = dbConversationId
  }, [dbConversationId])

  /**
   * Adopt the session a draft was streaming into, if this card is the one that
   * replaced it.
   *
   * A pinned card minted by a first send INHERITS the draft's connection key
   * (see `materializeDraft`), and the draft ran under the runtime id that key
   * derives — there was no row yet when the user hit send, so the message they
   * sent, the reply already answering it, and the `awaiting_persist` that keeps
   * the next detail fetch from overwriting either, are all still filed under
   * it. Without this the card mounts on an empty session: the transcript says
   * there are no messages yet, and since the live sink follows the connection
   * key, the agent's answer arrives on its own with the user's message missing.
   *
   * It belongs HERE, in the arriving card, and not in the swap that creates it.
   * ReactFlow applies a changed `nodes` prop from a PASSIVE effect
   * (`StoreUpdater`), so the draft card outlives the render that drops it from
   * the board's node list — and a browser paint can fall in that gap. Moving
   * the session out any earlier empties it under a card that is still on
   * screen, which paints exactly the "no messages yet" this repairs.
   *
   * A layout effect lands it before this card's own first paint. Cards that
   * never were drafts name a session that was never created, and the reducer
   * ignores those; running twice is likewise a no-op, since the second call
   * finds nothing to move.
   */
  useIsomorphicLayoutEffect(() => {
    if (conversationId == null) return
    migrateConversation(
      draftRuntimeConversationId(contextKey),
      effectiveConversationId
    )
  }, [contextKey, conversationId, effectiveConversationId, migrateConversation])

<<<<<<< HEAD
  // A new card starts from the agent's last saved mode; an existing
  // conversation follows its own session's mode, which the backend restores
  // per conversation (see conversation-detail-panel's `modeId` seed).
  const [modeId, setModeId] = useState<string | null>(() =>
    conversationId != null ? null : getSavedModeId(agentType)
=======
  // Drafts only (codeg#1179): a persisted conversation keeps no local mode
  // pick — its composer reads the connection's recorded pick, else the mode
  // the backend restored from the conversation's own stored selection.
  const [modeId, setModeId] = useState<string | null>(() =>
    conversationId != null ? null : getSavedModeId(agentType)
  )
  // A draft card switching agents re-seeds from the new agent's default, as
  // the tab view does: a mode id both agents share must not carry over.
  const seededAgentRef = useRef(agentType)
  useEffect(() => {
    if (seededAgentRef.current === agentType) return
    seededAgentRef.current = agentType
    if (conversationId != null) return
    // eslint-disable-next-line react-hooks/set-state-in-effect -- re-seeds the draft's mode when its agent changes
    setModeId(getSavedModeId(agentType))
  }, [agentType, conversationId])
  // Sends handed back to the composer, which cleared itself as each went out
  // (see the bounce handler in `handleSend`). Oldest first, offered one at a
  // time: a second can bounce before the composer has taken the first.
  const [composerHandBacks, setComposerHandBacks] = useState<
    ComposerInjectContent[]
  >([])
  const handleComposerHandBackConsumed = useCallback(
    () => setComposerHandBacks((pending) => pending.slice(1)),
    []
>>>>>>> upstream/main
  )
  const [sendSignal, setSendSignal] = useState(0)
  const creatingRef = useRef(false)
  // Mirrors `creatingRef` as state, purely so the card can refuse to be thrown
  // away mid-creation: the row is already being written and the prompt is
  // already on its way, so a discard here would leave a conversation nobody can
  // see and an agent nobody asked to run.
  const [creating, setCreating] = useState(false)
  useEffect(() => {
    onCreatingChange?.(creating)
  }, [creating, onCreatingChange])
  // Draft cards mint their chat scratch dir once, so the ACP cwd never moves
  // between the eager connect and the first send.
  const chatDirRef = useRef<string | null>(null)
  const [chatDir, setChatDir] = useState<string | null>(null)

  const {
    detail,
    loading: detailLoading,
    error: detailError,
    acpLoadError,
  } = useConversationDetail(effectiveConversationId)

  const { externalId: runtimeExternalId, syncState: runtimeSyncState } =
    useConversationRuntimeStore(
      useShallow((s) => {
        const session = s.byConversationId.get(effectiveConversationId)
        return {
          externalId: session?.externalId,
          syncState: session?.syncState,
        }
      })
    )
  const externalId =
    detail?.summary.external_id ?? runtimeExternalId ?? undefined

  // A persisted conversation must not connect before its stored session id has
  // arrived. `sessionId: undefined` makes the backend take `session/new`, and
  // the next prompt overwrites `external_id` with that fresh session — the
  // history the card is displaying is orphaned to an agent nobody can reach
  // again. The tab view gates on the same condition; a canvas card needs it
  // MORE, because a dormant card's detail fetch is still in flight at the
  // moment the user's first touch flips it live. cline can't resume a session
  // at all, so it never waits. A failed fetch waits forever rather than
  // guessing: the error is already on screen with a retry.
  const awaitingHistoricalSessionId =
    dbConversationId != null &&
    agentType !== "cline" &&
    (detailLoading || detailError != null || acpLoadError != null) &&
    externalId == null

  const summary = useAppWorkspaceStore((s) =>
    dbConversationId != null
      ? (s.conversations.find((c) => c.id === dbConversationId) ?? null)
      : null
  )
  // A row the workspace list doesn't carry (an ask conversation) still knows
  // its folder through `draftTarget`.
  const boundFolderId =
    summary?.folder_id ??
    (draftTarget?.kind === "folder" ? draftTarget.folderId : null)
  const folderPath = useAppWorkspaceStore((s) => {
    const id =
      boundFolderId ??
      (draftTarget?.kind === "folder" ? draftTarget.folderId : null)
    return id != null
      ? (s.allFolders.find((f) => f.id === id)?.path ?? null)
      : null
  })

  // A bound conversation connects where its session runs (`working_dir`:
  // its folder's path, or the folder a session moved without its files
  // still runs in).
  const workingDir =
    summary?.working_dir ??
    folderPath ??
    (draftTarget?.kind === "folder" ? draftTarget.workingDir : null) ??
    chatDir ??
    undefined

  // A folderless draft needs its scratch dir before the connection can be
  // established at all — mint it once, eagerly. Gated on `isActive` because a
  // draft card restored from a previous visit is dormant: minting there would
  // leave a fresh scratch directory on disk on every single canvas visit, for a
  // card the user may never touch again.
  useEffect(() => {
    if (!isActive) return
    if (draftTarget?.kind !== "chat") return
    if (chatDirRef.current != null) return
    let cancelled = false
    void (async () => {
      try {
        const dir = await createChatDir()
        if (cancelled) return
        chatDirRef.current = dir.path
        setChatDir(dir.path)
      } catch (e) {
        console.error("[canvas] prepare chat dir:", e)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [draftTarget?.kind, isActive])

  // What this card's session runs with, shown until its connection reports:
  // the conversation's own record (never another conversation's last-seen
  // values), or for a draft the per-agent picks it will start from. See
  // `lib/selector-display.ts`.
  const recordedSelectorState =
    summary?.selector_state ?? detail?.summary.selector_state
  const savedSelectorPrefs = useSavedSelectorPrefs(
    agentType,
    dbConversationId == null
  )
  const storedSelectors = useMemo<SelectorValues | null>(
    () =>
      dbConversationId != null
        ? selectorValuesFromRecord(recordedSelectorState)
        : savedSelectorPrefs,
    [dbConversationId, recordedSelectorState, savedSelectorPrefs]
  )

  const {
    conn,
    displayModes,
    displayConfigOptions,
    modeLoading,
    configOptionsLoading,
    selectorsLoading,
    handleFocus,
    handleSend: lifecycleSend,
    handleSetConfigOption,
    handleCancel,
    handleRespondPermission,
    presetsPending,
    selectorsAwaitConnection,
  } = useConnectionLifecycle({
    contextKey,
    agentType,
    // Without a cwd there is nothing to connect to yet (a chat draft before its
    // scratch dir lands); auto-connect would fire with an undefined dir.
    isActive: isActive && workingDir != null && !awaitingHistoricalSessionId,
    // The historical-session wait is a WAIT, not idleness — surface it so the
    // card's composer shows selector placeholders instead of a bare row (the
    // cwd wait has nothing to report: a dormant draft card isn't opening).
    preparing: isActive && awaitingHistoricalSessionId,
    workingDir,
    sessionId:
      dbConversationId != null && agentType !== "cline"
        ? externalId
        : undefined,
    // Cross-surface viewer attach: when this conversation is already live on
    // another surface (a workspace tab, another window), join that connection
    // instead of spawning a second agent for the same session.
    conversationId: dbConversationId ?? undefined,
    storedSelectors,
    // A draft's agent, mode, model and effort can all be set before its
    // session is up (see `newSession`); a conversation keeps its own.
    newSession: dbConversationId == null,
  })
  const connStatus = conn.status
  const connSessionId = conn.sessionId

  // A draft card can switch agents, and `connect()` tears the previous agent's
  // connection down only once the new pick gets past its preflight. Until then
  // — and for good when the pick can't connect at all — the connection under
  // this key still belongs to the agent the user just left, often already
  // `connected`. Never present it as the selected agent's: its mode and config
  // chips are not this agent's, and a send would reach the agent the user left
  // while the conversation row is filed under the one they picked. Same rule as
  // the tab view's `connIsForOtherAgent` (conversation-detail-panel.tsx).
  const connIsForOtherAgent =
    conn.agentType != null && conn.agentType !== agentType
  // Enabled and platform-available, yet nothing installed: the preflight
  // refuses such an agent before it tears anything down, so a switch to one
  // never gets past the old connection.
  const { agents: acpAgents } = useAcpAgents()
  const selectedAgentNotInstalled = useMemo(() => {
    const info = acpAgents.find((a) => a.agent_type === agentType)
    return (
      info != null && info.enabled && info.available && !info.installed_version
    )
  }, [acpAgents, agentType])
  // A draft's connection is ready for THIS card: connected, at its working
  // dir, and to its agent.
  const cardConnectionReady = isConnectionReady(
    connStatus,
    conn.connectedWorkingDir,
    workingDir,
    conn.agentType,
    agentType
  )
  // ...and its session can take the first message: set up, and holding the
  // picks made before it was ready.
  const draftSessionReady =
    cardConnectionReady && !selectorsLoading && !presetsPending
  const draftSessionReadyRef = useRef(draftSessionReady)
  useEffect(() => {
    draftSessionReadyRef.current = draftSessionReady
  }, [draftSessionReady])
  // What the composer goes by. A draft takes its first message whatever state
  // its session is in on the way up — it waits in the queue and goes once the
  // session is ready (see `newChatComposerStatus`); a connection still bound
  // to the previous agent reads as the switch it is. A conversation's
  // composer reads its connection as it always has.
  const composerStatus =
    dbConversationId != null
      ? connStatus
      : newChatComposerStatus({
          status: connIsForOtherAgent
            ? selectedAgentNotInstalled
              ? "disconnected"
              : "connecting"
            : connStatus === "connected" && !cardConnectionReady
              ? "connecting"
              : connStatus,
          canConnect: isActive && !selectedAgentNotInstalled,
          settingUp: selectorsLoading || presetsPending,
          connectFailed: conn.connectFailed,
        })
  // Not the selected agent's commands while the connection still belongs to
  // the agent a draft just left.
  const connectionCommands = connIsForOtherAgent ? null : conn.availableCommands

  /**
   * Re-entry repair: let the database have the last word on a session this
   * card is coming back to.
   *
   * The canvas is a full-page route, so leaving it for the tasks or token page
   * UNMOUNTS every card, while the workspace's own tabs are merely hidden. A
   * card therefore has to survive its conversation moving on without it, and
   * the runtime session it leaves behind does not:
   *
   *   - the live-message sink is registered by THIS component, so `liveMessage`
   *     stops advancing the instant the card unmounts while the agent keeps
   *     streaming. The global `turn_complete` handler that promotes turns for
   *     conversations with no tab open then drains that frozen partial into
   *     `localTurns`, where it masks the complete persisted reply;
   *   - `awaiting_persist`, pinned by the send, is cleared only by a completion
   *     this client observed — a turn that ends unwatched, or dies with its
   *     connection and emits no completion at all, leaves it pinned with the
   *     optimistic user turn duplicated underneath;
   *   - and `useConversationDetail` never re-fetches a detail it already holds,
   *     so none of it heals. Collapsing and re-expanding the card, or coming
   *     back tomorrow, shows the same truncated transcript until the app
   *     restarts.
   *
   * Unpinning `awaiting_persist` first is what lets `FETCH_DETAIL_SUCCESS`
   * replace those buffers, and it re-arms the `SET_LIVE_MESSAGE` guard against
   * the settled replay a reconnect pushes — which is why this effect is
   * declared ABOVE the sink registration below, whose setup replays that very
   * message. It is gated on this card's own connection not being the one
   * prompting, because then the send really is still in flight. A turn running
   * anywhere ELSE is protected by the fetch itself: the backend stamps
   * `in_flight_user_turn_id` on a mid-turn detail and the reducer keeps every
   * live buffer for those — so a reply streaming in right now survives this
   * untouched, and only a settled one is replaced.
   *
   * The one state neither guard covers is a prompt that has left `handleSend`
   * but not yet reached the backend: `sendPrompt` does not set `prompting`
   * optimistically, and the detail cannot be marked in-flight for a turn nobody
   * has been told about. Re-entering THERE would clear the optimistic echo of a
   * message that is on its way. Reaching it means leaving the canvas and coming
   * back inside a single `acp_prompt` round trip — two deliberate navigations,
   * milliseconds apart — and the message itself is not lost either way, since
   * the backend goes on to persist it and the next fetch shows it. Closing it
   * would take a send timestamp the runtime store does not keep; it is left
   * open knowingly rather than by omission.
   *
   * Latching after ONE pass — even a pass that found the card's own connection
   * prompting and so left the pin alone — is likewise deliberate. This is the
   * fallback for turns that ended while the card was ABSENT; a turn that ends
   * while it is MOUNTED is settled by the prompting → idle edge below, which
   * fires for a connection that was removed as readily as one that finished
   * (`useConnection` reports a missing entry as `status: null`). Retrying here
   * would only race that.
   */
  const repairedRef = useRef(false)
  useEffect(() => {
    if (!reEnteringSession || repairedRef.current) return
    repairedRef.current = true
    const session = useConversationRuntimeStore
      .getState()
      .byConversationId.get(effectiveConversationId)
    if (
      session?.syncState === "awaiting_persist" &&
      connStatus !== "prompting"
    ) {
      setSyncState(effectiveConversationId, "idle")
    }
    refetchDetail(effectiveConversationId)
  }, [
    connStatus,
    effectiveConversationId,
    reEnteringSession,
    refetchDetail,
    setSyncState,
  ])

  // Streaming deltas → runtime store, keyed by the CONNECTION and written into
  // this card's runtime session. Registered per contextKey, so a workspace tab
  // showing the same conversation keeps its own sink; both write the same data.
  useEffect(() => {
    return acpActions.registerLiveMessageSink(
      contextKey,
      (liveMessage, isLive) =>
        setLiveMessage(effectiveConversationId, liveMessage, isLive)
    )
  }, [acpActions, contextKey, effectiveConversationId, setLiveMessage])

  // Mirror the resolved session id into the runtime store so a reconnect
  // resumes the same agent session instead of falling back to session/new.
  useEffect(() => {
    if (!connSessionId) return
    setExternalId(effectiveConversationId, connSessionId)
  }, [connSessionId, effectiveConversationId, setExternalId])

  // Promote the finished turn on the prompting → idle edge, then refresh the
  // per-turn metadata (token counts, duration) the summary row shows.
  const prevStatusRef = useRef(connStatus)
  const syncCancelRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    const wasPrompting = prevStatusRef.current === "prompting"
    prevStatusRef.current = connStatus
    if (!wasPrompting || connStatus === "prompting") return
    completeTurn(effectiveConversationId)
    syncCancelRef.current?.()
    syncCancelRef.current = null
    const persistedId = dbConversationIdRef.current
    if (persistedId && persistedId > 0) {
      syncCancelRef.current = syncTurnMetadata(
        persistedId,
        effectiveConversationId
      )
    }
  }, [completeTurn, connStatus, effectiveConversationId, syncTurnMetadata])
  useEffect(() => () => syncCancelRef.current?.(), [])

  // For the first send's draft → persisted hand-over and the pick handlers
  // (read inside async continuations).
  const draftModeIdRef = useRef(modeId)
  const appliedModeIdRef = useRef(effectiveModes?.current_mode_id ?? null)
  const connRef = useRef(conn)
  useEffect(() => {
    draftModeIdRef.current = modeId
    appliedModeIdRef.current = effectiveModes?.current_mode_id ?? null
    connRef.current = conn
  })
  // Whether a pick here is still a DRAFT's — the only picks that write the
  // new-conversation default (codeg#1179): no row yet and none being created.
  const isDraftForDefaults = useCallback(
    () => dbConversationIdRef.current == null && !creatingRef.current,
    []
  )
  const handleConfigOptionChange = useCallback(
    (configId: string, valueId: string) => {
      if (connRef.current.selectorsLocked) return
      handleSetConfigOption(configId, valueId, {
        saveAsDefault: isDraftForDefaults(),
      })
    },
    [handleSetConfigOption, isDraftForDefaults]
  )

  const handleModeChange = useCallback(
    (nextModeId: string) => {
      if (connRef.current.selectorsLocked) return
      if (!isDraftForDefaults()) {
        // An existing conversation: record the pick on its connection (the
        // backend persists it on the row); the send applies it. Never the
        // new-conversation default.
        connRef.current.setComposerMode(nextModeId).catch((e: unknown) => {
          // An older server without the composer record: keep the pick
          // locally, as before — the send applies it.
          console.error("[canvas] setComposerMode:", e)
          setModeId(nextModeId)
        })
        return
      }
      setModeId(nextModeId)
      // The preference stores the whole mode SHAPE, not just the id, so it can
      // be shipped to the backend at connect time. `displayModes` is the
      // selected agent's, so a change made mid-switch can't save the previous
      // agent's mode list under this one.
      if (displayModes) {
        saveModePreference(agentType, {
          ...displayModes,
          current_mode_id: nextModeId,
        })
      }
    },
<<<<<<< HEAD
    [agentType, displayModes]
=======
    [agentType, effectiveModes, isDraftForDefaults]
>>>>>>> upstream/main
  )

  // Messages sent while the agent is busy wait here, above the composer, and
  // go out in order once it can take them — see `useQueueAutoSend` below.
  const {
    queue: msgQueue,
    enqueue: mqEnqueue,
    holdUntilTurnEnd: mqHoldUntilTurnEnd,
    requeueFront: mqRequeueFront,
    getQueueLength: mqGetQueueLength,
    dequeue: mqDequeue,
    remove: mqRemove,
    reorder: mqReorder,
    updateItem: mqUpdateItem,
    retry: mqRetry,
    trackSend: mqTrackSend,
    settleSend: mqSettleSend,
    editingItemId: mqEditingItemId,
    startEditing: mqStartEditing,
    cancelEditing: mqCancelEditing,
    // Keyed by the card's connection key, which the pinned card that
    // replaces a draft inherits: a message still on its way when the draft
    // hands over is settled (or kept as "Not sent") where the user sees it.
  } = useMessageQueue(outboxStorageKey(`canvas:${contextKey}`))
  // Stamped when the backend bounces a send because a turn is already running
  // (the same conversation open in a workspace tab or another window, which
  // started its turn first). The queue's retry backs off from it.
  const lastFlushBounceAtRef = useRef(0)
  // Set while a send was held back because every Claude subscription behind
  // the account pool is at its limit; the queue waits for the pool.
  const { hold: poolHold, holdFor: holdForPool } = usePoolHold()
  // Paused on a usage limit: the queue waits for the continuation.
  const limitPause = useWaitingLimitPause(dbConversationId)

  const handleSend = useCallback(
    (
      draft: PromptDraft,
      selectedModeIdArg?: string | null,
      // `fromQueueFlush` marks the queue sending its head: that always sends
      // and, on a bounce, goes back to the FRONT. A direct send while messages
      // wait joins the end of the line instead of overtaking them. A queued
      // message keeps its client id and failure count across attempts.
      opts?: {
        fromQueueFlush?: boolean
        clientMessageId?: string
        failure?: SendFailure
      }
    ) => {
      // Bail BEFORE the optimistic turn exists. A second submit while the first
      // one is still minting the conversation row cannot be sent (there is no
      // row to send it against yet), and painting it into the transcript first
      // would leave the user looking at a message that was never delivered and
      // never rolled back.
      const alreadyPersisted = dbConversationIdRef.current != null
      const fromQueueFlush = opts?.fromQueueFlush ?? false
      const modeIdForQueue = selectedModeIdArg ?? null
      const clientMessageId = opts?.clientMessageId ?? newClientMessageId()
      // The composer cleared itself already: a message that cannot go out
      // now waits in the queue rather than vanishing — including a draft's
      // first message while its session is not ready for it (it would reach
      // no agent, or the one the draft had before a switch). The queue head
      // goes back to the front.
      if (
        !alreadyPersisted &&
        (creatingRef.current || !draftTarget || !draftSessionReadyRef.current)
      ) {
        const keep = {
          clientMessageId,
          failure: opts?.failure,
          adoptSendTimeMode: true,
        }
        if (fromQueueFlush) mqRequeueFront(draft, modeIdForQueue, keep)
        else mqEnqueue(draft, modeIdForQueue, keep)
        return
      }

      if (shouldQueueDirectSend(fromQueueFlush, mqGetQueueLength())) {
        mqEnqueue(draft, modeIdForQueue, {
          clientMessageId,
          failure: opts?.failure,
        })
        return
      }

      const optimisticTurn = buildOptimisticUserTurn(
        draft,
        sharedT("attachedResources"),
        clientMessageId
      )
      appendOptimisticTurn(
        effectiveConversationId,
        optimisticTurn,
        optimisticTurn.id
      )
      setSendSignal((prev) => prev + 1)
      setSyncState(effectiveConversationId, "awaiting_persist")
      // A failed send rolls its optimistic turn back.
      //
      // Rolled back against BOTH ids the turn can be filed under. A rejection
      // is a round trip of its own, so it can land after the row has arrived
      // and the card that replaced this one has adopted the session onto the
      // row id (see the hand-off above). Naming only the id this component
      // mounted with would then no-op on a session that no longer exists and
      // strand the failed message on the card that took over — dimmed, under a
      // typing indicator, with `awaiting_persist` pinned so no refetch clears
      // it either. Both calls ignore a turn that isn't there, so this is
      // unconditional rather than a guess about which one won.
      const rollback = () => {
        removeOptimisticTurn(effectiveConversationId, optimisticTurn.id)
        const persistedId = dbConversationIdRef.current
        if (persistedId != null && persistedId !== effectiveConversationId) {
          removeOptimisticTurn(persistedId, optimisticTurn.id)
        }
      }
      // On its way: stored until the server answers (see `useMessageQueue`).
      mqTrackSend({ clientMessageId, draft, modeId: modeIdForQueue })
      // The backend refused it because a turn is already running (another
      // surface on this conversation started one first, or this card had not
      // heard of it yet), or the account pool is out: not an error, it waits
      // in the queue — back at the front if it was the queue's head. Any other
      // failure keeps it at the front as "Not sent" with the reason; a
      // duplicate answer means an earlier attempt had arrived. See
      // `lib/durable-send`.
      const { onTurnInProgress, onPoolExhausted, onSendFailed, onAccepted } =
        durableSendCallbacks({
          queue: {
            enqueue: mqEnqueue,
            requeueFront: mqRequeueFront,
            settleSend: mqSettleSend,
          },
          draft,
          modeId: modeIdForQueue,
          clientMessageId,
          previousFailure: opts?.failure,
          fromQueueFlush,
          rollback,
          onBounce: () => {
            lastFlushBounceAtRef.current = Date.now()
          },
          onPoolHold: (hold: PoolHold) => holdForPool(hold),
          onDuplicate: rollback,
        })

      const persistedId = dbConversationIdRef.current
      if (persistedId) {
        lifecycleSend(draft, selectedModeIdArg, {
          folderId: boundFolderId ?? undefined,
          conversationId: persistedId,
          clientMessageId,
          onTurnInProgress,
          onPoolExhausted,
          onSendFailed,
          onAccepted,
        })
        return
      }

      // Draft: create the row BEFORE the prompt goes out, so the backend adopts
      // it instead of minting a duplicate (same ordering as the tab view). The
      // guard for this branch already ran above, before the optimistic turn.
      if (!draftTarget) return
      creatingRef.current = true
      setCreating(true)
      // Lock the selectors for the whole first-send attempt (codeg#1179); one
      // `finally` releases it on every exit. Keyed by contextKey, so it
      // survives the card being replaced once the row exists.
      const firstSendLock = connRef.current.beginFirstSend()
      let handOver: Promise<unknown> | null = null
      void (async () => {
        try {
          const title = promptDraftTitleSeed(
            draft,
            sharedT("attachedResources")
          )
          let newId: number
          let sendFolderId: number
          if (draftTarget.kind === "chat") {
            const res = await createChatConversation(
              agentType,
              title || undefined,
              chatDirRef.current ?? undefined
            )
            newId = res.conversationId
            sendFolderId = res.folderId
            // Seed the hidden chat folder so the card's cwd resolves on the
            // next render without waiting for a workspace refresh.
            upsertFolder(res.folder)
          } else if (createDraftConversation) {
            const created = await createDraftConversation(
              agentType,
              title || undefined
            )
            newId = created.conversationId
            sendFolderId = created.folderId
          } else {
            newId = await createConversation(
              draftTarget.folderId,
              agentType,
              title || undefined
            )
            sendFolderId = draftTarget.folderId
          }
          dbConversationIdRef.current = newId
          // Draft → persisted: hand the draft's mode pick to the connection's
          // composer record in the same step that publishes the row id.
          {
            const pick = draftModeIdRef.current
            if (!pick || pick === appliedModeIdRef.current) {
              // Nothing pending: follow the connection from here.
              setModeId(null)
            } else {
              handOver = connRef.current
                .setComposerMode(pick, { initial: true })
                // Recorded or vetoed: the connection's record rules now; an
                // older server keeps the local pick (the send applies it).
                .then(() => setModeId(null))
                .catch((e: unknown) =>
                  console.error("[canvas] composer hand-over:", e)
                )
            }
          }
          setExternalId(effectiveConversationId, connSessionId ?? null)
          setDbConversationId(effectiveConversationId, newId)
          setCreatedConversationId(newId)
          refreshConversations()
          onConversationCreated?.(newId, sendFolderId)
          await lifecycleSend(draft, selectedModeIdArg, {
            folderId: sendFolderId,
            conversationId: newId,
            clientMessageId,
            onTurnInProgress,
            onPoolExhausted,
            onSendFailed,
            onAccepted,
          })
        } catch (e) {
          console.error("[canvas] create conversation:", e)
          // No ghost turn stuck in awaiting_persist, the message kept at the
          // queue's front as "Not sent" (the composer cleared it), and the
          // error visible rather than silent — as a notification, like every
          // verdict on a click.
          mqSettleSend(clientMessageId)
          removeOptimisticTurn(effectiveConversationId, optimisticTurn.id)
          setSyncState(effectiveConversationId, "idle")
<<<<<<< HEAD
          mqRequeueFront(draft, modeIdForQueue, {
            clientMessageId,
            failure: nextSendFailure(e, opts?.failure),
          })
=======
          // The composer cleared itself when the message went out; nothing was
          // delivered, so hand it back rather than lose what the user wrote.
          setComposerHandBacks((pending) => [
            ...pending,
            { handBack: draft.blocks },
          ])
>>>>>>> upstream/main
          notify({
            level: "error",
            key: `canvas-create-failed:${contextKey}`,
            title: t("createFailed"),
            description: toErrorMessage(e),
          })
        } finally {
          creatingRef.current = false
          setCreating(false)
          if (handOver) await handOver
          connRef.current.releaseFirstSend(firstSendLock)
        }
      })()
    },
    [
      agentType,
      appendOptimisticTurn,
      boundFolderId,
      connSessionId,
      contextKey,
      createDraftConversation,
      draftTarget,
      effectiveConversationId,
      lifecycleSend,
      mqEnqueue,
      mqGetQueueLength,
      mqRequeueFront,
      mqTrackSend,
      mqSettleSend,
      holdForPool,
      onConversationCreated,
      refreshConversations,
      removeOptimisticTurn,
      setDbConversationId,
      setExternalId,
      setSyncState,
      sharedT,
      t,
      upsertFolder,
    ]
  )

  // The turn in flight is held open only for background work: the agent is
  // idle, so a plain send is delivered into the turn right away and the queue
  // drains into it (see `lib/background-idle.ts`), as in a workspace tab.
  const awaitingBackground =
    connStatus === "prompting" && conn.awaitingBackground
  const heldTurnReady =
    conn.connectionId != null &&
    canDeliverIntoHeldTurn({
      status: connStatus,
      awaitingBackground: conn.awaitingBackground,
      nativeSteering: conn.nativeSteering,
    })
  const connectionId = conn.connectionId
  const deliverIntoHeldTurn = useCallback(
    async (text: string, blocks?: PromptInputBlock[], clientId?: string) => {
      if (!connectionId) throw new Error("no connection")
      await submitSessionFeedback(connectionId, text.trim(), blocks, clientId)
    },
    [connectionId]
  )

  const connStatusRef = useRef(connStatus)
  useEffect(() => {
    connStatusRef.current = connStatus
  }, [connStatus])
  const selectedModeIdRef = useRef<string | null>(null)
  const sendQueueHead = useCallback(
    (item: QueuedMessage) =>
      handleSend(
        item.draft,
        // Queued before this card knew its modes: take the mode in effect now.
        item.adoptSendTimeMode ? selectedModeIdRef.current : item.modeId,
        {
          fromQueueFlush: true,
          clientMessageId: item.clientMessageId,
          failure: item.failure,
        }
      ),
    [handleSend]
  )
  const isQueueConnectionReady = useCallback(
    () =>
      dbConversationIdRef.current != null
        ? connStatusRef.current === "connected"
        : draftSessionReadyRef.current,
    []
  )
  const notifyHeldDeliveryFailed = useCallback(
    (error: unknown) =>
      notify({
        level: "error",
        key: `held-turn-send-failed:${contextKey}`,
        title: tComposer("heldTurnSendFailed"),
        description: toErrorMessage(error),
      }),
    [contextKey, tComposer]
  )
  useQueueAutoSend({
    queue: msgQueue,
    dequeue: mqDequeue,
    remove: mqRemove,
    holdUntilTurnEnd: mqHoldUntilTurnEnd,
    editingItemId: mqEditingItemId,
    // A draft's first message, sent while its session was on its way, goes
    // once that session is ready; sending it is what creates the row, and the
    // card that replaces the draft carries on from there.
    canSendNow:
      (dbConversationId != null
        ? connStatus === "connected"
        : draftSessionReady && !creating) &&
      runtimeSyncState !== "awaiting_persist",
    isConnectionReady: isQueueConnectionReady,
    // The account pool has no account that could take it yet, or the
    // session is paused on a usage limit (the continuation goes first).
    busy: poolHold != null || limitPause != null,
    heldTurnReady,
    lastBounceAtRef: lastFlushBounceAtRef,
    sendHead: sendQueueHead,
    deliverIntoHeldTurn,
    onHeldDeliveryFailed: notifyHeldDeliveryFailed,
  })

  // Why the queue is not going out, when something says so (see
  // `queueNoticeFor`).
  const retryConnection = useCallback(() => {
    void acpActions.reconnect(contextKey).catch(() => {
      // A failed reconnect publishes (and notifies) its own failure.
    })
  }, [acpActions, contextKey])
  // While the session waits for the account pool, the composer says so.
  const poolWaitLabel = useAttachPhaseLabel(
    getAgentLabel(agentType),
    conn.attachPhase === "pool_wait" ? "pool_wait" : null,
    null,
    conn.poolWait
  )
  const queueNotice = useQueueNotice({
    queueLength: msgQueue.length,
    held: poolHold,
    connPoolWait: connIsForOtherAgent ? null : conn.poolWait,
    status: composerStatus,
    limitPause: limitPause?.pause ?? null,
    newChat: dbConversationId == null,
    agentLabel: getAgentLabel(agentType),
    onRetry: retryConnection,
  })

  const editingQueueItem = useMemo(
    () =>
      mqEditingItemId
        ? (msgQueue.find((m) => m.id === mqEditingItemId) ?? null)
        : null,
    [mqEditingItemId, msgQueue]
  )
  const handleSaveQueueEdit = useCallback(
    (draft: PromptDraft) => {
      if (mqEditingItemId) mqUpdateItem(mqEditingItemId, draft)
    },
    [mqEditingItemId, mqUpdateItem]
  )

  const handleAnswerQuestion = useCallback(
    (answer: string) => {
      if (connStatus !== "connected") return
      handleSend({
        blocks: [{ type: "text", text: answer }],
        displayText: answer,
      })
    },
    [connStatus, handleSend]
  )

  const handleAnswerAskQuestion = useCallback(
    (questionId: string, answer: QuestionAnswer) =>
      acpActions.answerQuestion(contextKey, questionId, answer),
    [acpActions, contextKey]
  )

  const handleAnswerPlanApproval = useCallback(
    (approvalId: string, answer: PlanApprovalAnswer) =>
      acpActions.answerPlanApproval(contextKey, approvalId, answer),
    [acpActions, contextKey]
  )

  // Client-local, like the conversation panel's — and what lets the muted
  // "recovered" line expire on its own.
  const handleSessionFailureDismiss = useCallback(
    (ids: string[]) => acpActions.dismissSessionFailures(contextKey, ids),
    [acpActions, contextKey]
  )

  /** Stop one AIR async task. `false` (the adapter declined) is surfaced —
   *  a successful stop announces itself by the row leaving the list, so
   *  silence would be indistinguishable from a click that did nothing. */
  const handleStopAsyncTask = useCallback(
    async (taskId: string) => {
      const connectionId = conn.connectionId
      if (!connectionId) return false
      try {
        const stopped = await acpStopAsyncTask(connectionId, taskId)
        if (!stopped) {
          notify({
            level: "warning",
            key: `async-task-stop:${connectionId}:${taskId}`,
            title: tAsyncTasks("stopDeclined"),
          })
        }
        return stopped
      } catch (err) {
        notify({
          level: "error",
          key: `async-task-stop:${connectionId}:${taskId}`,
          title: tAsyncTasks("stopFailed", { error: toErrorMessage(err) }),
        })
        return false
      }
    },
    [conn.connectionId, tAsyncTasks]
  )

  // The work this connection has running beyond the turn, for the "N running"
  // chip on the transcript's live activity row.
  const runsAgentName = getAgentLabel(agentType)
  const liveRuns = useMemo<LiveRunsSource>(
    () => ({
      connectionId: conn.connectionId,
      asyncTasks: conn.asyncTasks,
      backgroundTasks: conn.backgroundTasks,
      delegatedChildren: conn.delegatedChildren,
      onStopAsyncTask: handleStopAsyncTask,
      agentName: runsAgentName,
    }),
    [
      conn.connectionId,
      conn.asyncTasks,
      conn.backgroundTasks,
      conn.delegatedChildren,
      handleStopAsyncTask,
      runsAgentName,
    ]
  )

  /** Turn Claude Code's Remote Control off the way the user would: by sending
   *  `/remote-control off`, which the adapter answers itself. */
  const handleRemoteControlOff = useCallback(() => {
    const command = "/remote-control off"
    handleSend({
      blocks: [{ type: "text", text: command }],
      displayText: command,
    })
  }, [handleSend])

  // What the composer did with the predicted prompt, counted on the backend
  // (once per prediction, whichever client reports it). Best effort.
  const reportPromptSuggestion = useCallback(
    (id: number, action: PromptSuggestionAction) => {
      if (!connectionId) return
      acpReportPromptSuggestion(connectionId, id, action).catch((err) =>
        console.warn("[PromptSuggestion] report failed:", err)
      )
    },
    [connectionId]
  )
  const handlePromptSuggestionShown = useCallback(
    (id: number) => reportPromptSuggestion(id, "shown"),
    [reportPromptSuggestion]
  )
  const handlePromptSuggestionAccepted = useCallback(
    (id: number) => reportPromptSuggestion(id, "accepted"),
    [reportPromptSuggestion]
  )
  // `/btw` side questions, as in a conversation tab: on any session whose
  // adapter answers them (it advertises `_meta.codeg.sideQuestion`). The
  // panel's state lives with the conversation, so it is the same one a tab on
  // it shows.
  const sideQuestionSupported = conn.sideQuestionSupported
  const sideQuestion = useSideQuestion({
    scope:
      dbConversationId != null
        ? `conv:${dbConversationId}`
        : `canvas:${contextKey}`,
    connectionId,
    conversationId: dbConversationId ?? null,
    agentType,
    supported: sideQuestionSupported,
  })

  const connectionModes = useMemo(
    () => displayModes?.available_modes ?? [],
    [displayModes]
  )
  const connectionConfigOptions = useMemo(
    () => displayConfigOptions ?? [],
    [displayConfigOptions]
  )
  // A persisted conversation follows the backend's record of the composer's
  // pending pick; a draft its local pick (codeg#1179).
  const composerPick =
    createdConversationId != null || conversationId != null
      ? connIsForOtherAgent
        ? null
        : (conn.composerModeId ?? modeId)
      : modeId
  const selectedModeId = useMemo(() => {
    if (connectionModes.length === 0) return null
    if (
      composerPick &&
      connectionModes.some((mode) => mode.id === composerPick)
    ) {
      return composerPick
    }
<<<<<<< HEAD
    return displayModes?.current_mode_id ?? connectionModes[0]?.id ?? null
  }, [displayModes, connectionModes, modeId])
  useEffect(() => {
    selectedModeIdRef.current = selectedModeId
  }, [selectedModeId])
=======
    return effectiveModes?.current_mode_id ?? connectionModes[0]?.id ?? null
  }, [effectiveModes, connectionModes, composerPick])

  // The initial message goes out under the same readiness rule the tab view's
  // queue flush uses: connected, to THIS agent, at THIS cwd — a connection still
  // settling onto either would take the message to the wrong place. A
  // connection that fails instead hands the message back to the composer, so
  // it is never silently lost.
  const initialSendRef = useRef(initialSend)
  const initialSendDoneRef = useRef(false)
  const connectionReady = isConnectionReady(
    connStatus,
    conn.connectedWorkingDir,
    workingDir,
    conn.agentType,
    agentType
  )
  useEffect(() => {
    const pending = initialSendRef.current
    if (!pending || initialSendDoneRef.current) return
    if (connStatus === "error") {
      initialSendDoneRef.current = true
      setComposerHandBacks((queued) => [
        ...queued,
        { handBack: pending.draft.blocks },
      ])
      onInitialSendConsumed?.()
      return
    }
    if (!connectionReady || selectorsLoading) return
    initialSendDoneRef.current = true
    onInitialSendConsumed?.()
    // Same rule as the composer's own send: a standalone mode applies only
    // where the agent has no config options — where it does, its mode is one
    // of them, already set at connect, and a (legacy) saved mode id pushed on
    // top would override the mode the message was written for.
    handleSend(
      pending.draft,
      pending.modeId ??
        (connectionConfigOptions.length === 0 ? selectedModeId : null)
    )
  }, [
    connStatus,
    connectionConfigOptions.length,
    connectionReady,
    handleSend,
    onInitialSendConsumed,
    selectedModeId,
    selectorsLoading,
  ])
>>>>>>> upstream/main

  // Arrow-key history source, read lazily on the first Up/Down (see
  // `MessageInput.getSentHistory`) so streaming tokens cost nothing here.
  const getSentHistory = useCallback(
    () =>
      userPromptHistory(
        getTimelineTurns(effectiveConversationId).map((entry) => entry.turn)
      ),
    [effectiveConversationId]
  )

  const isDraft = dbConversationId == null
  // A draft's message queued before its session is ready takes the mode in
  // effect when it actually sends (see `QueuedMessage.adoptSendTimeMode`).
  const handleDraftEnqueue = useCallback(
    (draft: PromptDraft, modeId: string | null, opts?: RequeueOptions) =>
      mqEnqueue(draft, modeId, { ...opts, adoptSendTimeMode: true }),
    [mqEnqueue]
  )

  return (
    <div className={cn("flex h-full min-h-0 w-full flex-col", className)}>
      {/* `nowheel` keeps the transcript's own scroll from being eaten by the
          canvas zoom. Dragging is already confined to the card's title bar by
          the node's `dragHandle`, so the body needs no `nodrag` — and must not
          have one, or it would be one more thing to remember for every child
          added here later. */}
      <div className="nowheel flex min-h-0 flex-1 flex-col">
        <ConversationShell
          status={composerStatus}
          promptCapabilities={conn.promptCapabilities}
          defaultPath={workingDir}
          agentName={getAgentLabel(agentType)}
          claudeApiRetry={conn.claudeApiRetry}
          sessionFailures={conn.sessionFailures}
          onSessionFailureDismiss={handleSessionFailureDismiss}
          remoteControl={connIsForOtherAgent ? null : conn.remoteControl}
          onRemoteControlOff={
            conn.connectionId !== null && !conn.isViewer
              ? handleRemoteControlOff
              : undefined
          }
          pendingPermission={conn.pendingPermission}
          pendingQuestion={conn.pendingQuestion}
          pendingAskQuestion={conn.pendingAskQuestion}
          pendingPlanApproval={conn.pendingPlanApproval}
          onFocus={handleFocus}
          onSend={handleSend}
          onCancel={handleCancel}
          onRespondPermission={handleRespondPermission}
          onAnswerQuestion={handleAnswerQuestion}
          onAnswerAskQuestion={handleAnswerAskQuestion}
          onAnswerPlanApproval={handleAnswerPlanApproval}
          modes={connectionModes}
          configOptions={connectionConfigOptions}
          modeLoading={modeLoading}
          configOptionsLoading={configOptionsLoading}
          selectorsLoading={selectorsLoading}
          selectorsAwaitConnection={selectorsAwaitConnection}
          selectedModeId={selectedModeId}
          onModeChange={handleModeChange}
          onConfigOptionChange={handleConfigOptionChange}
          agentType={agentType}
          availableCommands={connectionCommands ?? []}
          promptSuggestion={connIsForOtherAgent ? null : conn.promptSuggestion}
          onPromptSuggestionShown={handlePromptSuggestionShown}
          onPromptSuggestionAccepted={handlePromptSuggestionAccepted}
          sideQuestion={sideQuestionSupported ? sideQuestion : null}
          draftStorageKey={`canvas-draft:${contextKey}`}
          getSentHistory={getSentHistory}
          // The card's own connection key doubles as its composer scope: the
          // context-usage ring and connection dot in the picker row read it as
          // a contextKey (they showed nothing at all while it was undefined).
          attachmentTabId={contextKey}
          folderPickerOverride={folderPickerOverride}
          isActive={isActive}
          queue={msgQueue}
          queueNotice={queueNotice}
          connectingReason={poolWaitLabel?.text ?? null}
          // A draft's first message waits here while its session is on its
          // way, and goes once it is ready (see `canSendNow` above).
          onEnqueue={isDraft ? handleDraftEnqueue : mqEnqueue}
          awaitingBackground={awaitingBackground}
          backgroundTaskCount={countBackgroundTasks(
            conn.backgroundOutstanding,
            conn.asyncTasks
          )}
          heldTurnReady={heldTurnReady}
          onDeliverNow={heldTurnReady ? deliverIntoHeldTurn : undefined}
          onQueueReorder={mqReorder}
          onQueueEdit={mqStartEditing}
          onQueueDelete={mqRemove}
          onQueueRetry={mqRetry}
          editingItemId={mqEditingItemId}
          editingDraftText={editingQueueItem?.draft.displayText ?? null}
          editingDraftBlocks={editingQueueItem?.draft.blocks ?? null}
          isEditingQueueItem={mqEditingItemId != null}
          onSaveQueueEdit={handleSaveQueueEdit}
          onCancelQueueEdit={mqCancelEditing}
        >
          {isDraft && onAgentTypeChange && (
            <div className="flex shrink-0 justify-center border-b border-border/60 px-3 py-2">
              <AgentSelector
                align="center"
                defaultAgentType={agentType}
                onSelect={onAgentTypeChange}
                onFallback={onAgentTypeChange}
                // Switchable whatever the connection is doing: a session
                // still on its way is dropped for the new agent's.
              />
            </div>
          )}
          <MessageListView
            conversationId={effectiveConversationId}
            // The card's own cwd, which it already knows before any
            // conversation row exists — a draft's first reply has no persisted
            // detail to derive a folder from, so without this its screenshots
            // stay unresolved until a later refetch. `undefined` (never a
            // wrong guess) leaves MessageListView's folder fallback in place.
            imageRoot={workingDir}
            agentType={agentType}
            availableCommands={connectionCommands}
            connStatus={connStatus}
            asyncTasks={conn.asyncTasks}
            toolCards={conn.toolCards}
            onStopAsyncTask={handleStopAsyncTask}
            isActive={isActive}
            sendSignal={sendSignal}
            detailLoading={detailLoading}
            detailError={detailError}
            acpLoadError={acpLoadError}
            hideEmptyState={isDraft}
            onSaveNoteSelection={onSaveSelectionAsNote}
            checksOpenInDrawer={checksOpenInDrawer}
            liveRuns={liveRuns}
          />
        </ConversationShell>
      </div>
    </div>
  )
}
