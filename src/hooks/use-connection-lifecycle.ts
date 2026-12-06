"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  getCachedSelectors,
  useAcpActions,
} from "@/contexts/acp-connections-context"
import { useTaskContext } from "@/contexts/task-context"
import { useGrokLaunchPermissionMode } from "@/hooks/use-acp-agents"
import { useConnection, type UseConnectionReturn } from "@/hooks/use-connection"
import { describeError, extractAppCommandError } from "@/lib/app-error"
import { notify } from "@/lib/notify"
import {
  isConnectionBusy,
  type ConnectionWork,
} from "@/lib/connection-teardown"
import {
  offeredSelectValue,
  recommendedSelectorValues,
  resolveDisplayedSelectors,
  selectorPicksOwed,
  withSelectorPicks,
  type SelectorValues,
} from "@/lib/selector-display"
import {
  rememberNewSessionValues,
  useNewSessionValues,
  useSelectorTemplate,
} from "@/lib/selector-options-cache"
import {
  getSavedPrefsForConnect,
  saveConfigPreference,
  sessionOnlyDefaults,
} from "@/lib/selector-prefs-storage"
import { TurnBusyError } from "@/lib/turn-busy"
import { ConversationMovedError } from "@/lib/conversation-moved"
import { RewindRefusedError } from "@/lib/rewind-refused"
import type { PromptRewindTarget } from "@/lib/api"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { outsideWriterFromError } from "@/lib/outside-writer"
import type { PromptAccepted } from "@/lib/api"
import {
  PoolExhaustedError,
  formatPoolResumeTime,
  type PoolHold,
} from "@/lib/pool-hold"
import {
  type AgentType,
  type PromptDraft,
  type SessionConfigOptionInfo,
  type SessionModeStateInfo,
} from "@/lib/types"
import { getAgentLabel } from "@/lib/custom-agents"

interface UseConnectionLifecycleOptions {
  contextKey: string
  agentType: AgentType
  isActive: boolean
  workingDir?: string
  sessionId?: string
  /**
   * Persisted conversation id (when known). Passed to `connect()` so it can
   * discover and attach to a live connection another client already owns
   * (cross-client viewing) instead of always spawning a fresh agent.
   */
  conversationId?: number
  /**
   * True while the CALLER is deliberately holding auto-connect back until it
   * has resolved something the connection needs — today a historical
   * conversation's `external_id`, which must be known before connecting or the
   * backend falls back to `session/new` and orphans the history.
   *
   * It exists because `isActive` cannot say this: callers pass
   * `isActive && canConnectYet`, which collapses "this tab is in the
   * background" (nothing should happen) with "this tab is opening and is
   * waiting on its own fetch" (something IS happening, it just has nothing to
   * show yet). Without the distinction that wait — the first, silent leg of
   * opening an old conversation — produced no loading state and no status-bar
   * task, so the window read as a dead composer.
   *
   * Callers should AND it with their own active flag: a background tab must not
   * put a row in the (global) status bar.
   */
  preparing?: boolean
  /**
   * Read at unmount-cleanup time: true when the component is unmounting
   * because the view is being REPARENTED (its tab moved between split groups /
   * an unsplit merged it), not closed. A transient unmount must not
   * disconnect — the remounted instance re-attaches to the same live
   * connection under the same contextKey.
   */
  isTransientUnmount?: () => boolean
  /**
   * The values THIS tab's session runs with, shown until its connection
   * reports its own: an existing conversation's stored record, or — for a
   * brand-new chat — the per-agent picks it will start from. Never another
   * conversation's (see `lib/selector-display.ts`).
   */
  storedSelectors?: SelectorValues | null
  /**
   * A brand-new chat (no conversation row yet), whose mode / model / effort can
   * be set before its session is up:
   * - its selectors show from the agent's remembered lists, each with the
   *   value the chat will start with (see `lib/selector-display.ts`);
   * - a pick made before the session is ready is saved as the agent's pick
   *   (which the connect applies) and, if a session is already on its way,
   *   applied to it as soon as it is ready — `presetsPending` until then;
   * - its first session's starting values are remembered for the next new
   *   chat of the agent.
   * An existing conversation never sets this: its selectors are its own.
   */
  newSession?: boolean
}

