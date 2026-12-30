"use client"

import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react"
import {
  isLiveTurnId,
  useConversationRuntimeActions,
} from "@/stores/conversation-runtime-store"
import { useOverlayHostHidden } from "@/components/ui/overlay-host-hidden"
import { useOptionalAuxPanelContext } from "@/contexts/aux-panel-context"
import { useOptionalWorkbenchRoute } from "@/contexts/workbench-route-context"
import { useVisibleRuntimeSession } from "@/hooks/use-visible-runtime-session"
import { useDocumentVisible } from "@/lib/document-visibility"
import { isWindowedDetail } from "@/lib/turn-window"
import { CompletedTurnContent } from "./completed-turn-content"
import { ContextCompactionCard } from "./context-compaction-card"
import { CollapsibleUserMessage } from "./collapsible-user-message"
import { CollapsibleSystemMessage } from "./collapsible-system-message"
import { AgentWakeDivider, agentWakeFromParts } from "./agent-wake-divider"
import { PeerMessageCard, peerMessageFromParts } from "./peer-message-card"
import { ContentPartsRenderer } from "./content-parts-renderer"
import {
  contextCompactionPayload,
  contextCompactionSummary,
  isContextCompactionMeta,
} from "@/lib/context-compaction"
import {
  createMessageTurnAdapter,
  mergeRunParts,
  type AdaptedContentPart,
  type AdaptedMessage,
  type AdaptedToolCallPart,
  type MergedRunParts,
  type MessageTurnAdapter,
  type ToolCallState,
  type UserImageDisplay,
  type UserResourceDisplay,
} from "@/lib/adapters/ai-elements-adapter"
import { TurnStats } from "./turn-stats"
import { LiveTurnStats } from "./live-turn-stats"
import { LiveRunsChip, type LiveRunsList } from "./live-runs-chip"
import { SlideSlot } from "./slide-slot"
import { ModelLabelProvider } from "./model-label-context"
import { TranscriptAgentTypeProvider } from "./transcript-agent-context"
import {
  TranscriptConversationProvider,
  useTranscriptConversationId,
} from "./transcript-conversation-context"
import {
  getToolCallJumpVersion,
  peekToolCallJump,
  subscribeToolCallJump,
  takeToolCallJump,
} from "@/lib/pending-tool-call-jump"
import {
  LiveToolCardsProvider,
  type LiveToolCards,
} from "./live-tool-cards-context"
import { KnownInvocationsProvider } from "./known-invocations-context"
import { RunningBackgroundAgentsProvider } from "./running-background-agents-context"
import { DelegationStatusIndexProvider } from "./delegation-status-index-context"
import { useTranscriptKnownInvocations } from "./use-transcript-known-invocations"
import { ReplyArtifacts } from "./reply-artifacts"
import { ReplyMedia } from "./reply-media"
import {
  ReplyMediaProvider,
  ReplyMediaThreadProvider,
} from "./reply-media-context"
import {
  CheckMarks,
  MessageChecksProvider,
  useMessageChecks,
  type CheckAsk,
} from "./message-checks"
import { UserResourceLinks } from "./user-resource-links"
import { SteerStateCaption } from "./steer-state-caption"
import { SpokenMarker } from "./spoken-marker"
import { UserImageAttachments } from "./user-image-attachments"
import {
  AgentPlanOverlay,
  getLatestPlanEntries,
} from "@/components/chat/agent-plan-overlay"
import {
  SubAgentOverlay,
  type RunningItemTarget,
  type RunningOutcome,
} from "@/components/chat/sub-agent-overlay"
import { useConversationBackground } from "@/stores/conversation-background-store"
import {
  findToolCall,
  findToolCallMentioning,
  partsContainToolCall,
  revealToolCallCard,
} from "@/lib/running-work"
import { SessionViewerHost } from "@/components/message/session-viewer-host"
import { normalizeToolName } from "@/lib/tool-call-normalization"
import { parseResumeTaskId } from "@/lib/codeg-mcp-tool"
import {
  isCodeModeDelegationCall,
  isDelegateToAgentToolName,
  isRefusedResume,
  parseDelegateTaskId,
} from "@/lib/delegation-card"
import type { DelegationCardSource } from "@/hooks/use-delegation-card-model"
import {
  collectDelegationStatusTasks,
  createDelegationStatusIndexer,
  type DelegationStatusTaskRef,
} from "@/lib/delegation-status-index"
import {
  MessageThread,
  MessageThreadScrollButton,
} from "@/components/ai-elements/message-thread"
import {
  Message,
  MessageContent,
  MessageAction,
} from "@/components/ai-elements/message"
import {
  AlertCircle,
  CheckIcon,
  CopyIcon,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  ListTodo,
} from "lucide-react"
import { useCreateTaskFromMessage } from "./use-create-task-from-message"
import {
  USER_EDIT_BLOCKED_LABEL,
  UserMessageEditor,
  type UserEditBlock,
} from "./user-message-editor"
import {
  editableUserMessageText,
  type UserMessageEditRequest,
  type UserMessageEditResult,
} from "@/lib/edit-message"
import { isRetryNudge } from "@/lib/retry-nudge"
import { editActionTarget, RETRY_ACTION_TARGET } from "@/lib/pending-actions"
import { usePendingActionsContext } from "@/components/message/pending-actions-context"
import { resumeAfterRestartItems } from "@/lib/auto-resume"
import { continuationVariant } from "@/lib/continue-turn"
import { Button } from "@/components/ui/button"
import { useTranslations } from "next-intl"
import {
  buildPlanKey,
  extractLatestPlanEntriesFromMessages,
} from "@/lib/agent-plan"
import type {
  AgentType,
  AsyncTaskRecord,
  AvailableCommandInfo,
  BackgroundOutstandingTask,
  BackgroundTaskBrief,
  ConnectionStatus,
  MessageTurn,
  PlanEntryInfo,
  RewindBlock,
} from "@/lib/types"
import {
  collectLiveRuns,
  runningSubAgentCalls,
  subAgentCallsById,
} from "@/lib/live-runs"
import {
  useOptionalDelegation,
  type DelegationBinding,
} from "@/contexts/delegation-context"
import { cn, copyTextToClipboard } from "@/lib/utils"
import {
  VirtualizedMessageThread,
  type ViewportTop,
} from "@/components/message/virtualized-message-thread"
import { SelectionActionBubble } from "@/components/message/selection-action-bubble"
import type { MessageNavEntry } from "@/components/message/conversation-message-nav"
import type { MessageScrollContextValue } from "@/components/message/message-scroll-context"
import {
  collectFindMatches,
  extractFindableText,
  FindInChatBar,
  NO_FIND_RESULTS,
  useFindHighlights,
  type FindRevealRequest,
  type FindScroll,
} from "@/components/message/find-in-chat"
import {
  getPendingFindVersion,
  subscribePendingFind,
  takePendingFind,
} from "@/lib/pending-find"
import { ScrollToLatestOnRequest } from "@/components/message/scroll-to-latest-on-request"
import {
  buildMessageNavEntries,
  type LoadedMessageSubAgents,
} from "@/components/message/message-nav-entries"
import { useMessageNavJump } from "@/components/message/use-message-nav-jump"
import { useConversationOutline } from "@/hooks/use-conversation-outline"
import {
  publishTranscriptInsights,
  retractTranscriptInsights,
  useTranscriptNavDemanded,
  type TranscriptInsights,
  type TranscriptInsightsActions,
  type TranscriptRunningRound,
} from "@/stores/transcript-insights-store"
import { useModelLabels } from "@/hooks/use-model-labels"
import { useChatAnimationsEnabled } from "@/hooks/use-appearance"
import { usePageHandoffName } from "@/lib/browser/use-page-handoff-name"
import { unescapeComposerText } from "@/lib/composer-copy-text"
import { readablePeerText } from "@/lib/peer-message"
import { useStickToBottomContext } from "use-stick-to-bottom"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useShortcutSettings } from "@/hooks/use-shortcut-settings"
import {
  isShortcutRecorderArmed,
  matchShortcutEvent,
} from "@/lib/keyboard-shortcuts"
import { useReadAloudPrefs } from "@/lib/read-aloud/prefs"
import {
  useReadAloudActions,
  useReadAloudSupported,
} from "@/lib/read-aloud/use-read-aloud"
import { isTalkVoiceActive } from "@/lib/talk-voice/active"
import { MarkdownImageProvider } from "@/components/ai-elements/markdown-local-image"
import { OutputLimitNotice } from "./output-limit-notice"

interface MessageListViewProps {
  conversationId: number
  /** This transcript's working directory, including new-chat drafts. */
  imageRoot?: string | null
  agentType: AgentType
  /**
   * The slash commands this transcript's agent advertises right now (the same
   * list behind the composer's `/` menu). A bare `/word` in a sent user message
   * is shown as a command badge only when it names one of these (or, for Codex,
   * one of its `$` skills).
   *
   * `null`/`undefined` while the agent has not advertised (no connection, or
   * one still coming up): the transcript then badges what this agent last
   * advertised in this folder, and no command if it never has. `[]` is an
   * answer, not that gap: the agent offers no commands, so only Codex's disk
   * skills can badge.
   *
   * Required, though it may be null: a surface that left it out would badge
   * from whatever this agent last advertised in the folder, on any
   * connection, instead of from its own connection's list, so every surface
   * mounting a transcript must decide.
   */
  availableCommands: readonly AvailableCommandInfo[] | null | undefined
  connStatus?: ConnectionStatus | null
  /** Background tasks holding the prompting turn open while the agent is
   *  idle (`0` = count unknown), or `null` when the turn is not held that
   *  way (see `lib/background-idle.ts`). The live stats row then says so. */
  heldBackgroundTasks?: number | null
  /** The adapter's background tasks (shells, monitors, workflows): the
   *  Running panel offers their output and stop. */
  asyncTasks?: AsyncTaskRecord[]
  onStopAsyncTask?: (taskId: string) => Promise<boolean>
  /** The live connection's newest card per Pi sub-agent run and background
   *  job (`tool_card`): the cards in the thread read theirs from here first,
   *  whichever turn they sit in. */
  toolCards?: LiveToolCards | null
  isActive?: boolean
  /** Whether the mounted transcript is shown, including unfocused tiles. */
  isVisible?: boolean
  sendSignal?: number
  detailLoading?: boolean
  detailError?: string | null
  /**
   * Set when the agent rejected `session/load` non-recoverably (e.g. the
   * historical session_id was deleted, or the conversation's folder is gone).
   * Replaces the message area only when nothing is renderable; when the local
   * DB has the message history, the transcript stays visible and the owning
   * panel surfaces this error as a banner in the composer area instead (with
   * Reload / New session actions), since the agent can't continue the thread.
   */
  acpLoadError?: string | null
  hideEmptyState?: boolean
  onReload?: () => void
  onNewSession?: () => void
  /** Ask the agent to answer a trailing user turn that got no response —
   *  without re-sending that message (see `lib/retry-nudge`). Omitted on
   *  read-only surfaces (sub-agent dialogs, task transcripts). */
  onRetryTurn?: () => void
  /** The session's last turn ended because the model hit its output limit
   *  (stop reason `max_tokens`, see `lib/output-limit`): the reply at the end
   *  of the thread says so, with a Continue that runs this (the host sends
   *  "continue"). Undefined when the turn ended any other way, and on
   *  read-only surfaces. */
  onContinueAfterOutputLimit?: () => void
  /**
   * Where this transcript's message navigator, plan and sub-agents show. The
   * conversation page sets it: they move to the Session Details side panel
   * (published to `transcript-insights-store` for the panel to read) and the
   * transcript draws none of them over its messages. Every other surface — a
   * canvas card, the read-only sub-agent and task drawers — leaves it unset and
   * keeps the plan and sub-agent chips in the transcript's top inline-start
   * corner, with no navigator.
   */
  insightsInSidebar?: boolean
  /**
   * Optional phase label for a user turn (work-task transcripts label each
   * engine-dispatched round: work / retry / return / merge). Called at render
   * time per user-role turn; MUST be pure — the thread is virtualized, so
   * items render in arbitrary order and multiplicity. `null` = no divider.
   */
  userTurnHeader?: ((group: ResolvedMessageGroup) => string | null) | null
  /**
   * Quote a text selection made in this transcript into the conversation
   * composer. Enables the "quote" entry on the selection bubble; omitted on
   * read-only surfaces (sub-agent dialog, task transcripts), which then offer
   * copy alone. MUST be referentially stable.
   */
  onQuoteSelection?: (text: string) => void
  /**
   * Ask a question about a text selection made in this transcript: the
   * selection bubble's "ask" entry opens what this returns — the host's ask
   * composer, holding the selection — in place of its buttons (see
   * `SelectionActionBubble.renderAskComposer`). Enables the entry on the same
   * terms as `onQuoteSelection`. MUST be referentially stable.
   */
  renderAskComposer?: (selection: string, close: () => void) => ReactNode
  /**
   * This surface sits beside the ask conversation drawer (the conversation
   * page mounts it): a check's "how it was checked" opens the check's
   * conversation there. Elsewhere it opens in a tab of its own.
   */
  checksOpenInDrawer?: boolean
  /**
   * Keep a text selection from this transcript as a note next to it. Only the
   * canvas has a board to put one on, so every other surface omits it and the
   * action isn't offered. MUST be referentially stable.
   */
  onSaveNoteSelection?: (text: string) => void
  /**
   * Fork the session at a rendered assistant turn ("fork from here"). Undefined
   * hides the affordance everywhere in this view — pass it only where a fork
   * can actually run (live connection, agent supports `session/fork`). Embeds
   * that are not the owning conversation surface leave it unset.
   *
   * "No turn in flight" is deliberately NOT part of this gate: that condition
   * is transient and comes back, so the view renders it as a disabled button
   * (see `forkLocked`) rather than making every reply's footer flicker.
   */
  onForkFromTurn?: (turnId: string) => void
  /**
   * The agent forks while a turn is running — into a new conversation (see
   * `lib/fork-from-turn`). Then a turn in flight greys out only the reply
   * still being written; every finished reply above it stays forkable.
   * Without it, every fork button greys out until the turn ends.
   */
  forkWhileRunning?: boolean
  /**
   * Edit a past user message and continue from there (see `lib/edit-message`).
   * The host rewinds the session in place (`rewindEdits`), forks at the reply
   * before the message, or — for the first message — opens a new
   * conversation, and sends the edited text. Resolves `true` once the edit
   * went out, which closes the editor, and otherwise leaves it open with the
   * text: `false` when the host has reported why, `"forkOffered"` when it
   * also offers the fork instead. Undefined hides the affordance everywhere —
   * pass it only where an edit can run (a live connection, an agent that
   * rewinds or whose fork lands exactly on the named reply). MUST be
   * referentially stable.
   *
   * Like forking, a turn in flight greys the buttons out rather than taking
   * them away.
   */
  onEditUserMessage?: (
    request: UserMessageEditRequest
  ) => Promise<UserMessageEditResult>
  /**
   * The agent rewrites a conversation in place (`_session/rewind`): a message
   * other than the first is edited in place, with "Save as a fork" as the
   * second choice where a fork can take it.
   */
  rewindEdits?: boolean
  /**
   * The agent's fork lands exactly on the reply before a message, so an edit
   * can fork there (`supportsMessageEdit`). On by default: the hosts that pass
   * `onEditUserMessage` for an agent that only rewinds say otherwise.
   */
  forkEdits?: boolean
  /**
   * An editor opened on a user message (`true`), or the last one closed
   * (`false`, also when the list unmounts with one open). What is typed there
   * lives only in this list, so the host can keep the view that holds it from
   * being swapped out (see `lib/open-message-edits`). MUST be referentially
   * stable.
   */
  onEditingChange?: (open: boolean) => void
  /**
   * Messages are waiting in the composer's queue. Editing greys out until they
   * have gone: they were written after the message being edited, and would
   * otherwise follow the edit into the new branch.
   */
  hasQueuedMessages?: boolean
  /**
   * The connection's work that can outlive a turn, for the "N running" chip
   * on the live activity row above the composer (see `LiveRunsChip`). Every
   * surface with a connection passes it — the conversation page, a canvas
   * card, the read-only sub-agent and task drawers (those without the stop).
   * Omitted, the row shows the running turn's figures only. MUST be
   * referentially stable while its contents are unchanged.
   */
  liveRuns?: LiveRunsSource | null
  /** Shown above the first message once the thread's start is loaded (the
   *  "Continued from …" banner). Must be referentially stable. */
  threadHeader?: ReactNode
  /** Shown below the last message (the "Continued in …" banner). Must be
   *  referentially stable. */
  threadFooter?: ReactNode
}

/** What `MessageListView` lists under its "N running" chip. */
export interface LiveRunsSource {
  /** The backend connection id: whose delegations these are. */
  connectionId: string | null
  asyncTasks: readonly AsyncTaskRecord[]
  backgroundTasks: readonly BackgroundOutstandingTask[]
  delegatedChildren: readonly string[]
  /** Stops one async task. Omitted on read-only surfaces — a viewer has no
   *  connection to send the stop on, so no row offers one. */
  onStopAsyncTask?: (taskId: string) => Promise<boolean>
  /** The agent's display name, for the row of a turn it started on its own. */
  agentName?: string
}

export interface ResolvedMessageGroup {
  id: string
  role: "user" | "assistant" | "system"
  parts: AdaptedContentPart[]
  resources: UserResourceDisplay[]
  images: UserImageDisplay[]
  usage?: import("@/lib/types").TurnUsage | null
  duration_ms?: number | null
  model?: string | null
  models?: string[]
  /**
   * Wall-clock completion time supplied by the Rust parser. For merged
   * sub-turns this is the latest non-null completion across the run — the
   * post-turn metadata patch may sit on any sub-turn, not just the last.
   */
  completed_at?: string | null
}

export type ThreadRenderItem =
  | {
      key: string
      kind: "turn"
      group: ResolvedMessageGroup
      phase: "persisted" | "optimistic" | "streaming"
      isResponseComplete: boolean
      showStats: boolean
      isRoleTransition: boolean
      previousUserIndex: number | null
      /** The owner's message this reply answers (the closest user turn
       *  before it): what a check of the reply is handed (10.3). */
      previousUserGroup: ResolvedMessageGroup | null
      /** The newest assistant reply in the thread. Together with the view's
       *  `armed` flag this is what makes a run "the current round" — see the
       *  fold state below. */
      isLastAssistantRun: boolean
      /** Nothing follows this item in the thread — not a user message, not a
       *  compaction divider. Distinct from `isLastAssistantRun`, which is still
       *  true for a reply the user interrupted at its very end (that promotes
       *  as assistant then user message, so the newest REPLY is not the tail).
       *  Read by the fork gate, where the two differ by a wrong fork point. */
      isThreadTail: boolean
      /** Raw assistant sub-turn(s) that compose this reply — fed to the
       *  per-reply artifacts card so it can list files changed this reply. */
      sourceTurns: MessageTurn[]
    }
  | {
      key: string
      kind: "typing"
    }
  | {
      // A context-compaction event hoisted OUT of an assistant turn into its own
      // standalone timeline element. In history the compaction lands as its own
      // (assistant-role) turn between the reply that preceded `/compact` and the
      // next message; rendering it as a "turn" would let
      // `mergeConsecutiveAssistantTurns` fold it into the preceding reply (so the
      // divider showed up wedged before that reply's file cards + footer). As a
      // dedicated kind it breaks the assistant-merge run and renders as a
      // chrome-less centered divider in the correct between-turns position.
      // Only one a reply does not go on after: a compaction the agent ran
      // mid-turn stays a turn and is merged into that reply as one of its steps
      // (`hoistedCompaction`), as it is drawn live.
      key: string
      kind: "compaction"
      meta: Record<string, unknown> | null
      /** The retained summary, when the backend claimed one for this call
       *  (see `contextCompactionSummary`). */
      summary?: string | null
      /** The call's lifecycle, so a `/compact` still running reads as
       *  compacting and its summary streams. */
      state?: ToolCallState
      /** The compaction call's id — the event's own name wherever the live
       *  and history channels agree on one (see `dedupeCompactionItems`). */
      callId?: string
    }

/**
 * Fold state for a thread's assistant replies, owned by the view rather than by
 * the turns themselves.
 *
 * - `armed` — the agent has started replying since the last send, so the newest
 *   assistant run is "the current round" and shows expanded. Within an epoch it
 *   only ever latches TRUE: a round must not fold itself up the moment it
 *   finishes.
 * - `roundOpen` — that round's toggle, so folding it by hand sticks through the
 *   re-adaptations a reply goes through on its way into history.
 * - `epoch` — bumped on every send. `CompletedTurnContent` stamps its manual
 *   fold overrides with it, so one bump folds every reply above the new message
 *   without having to walk the thread.
 *
 * Positional (the newest run) on purpose: a reply's identity changes twice on
 * the way into history — the stream settling into a promoted local turn, then
 * the authoritative detail refetch renaming it — so an id-keyed flag would drop
 * the expansion mid-read, which is the "it folds itself up as soon as it
 * finishes" behaviour this replaces.
 */
export interface ReplyFoldState {
  signal: number
  epoch: number
  armed: boolean
  /**
   * Last observed running flag. A new round has to be detected as an EDGE, not
   * a level: `armed` latches for the life of a round, so on its own it cannot
   * see round two begin.
   */
  running: boolean
  /**
   * Id of the reply this round was armed on, so a rising `running` edge can be
   * told apart from the SAME reply resuming. Only ever compared on that edge.
   */
  runId: string | null
  roundOpen: boolean
}

/** One render's observation of the thread, fed to `advanceReplyFold`. */
export interface ReplyFoldInput {
  sendSignal: number
  /** The newest assistant reply is still being written. */
  running: boolean
  /**
   * Identity of the reply being written: the live message's id, or null when
   * nothing is streaming locally (a passive viewer reading a round the backend
   * flags in-flight, where every rising edge really is a new round).
   *
   * Deliberately NOT the render item's id. A render item is a presentation
   * block: `mergeConsecutiveAssistantTurns` folds consecutive assistant runs
   * into one and pins its id to the FIRST member, so a settled reply and a
   * brand-new streaming one that merge behind it (background / loop turns,
   * which arrive with no user turn between) would share an id and the new one
   * would be mistaken for the old one resuming — arriving folded, with its live
   * content hidden. The live message is the logical run, one per reply.
   */
  runId: string | null
}

/**
 * Advance the fold state for one render, returning `prev` unchanged when
 * nothing moved so the caller can apply it as a render-phase update.
 *
 * Exported for tests.
 */
export function advanceReplyFold(
  prev: ReplyFoldState,
  next: ReplyFoldInput
): ReplyFoldState {
  const { sendSignal, running, runId } = next
  if (prev.signal !== sendSignal) {
    return {
      signal: sendSignal,
      epoch: prev.epoch + 1,
      // Normally false — the previous reply has settled, so the thread folds
      // shut behind the new message. True only for steering, where the send
      // lands mid-reply and the reply being written is at once the new round.
      armed: running,
      running,
      runId,
      roundOpen: true,
    }
  }
  if (running && !prev.running) {
    // Same reply resuming rather than a new one. The runtime completes a live
    // reply prematurely and then re-bridges the SAME `liveMessage` while it is
    // still streaming (see "drops the promoted snapshot when the same
    // liveMessage is still streaming" in `conversation-runtime-context.test`),
    // which reaches here as running true → false → true for ONE reply. Treating
    // that as a new round would fold history the reader had opened and re-open
    // a reply they had folded by hand. A genuinely new reply carries a
    // different live-message id — see `ReplyFoldInput.runId` for why this must
    // be the live message rather than the render item.
    if (runId !== null && runId === prev.runId) {
      return { ...prev, running: true }
    }
    // A reply just STARTED: it is the new round — armed, expanded, and folding
    // whatever sat open above it, exactly as a send does.
    //
    // Keyed off this edge rather than off `sendSignal` alone because not every
    // host has a send: `live-transcript-view` mounts this component for a
    // work-task transcript that the engine drives through many rounds
    // (work / retry / return / merge — that is what its `userTurnHeader`
    // labels) without a single local send. There, a `sendSignal` that never
    // moves would leave every finished round expanded, and a round the reader
    // folded by hand would hand its `roundOpen: false` straight to the next
    // one, so a live reply would arrive already collapsed.
    return {
      ...prev,
      epoch: prev.epoch + 1,
      armed: true,
      running: true,
      runId,
      roundOpen: true,
    }
  }
  if (running && prev.running && runId !== prev.runId) {
    // The identity moved while ONE reply kept running, so this is a
    // re-identification, never a new round — a new round dips `running` first,
    // because the previous reply has to settle before the next can start.
    // Two ways it happens, and both must leave the round alone:
    //   - it arrived late: a viewer attaching mid-turn sees the reply through
    //     the backend's in-flight marker first and bridges the live stream a
    //     beat later, so the round starts anonymous;
    //   - it was rebased: `STATUS_CHANGED(prompting)` mints a client-side
    //     `randomUUID` live message, and a reconnect that hydrates from a
    //     snapshot swaps it wholesale for the backend's (see the SNAPSHOT case
    //     in `acp-connections-context`), mid-reply.
    // Latching is not optional: without it a later re-bridge has nothing to
    // recognise the reply by and would read as new, folding history the reader
    // opened and re-opening a reply they folded by hand.
    //
    // Known gap, deliberately left: `(running, runId)` cannot see a round
    // boundary the client never observed. Fold a reply by hand, disconnect,
    // let it finish and a SECOND client start the next one, then reconnect
    // straight onto that snapshot, and the change reads as a rebase — so the
    // new reply inherits the fold and arrives collapsed under a "working"
    // header (one click away, and self-correcting at the next boundary).
    // Closing it needs an explicit turn-boundary signal plumbed out of the
    // connection layer; not worth that for a disclosure widget's default.
    return { ...prev, runId }
  }
  if (!running && prev.running) {
    // The round settled. Only `running` moves — `armed` and `roundOpen` must
    // survive, or the reply would fold itself up the moment it finishes.
    return { ...prev, running: false }
  }
  return prev
}

// Module-scope so the reference is stable across renders — lets the memoized
// VirtualizedMessageThread bail out when `items` is unchanged.
const getThreadItemKey = (item: ThreadRenderItem) => item.key

// Stable empty reference so the navigator memo / equality checks don't churn
// when a conversation has no user messages.
const EMPTY_NAV_ENTRIES: MessageNavEntry[] = []

// Stable empty reference for a reply (or round) with no delegations, so the
// memos and equality checks over the sources can bail out.
const EMPTY_DELEGATIONS: DelegationCardSource[] = []

// What a surface that can't edit messages looks up: nothing, without walking
// the thread on every streaming batch.
const EMPTY_EDIT_TARGETS: ReadonlyMap<string, UserEditTarget> = new Map()
// Stable empty reference for "the live reply has no plan".
const EMPTY_PLAN_ENTRIES: PlanEntryInfo[] = []

// Stable empty references for the running list's inputs.
const EMPTY_ASYNC_TASKS: readonly AsyncTaskRecord[] = []
const EMPTY_BACKGROUND_TASKS: readonly BackgroundOutstandingTask[] = []
const EMPTY_IDS: readonly string[] = []
const EMPTY_BINDINGS: readonly DelegationBinding[] = []
const EMPTY_AGENT_CALLS: readonly AdaptedToolCallPart[] = []

// A single turn's `sourceTurns` is just `[turn]`. Cache the wrapper per turn
// object so an unchanged historical turn keeps a stable `sourceTurns` reference
// across streaming-token re-renders — that's the last prop preventing
// `HistoricalMessageGroup`'s memo from bailing out (its `group` and the
// phase-derived flags are already reference-/value-stable). The streaming turn
// is rebuilt every token, so it gets a fresh wrapper and still re-renders.
const sourceTurnsSingletonCache = new WeakMap<MessageTurn, MessageTurn[]>()
export function singletonSourceTurns(turn: MessageTurn): MessageTurn[] {
  let cached = sourceTurnsSingletonCache.get(turn)
  if (!cached) {
    cached = [turn]
    sourceTurnsSingletonCache.set(turn, cached)
  }
  return cached
}

// Collect the sub-agent delegations within a turn's adapted parts, recursing
// into goal runs (a delegation made while a goal runs sits in the run's items).
//
// Two kinds qualify:
//   - `delegate_to_agent`, which STARTED a sub-agent, keyed by its own
//     tool_use_id;
//   - `resume_delegation`, which brought an interrupted one BACK. Its own
//     tool_call_id is not a binding key (the broker re-binds the child to the
//     original delegate call, usually in an earlier turn), so it is keyed by
//     the task id in its arguments — `taskIdHint`, exactly as the timeline's
//     `DelegationResumeRow` does. Without this arm a resumed sub-agent would
//     be missing from the overlay while it runs, because the reply that
//     resumed it contains no `delegate_to_agent` call at all.
//
// `seenTaskIds` de-dupes repeated resumes of one task inside a single reply
// (the second is refused, but the overlay renders a row per source regardless).
function collectDelegationSources(
  parts: AdaptedContentPart[],
  out: DelegationCardSource[],
  seenTaskIds: Set<string>
): void {
  for (const part of parts) {
    if (part.type === "tool-call") {
      if (!part.toolCallId) continue
      const name = normalizeToolName(part.toolName)
      // Code-mode payloads (opencode's `execute`, which normalizes to `bash`)
      // reach this arm by their INPUT — the delegation call lives inside the
      // `code` string, so the tool name alone can't classify them.
      if (
        isDelegateToAgentToolName(name) ||
        isCodeModeDelegationCall(name, part.input ?? null)
      ) {
        out.push({
          parentToolUseId: part.toolCallId,
          input: part.input ?? null,
          output: part.output ?? null,
          errorText: part.errorText ?? null,
          state: part.state,
          meta: part.meta ?? null,
        })
      } else if (name === "resume_delegation") {
        // A refusal names the task's agent and child but revived nothing —
        // listing it would put a sub-agent in the overlay that is not running
        // on this turn's behalf. Same judgement as `DelegationResumeRow`,
        // which falls back to the plain tool card here.
        if (isRefusedResume(part.output ?? null, part.errorText ?? null)) {
          continue
        }
        const taskId = parseResumeTaskId(part.input ?? null)
        // No task id ⇒ nothing to resolve the sub-agent by; a duplicate ⇒
        // already listed.
        if (!taskId || seenTaskIds.has(taskId)) continue
        seenTaskIds.add(taskId)
        out.push({
          parentToolUseId: part.toolCallId,
          taskIdHint: taskId,
          // Deliberately not the resume's `{task_id, reason}` arguments —
          // `parseInput` looks for `task`/`agent_type`/`working_dir` and would
          // only warn about an unrecognized shape. See `DelegationResumeRow`.
          input: null,
          output: part.output ?? null,
          errorText: part.errorText ?? null,
          state: part.state,
          meta: part.meta ?? null,
        })
      }
    } else if (part.type === "goal-run") {
      collectDelegationSources(part.items, out, seenTaskIds)
    }
  }
}

export function extractDelegationSources(
  parts: AdaptedContentPart[]
): DelegationCardSource[] {
  const out: DelegationCardSource[] = []
  collectDelegationSources(parts, out, new Set())
  return out
}

// Per-group memo for the two scans below. A historical group keeps its object
// identity across streaming batches (the adapter and merged-run caches see to
// that), so only the streaming reply is re-scanned per batch — and its sources
// keep the same objects whenever the group does.
const delegationSourcesByGroup = new WeakMap<
  ResolvedMessageGroup,
  DelegationCardSource[]
>()

// The broker task id a `delegate_to_agent` call reported, memoized per source:
// a finished call's output carries the sub-agent's whole result, and the
// conversation scan below would otherwise re-parse every one of them on every
// streaming batch.
const startedTaskIdBySource = new WeakMap<DelegationCardSource, string | null>()

function startedTaskIdOf(source: DelegationCardSource): string | null {
  let taskId = startedTaskIdBySource.get(source)
  if (taskId === undefined) {
    taskId = parseDelegateTaskId(source.output, source.errorText)
    startedTaskIdBySource.set(source, taskId)
  }
  return taskId
}

export function groupDelegationSources(
  group: ResolvedMessageGroup
): DelegationCardSource[] {
  let sources = delegationSourcesByGroup.get(group)
  if (!sources) {
    const extracted = extractDelegationSources(group.parts)
    sources = extracted.length > 0 ? extracted : EMPTY_DELEGATIONS
    delegationSourcesByGroup.set(group, sources)
  }
  return sources
}

// Per group as well, for the status index below: the rows a historical
// group's status cards draw are read once.
const delegationStatusTasksByGroup = new WeakMap<
  ResolvedMessageGroup,
  readonly DelegationStatusTaskRef[]
>()

/**
 * The `get_delegation_status` task rows the thread's turns draw, turn by turn
 * and in thread order — what the transcript's status index is folded from
 * (`@/lib/delegation-status-index`), so that only a task's newest row carries
 * the decision its sub-agent is parked on.
 */
export function threadDelegationStatusTasks(
  items: readonly ThreadRenderItem[]
): (readonly DelegationStatusTaskRef[])[] {
  const out: (readonly DelegationStatusTaskRef[])[] = []
  for (const item of items) {
    if (item.kind !== "turn") continue
    let tasks = delegationStatusTasksByGroup.get(item.group)
    if (!tasks) {
      tasks = collectDelegationStatusTasks(item.group.parts)
      delegationStatusTasksByGroup.set(item.group, tasks)
    }
    if (tasks.length > 0) out.push(tasks)
  }
  return out
}

/** The sub-agents one message's round lists, in order — see
 *  `extractMessageDelegationSources`. */
class MessageDelegationList {
  readonly sources: DelegationCardSource[] = []
  private readonly indexByCallId = new Map<string, number>()
  private readonly listedTaskIds = new Set<string>()

  add(source: DelegationCardSource): void {
    const resumedTaskId = source.taskIdHint ?? null
    if (resumedTaskId == null) {
      const startedTaskId = startedTaskIdOf(source)
      if (startedTaskId) this.listedTaskIds.add(startedTaskId)
    }
    // Another copy of a call already listed refreshes that row — before the
    // task check below, which would otherwise take a resume's second copy for
    // a second resume of its task and keep the stale first copy.
    const existing = this.indexByCallId.get(source.parentToolUseId)
    if (existing != null) {
      this.sources[existing] = source
      return
    }
    if (resumedTaskId != null) {
      if (this.listedTaskIds.has(resumedTaskId)) return
      this.listedTaskIds.add(resumedTaskId)
    }
    this.indexByCallId.set(source.parentToolUseId, this.sources.length)
    this.sources.push(source)
  }
}

/**
 * The sub-agents each loaded user message's round started or brought back, in
 * order, one source each — what the message navigator of the Session Details
 * panel lists under a message. The sources are the ones the round's delegation
 * cards draw (`groupDelegationSources`).
 *
 * Within a round, a `resume_delegation` is listed only for a task the round
 * didn't already list: the resume re-binds the child to its ORIGINAL
 * `delegate_to_agent` call, so the original's row already tracks the resumed
 * run. A resume of a task an earlier message started is listed under the
 * message that resumed it too — that round put the sub-agent back to work.
 * The same call seen twice (a reply rendered from two copies while it
 * settles) keeps its first position and its latest fields.
 *
 * Replies loaded ahead of the first loaded user message — a round whose prompt
 * sits above the loaded window — are `leading`.
 */
export function extractMessageDelegationSources(
  items: readonly ThreadRenderItem[]
): LoadedMessageSubAgents {
  // A list only for a round that has a sub-agent: this runs on every
  // streaming batch, over every loaded message.
  const lists = new Map<string, MessageDelegationList>()
  let leading: MessageDelegationList | null = null
  // The message whose round is being read; null ahead of the first.
  let currentTurnId: string | null = null
  let current: MessageDelegationList | null = null
  for (const item of items) {
    if (item.kind !== "turn") continue
    if (item.group.role === "user") {
      currentTurnId = item.group.id
      current = lists.get(currentTurnId) ?? null
      continue
    }
    if (item.group.role !== "assistant") continue
    const sources = groupDelegationSources(item.group)
    if (sources.length === 0) continue
    if (!current) {
      current = new MessageDelegationList()
      if (currentTurnId == null) leading = current
      else lists.set(currentTurnId, current)
    }
    for (const source of sources) current.add(source)
  }
  const byUserTurnId = new Map<string, readonly DelegationCardSource[]>()
  for (const [turnId, list] of lists) {
    if (list.sources.length > 0) byUserTurnId.set(turnId, list.sources)
  }
  return {
    byUserTurnId,
    leading:
      leading && leading.sources.length > 0
        ? leading.sources
        : EMPTY_DELEGATIONS,
  }
}