export interface UseConnectionLifecycleReturn {
  conn: UseConnectionReturn
  /** The mode / config selectors to show for this tab: the connection's own
   *  once the agent reported them (and only while it is bound to `agentType`),
   *  else `storedSelectors` laid over the agent's option template. */
  displayModes: SessionModeStateInfo | null
  displayConfigOptions: SessionConfigOptionInfo[] | null
  modeLoading: boolean
  configOptionsLoading: boolean
  selectorsLoading: boolean
  autoConnectError: string | null
  handleFocus: () => void
  handleSend: (
    draft: PromptDraft,
    modeId?: string | null,
    opts?: {
      folderId?: number | null
      conversationId?: number | null
      clientMessageId?: string | null
<<<<<<< HEAD
      /** Said in Talk rather than typed (see `acpPrompt`). */
      spoken?: boolean
=======
      /** An edited message's rewind, done with the send (`acpPrompt`). */
      rewind?: PromptRewindTarget | null
      /**
       * Called instead of the error toast when the agent declined the
       * `rewind`: nothing changed and nothing was sent.
       */
      onRewindRefused?: (reason: string) => void
      /**
       * Called when nothing was sent because there was no connection to send
       * on (a reconnect removed it while the send waited for a setter).
       */
      onNotSent?: () => void
>>>>>>> upstream/main
      /**
       * Called when the backend rejected the send because a turn was already
       * in flight (a second, concurrent prompt). The caller re-queues the
       * draft instead of treating it as an error.
       */
      onTurnInProgress?: () => void
      /** The account pool had no account that could take it: the backend
       *  held it back. The caller keeps it queued and waits for the pool. */
      onPoolExhausted?: (hold: PoolHold) => void
      /**
       * Called for every OTHER send failure (413, hydration failure, network
       * drop). The caller must settle any optimistic state it created for
       * this send — roll back the optimistic user turn so the conversation
       * doesn't stay `awaiting_persist` (which would block queue auto-flush)
       * and doesn't display the failed prompt as though it were sent — and
       * keep the message (the composers put it in their queue as "Not sent").
       * Returning `true` says the caller shows the failure itself, so no
       * toast is raised for it.
       */
      onSendFailed?: (error: unknown) => boolean | void
      /** The server accepted the prompt. `duplicate`: it had already
       *  accepted this message (same client message id) and did not send it
       *  again. */
      onAccepted?: (accepted: PromptAccepted) => void
    }
  ) => Promise<void>
  /** `saveAsDefault`: the pick also becomes the new-conversation default —
   *  only for an explicit pick in a draft (codeg#1179). */
  handleSetConfigOption: (
    configId: string,
    valueId: string,
    opts?: { saveAsDefault?: boolean }
  ) => void
  handleCancel: () => void
  handleRespondPermission: (requestId: string, optionId: string) => void
  /** A new chat's picks made before its session was ready have not reached
   *  it yet: a message sent now would run without them, so sends wait. */
  presetsPending: boolean
  /** A new chat with nothing to show in its selector row yet (no session of
   *  the agent described it): the row says the options come with the
   *  connection instead of staying blank. */
  selectorsAwaitConnection: boolean
}

/**
 * How long a pick made before the session was ready may hold a new chat's
 * first message back while it is applied. The agent normally answers at once;
 * one that never does must not keep the message from going at all.
 */
export const PRESET_PICK_APPLY_TIMEOUT_MS = 10_000

/** `promise`, or nothing after `ms` — whichever comes first. */
function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    promise
      .catch((e: unknown) => {
        console.error("[ConnLifecycle] apply pick made before ready:", e)
      })
      .finally(() => {
        clearTimeout(timer)
        resolve()
      })
  })
}

/**
 * Unmount-cleanup decision: disconnect unless this client OWNS a connection
 * that still has work in flight — a prompting turn, launched-but-unresolved
 * background tasks (async sub-agents / background shells, on either the
 * watcher's count or the AIR task table), Remote Control, or a codeg
 * delegation whose sub-agent is still running. Disconnecting an
 * owner kills the agent CLI, and that work with it; busy owners are left to
 * the idle sweeps, which exempt them until the work settles (or the backend
 * max-age valve expires it). Viewers always tear down: their disconnect only
 * detaches (never kills the owner's agent), and the sweep skips viewers so
 * leaving one attached would leak its subscription.
 * EXCEPT on a transient unmount (tab reparented across split groups, not
 * closed): the remounted view re-attaches to the same connection, so neither
 * owners nor viewers tear down.
 * Shares `isConnectionBusy` with the preview-replacement release
 * (`disconnectIfIdle`) and the sweeps so the teardown paths can't drift apart.
 * Exported for tests.
 */
export function shouldDisconnectOnUnmount(
  args: ConnectionWork & {
    isViewer: boolean
    transientUnmount?: boolean
  }
): boolean {
  if (args.transientUnmount) return false
  if (args.isViewer) return true
  return !isConnectionBusy(args)
}

/** Status-bar row title (under `Folder.chat.connectionLifecycle`) for each
 *  step of opening a session the backend reports. */
const ATTACH_TASK_TITLE_KEYS = {
  queued: "tasks.queuedTitle",
  pool_wait: "tasks.poolWaitTitle",
  resuming: "tasks.resumingTitle",
  loading: "tasks.loadingSessionTitle",
  creating: "tasks.creatingSessionTitle",
  configuring: "tasks.configuringSessionTitle",
} as const