/**
 * The user message the transcript is showing, for the navigator's highlight:
 * the one whose prompt — or whose reply — is at the top of the viewport, or
 * the latest once the view rests at the end. Replies loaded ahead of the first
 * loaded message belong to `earlierRoundTurnId`, the message above the loaded
 * window whose round the window starts inside (null while that is unknown).
 */
export function currentNavTurnIdAt(
  items: readonly ThreadRenderItem[],
  top: ViewportTop,
  earlierRoundTurnId: string | null
): string | null {
  const from = top.atEnd
    ? items.length - 1
    : Math.min(top.index, items.length - 1)
  for (let i = from; i >= 0; i--) {
    const item = items[i]
    if (item.kind === "turn" && item.group.role === "user") {
      return item.group.id
    }
  }
  return earlierRoundTurnId
}

function extractTextFromParts(parts: AdaptedContentPart[]): string {
  return parts
    .flatMap((p): string[] => {
      if (p.type === "text") return [p.text]
      if (p.type === "goal-run") return [extractTextFromParts(p.items)]
      return []
    })
    .filter((text) => text.length > 0)
    .join("\n")
}

type AssistantTurnItem = Extract<ThreadRenderItem, { kind: "turn" }>

/** The read-aloud id of a reply: its conversation and its (first) turn id. */
function readAloudReplyId(scope: string, group: ResolvedMessageGroup): string {
  return `${scope}:${group.id}`
}

/**
 * The newest finished assistant reply with something to read, as "Read last
 * reply" and the auto-read after a turn see it. A reply still being written
 * is passed over for the one before it.
 */
export function lastFinishedReply(
  items: readonly ThreadRenderItem[],
  scope: string
): { id: string; text: string } | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.kind !== "turn" || item.group.role !== "assistant") continue
    if (!item.isResponseComplete) continue
    const text = extractTextFromParts(item.group.parts)
    if (!text.trim()) continue
    return { id: readAloudReplyId(scope, item.group), text }
  }
  return null
}

/**
 * Cache entry for one merged assistant run, keyed on the run's FIRST member
 * group. Valid only while every member's group reference and item key still
 * match: group identity flows through the per-turn adapter + group caches, so
 * member-group equality implies unchanged content AND sourceTurns — the merged
 * item FREEZES its members' `sourceTurns`, so any turn field the adapter's
 * cache ignores would be stale here forever (`source_turn_id`, which the fork
 * affordance reads, is in that tuple for exactly this reason). The keys embed
 * role/id so ordering drift invalidates too; a member settling into history
 * re-adapts (a new group) and completes, so phase drift does as well. A run
 * containing the streaming turn misses every batch by construction (the
 * streaming turn re-adapts per batch) — that residual rebuild is the point;
 * purely historical runs hit and keep their group/parts/sourceTurns
 * references stable so HistoricalMessageGroup's memo bails out.
 */
export interface MergedAssistantRunCacheEntry {
  memberGroups: ResolvedMessageGroup[]
  memberKeys: string[]
  memberCompletion: boolean[]
  item: AssistantTurnItem
  /** Its parts' merge, which the run's next merge starts from when only its
   *  last members changed — a reply streaming in (see `mergeRunParts`). */
  merge: MergedRunParts
}
export type MergedAssistantRunCache = WeakMap<
  ResolvedMessageGroup,
  MergedAssistantRunCacheEntry
>

function isEmptyTurnItem(item: ThreadRenderItem): boolean {
  if (item.kind !== "turn") return false
  const g = item.group
  if (g.parts.length > 0) return false
  if (g.resources.length > 0) return false
  if (g.images.length > 0) return false
  return true
}

/** A `system` group that is nothing but a failed turn's line
 *  (`TurnErrorPart`): the parsers write one per failed round, and so does the
 *  live stream. */
export function isTurnErrorGroup(group: ResolvedMessageGroup): boolean {
  return (
    group.parts.length > 0 &&
    group.parts.every((part) => part.type === "turn-error")
  )
}

type CompactionOnlyPart = {
  meta: Record<string, unknown> | null
  summary: string | null
  state: ToolCallState
  callId: string
} | null

const compactionOnlyByGroup = new WeakMap<
  ResolvedMessageGroup,
  CompactionOnlyPart
>()

/**
 * When a resolved group's ONLY meaningful content is a single context-compaction
 * tool-call part, return that part's `_meta`, retained summary and call id (so
 * the caller can hoist it to a standalone `"compaction"` divider item);
 * otherwise `null`. Empty text parts are ignored so a bare compaction turn
 * still qualifies. Scoped to assistant groups with no user resources/images. A
 * compaction part always carries a truthy `_meta` (`contextCompaction` as the
 * boolean marker or the 1.3.0+ versioned object), so a non-null return is
 * unambiguous.
 */
export function compactionOnlyPart(
  group: ResolvedMessageGroup
): CompactionOnlyPart {
  // Asked of every group on every batch, and a group keeps its object for as
  // long as it reads the same.
  let found = compactionOnlyByGroup.get(group)
  if (found === undefined) {
    found = findCompactionOnlyPart(group)
    compactionOnlyByGroup.set(group, found)
  }
  return found
}

function findCompactionOnlyPart(
  group: ResolvedMessageGroup
): CompactionOnlyPart {
  if (group.role !== "assistant") return null
  if (group.resources.length > 0 || group.images.length > 0) return null
  let only: AdaptedContentPart | null = null
  for (const part of group.parts) {
    if (part.type === "text" && part.text.trim().length === 0) continue
    if (only) return null
    only = part
  }
  if (
    !only ||
    only.type !== "tool-call" ||
    !isContextCompactionMeta(only.meta)
  ) {
    return null
  }
  return {
    meta: only.meta ?? null,
    summary: contextCompactionSummary(only.meta, only.output),
    state: only.state,
    callId: only.toolCallId,
  }
}

/**
 * The compaction the group at `index` is to be hoisted out as — a standalone
 * divider between turns — or `null` to keep it a turn: not a compaction-only
 * group, or one that falls inside a reply. That is when the next group with
 * anything in it — past the empty placeholders the parsers leave between
 * turns, which `mergeConsecutiveAssistantTurns` sees through too, and past
 * other compactions — is the agent's, not a message.
 *
 * An agent that compacts its context by itself mid-turn (codex, claude) goes
 * on with the same reply afterwards, and live the compaction is one of that
 * reply's steps, inside its timeline. Its history copy is a turn of its own
 * between the reply's two halves; hoisted out as a divider it cut the reply in
 * two, each half with its own header and footer. Kept a turn, it is merged
 * into the reply as live. A compaction the reply does not go on after — a
 * `/compact` between replies, or one at the very end — stays the divider
 * between them. Exported for tests.
 */
export function hoistedCompaction(
  groups: readonly ResolvedMessageGroup[],
  index: number
): ReturnType<typeof compactionOnlyPart> {
  const compaction = compactionOnlyPart(groups[index]!)
  if (compaction === null) return null
  for (let i = index + 1; i < groups.length; i++) {
    const group = groups[i]!
    const empty =
      group.parts.length === 0 &&
      group.resources.length === 0 &&
      group.images.length === 0
    if (empty) continue
    if (group.role !== "assistant") break
    if (compactionOnlyPart(group) === null) return null
  }
  return compaction
}

/**
 * Identity of a compaction EVENT, or `null` when the payload cannot name one.
 *
 * All three counters are required, and that is the point rather than
 * strictness for its own sake: codex-acp sends a bare `{version: 1}` for every
 * compaction it performs, so a looser key would fold a session's separate
 * compactions into one. Together, the token counts either side of the boundary
 * plus a duration measured in milliseconds identify a single event — two real
 * compactions agreeing on all three does not happen.
 */
function compactionEventKey(
  meta: Record<string, unknown> | null
): string | null {
  const payload = contextCompactionPayload(meta)
  if (!payload) return null
  const nums = ["preTokens", "postTokens", "durationMs"].map((k) => {
    const v = payload[k]
    return typeof v === "number" && Number.isFinite(v) ? v : null
  })
  return nums.some((n) => n === null) ? null : `compaction:${nums.join(":")}`
}

/**
 * Drop repeat renderings of one compaction, keeping the first.
 *
 * A compaction reaches the timeline through two independent channels: the live
 * ACP `tool_call` (a `live-…` turn) and the agent's own transcript, which the
 * history parsers turn into a divider under a parser turn id. Mid-turn both can
 * be in hand at once — and unlike an ordinary partial reply, the usual
 * suppressor cannot help here, because the `/compact` prompt is not persisted
 * until AFTER the boundary (claude), or ever (codex), so the backend has no
 * in-flight user turn to anchor on (`apply_in_flight_message_id`).
 *
 * Two identities, either one enough:
 * - the call id, where both channels name the event alike — codex-acp's live
 *   `compactionId` is the app-server item id `parsers::codex` names its divider
 *   by, and codex sends no counters for the content key to use;
 * - the content, where they do not — claude's live id is its `compacting`
 *   status message and its transcript's is the boundary record; see
 *   [`compactionEventKey`] for why the content key is safe.
 *
 * Returns the input array when nothing is dropped, so the common path
 * allocates nothing.
 */
export function dedupeCompactionItems(
  items: ThreadRenderItem[]
): ThreadRenderItem[] {
  const seen = new Set<string>()
  let dropped = false
  const kept = items.filter((item) => {
    if (item.kind !== "compaction") return true
    const keys = [
      compactionEventKey(item.meta),
      item.callId ? `call:${item.callId}` : null,
    ].filter((key): key is string => key !== null)
    const repeat = keys.some((key) => seen.has(key))
    // A repeat's other identity names the same event too, so it is recorded
    // even though the item itself goes.
    for (const key of keys) seen.add(key)
    if (repeat) dropped = true
    return !repeat
  })
  return dropped ? kept : items
}

/**
 * Collapse runs of consecutive assistant turn render items into a single
 * synthetic turn, so a reply the agent split across turns (one per tool round
 * trip) draws as one timeline. Empty (no-content) turn items are treated as
 * transparent and do not break the run — that handles cases where parsers
 * leave empty placeholder turns between tool exchanges.
 *
 * Exported for tests.
 */
export function mergeConsecutiveAssistantTurns(
  items: ThreadRenderItem[],
  mergeCache?: MergedAssistantRunCache
): ThreadRenderItem[] {
  const result: ThreadRenderItem[] = []
  const skipped: ThreadRenderItem[] = []
  let buffer: AssistantTurnItem[] = []

  // Push the cached merged item instead of rebuilding when the run's
  // membership (group references + item keys) is unchanged since last render.
  const reuseCachedMergedRun = (): boolean => {
    if (!mergeCache) return false
    const cached = mergeCache.get(buffer[0].group)
    if (!cached || cached.memberGroups.length !== buffer.length) return false
    for (let i = 0; i < buffer.length; i++) {
      if (
        buffer[i].group !== cached.memberGroups[i] ||
        buffer[i].key !== cached.memberKeys[i] ||
        buffer[i].isResponseComplete !== cached.memberCompletion[i]
      ) {
        return false
      }
    }
    result.push(cached.item)
    return true
  }

  const flush = () => {
    if (buffer.length === 0) {
      // Drain any skipped (empty) items collected since last flush
      for (const s of skipped) result.push(s)
      skipped.length = 0
      return
    }

    if (buffer.length === 1) {
      result.push(buffer[0])
    } else if (reuseCachedMergedRun()) {
      // Reused — nothing to rebuild.
    } else {
      // A goal run straddling these merged sub-turns is still live only if the
      // final sub-turn is streaming; once it settles (stop / turn end / reload)
      // the unfinished-run shimmer must stop. Mirror groupGoalRuns' per-turn
      // isStreaming gate at the merge layer.
      const mergedStreaming = buffer.some((it) => it.phase === "streaming")
      // Collapse runs of single-poll delegation-status and background-task
      // groups (each polling round is its own turn) into one, and a goal's
      // lifecycle into its run — starting from the run's last merge where
      // only its last members changed, as they do while it streams.
      const merge = mergeRunParts(
        buffer.map((it) => it.group.parts),
        mergedStreaming,
        mergeCache?.get(buffer[0].group)?.merge ?? null
      )
      const mergedParts = merge.parts
      const last = buffer[buffer.length - 1]
      const first = buffer[0]

      // Aggregate stats across the merged sub-turns so the post-stream
      // stats row reflects the whole assistant response, not just the
      // last sub-turn. Without this, multi-turn agents (Task tool, codex
      // agent loops, etc.) would visibly under-report tokens.
      let mergedUsage: import("@/lib/types").TurnUsage | null = null
      let mergedDuration: number | null = null
      // Post-turn metadata may land on ANY sub-turn (Cursor's reparse patches
      // the FIRST local sub-turn when the parser emits fewer turns than the
      // live stream split into), so the merged completion time is the latest
      // non-null across the run — not whatever the last sub-turn happens to
      // carry.
      let mergedCompletedAt: string | null = null
      const seenModels = new Set<string>()
      const mergedModels: string[] = []
      for (const it of buffer) {
        if (it.group.completed_at) {
          mergedCompletedAt = it.group.completed_at
        }
        const u = it.group.usage
        if (u) {
          if (!mergedUsage) {
            mergedUsage = {
              input_tokens: u.input_tokens,
              output_tokens: u.output_tokens,
              cache_creation_input_tokens: u.cache_creation_input_tokens,
              cache_read_input_tokens: u.cache_read_input_tokens,
            }
          } else {
            mergedUsage.input_tokens += u.input_tokens
            mergedUsage.output_tokens += u.output_tokens
            mergedUsage.cache_creation_input_tokens +=
              u.cache_creation_input_tokens
            mergedUsage.cache_read_input_tokens += u.cache_read_input_tokens
          }
        }
        if (typeof it.group.duration_ms === "number") {
          mergedDuration = (mergedDuration ?? 0) + it.group.duration_ms
        }
        if (it.group.model && !seenModels.has(it.group.model)) {
          seenModels.add(it.group.model)
          mergedModels.push(it.group.model)
        }
      }

      const merged: AssistantTurnItem = {
        ...last,
        // The run is drawn where its first turn was, and it stays that row: a
        // reply goes from one turn to two the moment the agent answers its
        // first tool, mid-stream, and a key of its own for the merged run
        // re-mounted the whole reply right then.
        key: first.key,
        isResponseComplete: buffer.every((it) => it.isResponseComplete),
        // Concatenate every sub-turn's raw turns so the artifacts card sees all
        // file edits across the merged reply, not just the last sub-turn.
        sourceTurns: buffer.flatMap((b) => b.sourceTurns),
        group: {
          ...last.group,
          id: first.group.id,
          parts: mergedParts,
          usage: mergedUsage,
          duration_ms: mergedDuration,
          model: mergedModels[0] ?? last.group.model,
          models: mergedModels.length > 1 ? mergedModels : undefined,
          completed_at: mergedCompletedAt,
        },
      }
      result.push(merged)
      mergeCache?.set(first.group, {
        memberGroups: buffer.map((it) => it.group),
        memberKeys: buffer.map((it) => it.key),
        memberCompletion: buffer.map((it) => it.isResponseComplete),
        item: merged,
        merge,
      })
    }

    // Drop any empty items that were collapsed inside the run
    skipped.length = 0
    buffer = []
  }

  for (const item of items) {
    if (item.kind === "turn" && item.group.role === "assistant") {
      // Flush any leading skipped (empty non-assistant) items before starting
      // a fresh assistant run. This keeps non-assistant placeholders in their
      // original relative order when no merging happens.
      if (buffer.length === 0) {
        for (const s of skipped) result.push(s)
        skipped.length = 0
      }
      buffer.push(item)
      continue
    }

    if (buffer.length > 0 && isEmptyTurnItem(item)) {
      // Transparent: don't break the run, but track in case we end up not
      // merging (single-buffer case still drops them as they're invisible).
      skipped.push(item)
      continue
    }

    flush()
    result.push(item)
  }
  flush()

  return result
}

const UserMessageCopyButton = memo(function UserMessageCopyButton({
  parts,
}: {
  parts: AdaptedContentPart[]
}) {
  const t = useTranslations("Folder.chat.messageList")
  const [isCopied, setIsCopied] = useState(false)
  const timeoutRef = useRef<number>(0)

  const handleCopy = useCallback(async () => {
    if (isCopied) return
    // User text was Markdown-escaped by the composer on send (e.g. a Windows
    // path `C:\…` became `C:\\…`); the transcript renders it back through a
    // Markdown renderer, so the copy must reverse that escaping to match what
    // the user sees. Assistant copies (TurnStats below) keep the raw Markdown.
    const text = readablePeerText(
      unescapeComposerText(extractTextFromParts(parts))
    )
    if (!text) return
    const ok = await copyTextToClipboard(text)
    if (!ok) return
    setIsCopied(true)
    timeoutRef.current = window.setTimeout(() => setIsCopied(false), 2000)
  }, [parts, isCopied])

  useEffect(
    () => () => {
      window.clearTimeout(timeoutRef.current)
    },
    []
  )

  return (
    <MessageAction
      tooltip={isCopied ? t("copied") : t("copyMessage")}
      className="opacity-0 group-hover/user-msg:opacity-100 transition-opacity self-end"
      onClick={handleCopy}
      size="icon-xs"
    >
      {isCopied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
    </MessageAction>
  )
})

const UserMessageTaskButton = memo(function UserMessageTaskButton({
  parts,
}: {
  parts: AdaptedContentPart[]
}) {
  const t = useTranslations("Tasks")
  const getText = useCallback(
    () => readablePeerText(unescapeComposerText(extractTextFromParts(parts))),
    [parts]
  )
  const createTask = useCreateTaskFromMessage(getText)
  return (
    <MessageAction
      tooltip={t("createFromMessage")}
      className="opacity-0 group-hover/user-msg:opacity-100 transition-opacity self-end"
      onClick={createTask}
      size="icon-xs"
    >
      <ListTodo size={12} />
    </MessageAction>
  )
})

/**
 * Opens the message's in-place editor. Greyed out rather than removed while an
 * edit can't run (`blocked`), with the reason as its tooltip — the fork
 * button's `aria-disabled` pattern (`TurnStats`), for the same reason: a
 * native `disabled` button gets no hover, so the tooltip would never say why.
 */
const UserMessageEditButton = memo(function UserMessageEditButton({
  itemKey,
  blocked,
  onStart,
}: {
  itemKey: string
  blocked: UserEditBlock | null
  onStart: (itemKey: string) => void
}) {
  const t = useTranslations("Folder.chat.messageList")
  return (
    <MessageAction
      tooltip={blocked ? t(USER_EDIT_BLOCKED_LABEL[blocked]) : t("editMessage")}
      label={t("editMessage")}
      aria-disabled={blocked ? true : undefined}
      className={cn(
        "self-end opacity-0 transition-opacity focus-visible:opacity-100",
        blocked
          ? "cursor-not-allowed hover:bg-transparent group-hover/user-msg:opacity-50"
          : "group-hover/user-msg:opacity-100"
      )}
      onClick={blocked ? undefined : () => onStart(itemKey)}
      size="icon-xs"
    >
      <Pencil size={12} />
    </MessageAction>
  )
})

/**
 * Flag the thread's last rendered element, which is where the backend's tail
 * fork would land — a user message or a compaction divider after the newest
 * reply means that reply is NOT it. Blocks that render nothing are stepped
 * over: they occupy an index without occupying the thread.
 *
 * Mutates in place, like the loop that resets these flags just before it (a
 * cached merged item is reset there every render, so a stale `true` cannot
 * survive). Exported for tests.
 */
export function markThreadTail(items: ThreadRenderItem[]): void {
  for (let idx = items.length - 1; idx >= 0; idx--) {
    const item = items[idx]
    if (item.kind === "turn" && isEmptyTurnItem(item)) continue
    // Nor is a failed round's closing line where a fork lands: a tail fork
    // keeps everything up to the reply before it — the failure is nothing the
    // agent carries on from — so that reply is still the thread's tail.
    if (item.kind === "turn" && isTurnErrorGroup(item.group)) continue
    if (item.kind === "turn") item.isThreadTail = true
    break
  }
}

/**
 * Whether a user message can be edited and resent in place. The agent names a
 * rewind point by the message's own record, which the parser puts on the turn
 * as `agent_message_id`; a message this session sent gets it from the
 * post-turn reparse (`computeTurnMetadataPatches`), so its edit appears once
 * the transcript has caught up with it. The first message has nothing before
 * it to rewind to — both adapters refuse it. Exported for tests.
 */
export function isEditableUserTurn(
  turn: MessageTurn | null | undefined,
  firstUserTurnId: string | null
): boolean {
  if (!turn || turn.role !== "user") return false
  if (turn.id === firstUserTurnId) return false
  return !!turn.agent_message_id
}

/**
 * Whether forking at this reply would land somewhere other than where the user
 * pointed — so the affordance greys out until it wouldn't.
 *
 * A turn this session streamed carries a `live-…` id until the post-turn
 * reparse backfills the parser's name (`source_turn_id`). The backend cannot
 * resolve such an id and deliberately degrades to a TAIL fork rather than
 * refusing the click. That is exactly right at the END of the thread — the tail
 * IS the fork point — and a silent lie anywhere before it.
 *
 * Anywhere before it is reachable: a reply the user steered mid-turn promotes
 * as assistant / user message / assistant, so its first half is a settled
 * group carrying a fork button while the backfill is a second and a half away.
 * The exception is therefore the thread TAIL, not the newest assistant reply:
 * steer at the very end of a turn and the promotion is assistant + user message
 * with nothing after it, which leaves the newest reply one message short of the
 * tail — and the parse ending on a user turn means `source_turn_id` never
 * arrives to correct it (see `computeTurnMetadataPatches`). Exported for tests.
 */
export function isForkPointUnnamed(
  forkPoint: MessageTurn | null,
  isThreadTail: boolean
): boolean {
  if (forkPoint === null || isThreadTail) return false
  return forkPoint.source_turn_id == null && isLiveTurnId(forkPoint.id)
}

/** An edit that forks at the reply right before the message. */
export interface UserEditForkPoint {
  forkPoint: MessageTurn
  ready: boolean
}

/** A fork an agent that rewinds takes instead of an in-place edit, because
 *  the transcript says it keeps this conversation's history in a form it
 *  can't rewind (`rewind_block: "history_format"`): the editor says why. */
export interface UserEditForkOnly {
  notRewindable?: boolean
}

/**
 * Where editing a user message takes the conversation (see `lib/edit-message`).
 *
 * - `fork` — fork at the reply right before the message, up to and including
 *   it, so the forked session ends exactly where the message was. `ready` is
 *   false only while that reply is still being written. A reply the post-turn
 *   reparse never named is ready all the same — unlike "fork from here" (see
 *   `isForkPointUnnamed`) — because the host names it on save, from a fresh
 *   read of the transcript (`resolveEditForkTurnId`).
 * - `first` — nothing precedes the message, so the edit opens a new
 *   conversation instead.
 * - `rewind` — the agent cuts its session back to just before the message
 *   and the edit goes on in place. `agentMessageId` is the agent's id for the
 *   message, `null` until a parse named it (the host then finds it on save,
 *   `resolveRewindMessageId`); `fork` is where "Save as a fork" forks
 *   instead, `null` when no fork can.
 * - `unavailable` — the transcript says neither edit can run here
 *   (`rewind_block`, see {@link UnreachableMessageBlock}): the Edit button
 *   greys out and says why.
 *
 * A `fork` on an agent that rewinds carries `notRewindable` where the
 * transcript says the agent can't rewind this conversation at all: the editor
 * opens on the fork and says why, with no in-place attempt first.
 */
export type UserEditTarget =
  | ({ kind: "fork" } & UserEditForkPoint & UserEditForkOnly)
  | { kind: "first" }
  | { kind: "unavailable"; reason: UnreachableMessageBlock }
  | {
      kind: "rewind"
      agentMessageId: string | null
      fork: UserEditForkPoint | null
    }

/** Which edits the agent can run (see `MessageListViewProps.rewindEdits`). */
export interface UserEditModes {
  fork: boolean
  rewind: boolean
}

const FORK_EDITS_ONLY: UserEditModes = { fork: true, rewind: false }

/** The greyed-out Edit button's reason for each {@link UnreachableMessageBlock}. */
const UNREACHABLE_EDIT_BLOCK = {
  inherited: "forkedHistory",
  first_own_turn: "firstAfterFork",
} as const satisfies Record<UnreachableMessageBlock, UserEditBlock>

/**
 * The edit target of each user message in the thread, keyed by item key.
 *
 * A message with no entry can't be edited here. For a fork, that is the case
 * whenever what precedes it is not a reply — another message (the one before
 * got no answer, or this one was sent mid-turn), a compaction, a system note:
 * forking at the reply further up would silently drop those from the history
 * the edit continues from. So is the first LOADED message while older history
 * sits unloaded above it: the reply before it is not in hand.
 *
 * Never the message's own id, whatever precedes it: a fork keeps its point, so
 * forking AT the message would keep the very text the edit replaces.
 *
 * An agent that rewinds (`modes.rewind`) is pointed at the message itself, so
 * it takes any message the agent has named (`agent_message_id`) or that has a
 * reply before it to find it by — except the conversation's first, which no
 * rewind can reach (both adapters refuse it): that one still opens a new
 * conversation. Nor can one the transcript marks as out of the agent's reach
 * (`rewind_block`): one in a history the agent can't rewind forks, and one a
 * forked Codex conversation inherited, or its first after the fork point,
 * can't be edited here at all (`unavailable`). Exported for tests.
 */
export function computeUserEditTargets(
  items: ThreadRenderItem[],
  hasOlderTurns: boolean,
  modes: UserEditModes = FORK_EDITS_ONLY
): Map<string, UserEditTarget> {
  const targets = new Map<string, UserEditTarget>()
  let previous: ThreadRenderItem | null = null
  let seenUser = false
  for (const item of items) {
    // Neither takes a place in the thread: the typing dots only ever trail it,
    // and an empty turn renders nothing.
    if (item.kind === "typing") continue
    if (item.kind === "turn" && isEmptyTurnItem(item)) continue
    if (item.kind === "turn" && item.group.role === "user") {
      const target = userEditTargetFor(
        item.sourceTurns[0],
        userEditTargetAfter(previous, hasOlderTurns),
        // The conversation's first message: the first one here, with nothing
        // older left to load above it.
        !seenUser && !hasOlderTurns,
        modes
      )
      if (target) targets.set(item.key, target)
      seenUser = true
    }
    previous = item
  }
  return targets
}

function userEditTargetFor(
  message: MessageTurn | undefined,
  after: UserEditTarget | null,
  conversationStart: boolean,
  modes: UserEditModes
): UserEditTarget | null {
  if (after?.kind === "first") return after
  const fork =
    modes.fork && after?.kind === "fork"
      ? { forkPoint: after.forkPoint, ready: after.ready }
      : null
  if (!modes.rewind || conversationStart) {
    return fork ? { kind: "fork", ...fork } : null
  }
  // The transcript says the agent can't cut its session back there.
  const rewindBlocked = message?.rewind_block ?? null
  if (rewindBlocked === "history_format") {
    // Nowhere in this conversation: only the fork can take the edit, and the
    // editor says why.
    return fork ? { kind: "fork", ...fork, notRewindable: true } : null
  }
  if (rewindBlocked !== null) {
    return { kind: "unavailable", reason: rewindBlocked }
  }
  const agentMessageId = message?.agent_message_id?.trim() || null
  // Neither named by a parse nor after a reply to find it by: nothing the
  // agent could be pointed at.
  if (agentMessageId === null && after?.kind !== "fork") return null
  return { kind: "rewind", agentMessageId, fork }
}

/** The fork point a request names: the parser's id for the reply where it has
 *  one, as "fork from here" sends it. A reply still named only `live-…` goes
 *  as is: the host looks its parser name up in a fresh read before forking. */
function forkPointRequestId({ forkPoint }: UserEditForkPoint): string {
  return forkPoint.source_turn_id ?? forkPoint.id
}

/**
 * Why a message the transcript marks (`rewind_block`) can't be edited at all,
 * here: it belongs to the history a forked Codex conversation inherited, or it
 * is the first message after the fork point. codex-acp (2.13.0) holds only the
 * thread's own turns, so it can neither cut the session back before such a
 * message ("not in session", "lies before the first turn") nor fork at the
 * reply before it, which is inherited too ("not found in session").
 */
export type UnreachableMessageBlock = Exclude<RewindBlock, "history_format">

/** What saving `text` in the editor of a message with `target` asks for. */
function userEditRequest(
  target: Exclude<UserEditTarget, { kind: "unavailable" }>,
  text: string,
  sourceTurn: MessageTurn
): UserMessageEditRequest {
  switch (target.kind) {
    case "first":
      return { forkFromTurnId: null, text, sourceTurn }
    case "fork":
      return { forkFromTurnId: forkPointRequestId(target), text, sourceTurn }
    case "rewind":
      return {
        forkFromTurnId: target.fork ? forkPointRequestId(target.fork) : null,
        text,
        sourceTurn,
        rewind: { agentMessageId: target.agentMessageId },
      }
  }
}

function userEditTargetAfter(
  previous: ThreadRenderItem | null,
  hasOlderTurns: boolean
): UserEditTarget | null {
  if (previous === null) return hasOlderTurns ? null : { kind: "first" }
  if (previous.kind !== "turn" || previous.group.role !== "assistant") {
    return null
  }
  // The reply's LAST turn, as for "fork from here": a merged reply ends where
  // its last sub-turn does.
  const forkPoint = previous.sourceTurns[previous.sourceTurns.length - 1]
  if (!forkPoint) return null
  return { kind: "fork", forkPoint, ready: previous.isResponseComplete }
}

const HistoricalMessageGroup = memo(function HistoricalMessageGroup({
  group,
  dimmed = false,
  showStats = true,
  previousUserIndex = null,
  isResponseComplete = true,
  sourceTurns,
  currentRound = false,
  roundOpen = true,
  onRoundOpenChange,
  foldEpoch = 0,
  onForkFromTurn,
  forkDisabled = false,
  forkNamesLiveReplies = false,
  isThreadTail = false,
  editKey,
  editBlocked = null,
  onStartEdit,
  readAloudScope,
  previousUserGroup = null,
  checkKey,
  findReveal = null,
}: {
  group: ResolvedMessageGroup
  dimmed?: boolean
  showStats?: boolean
  previousUserIndex?: number | null
  isResponseComplete?: boolean
  sourceTurns?: MessageTurn[]
  currentRound?: boolean
  roundOpen?: boolean
  onRoundOpenChange?: (open: boolean) => void
  foldEpoch?: number
  onForkFromTurn?: (turnId: string) => void
  forkDisabled?: boolean
  /** The host names a `live-…` reply itself before forking (a mid-turn fork,
   *  see `resolveForkFromHereTurnId`), so such a reply is not "not ready". */
  forkNamesLiveReplies?: boolean
  /** Whether nothing follows this group in the thread — the one position where
   *  a turn the backend cannot name still forks where the user pointed. */
  isThreadTail?: boolean
  /** Set on a USER message that can be edited: the key its editor opens
   *  under. Absent → no Edit button. Plain values rather than a per-item
   *  callback, so a streaming token doesn't re-render every message. */
  editKey?: string
  /** Why the Edit button is greyed out, or null when it can be clicked. */
  editBlocked?: UserEditBlock | null
  onStartEdit?: (itemKey: string) => void
  /** Prefix of this transcript's read-aloud ids; absent → no "Read aloud". */
  readAloudScope?: string
  /** The owner's message this reply answers (10.3). */
  previousUserGroup?: ResolvedMessageGroup | null
  /** The reply's key in the thread: a selection in it is checked as a
   *  sentence of it (10.3). */
  checkKey?: string
  /** Find in chat's active match is in this turn: the part to draw. */
  findReveal?: FindRevealRequest | null
}) {
  // A message the user has just sent rises into the thread. Decided once, as
  // it mounts on its way (`dimmed`): the virtual list bringing a stored one
  // back never replays it.
  const [risesIn] = useState(dimmed && group.role === "user")
  const checks = useMessageChecks()
  if (group.role === "system") {
    // A run the agent started by itself (Pi, woken by a notice): a divider
    // between its replies, not a system note.
    const wake = agentWakeFromParts(group.parts)
    if (wake) return <AgentWakeDivider wake={wake} />
    // What another session wrote into this one, and why it goes on from here.
    const peer = peerMessageFromParts(group.parts)
    if (peer) return <PeerMessageCard message={peer} />
    // A failed turn's line is the agent's account of the failure, not a
    // message the system sent: it closes the round in place, unboxed.
    if (isTurnErrorGroup(group)) {
      return <ContentPartsRenderer parts={group.parts} role="system" />
    }
    return <CollapsibleSystemMessage parts={group.parts} />
  }

  // The fork point is the group's LAST turn: forking is "up to and including
  // this reply", and a merged group ends where the reply does.
  const forkPoint = sourceTurns?.length
    ? sourceTurns[sourceTurns.length - 1]
    : null
  const forkPointUnnamed =
    !forkNamesLiveReplies && isForkPointUnnamed(forkPoint, isThreadTail)
  const replyText =
    group.role === "assistant" && isResponseComplete
      ? extractTextFromParts(group.parts)
      : ""
  const askedOf = () =>
    previousUserGroup ? askedTextOf(previousUserGroup) : null

  // Dimmed while the message is on its way (not yet stored); it brightens
  // into place rather than at once.
  const rootClass = cn(
    "transition-opacity duration-300",
    dimmed && "opacity-70"
  )
  const body = (
    <>
      <Message
        from={group.role}
        className={risesIn ? "chat-enter-rise" : undefined}
        data-check-key={
          checks && group.role === "assistant" && isResponseComplete
            ? checkKey
            : undefined
        }
      >
        {group.role === "user" && group.images.length > 0 ? (
          <UserImageAttachments images={group.images} className="self-end" />
        ) : null}
        {group.role === "user" ? (
          <div className="group/user-msg flex w-fit ml-auto max-w-full items-start gap-1">
            <UserMessageTaskButton parts={group.parts} />
            <UserMessageCopyButton parts={group.parts} />
            {editKey !== undefined && onStartEdit && (
              <UserMessageEditButton
                itemKey={editKey}
                blocked={editBlocked}
                onStart={onStartEdit}
              />
            )}
            {/* Spoken through the phone's Talk mode, not typed. */}
            {sourceTurns?.[0]?.spoken === true ? <SpokenMarker /> : null}
            <MessageContent>
              <CollapsibleUserMessage parts={group.parts} />
            </MessageContent>
          </div>
        ) : (
          <MessageContent>
            <CompletedTurnContent
              parts={group.parts}
              durationMs={group.duration_ms}
              completed={isResponseComplete}
              currentRound={currentRound}
              roundOpen={roundOpen}
              onRoundOpenChange={onRoundOpenChange}
              foldEpoch={foldEpoch}
              findReveal={findReveal}
            />
          </MessageContent>
        )}
        {group.role === "user" && group.resources.length > 0 ? (
          <UserResourceLinks resources={group.resources} className="self-end" />
        ) : null}
        {group.role === "user" && sourceTurns?.[0]?.steer_state ? (
          <SteerStateCaption state={sourceTurns[0].steer_state} />
        ) : null}
      </Message>
      {checks && replyText ? (
        <CheckMarks text={replyText} askedOf={askedOf} />
      ) : null}
      {showStats && group.role === "assistant" && (
        <ReplyMedia isResponseComplete={isResponseComplete} />
      )}
      {showStats && group.role === "assistant" && sourceTurns && (
        <ReplyArtifacts
          sourceTurns={sourceTurns}
          isResponseComplete={isResponseComplete}
        />
      )}
      {showStats && group.role === "assistant" && (
        <TurnStats
          usage={group.usage}
          duration_ms={group.duration_ms}
          model={group.model}
          models={group.models}
          previousUserIndex={previousUserIndex}
          isResponseComplete={isResponseComplete}
          // The row shows nothing until the reply is done; joining all of a
          // long reply's prose on every batch while it streams bought nothing.
          copyText={replyText}
          readAloudId={
            readAloudScope ? readAloudReplyId(readAloudScope, group) : undefined
          }
          completedAt={group.completed_at}
          forkDisabled={forkDisabled || forkPointUnnamed}
          forkDisabledReason={forkPointUnnamed ? "unnamed" : "busy"}
          forkTurnId={
            forkPoint ? (forkPoint.source_turn_id ?? forkPoint.id) : undefined
          }
          onForkFromHere={
            // Gated on a settled turn — forking mid-stream would name a message
            // the agent is still writing.
            //
            // `source_turn_id` first: a turn produced in THIS session is named
            // `live-…`, which the backend cannot resolve against its own parse
            // — sending it forked at the tail and produced a copy of the parent.
            // The post-turn reparse backfills the parser's name; `id` is the
            // right answer only for turns that came from the parser already,
            // and for the newest reply, where the tail IS the fork point.
            onForkFromTurn && isResponseComplete && forkPoint
              ? () => {
                  onForkFromTurn(forkPoint.source_turn_id ?? forkPoint.id)
                }
              : undefined
          }
          onCheck={
            checks && replyText
              ? () =>
                  checks.check({
                    message: replyText,
                    asked: askedOf(),
                    quote: null,
                  })
              : undefined
          }
        />
      )}
    </>
  )
  return (
    <div className={rootClass}>
      {group.role === "assistant" ? (
        <ReplyMediaProvider turns={sourceTurns} complete={isResponseComplete}>
          {body}
        </ReplyMediaProvider>
      ) : (
        body
      )}
    </div>
  )
})

/**
 * A turn whose text the thread does not draw as words, so find leaves it out:
 * a Retry or Continue marker standing for a user message, a wake divider for
 * a system note (see `renderThreadItem` and `HistoricalMessageGroup`).
 */
function drawsNoFindableText(item: ThreadRenderItem): boolean {
  if (item.kind !== "turn") return true
  const { group } = item
  if (group.role === "user") {
    return (
      isRetryNudge(extractFindableText(item)) ||
      continuationVariant(group) !== null
    )
  }
  if (group.role === "system") return agentWakeFromParts(group.parts) !== null
  return false
}

/** The band (rem) the find bar covers at the top of the transcript: a match
 *  under it is not in view. */
const FIND_BAR_ROOM_REM = 3.5

function rootFontSize(): number {
  return (
    Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
  )
}

/** The owner's message, as it reads (its composer escaping undone). */
function askedTextOf(group: ResolvedMessageGroup): string | null {
  const text = unescapeComposerText(extractTextFromParts(group.parts)).trim()
  return text || null
}

/** No parts yet: the reply the pending one stands for has said nothing. */
const NO_PARTS: AdaptedContentPart[] = []

/**
 * What stands in the thread between a send and the first thing the agent says:
 * the reply itself, before it has anything in it — its "Working" header and
 * the turning ring under it, where the reply will draw them. So when the reply
 * arrives it takes over in place, its first words appearing between the two
 * (the ring moving down to make room, see `ReplyMotion`), rather than a row of
 * dots giving way to a header a line lower. It fades in a beat after the send,
 * as the sent message settles.
 */
const PendingReply = memo(function PendingReply() {
  return (
    <div className="chat-enter-late">
      <Message from="assistant">
        <MessageContent>
          <CompletedTurnContent parts={NO_PARTS} completed={false} pending />
        </MessageContent>
      </Message>
    </div>
  )
})

/**
 * The live activity row above the composer: the running turn's figures and the
 * "N running" chip — what is live, so a turn that ends with work still running
 * leaves the chip alone on the row. Mounted only while the row is, so a new
 * turn starts from its own.
 */
function LiveActivityBar({
  message,
  runs,
  onStopAsyncTask,
  agentName,
  heldBackgroundTasks = null,
  forkInFlight = false,
  paused,
}: {
  /** The running turn, `null` when none runs. */
  message: ComponentProps<typeof LiveTurnStats>["message"]
  runs: LiveRunsList
  onStopAsyncTask?: (taskId: string) => Promise<boolean>
  agentName?: string
  /** See `LiveTurnStats.heldBackgroundTasks`. */
  heldBackgroundTasks?: number | null
  /** See `LiveTurnStats.forkInFlight`. */
  forkInFlight?: boolean
  paused?: boolean
}) {
  if (!message && runs.count === 0) return <div className="h-8" />
  return (
    <LiveTurnStats
      message={message}
      heldBackgroundTasks={heldBackgroundTasks}
      forkInFlight={forkInFlight}
      paused={paused}
      trailing={
        runs.count > 0 ? (
          <LiveRunsChip
            runs={runs}
            interactive
            onStopAsyncTask={onStopAsyncTask}
            agentName={agentName}
          />
        ) : null
      }
    />
  )
}

const AutoScrollOnSend = memo(function AutoScrollOnSend({
  signal,
}: {
  signal: number
}) {
  const { scrollToBottom } = useStickToBottomContext()
  const chatAnimations = useChatAnimationsEnabled()
  const lastSignalRef = useRef(signal)

  useEffect(() => {
    if (signal === lastSignalRef.current) return
    lastSignalRef.current = signal

    const options = chatAnimations
      ? undefined
      : { animation: "instant" as const }
    scrollToBottom(options)
    const rafId = requestAnimationFrame(() => {
      scrollToBottom(options)
    })
    return () => {
      cancelAnimationFrame(rafId)
    }
  }, [scrollToBottom, signal, chatAnimations])

  return null
})

export function MessageListView({
  conversationId,
  imageRoot,
  agentType,
  availableCommands,
  connStatus,
  heldBackgroundTasks = null,
  asyncTasks,
  onStopAsyncTask,
  toolCards = null,
  isActive = true,
  isVisible = true,
  sendSignal = 0,
  detailLoading = false,
  detailError = null,
  acpLoadError = null,
  hideEmptyState = false,
  onReload,
  onNewSession,
  onRetryTurn,
  onContinueAfterOutputLimit,
  insightsInSidebar = false,
  userTurnHeader = null,
  onQuoteSelection,
  renderAskComposer,
  checksOpenInDrawer = false,
  onSaveNoteSelection,
  onForkFromTurn,
  forkWhileRunning = false,
  onEditUserMessage,
  rewindEdits = false,
  forkEdits = true,
  onEditingChange,
  hasQueuedMessages = false,
  liveRuns = null,
  threadHeader = null,
  threadFooter = null,
}: MessageListViewProps) {
  const t = useTranslations("Folder.chat.messageList")
  const sharedT = useTranslations("Folder.chat.shared")
  const pageHandoffName = usePageHandoffName()
  // Actions taken before the session was ready wait for it (see
  // `lib/pending-actions`): an editor's save and Retry say so here.
  const pendingActions = usePendingActionsContext()
  // Resolved once for the whole thread rather than per reply: the labels are a
  // property of the agent, not of any one turn.
  const modelLabel = useModelLabels(agentType)
  // Pause runtime store subscriptions while this transcript is off screen
  // (inactive tab, covered workspace route, or minimized window) so background
  // streaming sessions do not re-render hidden DOM trees. Keep feeding the
  // store when this is the active tab and the visible Session Details side
  // panel is displaying its live plan/navigator (e.g. while files are
  // maximized beside the aux panel).
  const hostHidden = useOverlayHostHidden()
  const documentVisible = useDocumentVisible()
  const auxPanel = useOptionalAuxPanelContext()
  // `isOpen` is the user's choice, kept while a full-page route (tasks,
  // automations) collapses the panel; it is only on screen on the
  // conversations route.
  const workbenchRoute = useOptionalWorkbenchRoute()
  const sessionDetailsShowing =
    insightsInSidebar &&
    isActive &&
    auxPanel !== null &&
    auxPanel.isOpen &&
    auxPanel.activeTab === "session_details" &&
    (workbenchRoute === null || workbenchRoute.isConversations)
  const surfaceVisible = documentVisible && isVisible && !hostHidden
  const runtimeLive =
    surfaceVisible || (documentVisible && isVisible && sessionDetailsShowing)

  const { session, timelineTurns } = useVisibleRuntimeSession(
    conversationId,
    runtimeLive
  )
  // The conversation row this transcript is, for the Agent cards in it that
  // open a sub-agent's thread; a view keyed by no row (a sub-agent's own tab)
  // passes on the one around it.
  const outerTranscriptConversationId = useTranscriptConversationId()
  const transcriptConversationId =
    session?.dbConversationId ??
    (conversationId > 0 ? conversationId : outerTranscriptConversationId)
  // A held transcript takes everything that streamed meanwhile in the render
  // that reveals it. Snap the thread down to that growth instead of springing
  // through it on screen (it used to land, and the spring run, out of sight).
  // Released two frames on, after the reveal's own layout and the row
  // measurements that follow it.
  const [snapOnReveal, setSnapOnReveal] = useState(false)
  if (!runtimeLive && !snapOnReveal) setSnapOnReveal(true)
  useEffect(() => {
    if (!runtimeLive || !snapOnReveal) return
    let inner = 0
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => setSnapOnReveal(false))
    })
    return () => {
      cancelAnimationFrame(outer)
      cancelAnimationFrame(inner)
    }
  }, [runtimeLive, snapOnReveal])
  const liveMessage = session?.liveMessage ?? null

  // Reverse infinite scroll: older history exists above the loaded window
  // (windowed detail with a non-zero offset). Legacy full responses never
  // report an offset, so the loader row and near-top trigger stay off.
  const detail = session?.detail ?? null
  const imageFolderId = detail?.summary.folder_id
  const storedImageRoot = useAppWorkspaceStore(
    (s) =>
      s.allFolders.find((folder) => folder.id === imageFolderId)?.path ?? null
  )
  const resolvedImageRoot =
    imageRoot === undefined ? storedImageRoot : imageRoot
  // What a bare `/word`·`$word` in a user bubble has to be on to render as a
  // command badge: what the composer's menu offers this agent (or, until its
  // connection advertises, what it last advertised in this folder), so the
  // bubble never claims a command for a path or a word in prose.
  const knownInvocations = useTranscriptKnownInvocations(
    agentType,
    availableCommands,
    resolvedImageRoot
  )
  const hasOlderTurns = isWindowedDetail(detail) && detail.turns_offset > 0
  const loadingOlderTurns = session?.loadingOlderTurns ?? false
  const { loadOlderTurns, loadOlderTurnsThrough, refetchDetail } =
    useConversationRuntimeActions()
  const handleLoadOlder = useCallback(() => {
    loadOlderTurns(conversationId)
  }, [loadOlderTurns, conversationId])

  // The agent ran a turn on its own and the wire content was dropped unrendered
  // (see `pendingOutOfTurnContent`). Offer a re-read rather than doing one on a
  // timer: the transcript's last write races the wire by single-digit
  // milliseconds — the race that got the refetch-on-turn-complete patch
  // reverted, see `completeTurn` in conversation-runtime-store — and a click
  // lands far outside that window. `preserveLive` so a turn the user started in
  // the meantime keeps streaming underneath. The flag clears on the response,
  // so the pill doubles as its own progress indicator via `detailLoading`.
  const pendingOutOfTurnContent = session?.pendingOutOfTurnContent ?? false
  const handleLoadOutOfTurnContent = useCallback(() => {
    refetchDetail(conversationId, { preserveLive: true })
  }, [refetchDetail, conversationId])

  const chatAnimations = useChatAnimationsEnabled()
  const shouldUseSmoothResize = !(
    isActive &&
    !detailLoading &&
    timelineTurns.length
  )

  const adapterText = useMemo(
    () => ({
      attachedResources: sharedT("attachedResources"),
      toolCallFailed: sharedT("toolCallFailed"),
      pageHandoffName,
    }),
    [sharedT, pageHandoffName]
  )

  const sessionSyncState = session?.syncState ?? "idle"

  // Per-instance turn adapter: caches per-turn `AdaptedMessage` so unchanged
  // historical turns survive every streaming-token re-render with stable refs.
  const [turnAdapter] = useState<MessageTurnAdapter>(() =>
    createMessageTurnAdapter()
  )

  // Sibling cache mapping each cached `AdaptedMessage` to its derived
  // `ResolvedMessageGroup`, so `HistoricalMessageGroup`'s `memo` can short-
  // circuit on prop reference equality.
  const [groupCache] = useState<WeakMap<AdaptedMessage, ResolvedMessageGroup>>(
    () => new WeakMap()
  )

  // Reuses merged multi-sub-turn assistant items across streaming-batch
  // re-renders — see MergedAssistantRunCacheEntry for the validity contract.
  const [mergedRunCache] = useState<MergedAssistantRunCache>(
    () => new WeakMap()
  )

  const threadState = useMemo(() => {
    const allTurns = timelineTurns.map((item) => item.turn)
    const streamingIndices = new Set<number>()
    const inProgressToolCallIdsByIndex = new Map<number, Set<string>>()
    timelineTurns.forEach((item, i) => {
      if (item.phase === "streaming") streamingIndices.add(i)
      // Not gated on the streaming phase: a PERSISTED turn of a conversation
      // that is still running (viewer without the live stream) also carries
      // in-flight calls, marked by the store from the backend's
      // `in_flight_user_turn_id`. Both phases feed the same adapter knob.
      if (item.inProgressToolCallIds && item.inProgressToolCallIds.size > 0) {
        inProgressToolCallIdsByIndex.set(i, item.inProgressToolCallIds)
      }
    })
    const allAdapted = turnAdapter.adapt(
      allTurns,
      adapterText,
      streamingIndices.size > 0 ? streamingIndices : undefined,
      inProgressToolCallIdsByIndex.size > 0
        ? inProgressToolCallIdsByIndex
        : undefined
    )

    // Collect non-streaming adapted messages for plan extraction
    const nonStreaming = allAdapted.filter(
      (_, index) => timelineTurns[index].phase !== "streaming"
    )

    // Map each adapted message directly to a render item (1:1).
    // Backend group_into_turns() already ensures each turn is a complete unit.
    const groups = allAdapted.map((msg) => {
      let group = groupCache.get(msg)
      if (!group) {
        group = {
          id: msg.id,
          role: msg.role === "tool" ? "assistant" : msg.role,
          parts: msg.content,
          resources: msg.userResources ?? [],
          images: msg.userImages ?? [],
          usage: msg.usage,
          duration_ms: msg.duration_ms,
          model: msg.model,
          completed_at: msg.completed_at,
        }
        groupCache.set(msg, group)
      }
      return group
    })
    const rawItems: ThreadRenderItem[] = groups.map((group, i) => {
      const phase = timelineTurns[i].phase
      // Role and id: the timeline holds one turn per role and id (a streaming
      // turn just promoted into localTurns while the liveMessage is still
      // attached is deduped there, `dedupeTimeline`), and deliberately keeps
      // different-role turns that share one. NO phase: a reply settling into
      // history keeps its id, and a key that changed with the phase would
      // remount the whole reply at the moment it finishes. NO positional
      // index either: paging in older history prepends items, and an
      // index-bearing key would shift every existing row's identity —
      // remounting the whole list and dropping the virtualizer's measurement
      // cache mid-scroll.
      const key = `${group.role}-${group.id}`
      // Hoist a compaction-only turn that ends a run to its own standalone
      // divider item so it renders BETWEEN turns instead of being merged into
      // (and wedged inside) the preceding assistant reply by
      // `mergeConsecutiveAssistantTurns`. One the reply goes on after stays a
      // turn, to be merged into that reply as one of its steps.
      const compaction = hoistedCompaction(groups, i)
      if (compaction !== null) {
        return {
          key,
          kind: "compaction" as const,
          meta: compaction.meta,
          summary: compaction.summary,
          state: compaction.state,
          callId: compaction.callId,
        }
      }
      return {
        key,
        kind: "turn" as const,
        group,
        phase,
        // Persisted does not always mean completed: a passive viewer reads
        // transcript blocks the agent is still writing. The store flags exactly
        // those DB records (`isInFlightRound`); reading the raw
        // `in_flight_user_turn_id` here instead would also catch locally
        // promoted — i.e. finished — replies, which the marker outlives.
        isResponseComplete:
          phase === "persisted" && !timelineTurns[i].isInFlightRound,
        showStats: false,
        isRoleTransition: false,
        previousUserIndex: null,
        previousUserGroup: null,
        isLastAssistantRun: false,
        isThreadTail: false,
        sourceTurns: singletonSourceTurns(allTurns[i]),
      }
    })

    // Collapse consecutive assistant turn render items into a single rendered
    // turn, so a reply split across turns draws as one timeline.
    // Compaction dividers are deduped FIRST: the live and persisted copies of
    // one compaction arrive under different ids, and only one of them should
    // reach the merge.
    const items = mergeConsecutiveAssistantTurns(
      dedupeCompactionItems(rawItems),
      mergedRunCache
    )

    // Compute showStats, isRoleTransition, and previousUserIndex for each turn.
    // previousUserIndex points at the closest preceding user turn (used by the
    // post-stream stats row's "jump to previous user message" button).
    let lastUserIdx: number | null = null
    let lastUserGroup: ResolvedMessageGroup | null = null
    let lastAssistantItem: AssistantTurnItem | null = null
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx]
      if (item.kind !== "turn") continue

      // Reset before recomputing: a cached merged item carries last render's
      // values and the conditions below only ever assign `true`.
      item.showStats = false
      item.isRoleTransition = false
      item.previousUserIndex = null
      item.previousUserGroup = null
      item.isLastAssistantRun = false
      item.isThreadTail = false

      // isRoleTransition: role differs from previous turn item
      if (idx > 0) {
        const prev = items[idx - 1]
        if (prev.kind === "turn" && prev.group.role !== item.group.role) {
          item.isRoleTransition = true
        }
      }

      if (item.group.role === "user") {
        lastUserIdx = idx
        lastUserGroup = item.group
      }

      // showStats: only on the last assistant turn before a non-assistant or end
      if (item.group.role === "assistant") {
        lastAssistantItem = item
        item.previousUserGroup = lastUserGroup
        const next = items[idx + 1]
        if (!next || next.kind !== "turn" || next.group.role !== "assistant") {
          item.showStats = true
          item.previousUserIndex = lastUserIdx
        }
      }
    }
    let lastAssistantRunning = false
    if (lastAssistantItem) {
      lastAssistantItem.isLastAssistantRun = true
      lastAssistantRunning = !lastAssistantItem.isResponseComplete
    }
    markThreadTail(items)

    const lastPhase = timelineTurns[timelineTurns.length - 1]?.phase ?? null
    if (
      lastPhase === "optimistic" &&
      (connStatus === "prompting" || sessionSyncState === "awaiting_persist")
    ) {
      items.push({ key: "pending-typing", kind: "typing" })
    }

    return {
      threadItems: items,
      nonStreamingAdapted: nonStreaming,
      // "The agent is replying right now." True for the local stream and for a
      // passive viewer reading a round the backend still flags in-flight, and
      // false the instant the reply settles — see `ReplyFoldState`.
      lastAssistantRunning,
    }
  }, [
    adapterText,
    connStatus,
    sessionSyncState,
    timelineTurns,
    turnAdapter,
    groupCache,
    mergedRunCache,
  ])
  const { threadItems, nonStreamingAdapted, lastAssistantRunning } = threadState

  // See `ReplyFoldState`. Derived during render rather than in an effect so a
  // send and the fold it causes land in the same commit — an effect would paint
  // one frame of the previous reply still expanded under the new message.
  const [storedFold, setFold] = useState<ReplyFoldState>(() => ({
    signal: sendSignal,
    epoch: 0,
    armed: false,
    running: false,
    runId: null,
    roundOpen: true,
  }))
  const fold = advanceReplyFold(storedFold, {
    sendSignal,
    running: lastAssistantRunning,
    runId: liveMessage?.id ?? null,
  })
  if (fold !== storedFold) setFold(fold)
  const handleRoundOpenChange = useCallback((open: boolean) => {
    setFold((prev) =>
      prev.roundOpen === open ? prev : { ...prev, roundOpen: open }
    )
  }, [])

  // --- Read aloud -----------------------------------------------------------
  // Every reply is named `<scope>:<turn id>` to the window's one player, so a
  // footer can tell that the reply being read is its own. No scope where the
  // runtime cannot speak: the footers then show no "Read aloud" at all.
  const readAloudSupported = useReadAloudSupported()
  const readAloudScope = readAloudSupported
    ? `conversation-${conversationId}`
    : undefined
  const readAloud = useReadAloudActions()
  const { autoRead } = useReadAloudPrefs()
  const { shortcuts } = useShortcutSettings()
  const readLastReplyShortcut = shortcuts.read_last_reply
  const threadItemsRef = useRef(threadItems)
  useEffect(() => {
    threadItemsRef.current = threadItems
  }, [threadItems])
  // For the cards of the files replies name: the ones around the reply that is
  // drawn are asked about ahead of being scrolled to.
  const finishedReplies = useCallback(
    () =>
      threadItemsRef.current.flatMap((item) =>
        item.kind === "turn" &&
        item.group.role === "assistant" &&
        item.showStats &&
        item.isResponseComplete
          ? [item.sourceTurns]
          : []
      ),
    []
  )

  // "Read last reply": the active transcript only, like find-in-chat, and
  // only when nothing else took the key. A second press on the same reply
  // stops it.
  useEffect(() => {
    if (!isActive || !readAloudScope || !readLastReplyShortcut) return
    const scope = readAloudScope
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isShortcutRecorderArmed()) return
      if (!matchShortcutEvent(e, readLastReplyShortcut)) return
      const target = e.target as Element | null
      if (target?.closest?.('[data-terminal-panel-region="true"]')) return
      e.preventDefault()
      const reply = lastFinishedReply(threadItemsRef.current, scope)
      if (reply) readAloud.toggle(reply.id, reply.text)
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [isActive, readAloudScope, readLastReplyShortcut, readAloud])

  // "Read replies automatically": armed while a reply is being written, with
  // what the newest finished reply was then, and fired once the turn settles
  // on a reply that differs from it — so opening a conversation, paging in
  // history or a refetch never starts talking. A background tab stays quiet.
  const replyBusy = lastAssistantRunning || connStatus === "prompting"
  const autoReadArmRef = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    if (!readAloudScope) return
    const fingerprint = (reply: { id: string; text: string } | null) =>
      reply ? `${reply.id}\u0000${reply.text.length}` : null
    if (replyBusy) {
      if (autoReadArmRef.current === undefined) {
        autoReadArmRef.current = fingerprint(
          lastFinishedReply(threadItems, readAloudScope)
        )
      }
      return
    }
    const before = autoReadArmRef.current
    if (before === undefined) return
    autoReadArmRef.current = undefined
    // A Talk on this Mac speaks the replies itself.
    if (!autoRead || !isActive || isTalkVoiceActive()) return
    const reply = lastFinishedReply(threadItems, readAloudScope)
    if (!reply || fingerprint(reply) === before) return
    readAloud.read(reply.id, reply.text)
  }, [replyBusy, threadItems, readAloudScope, autoRead, isActive, readAloud])

  const historicalPlanEntries = useMemo(
    () => extractLatestPlanEntriesFromMessages(nonStreamingAdapted),
    [nonStreamingAdapted]
  )
  const historicalPlanKey = useMemo(
    () => buildPlanKey(historicalPlanEntries),
    [historicalPlanEntries]
  )

  // --- Find in chat (⌘F / Ctrl+F) -----------------------------------------
  // Searches the message prose of the LOADED transcript window only — the same
  // accepted degradation as the message navigator (paging in older history
  // extends what's findable; match indices are recomputed per prepend, so
  // they never go stale).
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState("")
  const [findHit, setFindHit] = useState(0)
  // Bumped by every next / previous: a jump to the match the bar already
  // points at (the only one) brings it back into view all the same.
  const [findJump, setFindJump] = useState(0)

  // Cross-conversation search → find-in-chat handoff: a ⌘K hit leaves a
  // pending query for its conversation; this transcript takes it once its
  // conversation id settles (virtual → real id) AND again whenever a new query
  // is posted — the hit may be in a conversation that is already open, which
  // never re-mounts. The find bar then opens prefilled and the matched turns
  // paint immediately. Adjust-on-render (the React pattern for state reacting
  // to props): each (conversation, posted query) pair is looked at once.
  const pendingFindVersion = useSyncExternalStore(
    subscribePendingFind,
    getPendingFindVersion,
    getPendingFindVersion
  )
  const [consumedPending, setConsumedPending] = useState<{
    conversationId: number
    version: number
  } | null>(null)
  if (
    conversationId > 0 &&
    (consumedPending?.conversationId !== conversationId ||
      consumedPending.version !== pendingFindVersion)
  ) {
    setConsumedPending({ conversationId, version: pendingFindVersion })
    const pendingQuery = takePendingFind(conversationId)
    if (pendingQuery != null) {
      setFindOpen(true)
      setFindQuery(pendingQuery)
    }
  }

  const findClose = useCallback(() => {
    setFindOpen(false)
    setFindQuery("")
  }, [])

  // New query → restart at the first hit. Adjusted during render (the React
  // pattern for state derived from other state) — an effect here would paint
  // a stale hit first.
  const [prevFindQuery, setPrevFindQuery] = useState(findQuery)
  if (prevFindQuery !== findQuery) {
    setPrevFindQuery(findQuery)
    setFindHit(0)
  }

  // Occurrence-level granularity, part by part: one row can hold several
  // hits, and each names the text part (the rendered block) it sits in.
  const { matches: findMatches, rows: findRows } = useMemo(
    () =>
      findOpen
        ? collectFindMatches(threadItems, findQuery, {
            hidden: drawsNoFindableText,
          })
        : NO_FIND_RESULTS,
    [findOpen, findQuery, threadItems]
  )

  const findMatchCount = findMatches.length
  const activeFindHit =
    findMatchCount > 0
      ? findMatches[Math.min(findHit, findMatchCount - 1)]
      : null
  const activeFindThreadIndex = activeFindHit?.threadIndex ?? null
  // One per jump: a new query, next, previous — not a list recomputed as a
  // reply streams, which leaves the match the bar points at where it is.
  const findRevealToken = activeFindHit
    ? [
        findQuery,
        findJump,
        activeFindHit.key,
        activeFindHit.part,
        activeFindHit.occ,
      ].join("\u0000")
    : null
  const activeFindPart = activeFindHit?.part ?? -1
  // What the active row is asked to draw for the jump: a fold it keeps the
  // matched text in opens (see `CompletedTurnContent`).
  const findReveal = useMemo<FindRevealRequest | null>(
    () =>
      findRevealToken === null || activeFindPart < 0
        ? null
        : { part: activeFindPart },
    [findRevealToken, activeFindPart]
  )

  // Scoped to the active transcript so background tabs never steal the
  // shortcut. Declines inside terminal regions, where ⌘F may belong to the
  // multiplexer (same precedent as the tab-switch chord decline in
  // workspace-chrome-controller).
  useEffect(() => {
    if (!isActive) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (findOpen && e.key === "Escape") {
        e.preventDefault()
        setFindOpen(false)
        setFindQuery("")
        return
      }
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "f") return
      const target = e.target as Element | null
      if (target && target.closest('[data-terminal-panel-region="true"]')) {
        return
      }
      e.preventDefault()
      setFindOpen(true)
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [isActive, findOpen])

  // How find moves the transcript to its match (`useFindHighlights`): to the
  // row while the list has not drawn it, then to the match itself.
  const findScroll = useMemo<FindScroll>(
    () => ({
      toRow: () => {
        if (activeFindThreadIndex == null) return
        scrollApiRef.current?.scrollToIndex(activeFindThreadIndex, {
          align: "center",
        })
      },
      center: (rect) => {
        scrollApiRef.current?.centerRect(rect, {
          ifHidden: true,
          // The find bar floats over the top of the transcript.
          topRoom: FIND_BAR_ROOM_REM * rootFontSize(),
        })
      },
      by: (px) => scrollApiRef.current?.scrollBy(px),
    }),
    [activeFindThreadIndex]
  )

  // Lifted scroll handle — shared by find-in-chat above, the Running panel's
  // jump to a card and the message navigator in the Session Details side panel
  // (all outside the MessageScrollProvider subtree, driving scrollToIndex).
  const scrollApiRef = useRef<MessageScrollContextValue | null>(null)

  // A turn in flight doesn't take the fork affordance away, it greys it out:
  // the host keeps `onForkFromTurn` set for the whole "prompting" window (see
  // its gate in `conversation-detail-panel`), and every reply's footer says
  // "not right now" instead of dropping its button and shifting the icon row.
  const forkBusy = connStatus === "prompting"
  // ...unless the agent forks while running: then a finished reply forks into
  // a new tab, and only the reply still being written can't (it has no
  // footer until it settles; the live stats bar says why instead).
  const forkLocked = forkBusy && !forkWhileRunning
  // A mid-turn fork names a reply still called `live-…` from a fresh read of
  // the transcript (the reparse that names it waits for the turn to end), so
  // those replies don't grey out as "not ready" while it runs.
  const forkNamesLiveReplies = forkBusy && forkWhileRunning

  // --- Edit message ---------------------------------------------------------
  // Busy like forking — plus a message just sent that isn't a turn yet: an
  // edit forking under it would carry it into the new branch.
  const editBusy = forkBusy || sessionSyncState === "awaiting_persist"
  // The user message open in its editor, and whether its save is under way.
  // One at a time: opening another message's editor closes this one.
  const [editing, setEditing] = useState<{
    key: string
    saving: boolean
    /** The in-place edit was declined and the fork is offered instead. */
    forkOffered?: boolean
  } | null>(null)
  // Told to the host while an editor is open, and again once none is (or the
  // list goes with one open): its text exists nowhere else.
  const editOpen = editing !== null
  useEffect(() => {
    if (!editOpen || !onEditingChange) return
    onEditingChange(true)
    return () => onEditingChange(false)
  }, [editOpen, onEditingChange])
  // Set synchronously, so a second Save landing before `saving` renders can't
  // start a second edit while the first is still forking.
  const editSavingRef = useRef(false)
  // What was typed into the open editor, by message key. The thread is
  // virtualized: scrolling the editor out of view unmounts it, and the draft
  // must outlive that. Only ever touched from the editor's callbacks.
  const editDraftsRef = useRef(new Map<string, string>())
  const recallEditDraft = useCallback(
    (key: string) => editDraftsRef.current.get(key),
    []
  )
  const rememberEditDraft = useCallback((key: string, text: string) => {
    editDraftsRef.current.set(key, text)
  }, [])
  // The editor that should take focus when it mounts: only the one just
  // opened. A remount from scrolling back to it must leave focus alone.
  const editFocusKeyRef = useRef<string | null>(null)
  const takeEditFocus = useCallback((key: string) => {
    if (editFocusKeyRef.current !== key) return false
    editFocusKeyRef.current = null
    return true
  }, [])

  const editTargets = useMemo(
    () =>
      onEditUserMessage
        ? computeUserEditTargets(threadItems, hasOlderTurns, {
            fork: forkEdits,
            rewind: rewindEdits,
          })
        : EMPTY_EDIT_TARGETS,
    [onEditUserMessage, threadItems, hasOlderTurns, forkEdits, rewindEdits]
  )

  const handleStartEdit = useCallback((key: string) => {
    if (editSavingRef.current) return
    // Every opening starts from the message as it was sent.
    editDraftsRef.current.delete(key)
    editFocusKeyRef.current = key
    setEditing({ key, saving: false })
  }, [])

  // Cancel on an editor whose save is still waiting for the session takes the
  // save back first; the editor closes once `handleSaveEdit` has let go of it.
  const closeAfterCancelRef = useRef<string | null>(null)
  const cancelPendingAction = pendingActions.cancel
  const handleCancelEdit = useCallback(
    (key: string, waitingTarget?: string) => {
      if (editSavingRef.current) {
        if (waitingTarget === undefined) return
        closeAfterCancelRef.current = key
        cancelPendingAction(waitingTarget)
        return
      }
      editDraftsRef.current.delete(key)
      setEditing((prev) => (prev?.key === key ? null : prev))
    },
    [cancelPendingAction]
  )

  const handleSaveEdit = useCallback(
    async (key: string, request: UserMessageEditRequest) => {
      if (!onEditUserMessage || editSavingRef.current) return
      editSavingRef.current = true
      setEditing((prev) => ({
        key,
        saving: true,
        forkOffered: prev?.key === key && prev.forkOffered === true,
      }))
      let result: UserMessageEditResult = false
      try {
        result = await onEditUserMessage(request)
      } catch (err) {
        // The host reports its own failures; this only keeps a throw from
        // stranding the editor in its saving state.
        console.error("[MessageListView] edit message:", err)
      } finally {
        editSavingRef.current = false
      }
      const sent = result === true
      // Sent: the message this editor stood on has usually left the thread
      // already (the history now ends before it). Not sent: the host said
      // why, and the text stays for another try — or for the fork it offers
      // instead of an in-place edit that was declined — unless Cancel took
      // back a save that was waiting for the session, which closes the editor.
      const closing = !sent && closeAfterCancelRef.current === key
      if (closeAfterCancelRef.current === key)
        closeAfterCancelRef.current = null
      if (sent || closing) editDraftsRef.current.delete(key)
      setEditing((prev) =>
        prev?.key !== key
          ? prev
          : sent || closing
            ? null
            : {
                key,
                saving: false,
                forkOffered:
                  result === "forkOffered" || prev.forkOffered === true,
              }
      )
    },
    [onEditUserMessage]
  )

  const renderThreadItem = useCallback(
    (item: ThreadRenderItem) => {
      switch (item.kind) {
        case "turn": {
          const pt = item.isRoleTransition ? 16 : 0
          const phaseLabel =
            item.group.role === "user" && userTurnHeader
              ? userTurnHeader(item.group)
              : null
          const isFindHit = findOpen && activeFindHit?.key === item.key
          const rowFindReveal = isFindHit ? findReveal : null
          // A Retry instruction the chat sent on the user's behalf: shown as a
          // slim marker, not as a second user message (see `lib/retry-nudge`).
          const isRetryMarker =
            item.group.role === "user" &&
            isRetryNudge(extractFindableText(item))
          // A Continue turn (the composer's Continue, the interrupted banner's,
          // or a bare "continue" typed by hand — see `lib/continue-turn`), or
          // the prompt codeg sent itself to resume a session a restart cut off
          // — its turn, or the background work a finished turn left running
          // (`lib/auto-resume`) — or to continue once the usage limit reset
          // (`lib/limit-continue`): nobody said anything, the agent was asked to
          // keep going, so it reads as a divider in the reply, not as a user
          // bubble. Matched on the text, which is all a reload keeps.
          const continuation = isRetryMarker
            ? null
            : continuationVariant(item.group)
          const isContinueMarker = continuation !== null
          // What a resume says was stopped, for its divider's tooltip.
          const resumedItems =
            continuation === "resumed" || continuation === "resumed_background"
              ? resumeAfterRestartItems(extractFindableText(item))
              : []
          // Retry affordance: a trailing user turn that got NO assistant
          // response (agent died, turn cut off, connection dropped) — offered
          // again once the connection is not mid-stream.
          const canRetry =
            onRetryTurn != null &&
            item.group.role === "user" &&
            item.isThreadTail &&
            item.phase === "persisted" &&
            connStatus !== "prompting"
          // Output-limit notice: the last turn ended because the model ran
          // out of output tokens, so the reply at the end of the thread was
          // cut off. Not while a turn runs, nor once something is queued —
          // that starts the next turn (a click on Continue queued one).
          const showOutputLimit =
            onContinueAfterOutputLimit != null &&
            item.group.role === "assistant" &&
            item.isThreadTail &&
            connStatus !== "prompting" &&
            !hasQueuedMessages
          // Edit affordance: a settled user message the host can run an edit
          // for, with a reply right before it or nothing at all (see
          // `computeUserEditTargets`). Not on a message still on its way
          // (optimistic / streaming), nor on a Retry marker — codeg wrote
          // that one, not the user — nor on a Continue divider, which has no
          // text worth editing.
          const editTarget =
            onEditUserMessage &&
            item.group.role === "user" &&
            item.phase === "persisted" &&
            !isRetryMarker &&
            !isContinueMarker
              ? editTargets.get(item.key)
              : undefined
          const editBlocked: UserEditBlock | null = !editTarget
            ? null
            : editTarget.kind === "unavailable"
              ? UNREACHABLE_EDIT_BLOCK[editTarget.reason]
              : editBusy
                ? "busy"
                : hasQueuedMessages
                  ? "queued"
                  : editTarget.kind === "fork" && !editTarget.ready
                    ? "notReady"
                    : null
          // "Save as a fork" beside an in-place edit, where a fork can take
          // it.
          const editForkInstead =
            editTarget?.kind === "rewind" ? editTarget.fork : null
          const isEditing =
            editTarget !== undefined && editing?.key === item.key
          // This editor's save was taken before the session was ready and
          // is waiting for it.
          const editWaitTarget = isEditing
            ? editActionTarget(item.sourceTurns[0].id)
            : null
          const editWaiting =
            editWaitTarget !== null &&
            editing?.saving === true &&
            pendingActions.pendingTargets.has(editWaitTarget)
          const retryWaiting =
            canRetry && pendingActions.pendingTargets.has(RETRY_ACTION_TARGET)
          return (
            <div
              style={pt > 0 ? { paddingTop: pt } : undefined}
              data-find-key={item.key}
              className={cn(
                "rounded-lg",
                isFindHit &&
                  "ring-2 ring-amber-400/70 ring-offset-2 ring-offset-background"
              )}
            >
              {phaseLabel ? (
                <div className="flex items-center gap-2 px-1 pb-3 pt-1">
                  <span aria-hidden="true" className="h-px flex-1 bg-border" />
                  <span className="shrink-0 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[0.625rem] font-medium leading-none text-muted-foreground">
                    {phaseLabel}
                  </span>
                  <span aria-hidden="true" className="h-px flex-1 bg-border" />
                </div>
              ) : null}
              {isRetryMarker ? (
                <div
                  data-retry-marker
                  className="flex items-center gap-2 px-1 py-1"
                >
                  <span aria-hidden="true" className="h-px flex-1 bg-border" />
                  <span className="flex shrink-0 items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[0.625rem] font-medium leading-none text-muted-foreground">
                    <RotateCcw className="h-2.5 w-2.5" aria-hidden />
                    {t("retried")}
                  </span>
                  <span aria-hidden="true" className="h-px flex-1 bg-border" />
                </div>
              ) : continuation === "resumed" ||
                continuation === "resumed_background" ? (
                <div
                  data-continue-marker
                  data-resume-marker
                  data-resume-background={
                    continuation === "resumed_background" || undefined
                  }
                  className="flex items-center gap-2 px-1 py-1"
                >
                  <span aria-hidden="true" className="h-px flex-1 bg-border" />
                  <span
                    title={[
                      continuation === "resumed_background"
                        ? t("resumedAfterRestartBackgroundHint")
                        : t("resumedAfterRestartHint"),
                      ...resumedItems.map((line) => `• ${line}`),
                    ].join("\n")}
                    className="flex shrink-0 items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[0.625rem] font-medium leading-none text-muted-foreground"
                  >
                    <RotateCw className="h-2.5 w-2.5" aria-hidden />
                    {continuation === "resumed_background"
                      ? t("resumedAfterRestartBackground")
                      : t("resumedAfterRestart")}
                  </span>
                  <span aria-hidden="true" className="h-px flex-1 bg-border" />
                </div>
              ) : continuation === "limit" ? (
                <div
                  data-continue-marker
                  data-limit-continue-marker
                  className="flex items-center gap-2 px-1 py-1"
                >
                  <span aria-hidden="true" className="h-px flex-1 bg-border" />
                  <span
                    title={t("continuedAfterLimitHint")}
                    className="flex shrink-0 items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[0.625rem] font-medium leading-none text-muted-foreground"
                  >
                    <Play className="h-2.5 w-2.5" aria-hidden />
                    {t("continuedAfterLimit")}
                  </span>
                  <span aria-hidden="true" className="h-px flex-1 bg-border" />
                </div>
              ) : isContinueMarker ? (
                <div
                  data-continue-marker
                  className="flex items-center gap-2 px-1 py-1"
                >
                  <span aria-hidden="true" className="h-px flex-1 bg-border" />
                  <span
                    title={t("continuedHint")}
                    className="flex shrink-0 items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[0.625rem] font-medium leading-none text-muted-foreground"
                  >
                    <Play className="h-2.5 w-2.5" aria-hidden />
                    {t("continued")}
                  </span>
                  <span aria-hidden="true" className="h-px flex-1 bg-border" />
                </div>
              ) : isEditing &&
                editTarget &&
                editTarget.kind !== "unavailable" ? (
                <UserMessageEditor
                  draftKey={item.key}
                  initialText={editableUserMessageText(item.sourceTurns[0])}
                  recallDraft={recallEditDraft}
                  rememberDraft={rememberEditDraft}
                  takeFocus={takeEditFocus}
                  images={item.group.images}
                  startsNewConversation={editTarget.kind === "first"}
                  inPlace={editTarget.kind === "rewind"}
                  notRewindable={
                    editTarget.kind === "fork" && editTarget.notRewindable
                  }
                  onSaveAsFork={
                    editForkInstead
                      ? (text) => {
                          void handleSaveEdit(item.key, {
                            forkFromTurnId: forkPointRequestId(editForkInstead),
                            text,
                            sourceTurn: item.sourceTurns[0],
                            keepOriginal: true,
                          })
                        }
                      : undefined
                  }
                  forkBlocked={
                    editForkInstead !== null && !editForkInstead.ready
                  }
                  forkOffered={editing?.forkOffered === true}
                  saving={editing?.saving ?? false}
                  waiting={editWaiting}
                  onCancelWaiting={
                    editWaitTarget !== null
                      ? () => pendingActions.cancel(editWaitTarget)
                      : undefined
                  }
                  blocked={editBlocked}
                  onCancel={() =>
                    handleCancelEdit(
                      item.key,
                      editWaiting && editWaitTarget !== null
                        ? editWaitTarget
                        : undefined
                    )
                  }
                  onSave={(text) => {
                    void handleSaveEdit(
                      item.key,
                      userEditRequest(editTarget, text, item.sourceTurns[0])
                    )
                  }}
                />
              ) : (
                <HistoricalMessageGroup
                  group={item.group}
                  dimmed={item.phase === "optimistic"}
                  showStats={item.showStats}
                  previousUserIndex={item.previousUserIndex}
                  isResponseComplete={item.isResponseComplete}
                  sourceTurns={item.sourceTurns}
                  currentRound={item.isLastAssistantRun && fold.armed}
                  roundOpen={fold.roundOpen}
                  onRoundOpenChange={handleRoundOpenChange}
                  foldEpoch={fold.epoch}
                  onForkFromTurn={onForkFromTurn}
                  forkDisabled={forkLocked}
                  forkNamesLiveReplies={forkNamesLiveReplies}
                  isThreadTail={item.isThreadTail}
                  editKey={editTarget ? item.key : undefined}
                  // Another message's edit being saved greys this one out
                  // too: one edit at a time.
                  editBlocked={editing?.saving ? "busy" : editBlocked}
                  onStartEdit={handleStartEdit}
                  readAloudScope={readAloudScope}
                  previousUserGroup={item.previousUserGroup}
                  checkKey={item.key}
                  findReveal={rowFindReveal}
                />
              )}
              {canRetry && (
                <div className="flex justify-end pe-1 pt-1">
                  <button
                    type="button"
                    // Before the session is ready the host queues it; a
                    // second click takes it back (see `lib/pending-actions`).
                    onClick={() => onRetryTurn()}
                    title={
                      retryWaiting ? t("waitingForConnection") : t("retry")
                    }
                    aria-label={
                      retryWaiting ? t("waitingForConnection") : t("retry")
                    }
                    aria-busy={retryWaiting || undefined}
                    data-waiting={retryWaiting ? "true" : undefined}
                    className="flex items-center gap-1 rounded-full border border-border bg-background/90 px-2 py-[0.125rem] text-[0.6875rem] text-muted-foreground shadow-sm transition-colors hover:bg-muted/90 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {retryWaiting ? (
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                    ) : (
                      <RotateCcw className="h-3 w-3" aria-hidden />
                    )}
                    {t("retry")}
                  </button>
                </div>
              )}
              {showOutputLimit && (
                <OutputLimitNotice onContinue={onContinueAfterOutputLimit} />
              )}
            </div>
          )
        }
        case "typing":
          // Where the reply will be: under the sent message, as far down as
          // a reply after a message is (`isRoleTransition`).
          return (
            <div style={{ paddingTop: 16 }}>
              <PendingReply />
            </div>
          )
        case "compaction":
          // Chrome-less centered divider between turns (no avatar / stats footer).
          return (
            <div className="px-1 py-2">
              <ContextCompactionCard
                state={item.state}
                meta={item.meta}
                summary={item.summary}
              />
            </div>
          )
        default:
          return null
      }
    },
    [
      userTurnHeader,
      fold.armed,
      fold.roundOpen,
      fold.epoch,
      handleRoundOpenChange,
      onForkFromTurn,
      forkLocked,
      forkNamesLiveReplies,
      findOpen,
      activeFindHit?.key,
      findReveal,
      onRetryTurn,
      onContinueAfterOutputLimit,
      connStatus,
      t,
      onEditUserMessage,
      editTargets,
      editBusy,
      editing,
      hasQueuedMessages,
      recallEditDraft,
      rememberEditDraft,
      takeEditFocus,
      handleStartEdit,
      handleCancelEdit,
      handleSaveEdit,
      readAloudScope,
      pendingActions,
    ]
  )

  const emptyState = useMemo(
    () =>
      hideEmptyState ? null : (
        <div className="px-4 py-12 text-center">
          <p className="text-muted-foreground text-sm">
            {t("emptyConversation")}
          </p>
        </div>
      ),
    [hideEmptyState, t]
  )

  // Namespaced with `plan-` so this key can never equal the Running panel's
  // (`running-…`) below: the two overlays are siblings in one container, and
  // the plan falls back to a per-conversation string when there's no live
  // message yet (the state a freshly-opened sub-agent dialog starts in).
  // Without disjoint namespaces the keys could collide → React "two children
  // with the same key".
  const agentPlanOverlayKey =
    liveMessage?.id != null
      ? `plan-${liveMessage.id}`
      : `plan-history-${conversationId}`

  // Everything running for the session — sub-agents of every kind and
  // background tasks — from the server's list, the one the sidebar's
  // indicator reads (`acp::background_status`). The panel finds each item in
  // the thread on click, against the newest thread (it changes every token).
  const background = useConversationBackground(
    session?.dbConversationId ?? (conversationId > 0 ? conversationId : null)
  )
  const locateRunningItem = useCallback(
    (item: BackgroundTaskBrief): RunningItemTarget => {
      const items = threadItemsRef.current
      let toolCallId = item.tool_call_id ?? null
      for (let i = items.length - 1; i >= 0 && toolCallId == null; i -= 1) {
        const entry = items[i]
        if (entry.kind === "turn") {
          toolCallId = findToolCallMentioning(entry.group.parts, item.id)
        }
      }
      let delegation: DelegationCardSource | null = null
      if (item.kind === "delegation" && toolCallId) {
        for (let i = items.length - 1; i >= 0 && !delegation; i -= 1) {
          const entry = items[i]
          if (entry.kind !== "turn") continue
          delegation =
            extractDelegationSources(entry.group.parts).find(
              (source) => source.parentToolUseId === toolCallId
            ) ?? null
        }
        // Not in the loaded thread (an older page): the live binding alone
        // still resolves the child conversation.
        delegation ??= {
          parentToolUseId: toolCallId,
          taskIdHint: item.id,
          input: null,
          output: null,
          errorText: null,
          state: "input-available",
          meta: null,
        }
      }
      return { toolCallId, delegation }
    },
    []
  )
  const runningOutcome = useCallback(
    (item: BackgroundTaskBrief): RunningOutcome => {
      const target = item.tool_call_id
      if (!target) return "done"
      for (const entry of threadItemsRef.current) {
        if (entry.kind !== "turn") continue
        const call = findToolCall(entry.group.parts, target)
        if (call) return call.state === "output-error" ? "failed" : "done"
      }
      return "done"
    },
    []
  )
  const jumpToToolCall = useCallback((toolCallId: string) => {
    const items = threadItemsRef.current
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const entry = items[i]
      if (
        entry.kind === "turn" &&
        partsContainToolCall(entry.group.parts, toolCallId)
      ) {
        scrollApiRef.current?.scrollToIndex(i, { align: "start" })
        revealToolCallCard(selectionBoxRef.current, toolCallId)
        return
      }
    }
  }, [])

  // A sub-agent's tab asked to be shown where it came from: once this
  // transcript is in front and holds that Agent call's turn, scroll to its
  // card (see `lib/pending-tool-call-jump`).
  const toolCallJumpVersion = useSyncExternalStore(
    subscribeToolCallJump,
    getToolCallJumpVersion,
    getToolCallJumpVersion
  )
  const jumpConversationId =
    session?.dbConversationId ?? (conversationId > 0 ? conversationId : null)
  useEffect(() => {
    if (!isActive || jumpConversationId == null) return
    const toolCallId = peekToolCallJump(jumpConversationId)
    if (!toolCallId) return
    const loaded = threadItems.some(
      (entry) =>
        entry.kind === "turn" &&
        partsContainToolCall(entry.group.parts, toolCallId)
    )
    if (!loaded) return
    takeToolCallJump(jumpConversationId)
    jumpToToolCall(toolCallId)
  }, [
    toolCallJumpVersion,
    isActive,
    jumpConversationId,
    threadItems,
    jumpToToolCall,
  ])

  // Which status row of the thread speaks for each delegated task: only that
  // one reaches the live sub-agent and carries the decision it is parked on,
  // however many cards the agent's re-polls left. The indexer keeps its last
  // result while no task's newest row changes, so a streaming batch that
  // leaves them alone re-renders no row through the context.
  const [indexDelegationStatus] = useState(() =>
    createDelegationStatusIndexer()
  )
  const delegationStatusIndex = useMemo(
    () => indexDelegationStatus(threadDelegationStatusTasks(threadItems)),
    [indexDelegationStatus, threadItems]
  )

  // --- Message navigator ------------------------------------------------------
  // The per-message rows are computed only while the side panel shows them:
  // grouping them parses every turn's diffs.
  const navDemanded = useTranscriptNavDemanded(
    conversationId,
    insightsInSidebar
  )

  // Positioning box for the text-selection bubble. It is the transcript's outer
  // (non-scrolling) frame, so the bubble is clipped to the message area and
  // never overlaps the composer or the tab strip.
  const selectionBoxRef = useRef<HTMLDivElement | null>(null)
  // A selection checked as a sentence of its reply (10.3) reads the thread as
  // last rendered (`threadItemsRef`): at the click, not on every render.
  const resolveCheck = useCallback(
    (key: string): Omit<CheckAsk, "quote"> | null => {
      const item = threadItemsRef.current.find((i) => i.key === key)
      if (
        !item ||
        item.kind !== "turn" ||
        item.group.role !== "assistant" ||
        !item.isResponseComplete
      ) {
        return null
      }
      const message = extractTextFromParts(item.group.parts)
      if (!message.trim()) return null
      return {
        message,
        asked: item.previousUserGroup
          ? askedTextOf(item.previousUserGroup)
          : null,
      }
    },
    []
  )

  // Paint find matches onto the rendered text (CSS Custom Highlight API).
  // The transcript's outer frame is the walker root; rows carry data-find-key.
  useFindHighlights(selectionBoxRef, {
    enabled: findOpen,
    query: findQuery,
    rows: findRows,
    active: activeFindHit,
    revealToken: findRevealToken,
    scroll: findScroll,
  })

  // The loaded user messages: how many, and where each renders. Cheap — no
  // diff parsing — so the message count and the jumps can use it while
  // streaming.
  const loadedUserMessages = useMemo(() => {
    const threadIndexByTurnId = new Map<string, number>()
    let count = 0
    if (!insightsInSidebar) return { count, threadIndexByTurnId }
    for (let i = 0; i < threadItems.length; i++) {
      const item = threadItems[i]
      if (item.kind === "turn" && item.group.role === "user") {
        count += 1
        threadIndexByTurnId.set(item.group.id, i)
      }
    }
    return { count, threadIndexByTurnId }
  }, [insightsInSidebar, threadItems])

  // A long conversation is loaded a window at a time (reverse infinite
  // scroll), but the navigator covers all of it: the window reports how many
  // user messages lie above it, and their outline is fetched while the rows
  // are shown. A server that doesn't report the count predates the outline
  // too; the navigator then covers the loaded window only.
  const windowedDetail = isWindowedDetail(detail) ? detail : null
  const earlierUserCount = insightsInSidebar
    ? (windowedDetail?.user_turns_before_offset ?? 0)
    : 0
  const userMessageCount = earlierUserCount + loadedUserMessages.count
  const earlierOutline = useConversationOutline({
    fetchId: session?.dbConversationId ?? conversationId,
    offset: windowedDetail?.turns_offset ?? 0,
    prefixHash: windowedDetail?.prefix_hash ?? null,
    enabled: navDemanded && earlierUserCount > 0,
  })
  const earlierOutlineState = earlierOutline.state

  // The sub-agents each loaded message's round ran, from the same sources its
  // delegation cards draw. Only while the rows are shown, like the rows.
  const loadedSubAgents = useMemo<LoadedMessageSubAgents | undefined>(
    () =>
      navDemanded ? extractMessageDelegationSources(threadItems) : undefined,
    [navDemanded, threadItems]
  )

  // One entry per user message — including ones with no edits (placeholders).
  // Computed lazily: only while the side panel shows the rows, since grouping
  // parses every turn's diffs. Otherwise it stays EMPTY, keeping the streaming
  // hot path free of diff parsing. Thread indices are recomputed with the
  // items on every prepend, so the jump targets never go stale.
  const navEntries = useMemo<MessageNavEntry[]>(() => {
    if (!navDemanded) return EMPTY_NAV_ENTRIES
    const entries = buildMessageNavEntries({
      earlierTurns:
        earlierOutlineState.status === "ready"
          ? earlierOutlineState.turns
          : null,
      earlierUserCount,
      loadedTurns: timelineTurns.map((item) => item.turn),
      threadIndexByTurnId: loadedUserMessages.threadIndexByTurnId,
      loadedSubAgents,
    })
    return entries.length > 0 ? entries : EMPTY_NAV_ENTRIES
  }, [
    navDemanded,
    earlierOutlineState,
    earlierUserCount,
    timelineTurns,
    loadedUserMessages,
    loadedSubAgents,
  ])

  // The message the transcript is showing, which the navigator highlights:
  // the one at the top of the viewport (or the one whose reply is there), or
  // the latest once the view is at the end. Tracked only while the rows are
  // shown — the list reports its top row only to a listener.
  const [viewportTop, setViewportTop] = useState<ViewportTop | null>(null)
  // Forgotten once nobody shows the rows, so showing them again never starts
  // from where the view was back then.
  if (!navDemanded && viewportTop !== null) setViewportTop(null)
  // The last message the outline lists: the one whose replies the loaded
  // window starts with, when it starts inside a round.
  const earlierRoundTurnId = useMemo(() => {
    if (earlierOutlineState.status !== "ready") return null
    const { turns } = earlierOutlineState
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].role === "user") return turns[i].id
    }
    return null
  }, [earlierOutlineState])
  const currentNavTurnId = useMemo(
    () =>
      navDemanded && viewportTop != null
        ? currentNavTurnIdAt(threadItems, viewportTop, earlierRoundTurnId)
        : null,
    [navDemanded, viewportTop, threadItems, earlierRoundTurnId]
  )

  const navJump = useMessageNavJump({
    conversationId,
    threadIndexByTurnId: loadedUserMessages.threadIndexByTurnId,
    scrollApiRef,
    smooth: chatAnimations,
    loadOlderTurnsThrough,
    held: !runtimeLive,
  })

  // --- Session Details side panel ---------------------------------------------
  // The plan it shows: the live reply's latest plan block while it has one,
  // else the latest plan in the history (the inline overlay resolves the same
  // pair itself).
  const livePlanEntries = useMemo(
    () =>
      insightsInSidebar
        ? getLatestPlanEntries(liveMessage ?? null)
        : EMPTY_PLAN_ENTRIES,
    [insightsInSidebar, liveMessage]
  )
  const sidebarPlanEntries =
    livePlanEntries.length > 0 ? livePlanEntries : historicalPlanEntries
  const insightsActions = useMemo<TranscriptInsightsActions>(
    () => ({
      selectNavEntry: navJump.select,
      retryEarlierNav: earlierOutline.retry,
    }),
    [navJump.select, earlierOutline.retry]
  )
  const navEarlier =
    earlierOutlineState.status === "loading" ||
    earlierOutlineState.status === "error"
      ? earlierOutlineState.status
      : null
  const navRevealingTurnId = navJump.revealingTurnId
  const replyStreaming = connStatus === "prompting"
  // The round the agent is on, which the navigator lists first while it runs:
  // from the send (the prompt is in, no word back yet) to the reply settling,
  // for a passive viewer too. Its message is the last user turn — a walk back
  // from the end, cheap enough for every batch; the store keeps the value
  // while it is unchanged.
  const roundRunning = replyStreaming || lastAssistantRunning
  const liveStartedAt = liveMessage?.startedAt ?? null
  const runningUserTurn = useMemo(() => {
    if (!insightsInSidebar || !roundRunning) return null
    for (let i = timelineTurns.length - 1; i >= 0; i--) {
      const turn = timelineTurns[i].turn
      if (turn.role === "user") return turn
    }
    return null
  }, [insightsInSidebar, roundRunning, timelineTurns])
  const runningRound = useMemo<TranscriptRunningRound | null>(() => {
    if (!runningUserTurn) return null
    const sentAt = Date.parse(runningUserTurn.timestamp)
    return {
      turnId: runningUserTurn.id,
      // The composer's live timer counts from the live reply's start; agree
      // with it while one is streaming.
      startedAt: liveStartedAt ?? (Number.isNaN(sentAt) ? null : sentAt),
    }
  }, [runningUserTurn, liveStartedAt])
  const transcriptInsights = useMemo<TranscriptInsights | null>(
    () =>
      insightsInSidebar
        ? {
            nav: {
              count: userMessageCount,
              entries: navEntries,
              earlier: navEarlier,
              revealingTurnId: navRevealingTurnId,
              currentTurnId: currentNavTurnId,
              running: runningRound,
            },
            plan: { entries: sidebarPlanEntries, streaming: replyStreaming },
            actions: insightsActions,
          }
        : null,
    [
      insightsInSidebar,
      userMessageCount,
      navEntries,
      navEarlier,
      navRevealingTurnId,
      currentNavTurnId,
      runningRound,
      sidebarPlanEntries,
      replyStreaming,
      insightsActions,
    ]
  )
  // Published after every change; the store keeps whatever didn't change, so
  // a batch that moves none of it wakes no reader.
  const insightsOwner = useId()
  useEffect(() => {
    if (transcriptInsights == null) return
    publishTranscriptInsights(conversationId, insightsOwner, transcriptInsights)
  }, [conversationId, insightsOwner, transcriptInsights])
  useEffect(() => {
    if (!insightsInSidebar) return
    return () => retractTranscriptInsights(conversationId, insightsOwner)
  }, [insightsInSidebar, conversationId, insightsOwner])

  // --- The live activity row ------------------------------------------------
  const turnLive = liveMessage !== null && connStatus === "prompting"
  // The streaming reply's sub-agents still at work. Only while the turn runs:
  // a foreground sub-agent blocks its turn, and a reply that ended keeps its
  // frozen calls (a background one is the producer's to report, below).
  const foregroundAgents = useMemo(() => {
    if (!turnLive) return EMPTY_AGENT_CALLS
    const out: AdaptedToolCallPart[] = []
    for (const item of threadItems) {
      if (
        item.kind === "turn" &&
        item.phase === "streaming" &&
        item.group.role === "assistant"
      ) {
        out.push(...runningSubAgentCalls(item.group.parts))
      }
    }
    return out.length > 0 ? out : EMPTY_AGENT_CALLS
  }, [turnLive, threadItems])
  const delegation = useOptionalDelegation()
  const runsConnectionId = liveRuns?.connectionId ?? null
  const delegationBindings = useMemo(
    () =>
      delegation && runsConnectionId
        ? delegation.bindingsForParent(runsConnectionId)
        : EMPTY_BINDINGS,
    [delegation, runsConnectionId]
  )
  const backgroundTasks = liveRuns?.backgroundTasks ?? EMPTY_BACKGROUND_TASKS
  const runningBackgroundAgents = useMemo<ReadonlySet<string>>(
    () =>
      new Set(
        backgroundTasks.flatMap((task) =>
          task.kind === "agent" && task.tool_use_id ? [task.tool_use_id] : []
        )
      ),
    [backgroundTasks]
  )
  // A background sub-agent's row takes its title from its launch card. The
  // thread is only searched while there is one, so the list is not rebuilt on
  // every streaming batch for nothing.
  const cardThread = backgroundTasks.some((task) => task.kind === "agent")
    ? threadItems
    : null
  const liveRunList = useMemo<LiveRunsList>(
    () =>
      collectLiveRuns({
        asyncTasks: liveRuns?.asyncTasks ?? EMPTY_ASYNC_TASKS,
        foregroundAgents,
        backgroundTasks,
        nativeShellTasks: agentType === "antigravity",
        findLaunchCard: (toolCallId) => {
          if (!cardThread) return null
          for (let i = cardThread.length - 1; i >= 0; i -= 1) {
            const item = cardThread[i]
            if (item.kind !== "turn" || item.group.role !== "assistant")
              continue
            const part = subAgentCallsById(item.group.parts).get(toolCallId)
            if (part) return part
          }
          return null
        },
        delegatedChildren: liveRuns?.delegatedChildren ?? EMPTY_IDS,
        delegationBindings,
      }),
    [
      agentType,
      liveRuns?.asyncTasks,
      liveRuns?.delegatedChildren,
      foregroundAgents,
      backgroundTasks,
      cardThread,
      delegationBindings,
    ]
  )
  const activityShown = turnLive || liveRunList.count > 0
  // Slides in over the composer as a turn starts or work starts running past
  // one, so the transcript above eases up instead of jumping. Goes at once
  // when neither is left, in the same commit the composer turns idle: a slide
  // shut is drawn and timed on the main thread, so whatever stalls that thread
  // as a turn ends left the row and its figures up over a composer that had
  // already finished. Drawn under the loading and load-error states too:
  // what runs is the connection's, not the transcript's, and its stop must not
  // wait on the history loading.
  const activityRow = (
    <SlideSlot className="shrink-0" show={activityShown} closeAtOnce>
      <LiveActivityBar
        message={turnLive ? liveMessage : null}
        runs={liveRunList}
        onStopAsyncTask={liveRuns?.onStopAsyncTask}
        agentName={liveRuns?.agentName}
        heldBackgroundTasks={heldBackgroundTasks}
        forkInFlight={Boolean(onForkFromTurn) && forkWhileRunning}
        paused={!surfaceVisible}
      />
    </SlideSlot>
  )

  const hasRenderableContent = threadItems.length > 0 || Boolean(liveMessage)

  if (detailLoading && !hasRenderableContent) {
    return (
      <SessionViewerHost>
        <div className="flex h-full min-h-0 flex-col">
          <div className="flex min-h-0 flex-1 items-center justify-center">
            {/* Shown only once the wait is noticeable: a session read back
                from the history cache paints before it would appear. */}
            <div className="codeg-delayed-show flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{t("loading")}</span>
            </div>
          </div>
          {activityRow}
        </div>
      </SessionViewerHost>
    )
  }

  // An ACP load failure replaces content only when there is nothing to show
  // (e.g. the DB detail also failed). When the local DB has the conversation,
  // keep the transcript visible — the failure is not silent: the detail panel
  // renders the load error as a banner in the composer area (with Reload /
  // New session actions), so the user still learns that a follow-up message
  // can't extend this thread.
  const blockingLoadError = hasRenderableContent ? null : (acpLoadError ?? null)
  const fallbackLoadError =
    detailError && !hasRenderableContent ? detailError : null
  const renderedLoadError = blockingLoadError ?? fallbackLoadError
  if (renderedLoadError) {
    const showActions = Boolean(onReload || onNewSession)
    const reloading = detailLoading
    return (
      <SessionViewerHost>
        <div className="flex h-full min-h-0 flex-col">
          <div
            role="alert"
            className="flex min-h-0 flex-1 items-center justify-center p-6"
          >
            <div className="flex max-w-md flex-col items-center gap-4 text-center">
              <AlertCircle
                aria-hidden="true"
                className="h-8 w-8 text-destructive"
              />
              <div className="space-y-1">
                <h3 className="text-sm font-medium">{t("errorTitle")}</h3>
                <p className="text-sm text-muted-foreground break-words">
                  {renderedLoadError}
                </p>
              </div>
              {showActions && (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {onReload && (
                    <Button
                      size="sm"
                      onClick={onReload}
                      disabled={reloading}
                      aria-busy={reloading}
                    >
                      {reloading ? (
                        <Loader2
                          aria-hidden="true"
                          className="me-1.5 h-4 w-4 animate-spin"
                        />
                      ) : (
                        <RefreshCw
                          aria-hidden="true"
                          className="me-1.5 h-4 w-4"
                        />
                      )}
                      {t("errorActionReload")}
                    </Button>
                  )}
                  {onNewSession && (
                    <Button size="sm" variant="outline" onClick={onNewSession}>
                      <Plus aria-hidden="true" className="me-1.5 h-4 w-4" />
                      {t("errorActionNewSession")}
                    </Button>
                  )}
                </div>
              )}
            </div>
          </div>
          {activityRow}
        </div>
      </SessionViewerHost>
    )
  }

  const thread = (
    // The "查看会话" drawers are hosted HERE, not in the cards that offer them:
    // those live in virtua's rows and take their drawer down with them when
    // they scroll out of the buffer. This is the nearest ancestor that owns
    // the virtualizer instead of sitting inside it — and it covers the
    // inline SubAgentOverlay's rows too. (The Session Details side panel's
    // sub-agent rows sit in another tree and bring their own host.)
    <SessionViewerHost>
      <div
        ref={selectionBoxRef}
        className="chat-motion-scope relative flex h-full min-h-0 flex-col"
      >
        <MessageThread
          className="flex-1 min-h-0"
          resize={
            !chatAnimations || snapOnReveal
              ? "instant"
              : shouldUseSmoothResize
                ? "smooth"
                : undefined
          }
        >
          <AutoScrollOnSend signal={sendSignal} />
          {/* A notification click asked for this session's latest message
          (see lib/scroll-to-latest-intent): answered once the transcript is
          active and its history is in, never on a plain tab switch. */}
          <ScrollToLatestOnRequest
            conversationId={conversationId}
            dbConversationId={session?.dbConversationId ?? null}
            active={isActive}
            ready={!detailLoading && threadItems.length > 0}
          />
          <VirtualizedMessageThread
            items={threadItems}
            getItemKey={getThreadItemKey}
            renderItem={renderThreadItem}
            emptyState={emptyState}
            scrollApiRef={scrollApiRef}
            hasOlder={hasOlderTurns}
            isLoadingOlder={loadingOlderTurns}
            onLoadOlder={handleLoadOlder}
            loadOlderLabel={t("loadEarlier")}
            loadingOlderLabel={t("loadingEarlier")}
            prependEpoch={session?.olderTurnsPrependEpoch ?? 0}
            prependScopeKey={conversationId}
            onViewportTopChange={navDemanded ? setViewportTop : undefined}
            header={threadHeader}
            footer={threadFooter}
          />
          {/* Stacked, not overlapping: both pin to the thread's bottom centre,
          so the scroll button steps up while the pill is showing. */}
          <MessageThreadScrollButton
            className={pendingOutOfTurnContent ? "bottom-16" : undefined}
          />
          {pendingOutOfTurnContent && (
            <Button
              className="absolute bottom-4 left-[50%] translate-x-[-50%] gap-1.5 rounded-full bg-background/90 shadow-sm hover:bg-muted/90"
              disabled={detailLoading}
              onClick={handleLoadOutOfTurnContent}
              size="sm"
              type="button"
              variant="outline"
            >
              {detailLoading ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <RefreshCw className="size-3.5" />
              )}
              {t("loadBackgroundActivity")}
            </Button>
          )}
          {findOpen && (
            <FindInChatBar
              query={findQuery}
              onQueryChange={setFindQuery}
              count={findMatchCount}
              index={activeFindHit ? Math.min(findHit, findMatchCount - 1) : 0}
              onNext={
                findMatchCount > 0
                  ? () => {
                      setFindHit((h) => (h + 1) % findMatchCount)
                      setFindJump((n) => n + 1)
                    }
                  : () => {}
              }
              onPrev={
                findMatchCount > 0
                  ? () => {
                      setFindHit(
                        (h) => (h - 1 + findMatchCount) % findMatchCount
                      )
                      setFindJump((n) => n + 1)
                    }
                  : () => {}
              }
              onClose={findClose}
            />
          )}
        </MessageThread>
        {activityRow}
        {/* Overlay stack pinned to the inline-start edge (top-left in LTR,
        top-right in RTL). A flex column keeps the order stable regardless of
        each panel's expand/collapse height: the plan panel first — only where
        the plan has no side panel to go to (see `insightsInSidebar`) — then
        the Running panel (everything running for the session, the list the
        sidebar's indicator reads), on every transcript: it is also where a
        background task is stopped and an item's card is found. Empty panels
        render null and collapse out. Positioning lives here (not in the child
        overlays); the chips are "bullets" — flat on the start side (flush to
        the pinned edge), rounded on the end side — that expand toward the
        inline-end on hover. Logical `start-0` + `items-start` keep the anchor
        and the bullet on the same side, so the whole stack mirrors cleanly in
        RTL. */}
        <div className="pointer-events-none absolute start-0 top-4 z-20 flex max-w-[min(22rem,calc(100%-2rem))] flex-col items-start gap-2">
          {!insightsInSidebar && (
            <AgentPlanOverlay
              key={agentPlanOverlayKey}
              message={liveMessage ?? null}
              entries={historicalPlanEntries}
              planKey={historicalPlanKey}
              defaultExpanded={false}
              isStreaming={connStatus === "prompting"}
            />
          )}
          <SubAgentOverlay
            key={`running-${conversationId}`}
            background={background}
            asyncTasks={asyncTasks}
            onStopAsyncTask={onStopAsyncTask}
            locate={locateRunningItem}
            onJumpToToolCall={jumpToToolCall}
            outcomeOf={runningOutcome}
          />
        </div>
        <CheckableSelectionBubble
          containerRef={selectionBoxRef}
          isVisible={isVisible}
          onQuote={onQuoteSelection}
          renderAskComposer={renderAskComposer}
          onSaveAsNote={onSaveNoteSelection}
          resolveCheck={resolveCheck}
        />
      </div>
    </SessionViewerHost>
  )

  return (
    <MarkdownImageProvider rootPath={resolvedImageRoot}>
      <ModelLabelProvider value={modelLabel}>
        <TranscriptAgentTypeProvider value={agentType}>
          <TranscriptConversationProvider value={transcriptConversationId}>
            <LiveToolCardsProvider value={toolCards}>
              <DelegationStatusIndexProvider value={delegationStatusIndex}>
                <MessageChecksProvider
                  conversationId={conversationId}
                  openInDrawer={checksOpenInDrawer}
                >
                  <RunningBackgroundAgentsProvider
                    value={runningBackgroundAgents}
                  >
                    <ReplyMediaThreadProvider replies={finishedReplies}>
                      <KnownInvocationsProvider value={knownInvocations}>
                        {thread}
                      </KnownInvocationsProvider>
                    </ReplyMediaThreadProvider>
                  </RunningBackgroundAgentsProvider>
                </MessageChecksProvider>
              </DelegationStatusIndexProvider>
            </LiveToolCardsProvider>
          </TranscriptConversationProvider>
        </TranscriptAgentTypeProvider>
      </ModelLabelProvider>
    </MarkdownImageProvider>
  )
}

/** The selection bubble, with "Check" for a sentence of a reply where the
 *  conversation's checks are offered (10.3). */
function CheckableSelectionBubble({
  resolveCheck,
  ...props
}: ComponentProps<typeof SelectionActionBubble> & {
  resolveCheck: (key: string) => Omit<CheckAsk, "quote"> | null
}) {
  const checks = useMessageChecks()
  const check = checks?.check
  const onCheck = useMemo(
    () =>
      check
        ? (text: string, from: Element) => {
            const key = from.getAttribute("data-check-key")
            const ask = key ? resolveCheck(key) : null
            if (ask) check({ ...ask, quote: text })
          }
        : undefined,
    [check, resolveCheck]
  )
  return <SelectionActionBubble {...props} onCheck={onCheck} />
}