// Status-bar row ids must be unique across every mounted view: two tabs that
// minted `acp-connecting-<same millisecond>` shared a row, and removing one
// removed both.
let taskSeq = 0
function nextTaskId(prefix: string): string {
  taskSeq += 1
  return `${prefix}-${taskSeq}-${Date.now()}`
}

function normalizeErrorMessage(error: unknown): string {
  // Transport errors arrive as plain `{ code, message }` objects (and ACP
  // errors as `{ code: -32603, message, data }`), which `String()` renders as
  // "[object Object]". `describeError` reads every shape.
  return describeError(error)
}

function isExpectedConnectError(error: unknown): boolean {
  // Another process runs the session: the view waits for it and says so.
  if (outsideWriterFromError(error)) return true
  if (!error || typeof error !== "object") return false
  return (error as { alerted?: unknown }).alerted === true
}

export function useConnectionLifecycle({
  contextKey,
  agentType,
  isActive,
  workingDir,
  sessionId,
  conversationId,
  preparing = false,
  isTransientUnmount,
  storedSelectors = null,
  newSession = false,
}: UseConnectionLifecycleOptions): UseConnectionLifecycleReturn {
  const t = useTranslations("Folder.chat.connectionLifecycle")
  const { setActiveKey, releaseActiveKey, touchActivity } = useAcpActions()
  // Only the view the user is looking at puts rows in the status bar. The bar
  // is global, and every tab stays mounted: a background tab reconnecting
  // used to fill it with its own "Initializing Pi session", right above a
  // brand-new Claude Code conversation that had nothing to do with it.
  const foreground = isActive || preparing
  const { addTask, updateTask, removeTask } = useTaskContext()
  const conn = useConnection(contextKey)

  // Destructure stable callbacks (depend only on actions + contextKey)
  // vs. volatile derived state (status, modes, etc.)
  const {
    status,
    selectorsReady,
    connect: connConnect,
    release: connRelease,
    sendPrompt,
    setMode: connSetMode,
    setConfigOption: connSetConfigOption,
    cancel: connCancel,
    respondPermission: connRespondPermission,
    modes,
    configOptions,
  } = conn
  const isInteractiveStatus = status === "connected" || status === "prompting"
  const hasSelectorsData = modes !== null || configOptions !== null
  const effectiveSelectorsReady = selectorsReady || hasSelectorsData
  const selectorTaskIdRef = useRef<string | null>(null)
  // What the chips show. The per-agent cache is only the agent's option SHAPE:
  // its current values are whichever session reported last, so they are never
  // shown as this tab's — the tab's own stored values are laid over it until
  // its connection reports (see `lib/selector-display.ts`). A connection still
  // bound to a previous agent (a draft mid-switch) is not this tab's either.
  // Subscribed so the row follows a report from another tab (or window) while
  // this one has none of its own; read through the connection store's view of
  // the same cache.
  useSelectorTemplate(agentType)
  const template = getCachedSelectors(agentType)
  const hasTemplate = template !== null
  const templateModes = template?.modes ?? null
  const templateConfigOptions = template?.configOptions ?? null
  const liveIsOwn = conn.agentType == null || conn.agentType === agentType
  // The session can take a pick right now: it is up and set up, for THIS
  // tab's agent and working directory — not one still bound to the agent a
  // new chat had before a switch, nor one mid-reconnect to another cwd.
  const liveReady =
    isInteractiveStatus &&
    selectorsReady &&
    conn.agentType === agentType &&
    (conn.connectedWorkingDir ?? null) === (workingDir ?? null)
  // A new chat shows, for an option it has no pick for, what it will start
  // with (see `newSession`).
  const newSessionValues = useNewSessionValues(agentType)
  const recommendedValues = useMemo(
    () =>
      newSession && hasTemplate
        ? recommendedSelectorValues({
            modes: templateModes,
            configOptions: templateConfigOptions,
          })
        : null,
    [newSession, hasTemplate, templateModes, templateConfigOptions]
  )
  // Picks a new chat made before its session was ready, per agent: a switch
  // leaves them behind as that agent's saved picks.
  const [presetPicks, setPresetPicks] = useState<{
    agentType: AgentType
    values: Record<string, string>
  } | null>(null)
  const pendingPicks =
    newSession && presetPicks?.agentType === agentType
      ? presetPicks.values
      : null
  // Grok's permission mode is never saved per agent nor recorded on a
  // conversation until it is picked there, so until the session reports, the
  // stored values never name it: it shows the mode the Grok settings launch the
  // session in, which is what a new chat starts in and a chat that never picked
  // one comes back in.
  const grokLaunchPermissionMode = useGrokLaunchPermissionMode()
  const sessionDefaults = useMemo(
    () => sessionOnlyDefaults(agentType, grokLaunchPermissionMode),
    [agentType, grokLaunchPermissionMode]
  )
  const displayed = useMemo(
    () =>
      withSelectorPicks(
        resolveDisplayedSelectors({
          live: liveIsOwn ? { modes, configOptions } : null,
          stored: storedSelectors,
          template: hasTemplate
            ? { modes: templateModes, configOptions: templateConfigOptions }
            : null,
          sessionDefaults,
          defaults: newSession ? [newSessionValues, recommendedValues] : [],
        }),
        // Until the session has taken them, the picks stay on screen over
        // the values it reported.
        pendingPicks
      ),
    [
      liveIsOwn,
      modes,
      configOptions,
      storedSelectors,
      hasTemplate,
      templateModes,
      templateConfigOptions,
      sessionDefaults,
      newSession,
      newSessionValues,
      recommendedValues,
      pendingPicks,
    ]
  )
  // Visual-only loading indicators for selector chips: while the session's
  // selectors are pending and there is nothing of this tab's own to show. An
  // agent known to have no selectors at all has nothing to wait for.
  // `preparing` is the leg BEFORE `connecting`, when the caller is still
  // resolving what to connect to; the selectors are just as unknown there, and
  // leaving it out is what made an opening conversation show a bare composer.
  const selectorsPending =
    preparing ||
    status === "connecting" ||
    (isInteractiveStatus && !effectiveSelectorsReady)
  const agentHasNoSelectors =
    hasTemplate &&
    templateModes === null &&
    (templateConfigOptions?.length ?? 0) === 0
  const nothingToShow =
    displayed.modes === null && displayed.configOptions === null
  const modeLoading = selectorsPending && nothingToShow && !agentHasNoSelectors
  const configOptionsLoading = modeLoading
  // Gate for send button: block until the backend session is fully
  // initialized (selectorsReady from the real backend event, not cache).
  const selectorsLoading = isInteractiveStatus && !selectorsReady
  const selectorsAwaitConnection =
    newSession && nothingToShow && !agentHasNoSelectors && !liveReady
  const [lastAutoConnectError, setLastAutoConnectError] = useState<{
    contextKey: string
    agentType: AgentType
    message: string
  } | null>(null)

  // Refs for auto-connect effect, which intentionally avoids volatile
  // dependencies to prevent reconnect loops. Synced via useEffect —
  // effects run in declaration order, so these are current before
  // the auto-connect effect reads them.
  const statusRef = useRef(status)
  useEffect(() => {
    statusRef.current = status
  }, [status])
  const isViewerRef = useRef(conn.isViewer)
  useEffect(() => {
    isViewerRef.current = conn.isViewer
  }, [conn.isViewer])
  // The rest of what the unmount teardown gate weighs, kept whole: the gate's
  // type names every kind of work, so one can't be dropped on the way here.
  const {
    backgroundOutstanding,
    asyncTasks,
    remoteControl,
    delegatedChildren,
  } = conn
  const liveWorkRef = useRef({
    backgroundOutstanding,
    asyncTasks,
    remoteControl,
    delegatedChildren,
  })
  useEffect(() => {
    liveWorkRef.current = {
      backgroundOutstanding,
      asyncTasks,
      remoteControl,
      delegatedChildren,
    }
  }, [backgroundOutstanding, asyncTasks, remoteControl, delegatedChildren])
  const contextKeyRef = useRef(contextKey)
  useEffect(() => {
    contextKeyRef.current = contextKey
  }, [contextKey])
  const connConnectRef = useRef(connConnect)
  useEffect(() => {
    connConnectRef.current = connConnect
  }, [connConnect])
  const sessionIdRef = useRef(sessionId)
  useEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])
  const conversationIdRef = useRef(conversationId)
  useEffect(() => {
    conversationIdRef.current = conversationId
  }, [conversationId])
  const modeIdRef = useRef<string | null>(modes?.current_mode_id ?? null)
  useEffect(() => {
    modeIdRef.current = modes?.current_mode_id ?? null
  }, [modes?.current_mode_id])
  // Sync activeKey when this view is the active tab
  useEffect(() => {
    if (isActive && contextKey) {
      setActiveKey(contextKey)
      touchActivity(contextKey)
    }
  }, [isActive, contextKey, setActiveKey, touchActivity])

  // Auto-connect when tab becomes active and workingDir is available.
  // Depends on isActive + workingDir + agentType so that connections wait
  // for folder info to load (workingDir transitions from undefined →
  // folder.path), and so that changing folders or agents on an already-
  // connected tab triggers a reconnect. The context's connect() dedups
  // same-param calls and disconnects+reconnects when workingDir or
  // agentType differs. Status changes must NOT re-trigger this to avoid
  // infinite reconnect loops on transient errors.
  useEffect(() => {
    if (!isActive) return
    if (!workingDir) return
    let cancelled = false
    connConnectRef
      .current(
        agentType,
        workingDir,
        sessionIdRef.current,
        conversationIdRef.current
      )
      .then(() => {
        if (!cancelled) {
          setLastAutoConnectError(null)
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setLastAutoConnectError({
            contextKey: contextKeyRef.current,
            agentType,
            message: normalizeErrorMessage(e),
          })
        }
        if (!isExpectedConnectError(e)) {
          console.error("[ConnLifecycle] auto-connect:", e)
        }
      })
    return () => {
      cancelled = true
    }
  }, [isActive, workingDir, agentType])

  // Status-bar task for the two legs that precede a usable session:
  //   "preparing"  — the caller is resolving what to connect to (see `preparing`)
  //   "connecting" — `connect()` is in flight: agent spawn, ACP `initialize`,
  //                  then `session/resume|load|new`
  // (The third leg, session init after `connected`, has its own task below.)
  // A task's label is fixed when it is added, so a leg change retires the old
  // row and mints a new one rather than leaving stale wording on screen.
  //
  // While connecting, the row also names the step the backend reports
  // (`attachPhase`): "Resuming Claude Code session" says what the wait is,
  // where a bare "Connecting" for 15 s read as stuck.
  //
  // The agent named is the one actually coming up — the entry's own while one
  // is there (a draft switching agents has yet to tear it down, or a failed
  // preflight left it running), else the one asked for.
  const connAgentType = conn.agentType
  const taskIdRef = useRef<string | null>(null)
  const taskPhaseRef = useRef<string | null>(null)
  const attachPhase = conn.attachPhase
  const poolResumesAt = conn.poolWait?.resumesAt ?? null
  useEffect(() => {
    const attachStep =
      attachPhase === "queued" ||
      attachPhase === "pool_wait" ||
      attachPhase === "resuming" ||
      attachPhase === "loading" ||
      attachPhase === "creating" ||
      attachPhase === "configuring"
        ? attachPhase
        : null
    const step = !foreground
      ? null
      : status === "connecting"
        ? attachStep
          ? `connecting:${attachStep}${
              attachStep === "pool_wait" ? `:${poolResumesAt ?? ""}` : ""
            }`
          : "connecting"
        : preparing
          ? "preparing"
          : null
    // Keyed by the agent too: a new chat switched to another agent while
    // still connecting gets a row naming the agent it now waits for.
    const taskAgentType = connAgentType ?? agentType
    const phase = step === null ? null : `${step}|${taskAgentType}`
    if (phase !== null && phase === taskPhaseRef.current) return
    taskPhaseRef.current = phase
    if (taskIdRef.current) {
      const finished = taskIdRef.current
      taskIdRef.current = null
      if (
        phase === null &&
        (status === "connected" || status === "prompting")
      ) {
        updateTask(finished, { status: "completed" })
      } else if (phase === null && status === "error") {
        updateTask(finished, {
          status: "failed",
          error: t("errors.connectionFailed"),
        })
      } else {
        removeTask(finished)
      }
    }
    if (phase === null) return
    const id = nextTaskId(`acp-${phase}`)
    taskIdRef.current = id
    const agent = getAgentLabel(taskAgentType)
    const title =
      attachStep && status === "connecting"
        ? t(ATTACH_TASK_TITLE_KEYS[attachStep], { agent })
        : step === "preparing"
          ? t("tasks.preparingTitle", { agent })
          : t("tasks.connectingTitle", { agent })
    // Waiting for the account pool: say when it frees up, and that the
    // session opens by itself then.
    const poolTime =
      attachStep === "pool_wait" ? formatPoolResumeTime(poolResumesAt) : null
    addTask(
      id,
      title,
      step === "preparing"
        ? t("tasks.preparingDescription")
        : attachStep === "pool_wait"
          ? poolTime
            ? t("tasks.poolWaitDescription", { time: poolTime })
            : t("tasks.poolWaitDescriptionUnknown")
          : t("tasks.connectingDescription")
    )
    updateTask(id, { status: "running" })
  }, [
    foreground,
    status,
    attachPhase,
    poolResumesAt,
    preparing,
    addTask,
    updateTask,
    removeTask,
    agentType,
    connAgentType,
    t,
  ])

  const clearSelectorTask = useCallback(() => {
    if (selectorTaskIdRef.current) {
      removeTask(selectorTaskIdRef.current)
      selectorTaskIdRef.current = null
    }
  }, [removeTask])

  useEffect(() => {
    const isInteractive = status === "connected" || status === "prompting"
    if (!isInteractive || !foreground) {
      clearSelectorTask()
      return
    }

    if (selectorsReady) {
      clearSelectorTask()
      return
    }

    if (!selectorTaskIdRef.current) {
      const id = nextTaskId("acp-session-init")
      selectorTaskIdRef.current = id
      const agent = getAgentLabel(agentType)
      addTask(
        id,
        t("tasks.initSessionTitle", { agent }),
        t("tasks.initSessionDescription")
      )
      updateTask(id, { status: "running" })
    }
  }, [
    foreground,
    status,
    selectorsReady,
    agentType,
    addTask,
    updateTask,
    clearSelectorTask,
    t,
  ])

  // Keep a ref to release so the unmount cleanup always calls the latest
  // version without adding it as a dependency.
  const connReleaseRef = useRef(connRelease)
  useEffect(() => {
    connReleaseRef.current = connRelease
  }, [connRelease])
  const releaseActiveKeyRef = useRef(releaseActiveKey)
  useEffect(() => {
    releaseActiveKeyRef.current = releaseActiveKey
  }, [releaseActiveKey])
  const isTransientUnmountRef = useRef(isTransientUnmount)
  useEffect(() => {
    isTransientUnmountRef.current = isTransientUnmount
  }, [isTransientUnmount])

  // Clean up on unmount (e.g. tab closed): let go of the ACP connection so it
  // doesn't leak, and remove lingering tasks. A release, not a disconnect:
  // nobody asked to stop the session, and the backend keeps one of the few
  // most recently viewed sessions warm so reopening it is instant (anything
  // else it disconnects, as before).
  // However, if the agent is actively prompting (generating a response),
  // keep it alive so it can finish in the background — the idle sweep
  // will clean it up once it transitions back to "connected".
  useEffect(() => {
    return () => {
      const transientUnmount = isTransientUnmountRef.current?.() === true
      // Owners keep a prompting agent alive in the background to finish the
      // turn (the idle sweep reclaims it once it returns to "connected"), and
      // likewise while background work is still live (async sub-agents /
      // background shells / monitors, Remote Control, delegated codeg
      // sub-agents) — disconnecting kills the agent CLI and that work with
      // it. Both sweeps already exempt such connections; once the work
      // settles (or the max-age valve expires it) the normal idle sweep
      // reclaims the connection.
      // Viewers are different: disconnect() only DETACHES them (it never
      // acpDisconnects — that belongs to the owner), so tearing a viewer down
      // mid-turn is safe and leaves the owner's agent untouched. And it's
      // necessary: the idle sweep skips viewers, so a viewer left attached
      // here would leak its WS subscription until the whole provider unmounts.
      if (
        shouldDisconnectOnUnmount({
          ...liveWorkRef.current,
          status: statusRef.current,
          isViewer: isViewerRef.current,
          transientUnmount,
        })
      ) {
<<<<<<< HEAD
        connReleaseRef.current().catch(() => {})
=======
        connDisconnectRef.current(true).catch(() => {})
>>>>>>> upstream/main
      }
      // The active key names the view on screen, and this one is gone. Left
      // claimed, it would hold the busy owner kept running above out of both
      // sweeps for good: the keepalive touches the active key and the idle
      // sweep skips it. Not on a transient unmount — the remounted view claims
      // the same key, and a release that landed after its claim would undo it.
      if (!transientUnmount) releaseActiveKeyRef.current(contextKeyRef.current)
      // Task cleanup stays unconditional even on transient unmounts — the
      // remounted instance mints fresh task ids, so stale ones would orphan.
      if (taskIdRef.current) {
        removeTask(taskIdRef.current)
      }
      clearSelectorTask()
    }
  }, [removeTask, clearSelectorTask])

  const handleFocus = useCallback(() => {
    // Respect the caller's readiness gate — e.g. historical conversations
    // set isActive=false until the session's external_id resolves, to
    // avoid connecting with sessionId=undefined and orphaning context.
    if (!isActive) return
    touchActivity(contextKey)
    if (!status || status === "disconnected" || status === "error") {
      setLastAutoConnectError(null)
      connConnect(agentType, workingDir, sessionId, conversationId).catch(
        (e: unknown) => {
          if (!isExpectedConnectError(e)) {
            console.error("[ConnLifecycle] connect:", e)
          }
        }
      )
    }
  }, [
    isActive,
    agentType,
    workingDir,
    sessionId,
    conversationId,
    status,
    connConnect,
    contextKey,
    touchActivity,
  ])

  // Why connecting failed, for the composer's inline banner. The auto-connect's
  // own rejection says it first; a request parked behind another in-flight
  // connect never rejects to it (its promise resolves at once, and the run
  // that fails comes later), so fall back to what the provider published for
  // this key — the record the toast and the status chip show — as long as it
  // names the agent this surface wants. `detail ?? title` is the text that
  // request would have rejected with.
  const publishedConnectError =
    conn.connectError?.agentType === agentType ? conn.connectError : null
  const autoConnectError =
    status === "connected" || status === "prompting"
      ? null
      : lastAutoConnectError?.contextKey === contextKey &&
          lastAutoConnectError.agentType === agentType
        ? lastAutoConnectError.message
        : publishedConnectError
          ? (publishedConnectError.detail ?? publishedConnectError.title)
          : null

  // sendPrompt, connCancel, connRespondPermission are stable (depend
  // only on actions + contextKey), so these callbacks are effectively stable.
  const handleSend = useCallback(
    (
      draft: PromptDraft,
      modeId?: string | null,
      opts?: {
        folderId?: number | null
        conversationId?: number | null
        clientMessageId?: string | null
<<<<<<< HEAD
        spoken?: boolean
=======
        rewind?: PromptRewindTarget | null
        onRewindRefused?: (reason: string) => void
        onNotSent?: () => void
>>>>>>> upstream/main
        onTurnInProgress?: () => void
        /** The account pool had no account that could take it: the backend
         *  held it back. The caller keeps it queued and waits for the pool;
         *  without this, it is re-queued like a busy bounce. */
        onPoolExhausted?: (hold: PoolHold) => void
        onSendFailed?: (error: unknown) => boolean | void
        onAccepted?: (accepted: PromptAccepted) => void
      }
    ) => {
      touchActivity(contextKey)
      const onTurnInProgress = opts?.onTurnInProgress
      const onPoolExhausted = opts?.onPoolExhausted
      const onSendFailed = opts?.onSendFailed
<<<<<<< HEAD
      const onAccepted = opts?.onAccepted
      void (async () => {
=======
      // Returned (handled: it never rejects) so a draft's first send can hold
      // its selector lock until the prompt was acknowledged or failed.
      return (async () => {
>>>>>>> upstream/main
        const currentModeId = modeIdRef.current
        if (modeId && modeId !== currentModeId) {
          await connSetMode(modeId)
          // Optimistically track selected mode to avoid duplicate set_mode
          // calls before CurrentModeUpdate arrives from the agent.
          modeIdRef.current = modeId
        }
<<<<<<< HEAD
        const accepted = await sendPrompt(draft.blocks, {
          folderId: opts?.folderId,
          conversationId: opts?.conversationId,
          clientMessageId: opts?.clientMessageId,
          ...(opts?.spoken ? { spoken: true } : {}),
        })
        onAccepted?.(accepted)
      })().catch((e: unknown) => {
        if (e instanceof PoolExhaustedError) {
          // Not an error either: the message waits in the queue, saying why,
          // and goes out once the pool has room again.
          if (onPoolExhausted) onPoolExhausted({ resumesAt: e.resumesAt })
          else onTurnInProgress?.()
=======
        if (!(await sendPrompt(draft.blocks, opts))) opts?.onNotSent?.()
      })().catch((e: unknown) => {
        if (e instanceof RewindRefusedError && opts?.onRewindRefused) {
          opts.onRewindRefused(e.reason)
>>>>>>> upstream/main
          return
        }
        if (e instanceof TurnBusyError) {
          // A turn was already in flight on the connection (another
          // co-controlling client, or a "prompting" status this client hadn't
          // observed yet). Not an error — the draft is re-queued by the caller
          // so it auto-sends when the current turn finishes.
          onTurnInProgress?.()
          return
        }
        if (e instanceof ConversationMovedError) {
          // The conversation was moved to another project and this connection
          // still runs in the folder it left. Say where it went and pull the
          // rows: the tab follows its row to the new folder, which reconnects
          // the agent there. The message is not resent on its own — the user
          // sends it again from the new folder.
          const folder =
            e.folderId != null
              ? useAppWorkspaceStore.getState().getFolder(e.folderId)
              : undefined
          notify({
            level: "warning",
            key: `conversation-moved:${contextKey}`,
            title: t("errors.conversationMoved", {
              folder: folder?.alias || folder?.name || "",
            }),
          })
          void useAppWorkspaceStore.getState().refreshConversations()
          onSendFailed?.(e)
          return
        }
        console.error("[ConnLifecycle] sendPrompt:", e)
        // Let the caller settle its optimistic state (roll back the phantom
        // user turn, drop out of awaiting_persist so the queue keeps
        // flushing) and keep the message.
        const shownByCaller = onSendFailed?.(e) === true
        if (shownByCaller) return
        // The composer already cleared itself (sends are fire-and-forget), so
        // without a toast a failed send — an oversized body 413'd by the
        // server, a hydration failure, a network drop — looks like the message
        // simply vanished. Surface the failure; prefer the structured backend
        // message over a bare stringification.
        const appError = extractAppCommandError(e)
        const message = appError?.message ?? describeError(e)
        notify({
          level: "error",
          key: `send-failed:${contextKey}`,
          title: t("errors.sendPromptFailed", { error: message }),
        })
      })
    },
    [connSetMode, sendPrompt, contextKey, touchActivity, t]
  )

  const handleCancel = useCallback(() => {
    connCancel().catch((e: unknown) =>
      console.error("[ConnLifecycle] cancel:", e)
    )
  }, [connCancel])

  const liveReadyRef = useRef(liveReady)
  useEffect(() => {
    liveReadyRef.current = liveReady
  }, [liveReady])
  const handleSetConfigOption = useCallback(
<<<<<<< HEAD
    (configId: string, valueId: string) => {
      if (newSession && !liveReadyRef.current) {
        // A new chat whose session is not ready for it — not started yet,
        // still opening, or still the agent the chat had before a switch.
        // Never to that connection: kept as this agent's saved pick, which
        // the connect applies, and owed to a session already on its way.
        touchActivity(contextKey)
        saveConfigPreference(agentType, configId, valueId)
        setPresetPicks((prev) => ({
          agentType,
          values: {
            ...(prev?.agentType === agentType ? prev.values : null),
            [configId]: valueId,
          },
        }))
        return
      }
      // The connection here still belongs to another agent (one whose new
      // pick could not connect), so the options on screen are the selected
      // agent's cached ones. Applying the edit would hand the other agent a
      // value from a list that isn't its own, and file it under that agent's
      // saved preferences. Dropped, as an edit is when there is no connection
      // here at all.
=======
    (configId: string, valueId: string, opts?: { saveAsDefault?: boolean }) => {
      // The connection here still belongs to another agent (a draft mid-switch,
      // or one whose new pick could not connect), so the options on screen are
      // the selected agent's cached ones. Applying the edit would hand the
      // other agent a value from a list that isn't its own, and file it under
      // that agent's saved preferences. Dropped, as an edit is when there is
      // no connection here at all.
>>>>>>> upstream/main
      if (connAgentType != null && connAgentType !== agentType) return
      touchActivity(contextKey)
      connSetConfigOption(configId, valueId, opts).catch((e: unknown) =>
        console.error("[ConnLifecycle] setConfigOption:", e)
      )
    },
    [
      agentType,
      connAgentType,
      connSetConfigOption,
      contextKey,
      newSession,
      touchActivity,
    ]
  )

  // Hand the picks made before the session was ready to it once it is. The
  // connect shipped the picks saved at THAT moment, so anything picked since
  // still has to go. Once settled they leave `pendingPicks` (and with them
  // `presetsPending`), whether the agent took them or not.
  const applyingPicksRef = useRef(false)
  useEffect(() => {
    if (!liveReady || !pendingPicks || applyingPicksRef.current) return
    const owed = selectorPicksOwed(configOptions, pendingPicks)
    applyingPicksRef.current = true
    void (async () => {
      for (const [configId, valueId] of owed) {
        await settleWithin(
          connSetConfigOption(configId, valueId),
          PRESET_PICK_APPLY_TIMEOUT_MS
        )
      }
    })().finally(() => {
      applyingPicksRef.current = false
      setPresetPicks((prev) => (prev?.values === pendingPicks ? null : prev))
    })
  }, [liveReady, pendingPicks, configOptions, connSetConfigOption])

  // A new chat's first session, once set up, shows what a new session of
  // this agent starts with for every option the user has not picked: kept for
  // the next new chat's selectors (see `lib/selector-options-cache`). Once
  // per connection.
  const recordedConnectionRef = useRef<string | null>(null)
  const connectionId = conn.connectionId
  useEffect(() => {
    if (!newSession || !liveReady || !connectionId) return
    if (recordedConnectionRef.current === connectionId) return
    recordedConnectionRef.current = connectionId
    // An option the user picked shows the pick, not a default — unless the
    // agent no longer offers what was picked, and started on its own value.
    const picked = getSavedPrefsForConnect(agentType)
    const configValues: Record<string, string> = {}
    for (const option of configOptions ?? []) {
      const pick = picked.configValues?.[option.id]
      if (option.kind.type === "select") {
        if (pick != null && offeredSelectValue(option, pick) != null) continue
        configValues[option.id] = option.kind.current_value
      } else if (option.kind.type === "boolean") {
        if (pick != null) continue
        configValues[option.id] = String(option.kind.current_value)
      }
    }
    const modePicked =
      picked.modeId != null &&
      (modes?.available_modes.some((m) => m.id === picked.modeId) ?? false)
    rememberNewSessionValues(agentType, {
      modeId: modePicked ? null : (modes?.current_mode_id ?? null),
      configValues: Object.keys(configValues).length > 0 ? configValues : null,
    })
  }, [newSession, liveReady, connectionId, agentType, configOptions, modes])

  const handleRespondPermission = useCallback(
    (requestId: string, optionId: string) => {
      touchActivity(contextKey)
      connRespondPermission(requestId, optionId).catch((e: unknown) =>
        console.error("[ConnLifecycle] respondPermission:", e)
      )
    },
    [connRespondPermission, contextKey, touchActivity]
  )

  return {
    conn,
    displayModes: displayed.modes,
    displayConfigOptions: displayed.configOptions,
    modeLoading,
    configOptionsLoading,
    selectorsLoading,
    autoConnectError,
    handleFocus,
    handleSend,
    handleSetConfigOption,
    handleCancel,
    handleRespondPermission,
    presetsPending: pendingPicks !== null,
    selectorsAwaitConnection,
  }
}
