"use client"

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslations } from "next-intl"
import { isImeCompositionKey } from "@/lib/ime-composition"
import { Button } from "@/components/ui/button"
import {
  BookOpenText,
  Check,
  ChevronUp,
  ClipboardPaste,
  Clock,
  Copy,
  Lightbulb,
  MessageSquareText,
  Loader2,
  Play,
  Scissors,
  Send,
  Square,
  TextSelect,
  X,
  Zap,
} from "lucide-react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { cn, copyTextFromMenu } from "@/lib/utils"
import { useShortcutSettings } from "@/hooks/use-shortcut-settings"
import { useIsMac } from "@/hooks/use-is-mac"
import { useComposerAutoFocus } from "@/hooks/use-composer-auto-focus"
import {
  formatShortcutLabel,
  shortcutsConflict,
} from "@/lib/keyboard-shortcuts"
import { imageFilesFromClipboardApi } from "@/lib/clipboard-images"
import { toErrorMessage } from "@/lib/app-error"
import { isNoActiveTurnRejection } from "@/lib/turn-busy"
import { nextSendFailure } from "@/lib/send-failure"
import {
  newClientMessageId,
  type RequeueOptions,
} from "@/hooks/use-message-queue"
import {
  routeComposerSend,
  type ComposerSendRoute,
} from "@/lib/background-idle"
import { registerComposerBridge, textPromptDraft } from "@/lib/composer-bridge"
import { CONTINUE_SHORTCUT, continuePromptDraft } from "@/lib/continue-turn"
import { buildSteerPayload } from "@/lib/prompt-draft"
import {
  stepComposerHistory,
  type HistoryDirection,
} from "@/lib/composer-history"
import { ServerFileBrowserDialog } from "@/components/shared/server-file-browser-dialog"
import { toast } from "sonner"
import type {
  AgentSkillItem,
  AgentType,
  AvailableCommandInfo,
  ConversationDraft,
  PromptCapabilitiesInfo,
  PromptDraft,
  PromptInputBlock,
  PromptSuggestionInfo,
  SessionConfigOptionInfo,
  SessionModeInfo,
} from "@/lib/types"
import {
  mayAnswerSideQuestions,
  parseSideQuestionCommand,
  SIDE_QUESTION_COMMAND,
  withSideQuestionCommand,
} from "@/lib/side-question"
import {
  ATTACH_FILE_TO_SESSION_EVENT,
  ATTACH_PAGE_TO_SESSION_EVENT,
  ATTACH_SESSION_TO_SESSION_EVENT,
  ATTACH_SESSIONS_TO_SESSION_EVENT,
  APPEND_TEXT_TO_SESSION_EVENT,
  type AttachFileToSessionDetail,
  type AttachPageToSessionDetail,
  type AttachSessionToSessionDetail,
  type AttachSessionsToSessionDetail,
  type AppendTextToSessionDetail,
} from "@/lib/session-attachment-events"
import {
  ConversationContextBar,
  ConversationFolderBranchPicker,
  useConversationFolderBranchPickerVisible,
  type ConversationFolderPickerOverride,
} from "@/components/chat/conversation-context-bar"
import { ComposerContextUsage } from "@/components/chat/composer-context-usage"
import { ComposerConnectionStatus } from "@/components/chat/composer-connection-status"
import { SessionSettingsPicker } from "@/components/chat/session-settings-picker"
import { markPendingMode } from "@/lib/antigravity-bypass"
import {
  buildSessionSettings,
  type SessionSettingTarget,
} from "@/lib/session-settings"
import { useAgentSkills } from "@/hooks/use-agent-skills"
import { isPrimaryPointerCoarse } from "@/hooks/use-is-coarse-pointer"
import { useAgentVocabulary } from "@/hooks/use-agent-vocabulary"
import {
  clearMessageInputDraftV2,
  loadMessageInputDraftV2,
  saveMessageInputDraftV2,
  setLiveComposerContent,
} from "@/lib/message-input-draft"
import { sanitizeComposerDraftDoc } from "@/lib/composer-draft-sanitize"
import type { DraftSyncContent } from "@/lib/draft-sync"
import { useDraftSyncEnabled } from "@/lib/draft-sync-prefs"
import {
  conversationIdFromDraftKey,
  useConversationDraftSync,
} from "@/hooks/use-conversation-draft-sync"
import { DraftSyncNoticeBar } from "@/components/chat/draft-sync-notice"
import { rankByTextMatch } from "@/lib/fuzzy-text-match"
import {
  RichComposer,
  type RichComposerHandle,
} from "@/components/chat/composer/rich-composer"
import {
  composerLeafText,
  docToPromptBlocks,
  serializeDocToDisplayText,
  serializeDocToText,
} from "@/components/chat/composer/to-prompt-blocks"
import { textToInlineContent } from "@/components/chat/composer/plain-text-content"
import {
  isEmbeddedReferenceUri,
  stripEmbeddedReferences,
} from "@/components/chat/composer/reference-uri"
import {
  applyExpertReference,
  blankLineAfter,
  isComposerEmpty,
  prepareOwnLineInsert,
  restampExpertNames,
  restampSkillPrefixes,
} from "@/components/chat/composer/composer-commands"
import { useComposerChromeFocus } from "@/components/chat/composer/use-composer-chrome-focus"
import {
  composerBoxMinHeight,
  composerEditableMinHeight,
} from "@/components/chat/composer/composer-sizing"
import {
  buildKnownInvocations,
  commandToReference,
  diskSkillTrigger,
  skillMarkedCommands,
  skillsForMenu,
  skillToReference,
} from "@/components/chat/composer/invocation-reference"
import { CommandOptionLabel } from "@/components/chat/composer/command-option-label"
import { cutSelectionToClipboard } from "@/components/chat/composer/clipboard-actions"
import {
  ComposerTokenAction,
  composerTokenOpenTarget,
} from "@/components/chat/composer/composer-token-action"
import { selectTokenForContextMenu } from "@/components/chat/composer/token-selection"
import type { TextToken } from "@/lib/text-token-at"
import { insertSessionReferences } from "@/components/chat/composer/session-references"
import { sessionToSuggestion } from "@/components/chat/composer/suggestion/adapters"
import { editorHasReference } from "@/components/chat/composer/attachment-files"
import type { ReferenceAttrs } from "@/components/chat/composer/types"
import type { Editor, JSONContent } from "@tiptap/core"
import { useReferenceSearch } from "@/components/chat/composer/use-reference-search"
import { useComposerMentionLabels } from "@/components/chat/composer/use-composer-mention-labels"
import { ComposerAddMenu } from "@/components/chat/composer/composer-add-menu"
import { ComposerImageThumbnails } from "@/components/chat/composer/composer-image-thumbnails"
import { useComposerAttachments } from "@/components/chat/composer/use-composer-attachments"
import { useComposerShortcuts } from "@/components/chat/composer/use-composer-shortcuts"
import { useSaveToPrompts } from "@/components/chat/composer/use-save-to-prompts"
import { useTranslateSend } from "@/components/chat/composer/use-translate-send"
import { Keycap } from "@/components/chat/keycap"

/**
 * Payload pushed into the composer from outside (e.g. a welcome-page quick
 * action, or a quoted transcript selection). `skill`, when present, is prepended
 * as the leading invocation badge (serializes to `${prefix}${id}` as the first
 * token).
 */
export type ComposerInjectContent =
  | {
      text: string
      /** `expertId`: an expert's own id, where `id` is the name the agent
       *  sees it under (re-stamped when the agent changes). */
      skill?: { id: string; label: string; expertId?: string }
      /**
       * How `text` lands in the composer.
       *
       * - `"replace"` (default) swaps the whole document — the welcome
       *   quick-action behaviour, where the card's prompt IS the message.
       * - `"append"` keeps whatever the user has already drafted and adds
       *   `text` as a trailing block, caret after it. Used for quoting a
       *   message selection, which is only ever the *start* of what the user
       *   is about to write.
       */
      mode?: "replace" | "append"
      /** Files to attach after the text, by path on the machine the agent
       *  runs on — inline file badges, sent as resource links like a file
       *  picked from the tree. */
      files?: string[]
    }
  | {
      /**
       * A message this composer already let go of — a send the backend turned
       * away after the composer had cleared itself for it — as the blocks it
       * was sent as. It comes back whole, badges and images included, and
       * AFTER whatever the composer holds by then: usually nothing, but what
       * the user has started writing since is never replaced.
       */
      handBack: PromptInputBlock[]
    }

interface MessageInputProps {
  onSend: (draft: PromptDraft, modeId?: string | null) => void
  placeholder?: string
  defaultPath?: string
  disabled?: boolean
  autoFocus?: boolean
  onFocus?: () => void
  className?: string
  isPrompting?: boolean
  /**
   * Route a plain send to `onEnqueue`, as while prompting: the session is
   * still opening, so the message waits in the queue above the composer and
   * the queue sends it once the session is ready. Lets the user type and send
   * during a slow attach instead of watching a disabled composer.
   */
  queueSends?: boolean
  onCancel?: () => void
  modes?: SessionModeInfo[]
  configOptions?: SessionConfigOptionInfo[]
  /**
   * Appended to the Mode selector's current row, which the agent does not run
   * yet: Google Antigravity's Bypass permissions switch that waits for the
   * agent's restart ("after this turn", see `lib/antigravity-bypass`).
   */
  modePendingNote?: string | null
  modeLoading?: boolean
  configOptionsLoading?: boolean
  /**
   * A new chat with nothing to show in its selector row yet: no session of the
   * agent has described its options. The row says they come with the
   * connection, in place of the loading placeholder.
   */
  selectorsAwaitConnection?: boolean
  selectedModeId?: string | null
  onModeChange?: (modeId: string) => void
  onConfigOptionChange?: (configId: string, valueId: string) => void
  agentType?: AgentType | null
  availableCommands?: AvailableCommandInfo[] | null
  /**
   * The agent's command list is still on its way (the connection is being
   * established). The editor stays typable throughout, so `/` opens its panel
   * on a loading row instead of silently doing nothing, and fills in the moment
   * `availableCommands` lands.
   */
  commandsLoading?: boolean
  promptCapabilities: PromptCapabilitiesInfo
  attachmentTabId?: string | null
  /** Identity + switching for a composer that isn't in a tab (a canvas card).
   *  Passed straight to the folder picker below the composer; without it that
   *  picker falls back to the workspace's active tab. */
  folderPickerOverride?: ConversationFolderPickerOverride
  draftStorageKey?: string | null
  isActive?: boolean
  /** Paint the flowing active-session gradient on the composer border. Set only
   *  for the active tab while tiled across multiple sessions; a lone or
   *  non-tiled session keeps the plain default border. Independent of
   *  `isActive` (which still drives auto-focus/connect). */
  showActiveFlow?: boolean
  /** Park a draft in the queue above the composer. `holdUntilTurnEnd` marks a
   *  message queued on purpose while the turn is held open for background
   *  work: it waits for the turn to finish instead of being delivered the
   *  moment the agent is idle (see `lib/background-idle.ts`). */
  onEnqueue?: (
    draft: PromptDraft,
    modeId: string | null,
    opts?: RequeueOptions
  ) => void
  /**
   * The turn in flight is held open only for background work and a message
   * can be delivered into it right now (`canDeliverIntoHeldTurn`): the agent
   * is idle. Enter then delivers the draft through {@link onDeliverNow}
   * instead of queueing it, and the primary button reads "Send"; the queue
   * stays one click away as "Queue until the turn ends".
   */
  heldTurnReady?: boolean
  /** Deliver the draft into the held turn (native `_session/steering`, which
   *  reaches the idle agent at once). Same contract as {@link onSteer}:
   *  resolve = delivered (clear the draft); a `NoActiveTurn` rejection means
   *  the turn ended in the meantime and the draft goes to the queue, which
   *  sends it right away; any other failure queues it for the turn's end. */
  onDeliverNow?: (
    text: string,
    blocks?: PromptInputBlock[],
    clientId?: string
  ) => Promise<void>
  /**
   * The conversation can take a Continue (`canOfferContinue`): the agent has
   * replied and the session is idle, or idle with background work holding its
   * turn open. The composer then shows a Continue button beside its send
   * action — while its box is empty — and binds ⌘/Ctrl+Enter to it. Continue
   * sends `CONTINUE_PROMPT` through exactly the route Enter would take in
   * this state: a normal send, a delivery into the held turn, or the queue.
   */
  canContinue?: boolean
  /**
   * Continue offered before the session is ready (see `lib/pending-actions`):
   * a click hands it to `onToggle`, which queues it to run once the session
   * is, instead of sending; while it waits (`pending`) the button spins and
   * says so, and a second click — or Esc, which the host handles — takes it
   * back. Absent once the session is ready.
   */
  continueBeforeReady?: ContinueBeforeReady | null
  /** Id of the queue item being edited — the stable key for (re)hydration, so
   *  switching between two items with identical display text still reloads. */
  editingItemId?: string | null
  editingDraftText?: string | null
  /**
   * The queued message's full `draft.blocks`, when editing a queue item. Lets
   * the composer restore inline reference badges + attachments (not just text);
   * falls back to {@link editingDraftText} when absent.
   */
  editingDraftBlocks?: PromptInputBlock[] | null
  isEditingQueueItem?: boolean
  onSaveQueueEdit?: (draft: PromptDraft) => void
  onCancelQueueEdit?: () => void
  /** Send the draft into the RUNNING turn over the session's live-feedback
   *  channel (see {@link steerChannel}). Present only on sessions with a
   *  working delivery channel — when absent, the prompting branch renders its
   *  historical Stop-only form. `text` is the recorded/display form; `blocks`
   *  carries the full draft whenever it holds more than plain text (image
   *  attachments, file badges), encoded exactly like a normal send. Awaited:
   *  resolve = recorded (clear the draft); reject = failure, where a turn-end
   *  `NoActiveTurn` race falls back to the queue and anything else keeps the
   *  draft. */
  onSteer?: (
    text: string,
    blocks?: PromptInputBlock[],
    clientId?: string
  ) => Promise<void>
  /** Which channel {@link onSteer} rides (`useSessionFeedback().channel`).
   *  Picks the honest copy for the mid-turn action: `native` = inserted into
   *  the turn immediately, `pull` = recorded as a note the agent reads on its
   *  next `check_user_feedback` call. Defaults to `pull` — the weaker promise
   *  — so a caller that wires `onSteer` and forgets this understates delivery
   *  rather than claiming an insert that never happened (same reason
   *  `FeedbackDialog.channel` defaults to `pull`). */
  steerChannel?: "native" | "pull"
  /** Open the live-feedback dialog (from the "+" menu). When omitted the entry
   *  is hidden (feature off). */
  onAddFeedback?: () => void
  /** Grey out the live-feedback "+" entry when a note can't be sent right now
   *  (no active turn / agent lacks the tool). */
  feedbackAddDisabled?: boolean
  /**
   * The current session's user prompts, oldest first — the ArrowUp/ArrowDown
   * recall history. A GETTER rather than an array on purpose: prompts are
   * append-only and the runtime store updates on every streaming token, so a
   * reactive prop would recompute (and re-render the composer) per token for a
   * list that is only read when the user presses Up/Down. Absent for a surface
   * with no session, or a brand-new one — which then simply has no history.
   */
  getSentHistory?: () => string[]
  injectContent?: ComposerInjectContent | null
  onInjectConsumed?: () => void
  /**
   * Publish this composer under this key (its tab's id) for the rest of the
   * window (`lib/composer-bridge`): the right-hand panel's prepared prompts
   * are sent through it, by the route Enter would take, and put into it for
   * editing. Only a session's own composer sets it.
   */
  composerBridgeKey?: string
  /**
   * `/btw` side questions (see `lib/side-question`), present only on a session
   * that can answer one. The composer offers `/btw` in its `/` menu and hands
   * a `/btw …` message here instead of sending it: it never goes to the agent
   * as a prompt, into the message queue or into the running turn. An empty
   * question (a bare `/btw`) reopens the answers.
   */
  onSideQuestion?: (question: string) => void
  /** The side-question panel is open: Esc in the composer closes it. */
  sideQuestionOpen?: boolean
  onCloseSideQuestion?: () => void
  /**
   * The prompt Claude Code predicts the user sends next, shown as ghost text
   * while the composer is empty. Tab takes it into the composer; typing hides
   * it; a send drops it.
   */
  promptSuggestion?: PromptSuggestionInfo | null
  /** The ghost text was on screen (reported once per prediction). */
  onPromptSuggestionShown?: (id: number) => void
  /** Tab took the prediction into the composer. */
  onPromptSuggestionAccepted?: (id: number) => void
  /**
   * Give the composer box the roomier floor, for the welcome (new-conversation)
   * input; active and historical conversations keep the compact default. Owned
   * here rather than passed as a `min-h-*` in `className` because the box's
   * floor and the editable area's are two halves of one number, and only this
   * component knows the action row that separates them.
   */
  tall?: boolean
}

// Non-image files attach as inline file badges in the editor (like `@`-file
// references), not as out-of-band chips. A file with a real `file://` path uses
// that uri directly (it serializes to a ResourceLink and round-trips through the
// draft doc untouched). A path-less file (a local-desktop paste/drop carrying
// inline bytes — an embedded resource or a `data:` link) can't live in the doc,
// so its badge carries an inert `codeg://embedded/…` display uri
// (`buildEmbeddedReferenceUri`) while the real bytes-bearing block is held in the
// `embeddedPayloadsRef` map keyed by that uri. `docToPromptBlocks` drops the
// embedded badge from the prose; `buildDraft` appends the mapped block for every
// embedded badge still in the document. The `codeg://` scheme is never a real
// path (no collision with a genuine attachment) and survives the transcript's
// sanitize/harden pipeline, so it renders as an inert file badge, not a blocked
// link — see {@link buildEmbeddedReferenceUri} / {@link isEmbeddedReferenceUri}.

/** A shared draft's document, when it is one this composer can load (a
 *  ProseMirror doc root); anything else falls back to the draft's text. */
function isComposerDoc(value: unknown): value is JSONContent {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { type?: unknown }).type === "doc"
  )
}

/** See `MessageInputProps.continueBeforeReady`. */
export interface ContinueBeforeReady {
  /** A Continue is waiting for the session. */
  pending: boolean
  /** Queue a Continue, or take back the waiting one. */
  onToggle: () => void
}

/** How long after a Continue a second press is ignored (see `handleContinue`). */
const CONTINUE_REPEAT_GUARD_MS = 1500

/** The notice for a send held while the agent is still responding (see
 *  `handleSend`), under one id: pressing Enter into the hold again updates the
 *  toast on screen instead of stacking another copy of it. */
const HELD_WHILE_RESPONDING_TOAST = "composer-held-while-responding"

/** Why a `/btw` stayed in the composer instead of being asked. */
type SideQuestionRefusal = "unsupported" | "notReady" | "queueEdit"

/** What each {@link SideQuestionRefusal} says, under
 *  `Folder.chat.messageInput`. */
const SIDE_QUESTION_REFUSAL_LABEL = {
  unsupported: "btwUnsupported",
  notReady: "btwNotReady",
  queueEdit: "btwQueueEdit",
} as const satisfies Record<SideQuestionRefusal, string>

function SelectorLoadingChip({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground">
      <span className="h-1.5 w-1.5 rounded-full bg-primary animate-pulse" />
      <span>{label}</span>
    </div>
  )
}

/**
 * What a new chat's selector row says while no session of its agent has
 * described the options yet (the first chat ever with that agent): they come
 * with the connection. Plain muted text at the settings chip's height —
 * nothing is blocked meanwhile, and it is replaced by the chip the moment the
 * settings exist.
 */
function SelectorAwaitConnectionNote({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="selectors-await-connection"
      className="flex h-6 shrink-0 items-center px-1 text-xs text-muted-foreground"
    >
      <span className="truncate">{label}</span>
    </div>
  )
}

export function MessageInput({
  onSend,
  placeholder,
  defaultPath,
  disabled = false,
  autoFocus = false,
  onFocus,
  className,
  isPrompting = false,
  queueSends = false,
  onCancel,
  modes,
  configOptions,
  modePendingNote = null,
  modeLoading = false,
  configOptionsLoading = false,
  selectorsAwaitConnection = false,
  selectedModeId,
  onModeChange,
  onConfigOptionChange,
  agentType,
  availableCommands,
  commandsLoading = false,
  promptCapabilities,
  attachmentTabId,
  folderPickerOverride,
  draftStorageKey,
  isActive = false,
  showActiveFlow = false,
  onEnqueue,
  heldTurnReady = false,
  onDeliverNow,
  canContinue = false,
  continueBeforeReady = null,
  editingItemId,
  editingDraftText,
  editingDraftBlocks,
  isEditingQueueItem = false,
  onSaveQueueEdit,
  onCancelQueueEdit,
  onSteer,
  steerChannel = "pull",
  onAddFeedback,
  feedbackAddDisabled,
  injectContent,
  onInjectConsumed,
  composerBridgeKey,
  getSentHistory,
  onSideQuestion,
  sideQuestionOpen = false,
  onCloseSideQuestion,
  promptSuggestion = null,
  onPromptSuggestionShown,
  onPromptSuggestionAccepted,
  tall = false,
}: MessageInputProps) {
  const t = useTranslations("Folder.chat.messageInput")
  const tQueue = useTranslations("Folder.chat.messageQueue")
  // Kept as a separate binding from `t` so its call sites — exclusively
  // upload / attachment toasts — read as a single coherent group when
  // scanning the file. Same namespace, no extra runtime cost.
  const tAttach = useTranslations("Folder.chat.messageInput")
  // Skills read from disk feed the menu only for an agent that does not
  // advertise them itself: Codex under `$` (its native command set is very
  // small), Antigravity and OpenCode under `/` beside their commands (their
  // ACP servers list only commands, never a skill), and custom agents under `/`
  // from the skill directories their user declared (codeg cannot know what an
  // arbitrary ACP server advertises). Every other built-in agent surfaces its
  // skills through ACP `availableCommands`, so a disk scan would only repeat
  // them — skip it.
  const skillTrigger = diskSkillTrigger(agentType)
  // Pass the working dir so we see both global skills and folder-scoped
  // project skills (e.g. `{folder}/.codex/skills`). Without this, users
  // only ever saw global skills in the `$` autocomplete.
  const availableSkills = useAgentSkills(
    skillTrigger ? (agentType ?? null) : null,
    defaultPath ?? null
  )
  const skillPrefix = agentType === "codex" ? "$" : "/"
  // The `/` menu's commands: the agent's own, plus `/btw` on a session that
  // answers side questions (codeg's entry — the agent does not list it).
  const sideQuestionsOffered = onSideQuestion != null
  const menuCommands = useMemo(
    () =>
      sideQuestionsOffered
        ? withSideQuestionCommand(availableCommands, {
            name: SIDE_QUESTION_COMMAND,
            description: t("btwDescription"),
            input_hint: t("btwHint"),
          })
        : availableCommands,
    [sideQuestionsOffered, availableCommands, t]
  )
  // Exactly what the `/`·`$` menu below can offer. Seeding or pasting text turns
  // a bare `/cmd`·`$skill` token into a badge only when it is on this list, so
  // prose the agent has no command for stays prose.
  const knownInvocations = useMemo(
    () => buildKnownInvocations(menuCommands, availableSkills, skillPrefix),
    [menuCommands, availableSkills, skillPrefix]
  )
  // The hydration effects below read the list through this ref inside their
  // deferred frame, never from their dependency array. `buildKnownInvocations`
  // mints a fresh Set whenever the agent re-advertises (and on every render for
  // a host that passes `availableCommands={conn.availableCommands ?? []}`), and
  // those effects claim a one-shot guard synchronously but do the restore in a
  // rAF whose cleanup cancels it: a new identity landing in that gap would
  // cancel the frame and then bail on the already-claimed guard, dropping the
  // draft entirely. Reading it late is also the more accurate answer — it is
  // whatever the agent advertises at the moment the content is actually seeded.
  const knownInvocationsRef = useRef(knownInvocations)
  useEffect(() => {
    knownInvocationsRef.current = knownInvocations
  }, [knownInvocations])
  const { shortcuts } = useShortcutSettings()
  const effectiveDraftStorageKey = draftStorageKey ?? null
  const resolvedPlaceholder = placeholder ?? t("askAnything")
  const editorRef = useRef<RichComposerHandle>(null)
  // Whether the user (or a focus the composer took itself) has put the caret
  // somewhere in this editor. Until then its selection is wherever the editor
  // started it, which says nothing about where text should go.
  const caretPlacedRef = useRef(false)
  // The message is being translated, to be sent then (see `useTranslateSend`):
  // no other way to send it goes meanwhile.
  const translatingRef = useRef(false)
  // Prompt-history navigation. `historyRef` is seeded from `getSentHistory`
  // lazily, the first time the user steps into history, so a session that never
  // uses it pays nothing.
  const historyRef = useRef<string[]>([])
  const historyIndexRef = useRef<number | null>(null)
  const historyDraftRef = useRef<{
    json: JSONContent | null
    text: string
  } | null>(null)
  // True while the history itself writes the document, so the resulting
  // onChange is not mistaken for a user edit that ends navigation.
  const applyingHistoryRef = useRef(false)
  // A conversation switch ends navigation: the recalled entries and the stashed
  // draft belong to the session that was on screen. The next Up re-seeds from
  // the new session's own prompts.
  useEffect(() => {
    historyIndexRef.current = null
    historyDraftRef.current = null
    historyRef.current = []
  }, [effectiveDraftStorageKey])
  const containerRef = useRef<HTMLDivElement>(null)
  // The editor owns the content now; this mirror of its empty state drives the
  // send button and `hasSendableContent`.
  const [composerEmpty, setComposerEmpty] = useState(true)
  // Why a `/btw` the user just tried to send stayed in the composer (see
  // `takeSideQuestion`): shown under the editor until the text changes, for
  // the draft it was said about (a host that reuses this composer for another
  // conversation does not carry it over).
  const [sideQuestionRefusalState, setSideQuestionRefusalState] = useState<{
    reason: SideQuestionRefusal
    draftKey: string | null
  } | null>(null)
  const sideQuestionRefusal =
    sideQuestionRefusalState?.draftKey === effectiveDraftStorageKey
      ? sideQuestionRefusalState.reason
      : null
  // The prediction a send went past: hidden at once, before the turn's start
  // clears it for every client (see `promptSuggestion`).
  const [dismissedSuggestionId, setDismissedSuggestionId] = useState<
    number | null
  >(null)
  // Flips true once the RichComposer's async (immediatelyRender:false) editor has
  // mounted, so the hydration effect can use the imperative handle.
  const [composerReady, setComposerReady] = useState(false)

  const syncComposerEmpty = useCallback(() => {
    const ed = editorRef.current?.getEditor()
    setComposerEmpty(ed ? isComposerEmpty(ed) : true)
  }, [])

  // What this composer holds that its saved draft may not show yet — typing
  // inside the save debounce, image attachments (never saved), a file still
  // being read or uploaded — reported per draft key for the tab store, which
  // reads it before tidying a "blank" draft tab away. An intake is reported
  // the moment it starts; the rest once React has committed it (below).
  const composerId = useId()
  const reportIntakeStart = useCallback(() => {
    if (!effectiveDraftStorageKey) return
    setLiveComposerContent(
      effectiveDraftStorageKey,
      `${composerId}:intake`,
      true
    )
  }, [composerId, effectiveDraftStorageKey])

  // Attachments (images → thumbnail strip, files → inline badges) and the "+"
  // menu's insertable shortcuts. Both are shared with the to-do task composers,
  // so paste/drop/pick and the skill/quick-message entries behave identically
  // wherever a prompt is written.
  const attach = useComposerAttachments({
    editorRef,
    containerRef,
    disabled,
    promptCapabilities,
    attachmentTabId,
    defaultPath,
    logLabel: "MessageInput",
    onIntakeStart: reportIntakeStart,
  })
  const {
    attachments,
    embeddedPayloadsRef,
    clearAttachments,
    hasUploadingImage,
    hydrateFromBlocks,
    imagePromptBlocks,
    appendResourceAttachments,
  } = attach
  const menuShortcuts = useComposerShortcuts({
    editorRef,
    agentType: agentType ?? null,
    onAfterInsert: syncComposerEmpty,
    logLabel: "MessageInput",
  })

  // Whether the async Clipboard read API is usable here. It's absent in
  // non-secure web deployments served over HTTP/LAN (see installClipboardFallback
  // in lib/utils, which only shims writeText), so the composer's custom
  // right-click "Paste" can't work there. When false we keep the radix context
  // menu disabled and let the browser's native menu through — its Paste still
  // works over the editable text. Resolved on the client after mount so SSR and
  // the first client render agree (no hydration mismatch on the trigger).
  const [clipboardReadSupported, setClipboardReadSupported] = useState(false)
  // Snapshotted when the custom right-click menu opens: whether the editor holds
  // a non-empty selection, which gates the Cut/Copy items. Read from the editor's
  // ProseMirror state (not the DOM Selection) so it stays correct after the radix
  // menu takes focus.
  const [contextSelectionActive, setContextSelectionActive] = useState(false)
  // The token the last right click landed on, selected before the menu opened
  // so every item below acts on it. Null when the pointer found nothing to act
  // on (whitespace, the chrome around the text); cleared when the menu closes.
  const [contextToken, setContextToken] = useState<TextToken | null>(null)
  const isPromptingRef = useRef(isPrompting)
  const hydratedRef = useRef(false)
  // Tracks the last queue-item id hydrated, so a re-edit of the *same* item
  // doesn't clobber the user's in-progress changes — keyed on id, not display
  // text (two attachment-only items share the text "Attached 1 attachment").
  const prevEditingItemIdRef = useRef<string | null>(null)
  // Bridge so the early `onChange` handler can call the editor-driven slash
  // detection that is defined further down (after the slash state).
  const detectSlashTriggerRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    isPromptingRef.current = isPrompting
  }, [isPrompting])

  useEffect(() => {
    // navigator.clipboard is undefined at runtime in non-secure contexts even
    // though the DOM types claim it is always present, so guard with typeof.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- browser-only read after mount keeps static-export hydration consistent
    setClipboardReadSupported(
      typeof navigator !== "undefined" &&
        typeof navigator.clipboard?.readText === "function"
    )
  }, [])

  // Localized group headings + panel chrome for the `@` mention panel.
  const {
    groupLabels: referenceGroupLabels,
    uiLabels: mentionUiLabels,
    primaryAssistantName,
  } = useComposerMentionLabels()

  // Live data sources for the unified `@` mention panel. Pre-warmed only while
  // this composer is the active one (`enabled`). Referentially stable.
  const referenceSearch = useReferenceSearch({
    defaultPath: defaultPath ?? null,
    enabled: isActive,
    labels: referenceGroupLabels,

    primaryAssistantName,
  })

  // Debounced v2 draft persistence. We snapshot the Tiptap *document* (JSON, not
  // Markdown) ~300ms after the last change so inline reference badges survive a
  // reload — a Markdown round-trip would downgrade them to plain links.
  const draftSaveTimerRef = useRef<number | null>(null)
  /** Persist (or clear) the draft from the document as it stands right now. */
  const writeDraftNow = useCallback(() => {
    const ed = editorRef.current
    if (!ed || !effectiveDraftStorageKey) return
    if (ed.isEmpty()) {
      clearMessageInputDraftV2(effectiveDraftStorageKey)
    } else {
      saveMessageInputDraftV2(
        effectiveDraftStorageKey,
        stripEmbeddedReferences(ed.getJSON())
      )
    }
  }, [effectiveDraftStorageKey])
  const scheduleDraftSave = useCallback(() => {
    if (typeof window === "undefined") return
    if (!effectiveDraftStorageKey || isEditingQueueItem) return
    if (draftSaveTimerRef.current != null) {
      window.clearTimeout(draftSaveTimerRef.current)
    }
    draftSaveTimerRef.current = window.setTimeout(() => {
      draftSaveTimerRef.current = null
      writeDraftNow()
    }, 300)
  }, [effectiveDraftStorageKey, isEditingQueueItem, writeDraftNow])
  /**
   * Land a *pending* debounced save immediately, before something other than
   * the user replaces the document. A save scheduled by the keystrokes that
   * preceded a prompt recall would otherwise fire ~300ms later — after the
   * recall — and store the recalled prompt in place of the draft it replaced.
   */
  const flushDraftSave = useCallback(() => {
    if (typeof window === "undefined") return
    if (draftSaveTimerRef.current == null) return
    window.clearTimeout(draftSaveTimerRef.current)
    draftSaveTimerRef.current = null
    writeDraftNow()
  }, [writeDraftNow])

  useEffect(() => {
    return () => {
      if (draftSaveTimerRef.current != null && typeof window !== "undefined") {
        window.clearTimeout(draftSaveTimerRef.current)
      }
    }
  }, [])

  // One-time hydration once the editor is ready: a queue-edit payload, else a v2
  // draft document (or a legacy v1 Markdown draft migrated forward). Guarded so
  // it never re-runs and clobbers later user edits.
  useEffect(() => {
    if (!composerReady || hydratedRef.current) return
    hydratedRef.current = true
    if (!editorRef.current) return
    // Bookkeeping stays synchronous so the sibling re-hydrate effect below sees
    // the claimed item and doesn't double-hydrate; only the editor mutation is
    // deferred to the next frame. Restoring a draft/queue payload that contains
    // a reference badge inserts a React NodeView, which @tiptap/react renders
    // with a synchronous flushSync() — running that here in the effect body
    // trips React's "flushSync from inside a lifecycle method" warning.
    if (
      isEditingQueueItem &&
      (editingDraftBlocks != null || editingDraftText != null)
    ) {
      prevEditingItemIdRef.current = editingItemId ?? null
    }
    const raf = requestAnimationFrame(() => {
      const ed = editorRef.current
      if (!ed) return
      if (
        isEditingQueueItem &&
        (editingDraftBlocks != null || editingDraftText != null)
      ) {
        const editor = ed.getEditor()
        if (editingDraftBlocks && editingDraftBlocks.length > 0 && editor) {
          // Full fidelity: restore inline badges + images from the blocks.
          hydrateFromBlocks(
            editor,
            editingDraftBlocks,
            knownInvocationsRef.current
          )
        } else if (editingDraftText != null) {
          ed.setText(editingDraftText)
        }
      } else if (effectiveDraftStorageKey) {
        const loaded = loadMessageInputDraftV2(effectiveDraftStorageKey)
        if (loaded?.kind === "doc") {
          ed.setDoc(loaded.doc)
        } else if (loaded?.kind === "legacyMarkdown") {
          ed.setText(loaded.markdown)
        }
      }
      const editor = ed.getEditor()
      setComposerEmpty(editor ? isComposerEmpty(editor) : true)
    })
    return () => cancelAnimationFrame(raf)
  }, [
    composerReady,
    isEditingQueueItem,
    editingItemId,
    editingDraftText,
    editingDraftBlocks,
    effectiveDraftStorageKey,
    hydrateFromBlocks,
  ])

  // The caret lands in the composer whenever the user goes to this chat (and,
  // from somewhere useless, when its window comes back to the front) — the
  // moment the editor exists, without waiting for the ACP connection: the
  // editor is always editable (sends are gated in `handleSend`), during a reply
  // too, where typing queues. So neither `disabled` nor `isPrompting` gates it,
  // and a connect or a reply finishing never yanks the keyboard back here.
  // `composerReady` because `immediatelyRender: false` builds the editor a tick
  // after mount. Called after the hydration effect so its frame runs after the
  // draft's setContent, landing the caret at the end of a restored draft.
  //
  // Skipped on a coarse pointer, where focusing the editor raises the soft
  // keyboard over the transcript: each of these moments the user is more
  // likely reading than typing. Tapping the composer still focuses it, so the
  // keyboard comes up on demand. The pointer kind is read when the focus would
  // happen, not subscribed to: every open tab keeps its composer mounted, so a
  // subscription would cost each one a listener and a re-render.
  const focusComposerAtEnd = useCallback(() => {
    if (isPrimaryPointerCoarse()) return
    editorRef.current?.focus({ preventScroll: true })
  }, [])
  useComposerAutoFocus(containerRef, {
    active: isActive,
    ready: composerReady,
    focus: focusComposerAtEnd,
  })

  // Re-hydrate when the user (re)edits a *different* queue item after the
  // initial mount hydration above. Keyed on the item id (not display text) so
  // switching between two items with identical text still reloads.
  useEffect(() => {
    if (
      isEditingQueueItem &&
      editingItemId != null &&
      editingItemId !== prevEditingItemIdRef.current
    ) {
      prevEditingItemIdRef.current = editingItemId
      // Same flushSync deferral as the hydration effect above: hydrateFromBlocks
      // can insert reference-badge NodeViews (synchronous @tiptap/react
      // flushSync). Mutation + focus run next frame, off the commit phase.
      const raf = requestAnimationFrame(() => {
        const editor = editorRef.current?.getEditor()
        if (editingDraftBlocks && editingDraftBlocks.length > 0 && editor) {
          hydrateFromBlocks(
            editor,
            editingDraftBlocks,
            knownInvocationsRef.current
          )
        } else if (editingDraftText != null) {
          editorRef.current?.setText(editingDraftText)
        }
        setComposerEmpty(editor ? isComposerEmpty(editor) : true)
        editorRef.current?.focus()
      })
      return () => cancelAnimationFrame(raf)
    } else if (!isEditingQueueItem) {
      prevEditingItemIdRef.current = null
    }
  }, [
    isEditingQueueItem,
    editingItemId,
    editingDraftText,
    editingDraftBlocks,
    hydrateFromBlocks,
  ])

  // Draft sync (`lib/draft-sync.ts`): an existing conversation's draft follows
  // the user to this server's other clients — the iPhone, a remote window, a
  // browser — and theirs comes here. Text only; attachments stay on this
  // device. Bound after the restore above, so the server's draft is weighed
  // against the one this device kept.
  const [draftSyncEnabled] = useDraftSyncEnabled()
  // The saved conversation this composer writes for (none for a new chat).
  const conversationId = conversationIdFromDraftKey(effectiveDraftStorageKey)
  // True while another device's draft is being written into the editor: that
  // write is not the user typing, so it is not saved back to the server.
  const applyingRemoteDraftRef = useRef(false)
  const readDraftForSync = useCallback((): DraftSyncContent | null => {
    const ed = editorRef.current
    if (!ed || !ed.getEditor()) return null
    if (ed.isEmpty()) return { text: "", doc: null }
    return { text: ed.getText(), doc: stripEmbeddedReferences(ed.getJSON()) }
  }, [])
  const applyRemoteDraft = useCallback(
    (draft: ConversationDraft) => {
      const ed = editorRef.current
      if (!ed) return
      applyingRemoteDraftRef.current = true
      try {
        if (draft.text === "") {
          ed.clear()
        } else if (isComposerDoc(draft.doc)) {
          ed.setDoc(sanitizeComposerDraftDoc(draft.doc))
        } else {
          ed.setText(draft.text)
        }
      } finally {
        applyingRemoteDraftRef.current = false
      }
      // A recalled prompt on screen is replaced: navigation ends.
      historyIndexRef.current = null
      historyDraftRef.current = null
      syncComposerEmpty()
    },
    [syncComposerEmpty]
  )
  const draftSync = useConversationDraftSync({
    conversationId,
    enabled: draftSyncEnabled,
    ready: composerReady,
    paused: isEditingQueueItem,
    readLocal: readDraftForSync,
    applyRemote: applyRemoteDraft,
  })
  const {
    localChanged: draftSyncLocalChanged,
    sent: draftSyncSent,
    takeRemote: takeRemoteDraft,
    keepLocal: keepLocalDraft,
  } = draftSync

  useEffect(() => {
    if (!injectContent || !composerReady) return
    const payload = injectContent
    // Defer the editor mutation to the next frame. Inserting the skill badge
    // creates a React NodeView, which @tiptap/react renders with a synchronous
    // flushSync(); doing that here in the effect body runs flushSync during
    // React's commit phase and trips the "flushSync was called from inside a
    // lifecycle method" warning. Scheduling it out of the commit phase is the
    // same rAF pattern the hydration effects above use. onInjectConsumed fires
    // inside the frame so the synchronous body never flips injectContent → null
    // and lets the cleanup cancel our own rAF before it runs.
    const raf = requestAnimationFrame(() => {
      const handle = editorRef.current
      if ("handBack" in payload) {
        // Added after whatever the composer holds, never in its place. The
        // restore's edits reach `handleComposerChange` like typing does, so
        // the stored draft the send cleared is written again too.
        const editor = handle?.getEditor()
        if (editor) {
          hydrateFromBlocks(
            editor,
            payload.handBack,
            knownInvocationsRef.current,
            { append: true }
          )
          setComposerEmpty(isComposerEmpty(editor))
        }
      } else if (handle) {
        if (payload.mode === "append") {
          // Land at the end of whatever is already drafted, separated by a blank
          // line so a Markdown block (the quote) is never glued onto the tail of
          // the user's own sentence. `focus()` places the caret at end-of-doc
          // first: the user was interacting with the transcript, so the editor's
          // remembered selection is stale and could be anywhere.
          const editor = handle.getEditor()
          const existing = editor ? serializeDocToText(editor.state.doc) : ""
          handle.focus()
          handle.insertTextAtCursor(
            `${blankLineAfter(existing)}${payload.text}\n\n`
          )
          if (payload.files?.length) {
            appendResourceAttachments(payload.files, { atCaret: true })
          }
        } else {
          handle.setText(payload.text)
          // Prepend the skill as the leading invocation badge, so the sent
          // message opens with `${prefix}${id}`.
          if (payload.skill) {
            const editor = handle.getEditor()
            if (editor) {
              applyExpertReference(editor, {
                refType: "skill",
                id: payload.skill.id,
                label: payload.skill.label,
                uri: null,
                meta: {
                  invocationPrefix: skillPrefix,
                  scope: "expert",
                  ...(payload.skill.expertId
                    ? { expertId: payload.skill.expertId }
                    : {}),
                },
              })
            }
          }
          if (payload.files?.length) {
            appendResourceAttachments(payload.files)
          }
          handle.focus()
        }
        setComposerEmpty(false)
      }
      onInjectConsumed?.()
    })
    return () => cancelAnimationFrame(raf)
  }, [
    injectContent,
    composerReady,
    skillPrefix,
    onInjectConsumed,
    appendResourceAttachments,
    hydrateFromBlocks,
  ])

  // A skill / expert badge freezes its invocation prefix (`$` for Codex, `/`
  // elsewhere) at insert time. On the welcome page users routinely click a
  // quick-skill card while the default agent is selected and only then switch to
  // Codex via the picker below — the badge would keep its `/` and Codex would
  // parse the leading `/skill` as a slash command and reject the turn. Re-stamp
  // the existing skill badges whenever the effective prefix changes so the
  // leading invocation always matches the selected agent (ACP slash commands
  // carry no scope and stay `/`). rAF-deferred like the sibling editor-mutation
  // effects to stay off React's commit phase — the badge NodeView re-renders via
  // a synchronous flushSync().
  // An expert's name goes with the agent too: a Harness plugin installed
  // whole gives it as `superpowers:<id>` to one agent, as `<id>` to another.
  const expertInvocation = menuShortcuts.expertInvocation
  useEffect(() => {
    if (!composerReady) return
    const raf = requestAnimationFrame(() => {
      const editor = editorRef.current?.getEditor()
      if (editor) {
        restampSkillPrefixes(editor, skillPrefix)
        restampExpertNames(editor, expertInvocation)
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [skillPrefix, expertInvocation, composerReady])

  const handleComposerChange = useCallback(() => {
    // The history's own writes are not edits. They must not end navigation, and
    // they must not be saved as the draft: overwriting the stored draft with a
    // recalled prompt would lose what the user had typed if they closed the tab
    // without stepping back down. An actual edit falls into the branch below
    // and saves normally.
    if (!applyingHistoryRef.current) {
      if (historyIndexRef.current !== null) {
        historyIndexRef.current = null
        historyDraftRef.current = null
      }
      scheduleDraftSave()
      // Another device's draft landing here is saved locally (above) but is
      // not news for the server.
      if (!applyingRemoteDraftRef.current) draftSyncLocalChanged()
    }
    syncComposerEmpty()
    if (!applyingRemoteDraftRef.current) detectSlashTriggerRef.current?.()
    setSideQuestionRefusalState(null)
  }, [syncComposerEmpty, scheduleDraftSave, draftSyncLocalChanged])

  // Arrow-key prompt history. RichComposer only calls this from the document
  // edge, so the caret keeps moving line by line inside a multi-line entry. A
  // step lands on the edge it travelled FROM — the top for older, the bottom
  // for newer — so pressing the same key again keeps going. Editing ends the
  // navigation (see `handleComposerChange`); re-entry always starts at the
  // newest prompt. Returns true to consume the key.
  const handleHistoryKeyDown = useCallback(
    (direction: HistoryDirection): boolean => {
      // Queue-edit mode owns the composer's content: recalling a chat prompt
      // would replace the queued message being edited.
      if (isEditingQueueItem) return false
      if (direction === "older" && historyIndexRef.current === null) {
        // Fresh navigation: seed here so a prompt sent since the last one is
        // included, then stash the box before the first recall replaces it.
        historyRef.current = getSentHistory?.() ?? []
      }
      const step = stepComposerHistory(
        historyRef.current,
        historyIndexRef.current,
        direction
      )
      if (step.action === "none") {
        // Keep the key while a navigation is open; with nothing to recall, let
        // it fall through to the editor's caret movement.
        return historyIndexRef.current !== null
      }
      if (step.enters) {
        historyDraftRef.current = {
          json: editorRef.current?.getJSON() ?? null,
          text: editorRef.current?.getText() ?? "",
        }
        // A save the typing just before this keypress scheduled would fire
        // ~300ms from now, AFTER the recall, and persist the recalled prompt
        // as the draft. Land it on the document it was scheduled for instead —
        // the stash above only lives in memory, so storage is what survives a
        // tab switch made while a recalled prompt is on screen.
        flushDraftSave()
      }
      applyingHistoryRef.current = true
      if (step.action === "show") {
        editorRef.current?.setText(step.text ?? "")
      } else {
        const draft = historyDraftRef.current
        if (draft?.json) editorRef.current?.setDoc(draft.json)
        else editorRef.current?.setText(draft?.text ?? "")
        historyDraftRef.current = null
      }
      // Land on the edge we travelled from, so the SAME key keeps stepping.
      editorRef.current
        ?.getEditor()
        ?.commands.focus(direction === "older" ? "start" : "end")
      applyingHistoryRef.current = false
      historyIndexRef.current = step.index
      return true
    },
    [flushDraftSave, getSentHistory, isEditingQueueItem]
  )

  const handleComposerReady = useCallback(() => {
    setComposerReady(true)
  }, [])

  // Localised HERE, once, at the source: the settings chip, its accessible
  // name and every control in its popover all read these arrays, so one pass
  // covers them all. Non-DeepSeek agents get their arrays back unchanged,
  // identity included, so the memos below do not churn.
  const vocabulary = useAgentVocabulary(agentType)
  const availableModes = useMemo(
    () => vocabulary.modes(modes ?? []),
    [modes, vocabulary]
  )
  const availableConfigOptions = useMemo(
    () =>
      markPendingMode(
        vocabulary.configOptions(configOptions ?? []),
        modePendingNote
      ),
    [configOptions, vocabulary, modePendingNote]
  )
  const hasConfigOptions = availableConfigOptions.length > 0
  const hasModes = availableModes.length > 0

  const effectiveModeId = useMemo(() => {
    if (!hasModes) return null
    if (
      selectedModeId &&
      availableModes.some((mode) => mode.id === selectedModeId)
    ) {
      return selectedModeId
    }
    return availableModes[0]?.id ?? null
  }, [hasModes, selectedModeId, availableModes])
  const showModeSelector =
    hasModes && Boolean(effectiveModeId) && !hasConfigOptions
  const showSelectorsAwaitConnection =
    selectorsAwaitConnection && !hasConfigOptions && !showModeSelector
  const showModeLoading =
    modeLoading &&
    !hasConfigOptions &&
    !showModeSelector &&
    !showSelectorsAwaitConnection
  const showConfigLoading =
    configOptionsLoading && !hasConfigOptions && !showSelectorsAwaitConnection
  const showSelectorsLoading = showConfigLoading || showModeLoading
  const hasAnySelector =
    hasConfigOptions ||
    showModeSelector ||
    showSelectorsLoading ||
    showSelectorsAwaitConnection
  const hasFolderBranchPicker = useConversationFolderBranchPickerVisible(
    attachmentTabId,
    folderPickerOverride
  )
  const folderBranchPickerAttached = hasFolderBranchPicker
  const imageAttachments = attach.imageAttachments
  const hasAttachments = attachments.length > 0
  const hasSendableContent = !composerEmpty || hasAttachments
  // The committed half of the report above: what the composer holds, and
  // whether an intake is still in flight (once it settles, what it brought is
  // already in `hasSendableContent` here). `intakeRevision` re-runs this after
  // every intake, even one that started and settled within one render batch,
  // where `intakePending` reads false both times.
  const { intakePending, intakeRevision } = attach
  useEffect(() => {
    if (!effectiveDraftStorageKey) return
    const intakeId = `${composerId}:intake`
    setLiveComposerContent(
      effectiveDraftStorageKey,
      composerId,
      hasSendableContent
    )
    setLiveComposerContent(effectiveDraftStorageKey, intakeId, intakePending)
    return () => {
      setLiveComposerContent(effectiveDraftStorageKey, composerId, false)
      setLiveComposerContent(effectiveDraftStorageKey, intakeId, false)
    }
  }, [
    composerId,
    effectiveDraftStorageKey,
    hasSendableContent,
    intakePending,
    intakeRevision,
  ])

  // ── Slash command autocomplete ──
  //
  // The slash list shows the agent's own `availableCommands` verbatim —
  // experts are advertised as commands and now appear here alongside the
  // rest. An agent that does not advertise its skills also gets the ones read
  // from disk (experts are symlinked skills, so they surface there too): Codex
  // on a `$`-triggered list, because its native command set is very small, and
  // Antigravity after its commands on `/`.
  const [slashMenuOpen, setSlashMenuOpen] = useState(false)
  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0)
  // The trigger char (`/` for agent commands, `$` for Codex skills) and the
  // typed filter token, both derived from the editor caret by
  // `detectSlashTrigger` rather than from a raw string offset.
  const [slashTriggerChar, setSlashTriggerChar] = useState<"/" | "$" | null>(
    null
  )
  const [slashFilter, setSlashFilter] = useState("")
  const slashCommands = useMemo(() => menuCommands ?? [], [menuCommands])
  // Read off the full list, not the filtered one, so typing never moves the
  // rows' icon column in or out.
  const skillCommandNames = useMemo(
    () => skillMarkedCommands(slashCommands),
    [slashCommands]
  )
  const filteredSlashCommands = useMemo(() => {
    if (!slashMenuOpen || slashCommands.length === 0) return []
    if (slashTriggerChar !== "/") return []
    return rankByTextMatch(slashFilter, slashCommands, (cmd) => cmd.name)
  }, [slashMenuOpen, slashCommands, slashTriggerChar, slashFilter])
  const filteredSlashSkills = useMemo(() => {
    // Disk skills are listed only under the trigger their agent invokes them by.
    if (!skillTrigger || slashTriggerChar !== skillTrigger) return []
    if (!slashMenuOpen || availableSkills.length === 0) return []
    return rankByTextMatch(
      slashFilter,
      skillsForMenu(availableSkills, slashCommands, skillTrigger),
      (skill) => skill.name,
      (skill) => skill.id
    )
  }, [
    slashMenuOpen,
    availableSkills,
    slashCommands,
    skillTrigger,
    slashTriggerChar,
    slashFilter,
  ])
  const slashAutocompleteCount =
    filteredSlashCommands.length + filteredSlashSkills.length
  // `/` is fed by the agent's own command list, which only exists once the
  // connection is up — so while it is being established the panel shows a
  // loading row rather than nothing at all. Disk skills (Codex's `$` list,
  // Antigravity's `/` rows) never wait on a connection.
  const slashLoading =
    slashMenuOpen &&
    slashTriggerChar === "/" &&
    commandsLoading &&
    slashCommands.length === 0
  // Whether the panel is actually on screen — it renders for either rows or the
  // loading row, and that is also what makes it own the editor's nav keys.
  const slashMenuVisible =
    slashMenuOpen && (slashAutocompleteCount > 0 || slashLoading)

  // ── Prompt suggestion (ghost text) ──
  //
  // Claude Code's predicted next prompt, drawn in the empty composer. Only
  // where a prompt could be typed and sent from scratch: nothing typed or
  // attached, no turn running, no queue item open, no menu over it.
  const ghostSuggestion =
    promptSuggestion &&
    promptSuggestion.text.trim() !== "" &&
    promptSuggestion.id !== dismissedSuggestionId &&
    composerEmpty &&
    !hasAttachments &&
    !isPrompting &&
    !disabled &&
    !isEditingQueueItem &&
    !slashMenuVisible
      ? promptSuggestion
      : null
  const ghostSuggestionId = ghostSuggestion?.id ?? null
  // Reported once per prediction, and only from the tab in front: a hidden
  // tab's composer shows nothing to anyone.
  const shownSuggestionIdRef = useRef<number | null>(null)
  useEffect(() => {
    if (ghostSuggestionId == null || !isActive) return
    if (shownSuggestionIdRef.current === ghostSuggestionId) return
    shownSuggestionIdRef.current = ghostSuggestionId
    onPromptSuggestionShown?.(ghostSuggestionId)
  }, [ghostSuggestionId, isActive, onPromptSuggestionShown])
  // Tab: the prediction becomes the composer's text, caret at its end, for
  // the user to send or change.
  const acceptGhostSuggestion = useCallback((): boolean => {
    const handle = editorRef.current
    if (!ghostSuggestion || !handle) return false
    handle.setText(ghostSuggestion.text)
    handle.focus()
    syncComposerEmpty()
    onPromptSuggestionAccepted?.(ghostSuggestion.id)
    return true
  }, [ghostSuggestion, syncComposerEmpty, onPromptSuggestionAccepted])

  // Keep the highlighted row inside the current result window. As the user
  // types and the filter narrows, the previously-highlighted index can point
  // past the end of the merged list (commands + experts), which would make
  // Enter/Tab a silent no-op. Clamp back to the last available row whenever
  // the count changes. Adjusted during render so no frame (and no key handler)
  // ever sees the out-of-range index.
  if (
    slashAutocompleteCount > 0 &&
    slashSelectedIndex >= slashAutocompleteCount
  ) {
    setSlashSelectedIndex(slashAutocompleteCount - 1)
  }

  // Keep the highlighted row visible inside the popup when keyboard navigation
  // pushes it past the scroll viewport. Without this the cursor silently runs
  // off the rendered area when the filtered list overflows `max-h`.
  const slashMenuListRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // Nothing to keep in view while the panel holds only its loading row.
    if (!slashMenuOpen || slashAutocompleteCount === 0) return
    const container = slashMenuListRef.current
    if (!container) return
    // Rows by their marker, not by child position: the loading row can sit
    // above them (an agent's disk skills show while its commands still load).
    const el =
      container.querySelectorAll<HTMLElement>("[data-slash-row]")[
        slashSelectedIndex
      ]
    if (!el) return
    const elTop = el.offsetTop
    const elBottom = elTop + el.offsetHeight
    const viewTop = container.scrollTop
    const viewBottom = viewTop + container.clientHeight
    if (elTop < viewTop) {
      container.scrollTop = elTop
    } else if (elBottom > viewBottom) {
      container.scrollTop = elBottom - container.clientHeight
    }
  }, [slashMenuOpen, slashSelectedIndex, slashAutocompleteCount])

  // ── Editor-driven `/` (commands, plus Antigravity's and OpenCode's skills)
  // and `$` (Codex skills) trigger detection ──
  // The `@` mention panel is now owned by RichComposer; this only handles the
  // runtime-command menus. We inspect the text before the collapsed caret in the
  // current block: a `/` (any agent) or `$` (Codex) at the start or right after
  // whitespace, and not inside inline code / a code block, opens the menu.
  const detectSlashTrigger = useCallback(() => {
    const editor = editorRef.current?.getEditor()
    const close = () => {
      setSlashMenuOpen(false)
      setSlashTriggerChar(null)
    }
    if (!editor) return close()
    const { selection } = editor.state
    if (!selection.empty) return close()
    if (editor.isActive("code") || editor.isActive("codeBlock")) return close()
    const { $from } = selection
    const before = $from.parent.textBetween(
      0,
      $from.parentOffset,
      undefined,
      " "
    )
    const regex =
      skillTrigger === "$" ? /(^|\s)([/$])(\S*)$/ : /(^|\s)(\/)(\S*)$/
    const match = before.match(regex)
    if (!match) return close()
    const trigger = match[2] as "/" | "$"
    // Only a commands-only `/` is gated here. Its source is the agent's own
    // command list, which exists only once the connection is up — so an empty
    // list means "nothing to show" unless the connection is still coming, where
    // the panel opens on a loading row instead. A trigger that also lists disk
    // skills (Codex's `$`, Antigravity's and OpenCode's `/`) is deliberately
    // ungated: `useAgentSkills` reports an in-flight scan as an empty list, so
    // closing on empty would strand a trigger typed before the scan lands. Left
    // open, the panel simply stays hidden until the skills arrive and then fills
    // itself in — no second keystroke needed.
    if (
      trigger === "/" &&
      skillTrigger !== "/" &&
      slashCommands.length === 0 &&
      !commandsLoading
    ) {
      return close()
    }
    setSlashTriggerChar(trigger)
    setSlashFilter(match[3])
    setSlashSelectedIndex(0)
    setSlashMenuOpen(true)
  }, [slashCommands.length, commandsLoading, skillTrigger])

  useEffect(() => {
    detectSlashTriggerRef.current = detectSlashTrigger
  }, [detectSlashTrigger])

  useEffect(() => {
    if (!showModeSelector) return
    if (!effectiveModeId || !onModeChange) return
    if (effectiveModeId !== selectedModeId) {
      onModeChange(effectiveModeId)
    }
  }, [showModeSelector, effectiveModeId, selectedModeId, onModeChange])

  const handleModeSelect = useCallback(
    (modeId: string) => {
      onModeChange?.(modeId)
    },
    [onModeChange]
  )

  // Close the runtime-command menu and clear the trigger.
  const closeSlashMenu = useCallback(() => {
    setSlashMenuOpen(false)
    setSlashTriggerChar(null)
  }, [])

  // Replace the live `/`-or-`$` token immediately before the caret with
  // an inline reference badge (+ a trailing space unless one already follows),
  // then close the menu. Used by both the command (`/`) and disk-skill (`$` for
  // Codex, `/` for Antigravity) selections — the badge serializes back to its
  // literal `/cmd` / `$skill` token on send (see invocation-reference /
  // referenceToMarkdown).
  const replaceTriggerWithReference = useCallback(
    (ref: ReferenceAttrs) => {
      const editor = editorRef.current?.getEditor()
      if (!editor) return
      const { $from } = editor.state.selection
      const before = $from.parent.textBetween(
        0,
        $from.parentOffset,
        undefined,
        " "
      )
      const match = before.match(/(^|\s)([/$])(\S*)$/)
      const charAfter =
        $from.parentOffset < $from.parent.content.size
          ? $from.parent.textBetween(
              $from.parentOffset,
              $from.parentOffset + 1,
              undefined,
              " "
            )
          : ""
      const suffix = charAfter && /\s/.test(charAfter) ? "" : " "
      let chain = editor.chain().focus()
      if (match) {
        // Remove the live `/…` / `$…` token before the caret.
        const tokenLen = match[2].length + match[3].length
        chain = chain.deleteRange({ from: $from.pos - tokenLen, to: $from.pos })
      }
      chain = chain.insertReference(ref)
      if (suffix) chain = chain.insertContent(suffix)
      chain.run()
      closeSlashMenu()
    },
    [closeSlashMenu]
  )

  const handleSlashSelect = useCallback(
    (cmd: AvailableCommandInfo) => {
      replaceTriggerWithReference(commandToReference(cmd))
    },
    [replaceTriggerWithReference]
  )

  // Codex uses `$<id>`, other agents `/<id>` — matching the trigger prefix.
  const handleSkillAutocompleteSelect = useCallback(
    (skill: AgentSkillItem) => {
      replaceTriggerWithReference(skillToReference(skill, skillPrefix))
    },
    [replaceTriggerWithReference, skillPrefix]
  )

  // Plain-text rendering of the editor's current selection, for the right-click
  // Cut/Copy. Read straight from ProseMirror state (stable while the radix menu
  // holds DOM focus). Uses the same leaf mapping as send serialization
  // (`composerLeafText`: reference badges → their inline token, hard breaks →
  // newlines) so a copied selection reads back exactly like what is sent.
  const selectionPlainText = useCallback((editor: Editor): string => {
    const { from, to } = editor.state.selection
    if (from >= to) return ""
    return editor.state.doc.textBetween(from, to, "\n", composerLeafText)
  }, [])

  // The radix menu traps focus until it closes, so the clipboard write is
  // deferred (see copyTextFromMenu) — otherwise the non-secure execCommand
  // fallback can't focus its scratch textarea. Copy never mutates the document,
  // so a failed write loses nothing; we still surface it (the native menu was
  // suppressed) so the user can fall back to the keyboard.
  const handleContextCopy = useCallback(async () => {
    const editor = editorRef.current?.getEditor()
    if (!editor) return
    const text = selectionPlainText(editor)
    if (!text) return
    if (!(await copyTextFromMenu(text))) {
      toast.error(t("clipboardWriteFailed"))
    }
  }, [selectionPlainText, t])

  const handleContextCut = useCallback(async () => {
    if (disabled) return
    const editor = editorRef.current?.getEditor()
    if (!editor) return
    // Capture the range up front so the post-write delete targets exactly what
    // was copied. Cut is atomic: the deferred clipboard write can fail in a
    // non-secure context, so the range is removed only once the write succeeds —
    // otherwise the selection is kept and the failure is surfaced (no data loss).
    const { from, to } = editor.state.selection
    await cutSelectionToClipboard({
      text: selectionPlainText(editor),
      copy: copyTextFromMenu,
      remove: () => editor.chain().focus().deleteRange({ from, to }).run(),
      onWriteFailed: () => toast.error(t("clipboardWriteFailed")),
    })
  }, [disabled, selectionPlainText, t])

  const handleContextSelectAll = useCallback(() => {
    if (disabled) return
    const editor = editorRef.current?.getEditor()
    if (!editor) return
    editor.chain().focus().selectAll().run()
  }, [disabled])

  // A right click over the text picks up the token under the pointer first — an
  // address, a link, a path, a word — and selects it, so Cut/Copy and the
  // token's own row act on it without the user highlighting anything by hand. A
  // click inside a live selection leaves that selection alone, as a native text
  // field does. Capture phase because both menus read the selection as they
  // open: radix's on the way back up, and the native one (which takes over
  // wherever the custom menu is disabled) right after. Clicks on the chrome
  // around the editor — the action bar, the padding — are left alone; there is
  // no text under those to mean anything.
  const handleComposerContextMenu = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const editor = editorRef.current?.getEditor()
      const target = event.target
      const overText =
        editor && target instanceof Node && editor.view.dom.contains(target)
      if (!editor || !overText) {
        setContextToken(null)
        return
      }
      setContextToken(
        selectTokenForContextMenu(editor, event.clientX, event.clientY)
      )
    },
    []
  )

  // Opening the custom right-click menu: snapshot whether there's a selection
  // (gates Cut/Copy — the token selection above has usually just made one) and
  // refresh the quick-messages list. The editor keeps its selection while the
  // menu is open (`InactiveSelectionHighlight` keeps it painted too), so an
  // insert lands back where the right click was. Note the token selection makes
  // that an insert OVER the token: Paste and a quick message replace the
  // highlighted run, the way typing over any selection does.
  const handleContextMenuOpenChange = useCallback(
    (open: boolean) => {
      if (!open) {
        setContextToken(null)
        return
      }
      const editor = editorRef.current?.getEditor()
      setContextSelectionActive(editor ? !editor.state.selection.empty : false)
      menuShortcuts.refreshQuickMessages()
    },
    [menuShortcuts]
  )

  // Plain-text ("paste without formatting") paste, shared by the custom
  // right-click menu item and the Ctrl/⌘+Shift+V shortcut. Reads only the
  // clipboard's `text/plain` and inserts it verbatim via `pasteText` (no
  // Markdown/HTML re-parsing), so it strips any formatting a keyboard Ctrl+V
  // would preserve. The native context menu only appears over the
  // contenteditable text, so the blank chrome had no paste affordance — this
  // reproduces the shortcut everywhere in the box. Reading the clipboard happens
  // inside the menu-click / keydown user gesture, so the async Clipboard API has
  // the activation it needs.
  const pasteFromClipboard = useCallback(async () => {
    if (disabled) return
    const editor = editorRef.current?.getEditor()
    if (!editor) return
    // The async clipboard read can be blocked at call time even though the API
    // exists (denied permission, browser policy), so track that: with the native
    // menu (and its Paste) suppressed to show this one, a silent failure would
    // leave the user with no feedback and no fallback.
    let readBlocked = false
    // Started before anything is awaited, so it still runs inside the gesture.
    const textRead = (async () => {
      try {
        return (await navigator.clipboard.readText()) ?? ""
      } catch {
        // Permission denied / unsupported / no activation — fall through to the
        // image path (a textless clipboard may still hold a screenshot).
        readBlocked = true
        return ""
      }
    })()
    // Files copied in Finder / Explorer reach the text API only as their
    // names: attach the files themselves instead, as a keyboard paste does.
    if (await attach.appendClipboardFiles()) return
    const text = await textRead
    if (text) {
      // Route through ProseMirror's own text paste so newlines, marks and the
      // editor's paste pipeline behave exactly like a keyboard paste.
      editor.view.focus()
      editor.view.pasteText(text)
      return
    }
    // No text — try a pasted image (screenshot), mirroring `handlePasteFiles`.
    try {
      const imageFiles = await imageFilesFromClipboardApi()
      if (imageFiles.length > 0) {
        await attach.appendFilesFromInput(imageFiles)
        return
      }
    } catch (error) {
      console.error("[MessageInput] context menu paste failed:", error)
      readBlocked = true
    }
    // Nothing landed. A blocked read leaves no visible result and no native menu
    // to retry from, so point the user at the keyboard shortcut. A merely empty
    // clipboard (read succeeded, returned "") stays a silent no-op as before.
    if (readBlocked) {
      toast.error(t("pasteUnavailable"))
    }
  }, [disabled, attach, t])
  // Content is on its way from the first clipboard read on: counted as an
  // intake, so draft tidying never takes this composer for blank meanwhile.
  const handleContextPaste = useCallback(async () => {
    if (disabled) return
    const settle = attach.beginIntake()
    try {
      await pasteFromClipboard()
    } finally {
      settle()
    }
  }, [attach, disabled, pasteFromClipboard])

  // Bridges the composer's Ctrl/⌘+Shift+V key to the plain-text paste above.
  // Returns whether the shortcut was consumed: when disabled or when the async
  // clipboard read is available we take over (return true) so the composer
  // suppresses the browser's native rich paste; in a non-secure context (no
  // `readText`) we return false so the browser's own "paste and match style"
  // still works. The read runs inside this keydown gesture, so its activation
  // is preserved.
  const handlePlainPasteShortcut = useCallback((): boolean => {
    if (disabled) return true
    if (!clipboardReadSupported) return false
    void handleContextPaste()
    return true
  }, [disabled, clipboardReadSupported, handleContextPaste])

  useEffect(() => {
    if (!attachmentTabId) return

    const handleAttachFile = (event: Event) => {
      const customEvent = event as CustomEvent<AttachFileToSessionDetail>
      if (!customEvent.detail) return
      if (customEvent.detail.tabId !== attachmentTabId) return
      const { path, range } = customEvent.detail
      // Drop the badge at the composer's current caret rather than the end, so
      // "add to chat" / "add file to chat" land where the user left off.
      if (range) {
        attach.appendFileRangeAttachment(path, range, { atCaret: true })
      } else {
        attach.appendResourceAttachments([path], { atCaret: true })
      }
    }

    window.addEventListener(ATTACH_FILE_TO_SESSION_EVENT, handleAttachFile)
    return () => {
      window.removeEventListener(ATTACH_FILE_TO_SESSION_EVENT, handleAttachFile)
    }
  }, [attach, attachmentTabId])

  // Sidebar "add to session": drop a session mention badge — the very same
  // reference the `@` panel's Sessions group inserts — at the caret. Deduped by
  // uri like the file badges, so repeated menu clicks can't stack the same
  // `codeg://session/<id>` twice; the focus still lands in the composer either
  // way so the user sees where the badge went.
  useEffect(() => {
    if (!attachmentTabId) return

    const handleAttachSession = (event: Event) => {
      const customEvent = event as CustomEvent<AttachSessionToSessionDetail>
      if (!customEvent.detail) return
      if (customEvent.detail.tabId !== attachmentTabId) return
      const editor = editorRef.current?.getEditor()
      if (!editor) return
      const { reference } = sessionToSuggestion(customEvent.detail.conversation)
      if (
        reference.uri &&
        editorHasReference(editor, "session", reference.uri)
      ) {
        editor.commands.focus()
        return
      }
      editor.chain().focus().insertReference(reference).insertContent(" ").run()
    }

    window.addEventListener(
      ATTACH_SESSION_TO_SESSION_EVENT,
      handleAttachSession
    )
    return () => {
      window.removeEventListener(
        ATTACH_SESSION_TO_SESSION_EVENT,
        handleAttachSession
      )
    }
  }, [attachmentTabId])

  // Sessions selected in the sidebar, dropped on this chat or added from
  // there: their badges in one go, where they were dropped in the text, else
  // at the caret (at the end while nobody has placed one).
  useEffect(() => {
    if (!attachmentTabId) return

    const handleAttachSessions = (event: Event) => {
      const { detail } = event as CustomEvent<AttachSessionsToSessionDetail>
      if (detail?.tabId !== attachmentTabId) return
      const editor = editorRef.current?.getEditor()
      if (!editor) return
      insertSessionReferences(editor, detail.conversations, {
        point: detail.point,
        atEnd: !caretPlacedRef.current,
      })
      // Read by the sender the moment `dispatchEvent` returns.
      detail.accepted = true
    }

    window.addEventListener(
      ATTACH_SESSIONS_TO_SESSION_EVENT,
      handleAttachSessions
    )
    return () => {
      window.removeEventListener(
        ATTACH_SESSIONS_TO_SESSION_EVENT,
        handleAttachSessions
      )
    }
  }, [attachmentTabId])

  // Built-in browser "send to chat": an element the person picked, a
  // screenshot, the console. The block is page content — the backend already
  // capped it and headed it "data, not instructions" — and it rides the same
  // path a path-less pasted file takes: an inline badge whose bytes live in
  // `embeddedPayloadsRef` until send. The badge also carries the page's
  // address, so the message it is sent in can list the page under the bubble
  // the way it does when read back from the agent's record. An agent that does
  // not take embedded context gets the block as prose instead of silently
  // getting nothing; the picture goes through the ordinary image path, which
  // is capability-driven on its own.
  useEffect(() => {
    if (!attachmentTabId) return

    const handleAttachPage = (event: Event) => {
      const customEvent = event as CustomEvent<AttachPageToSessionDetail>
      const detail = customEvent.detail
      if (!detail) return
      if (detail.tabId !== attachmentTabId) return
      const editor = editorRef.current?.getEditor()
      if (!editor) return
      if (detail.text) {
        if (promptCapabilities.embedded_context) {
          attach.insertFileReferences(
            [
              {
                name: detail.label,
                ref: detail.uri,
                realBlock: {
                  type: "resource",
                  uri: detail.uri,
                  mime_type: "text/markdown",
                  text: detail.text,
                  blob: null,
                },
              },
            ],
            { atCaret: true }
          )
        } else {
          // As LITERAL text, node by node: `insertContent(string)` parses its
          // argument as HTML, and this block quotes the page's own markup —
          // which would be parsed away, or would turn a `<span data-reference>`
          // the page wrote into a real composer badge.
          const needsSpace = editorRef.current?.isEmpty() === false
          editor
            .chain()
            .focus("end")
            .insertContent(
              textToInlineContent(`${needsSpace ? "\n\n" : ""}${detail.text}`)
            )
            .run()
        }
      }
      if (detail.image) void attach.appendFilesFromInput([detail.image])
      // Read by the sender the moment `dispatchEvent` returns.
      detail.accepted = true
    }

    window.addEventListener(ATTACH_PAGE_TO_SESSION_EVENT, handleAttachPage)
    return () => {
      window.removeEventListener(ATTACH_PAGE_TO_SESSION_EVENT, handleAttachPage)
    }
  }, [attach, attachmentTabId, promptCapabilities.embedded_context])

  useEffect(() => {
    if (!attachmentTabId) return

    const handleAppendText = (event: Event) => {
      const customEvent = event as CustomEvent<AppendTextToSessionDetail>
      if (!customEvent.detail) return
      if (customEvent.detail.tabId !== attachmentTabId) return
      const appendText = customEvent.detail.text
      const editor = editorRef.current?.getEditor()
      if (!editor) return
      // Append at the very end, separated by a space when the document isn't
      // empty (and doesn't already end in whitespace).
      const ed = editorRef.current
      const needsSpace = ed != null && !ed.isEmpty()
      editor
        .chain()
        .focus("end")
        .insertContent(`${needsSpace ? " " : ""}${appendText}`)
        .run()
    }

    window.addEventListener(APPEND_TEXT_TO_SESSION_EVENT, handleAppendText)
    return () => {
      window.removeEventListener(APPEND_TEXT_TO_SESSION_EVENT, handleAppendText)
    }
  }, [attachmentTabId])

  const buildDraft = useCallback((): PromptDraft | null => {
    const editor = editorRef.current?.getEditor()
    // Authoritative prefix normalization at the send boundary. A skill / expert
    // badge freezes its `$`/`/` trigger at insert time and the agent can change
    // afterward; the agent-change effect re-stamps live, but doing it here too —
    // synchronously, before both the sent blocks and the display prose read the
    // doc — guarantees the wire text matches the current agent regardless of any
    // timing/ordering (Codex needs `$skill`, not the slash-command `/skill`).
    // Cheap: one small-doc walk, and no dispatch when nothing is stale.
    if (editor) {
      restampSkillPrefixes(editor, skillPrefix)
      restampExpertNames(editor, expertInvocation)
    }
    // Inline badges + prose → text/resource_link blocks (file mentions become
    // first-class ResourceLinks; agent/session/commit/skill stay inline text;
    // embedded badges are dropped here and re-added below from the payload map).
    const blocks: PromptInputBlock[] = editor ? docToPromptBlocks(editor) : []
    // Display/queue text is the SAME serialization as the sent prose, differing
    // only in that it KEEPS embedded-attachment badges inline (their real bytes
    // are appended below as a separate block; the send text drops the synthetic
    // uri, but the sender must still see the file they attached). For every other
    // kind of content it is byte-identical to what is sent, so the queue chip /
    // optimistic bubble can't diverge from the actual prose.
    const displayProse = editor
      ? serializeDocToDisplayText(editor.state.doc).trim()
      : ""
    // Append the real bytes-bearing block for every embedded-attachment badge
    // still present in the document, looked up by its `codeg://embedded/…` uri.
    // Walking the live doc (rather than a swap pass over a stored draft) means a
    // deleted badge's stale map entry is simply never emitted, and an undo that
    // resurrects a badge re-emits it — no pruning, and no orphan uri can leak.
    if (editor) {
      editor.state.doc.descendants((node) => {
        if (
          node.type.name === "reference" &&
          typeof node.attrs?.uri === "string" &&
          isEmbeddedReferenceUri(node.attrs.uri)
        ) {
          const real = embeddedPayloadsRef.current.get(node.attrs.uri)
          if (real) blocks.push(real)
        }
        return true
      })
    }
    if (blocks.length === 0 && attachments.length === 0) return null

    // `attachments` holds only images now — files live inline as badges above.
    // The wire encoding is capability-driven inside the hook (native `image`
    // block vs embedded `resource` blob), so an agent that advertises
    // `image: false` but `embedded_context: true` still receives the bytes it
    // accepts.
    blocks.push(...imagePromptBlocks())

    const displayText =
      displayProse ||
      `Attached ${attachments.length} attachment${attachments.length > 1 ? "s" : ""}`
    return { blocks, displayText }
  }, [
    attachments,
    skillPrefix,
    expertInvocation,
    imagePromptBlocks,
    embeddedPayloadsRef,
  ])

  // Clear the editor + attachments after a send / enqueue / save. Whatever
  // went (a queued message included) clears the shared draft on every device;
  // a queue-edit save leaves it alone (draft sync is paused meanwhile).
  const resetComposer = useCallback(() => {
    editorRef.current?.clear()
    setComposerEmpty(true)
    clearAttachments()
    closeSlashMenu()
    historyIndexRef.current = null
    historyDraftRef.current = null
    draftSyncSent()
  }, [clearAttachments, closeSlashMenu, draftSyncSent])

  // Save for later (`save_to_prompts`, ⌥↵ by default): the text goes to this
  // session's Prompts tab instead of the agent. Once it is stored, the
  // composer empties the way a send empties it — its stored draft and the
  // draft shared with the user's other devices go too — except for what a
  // saved prompt can't hold: the images stay, and so do pasted files with no
  // path (`keep`).
  const clearSavedToPrompts = useCallback(
    (keep: JSONContent | null) => {
      const handle = editorRef.current
      if (!handle) return
      if (keep) handle.setDoc(keep)
      else handle.clear()
      // That edit scheduled a save of what is left; nothing of the message is.
      if (draftSaveTimerRef.current != null) {
        window.clearTimeout(draftSaveTimerRef.current)
        draftSaveTimerRef.current = null
      }
      if (effectiveDraftStorageKey) {
        clearMessageInputDraftV2(effectiveDraftStorageKey)
      }
      syncComposerEmpty()
      closeSlashMenu()
      historyIndexRef.current = null
      historyDraftRef.current = null
      draftSyncSent()
    },
    [effectiveDraftStorageKey, syncComposerEmpty, closeSlashMenu, draftSyncSent]
  )
  const saveToPrompts = useSaveToPrompts({
    editorRef,
    conversationId,
    enabled: !isEditingQueueItem,
    imageCount: attachments.length,
    clearSaved: clearSavedToPrompts,
  })

  // `/btw …` is a side question, never a message: whatever the session is
  // doing, it does not go to the agent as a prompt, into the queue or into
  // the running turn. On a session that answers side questions it goes to
  // `onSideQuestion` and the text leaves the composer (an attachment stays:
  // it was put there for a message). Anywhere else — an agent that cannot
  // answer one, a session still connecting, a queued message being edited —
  // the text stays where it is and the composer says why nothing went. True
  // when the composer's text was a side question: every send path stops.
  const takeSideQuestion = useCallback((): boolean => {
    const editor = editorRef.current?.getEditor()
    if (!editor) return false
    const command = parseSideQuestionCommand(
      serializeDocToDisplayText(editor.state.doc)
    )
    if (!command) return false
    if (isEditingQueueItem || !onSideQuestion) {
      setSideQuestionRefusalState({
        reason: isEditingQueueItem
          ? "queueEdit"
          : mayAnswerSideQuestions(agentType) && (queueSends || disabled)
            ? "notReady"
            : "unsupported",
        draftKey: effectiveDraftStorageKey,
      })
      return true
    }
    setSideQuestionRefusalState(null)
    onSideQuestion(command.question)
    editorRef.current?.clear()
    setComposerEmpty(true)
    closeSlashMenu()
    historyIndexRef.current = null
    historyDraftRef.current = null
    if (effectiveDraftStorageKey) {
      clearMessageInputDraftV2(effectiveDraftStorageKey)
    }
    draftSyncSent()
    return true
  }, [
    onSideQuestion,
    isEditingQueueItem,
    agentType,
    queueSends,
    disabled,
    closeSlashMenu,
    effectiveDraftStorageKey,
    draftSyncSent,
  ])

  // Deliver a draft into a turn held open for background work (see
  // `lib/background-idle.ts`). Awaited like the mid-turn insert below: the
  // draft clears only once the backend confirms delivery. If the turn ended
  // in the meantime (`NoActiveTurn`) the draft joins the queue, which sends it
  // at once to the now-idle session. Any other failure (a message too long
  // for the channel, say) parks it for the turn's end rather than losing it
  // or retrying it into the same failure.
  //
  // `fromComposer: false` is Continue: its draft never was in the editor, so
  // nothing there is cleared — the user may have started typing while the
  // delivery was in flight.
  const [delivering, setDelivering] = useState(false)
  const deliverIntoHeldTurn = useCallback(
    async (draft: PromptDraft, { fromComposer = true } = {}) => {
      if (!onDeliverNow || delivering) return
      const payload = buildSteerPayload(draft)
      if (!payload) return
      const modeId = showModeSelector ? effectiveModeId : null
      const clearComposer = () => {
        if (!fromComposer) return
        if (effectiveDraftStorageKey) {
          clearMessageInputDraftV2(effectiveDraftStorageKey)
        }
        resetComposer()
      }
      // One id for this message on every path it may take: the delivery,
      // and the queued prompt it becomes if the delivery looks failed — so a
      // delivery that did arrive is not delivered again as that prompt.
      const clientId = newClientMessageId()
      setDelivering(true)
      try {
        await onDeliverNow(payload.text, payload.blocks, clientId)
        clearComposer()
      } catch (err) {
        if (!onEnqueue) {
          toast.error(t("heldTurnSendFailed"), {
            description: toErrorMessage(err),
          })
          return
        }
        if (isNoActiveTurnRejection(err)) {
          onEnqueue(draft, modeId, { clientMessageId: clientId })
        } else {
          // Kept in the queue as "Not sent" for the turn's end (never
          // retried into the same failure); the row says why.
          const failure = nextSendFailure(err, undefined)
          onEnqueue(draft, modeId, {
            holdUntilTurnEnd: true,
            clientMessageId: clientId,
            failure,
          })
          if (!failure.autoRetry) {
            toast.error(t("heldTurnSendFailed"), {
              description: toErrorMessage(err),
            })
          }
        }
        // The queue has it now: clear the stored draft too, so a reload
        // does not bring it back a second time in the editor.
        clearComposer()
      } finally {
        setDelivering(false)
      }
    },
    [
      onDeliverNow,
      delivering,
      showModeSelector,
      effectiveModeId,
      effectiveDraftStorageKey,
      resetComposer,
      onEnqueue,
      t,
    ]
  )
  // Async steering must compare against the current draft, including images
  // added or removed while delivery was awaiting confirmation.
  const currentComposerRef = useRef({
    buildDraft,
    draftStorageKey: effectiveDraftStorageKey,
  })
  // Only read after an await in the steer handler, so syncing it after commit
  // is early enough.
  useLayoutEffect(() => {
    currentComposerRef.current = {
      buildDraft,
      draftStorageKey: effectiveDraftStorageKey,
    }
  })

  const handleSend = useCallback(() => {
    if (translatingRef.current) return
    // Before every gate below: a side question goes while the agent works,
    // and while the session is still opening.
    if (takeSideQuestion()) return
    // The editor stays editable while `disabled` (the agent is busy) so the user
    // can keep typing, but a plain send is blocked — only enqueue / queue-edit
    // save go through. Mirrors the legacy textarea's keydown guard.
    if (disabled && !isPrompting && !isEditingQueueItem && !queueSends) return
    // An image whose web/remote upload hasn't settled has no server-side uri
    // yet — the transport would strip its base64 and the backend would have
    // nothing to hydrate. Block ALL three branches below (send / enqueue /
    // queue-edit save; a queued block is sent verbatim later) until uploads
    // finish. The draft stays intact, so this is a "wait a moment", not a loss.
    if (hasUploadingImage) {
      toast.error(tAttach("attachUploadInProgress"))
      return
    }
    const draft = buildDraft()
    if (!draft) return
    // Whatever goes out now replaces the prediction it was offered.
    if (promptSuggestion) setDismissedSuggestionId(promptSuggestion.id)

    // Edit mode: save back to queue item
    if (isEditingQueueItem && onSaveQueueEdit) {
      onSaveQueueEdit(draft)
      resetComposer()
      return
    }

    const route = routeComposerSend({
      isPrompting,
      queueSends,
      canDeliverNow: heldTurnReady,
      hasEnqueue: Boolean(onEnqueue),
      hasDeliver: Boolean(onDeliverNow),
    })

    // The turn is only held open for background work — the agent is idle, so
    // the message goes in now rather than waiting for the sub-agents to finish.
    if (route === "deliver") {
      void deliverIntoHeldTurn(draft)
      return
    }

    // Prompting (or the session still opening): enqueue instead of sending
    if (route === "enqueue" && onEnqueue) {
      onEnqueue(draft, showModeSelector ? effectiveModeId : null)
      resetComposer()
      return
    }

    // Prompting with no queue to park the draft in (a canvas card). The backend
    // runs one prompt per turn and turns a second one away, so sending here
    // only ever bounced — after this composer had cleared itself for it, which
    // is how the message used to vanish. Keep it where it is instead: like the
    // upload gate above, a "wait a moment", not a loss.
    if (isPrompting) {
      toast.info(t("heldWhileResponding"), { id: HELD_WHILE_RESPONDING_TOAST })
      return
    }

    onSend(draft, showModeSelector ? effectiveModeId : null)
    if (effectiveDraftStorageKey) {
      clearMessageInputDraftV2(effectiveDraftStorageKey)
    }
    resetComposer()
  }, [
    takeSideQuestion,
    promptSuggestion,
    disabled,
    hasUploadingImage,
    tAttach,
    t,
    buildDraft,
    isEditingQueueItem,
    isPrompting,
    queueSends,
    heldTurnReady,
    onDeliverNow,
    deliverIntoHeldTurn,
    onSaveQueueEdit,
    onEnqueue,
    onSend,
    effectiveModeId,
    showModeSelector,
    effectiveDraftStorageKey,
    resetComposer,
  ])

  // "Queue until the turn ends" — the held turn's explicit alternative to
  // sending now: the message waits for the whole turn, background work
  // included, instead of being delivered while the agent is idle.
  const handleQueueUntilTurnEnd = useCallback(() => {
    if (translatingRef.current || takeSideQuestion()) return
    if (!onEnqueue) return
    if (hasUploadingImage) {
      toast.error(tAttach("attachUploadInProgress"))
      return
    }
    const draft = buildDraft()
    if (!draft) return
    onEnqueue(draft, showModeSelector ? effectiveModeId : null, {
      holdUntilTurnEnd: true,
    })
    resetComposer()
  }, [
    takeSideQuestion,
    onEnqueue,
    hasUploadingImage,
    tAttach,
    buildDraft,
    showModeSelector,
    effectiveModeId,
    resetComposer,
  ])

  // Mid-turn send over the session's live-feedback channel: a native push
  // inserts into the running turn; a pull-tool session records a waiting note
  // the agent reads on its next check (the copy is keyed on `steerChannel` so
  // neither overpromises). Awaited, unlike the synchronous send/enqueue
  // paths: the draft clears ONLY once the backend confirms the note was
  // recorded — a turn-end race falls back to the queue (the note is never
  // lost), any other failure keeps the draft for retry. A draft that holds
  // more than plain text (image attachments, file badges) steers as its full
  // block list — the same encoding a normal send uses, which the native wire
  // carries verbatim — with the display text as the recorded note; nothing is
  // silently stripped. Only the native wire takes blocks: the pull path
  // rejects them as `NoActiveTurn`, which lands on the same enqueue fallback,
  // so an attachment on a pull session goes to the queue whole. Unsettled
  // uploads are gated here exactly like `handleSend` (no server-side uri to
  // hydrate from yet), since the enqueue fallback below bypasses its gate.
  const [steering, setSteering] = useState(false)
  const handleSteerClick = useCallback(async () => {
    if (translatingRef.current || takeSideQuestion()) return
    if (!onSteer || steering) return
    if (hasUploadingImage) {
      toast.error(tAttach("attachUploadInProgress"))
      return
    }
    const draft = buildDraft()
    if (!draft) return
    // One id for the insert and for the queued prompt it may become (see
    // `deliverIntoHeldTurn`).
    const clientId = newClientMessageId()
    const sentEditor = editorRef.current?.getEditor()
    // Keep the whole edited draft: appending during delivery can retain text
    // already sent, but clearing or trimming it would discard the user's edits.
    const clearSentDraft = () => {
      const current = currentComposerRef.current
      if (
        current.draftStorageKey === effectiveDraftStorageKey &&
        editorRef.current?.getEditor() === sentEditor &&
        JSON.stringify(current.buildDraft()) === JSON.stringify(draft)
      ) {
        if (effectiveDraftStorageKey) {
          clearMessageInputDraftV2(effectiveDraftStorageKey)
        }
        resetComposer()
      }
    }
    const enqueueInstead = (opts?: RequeueOptions) => {
      if (!onEnqueue) return false
      onEnqueue(draft, showModeSelector ? effectiveModeId : null, {
        clientMessageId: clientId,
        ...opts,
      })
      clearSentDraft()
      return true
    }
    const payload = buildSteerPayload(draft)
    if (!payload) return
    setSteering(true)
    try {
      await onSteer(payload.text, payload.blocks, clientId)
      clearSentDraft()
    } catch (err) {
      if (isNoActiveTurnRejection(err)) {
        // The turn ended in the race window — reroute through the queue.
        if (enqueueInstead()) toast.info(t("steerQueuedInstead"))
      } else {
        // Not delivered as far as this client knows: into the queue as "Not
        // sent", for the turn's end (its insert button retries the insert).
        // Without a queue the draft stays in the editor.
        const failure = nextSendFailure(err, undefined)
        const queued = enqueueInstead({ holdUntilTurnEnd: true, failure })
        if (!queued || !failure.autoRetry) {
          toast.error(
            t(steerChannel === "pull" ? "steerNoteFailed" : "steerFailed"),
            { description: toErrorMessage(err) }
          )
        }
      }
    } finally {
      setSteering(false)
    }
  }, [
    takeSideQuestion,
    onSteer,
    steering,
    hasUploadingImage,
    tAttach,
    buildDraft,
    onEnqueue,
    showModeSelector,
    effectiveModeId,
    effectiveDraftStorageKey,
    resetComposer,
    steerChannel,
    t,
  ])

  // Continue: let the agent keep going without writing a message (see
  // `lib/continue-turn`). The host decides whether the conversation can take
  // one; this adds the composer's half — an empty box (no text, no
  // attachment), no queue item open for editing, no delivery in flight, and a
  // composer that can send at all. The prompt takes exactly the route Enter
  // takes right now, so an idle session gets a normal turn and a turn held
  // for background work gets it delivered (or queued) the way a typed message
  // would be. The editor is left alone: the draft never was in it.
  // Before the session is ready the composer may still be disabled (the
  // session is being prepared); Continue waits for the session instead of
  // sending, so it is offered all the same — and stays, spinning, while it
  // waits, so the click that takes it back always has a button to land on.
  const continuePending = continueBeforeReady?.pending === true
  const showContinue =
    continuePending ||
    (canContinue &&
      !hasSendableContent &&
      !isEditingQueueItem &&
      !delivering &&
      (continueBeforeReady != null || !(disabled && !isPrompting)))
  // A double click, or ⌘/Ctrl+Enter held down, lands a second press before
  // the first send has re-rendered the button away; the backend would bounce
  // that one into the queue and the agent would get "continue" twice.
  const lastContinueAtRef = useRef(0)
  // The route Enter takes for a plain send right now (see `handleSend`).
  const plainSendRoute = routeComposerSend({
    isPrompting,
    queueSends,
    canDeliverNow: heldTurnReady,
    hasEnqueue: Boolean(onEnqueue),
    hasDeliver: Boolean(onDeliverNow),
  })
  // Send a draft that never was in the editor — Continue, a prepared prompt
  // from the right-hand panel — by `route`, the way `handleSend` sends a typed
  // one: into a held turn, into the queue, or as the next prompt. The editor
  // is left alone: the user may be in the middle of writing something else.
  const sendDraftByRoute = useCallback(
    (draft: PromptDraft, route: ComposerSendRoute) => {
      const modeId = showModeSelector ? effectiveModeId : null
      if (route === "deliver") {
        void deliverIntoHeldTurn(draft, { fromComposer: false })
        return
      }
      if (route === "enqueue" && onEnqueue) {
        onEnqueue(draft, modeId)
        return
      }
      onSend(draft, modeId)
    },
    [showModeSelector, effectiveModeId, deliverIntoHeldTurn, onEnqueue, onSend]
  )
  const handleContinue = useCallback(() => {
    // Not ready yet: queue it, or take a waiting one back. The host's queue
    // tells a double click from a second click.
    if (continueBeforeReady) {
      continueBeforeReady.onToggle()
      return
    }
    const now = Date.now()
    if (now - lastContinueAtRef.current < CONTINUE_REPEAT_GUARD_MS) return
    lastContinueAtRef.current = now
    sendDraftByRoute(continuePromptDraft(), plainSendRoute)
  }, [continueBeforeReady, sendDraftByRoute, plainSendRoute])

  // This composer as the rest of the window sees it (`lib/composer-bridge`):
  // the right-hand panel's prepared prompts go out through `sendDraftByRoute`
  // on the route Enter would take, or come in for editing. A send is refused
  // exactly where `handleSend` refuses one: a composer that is disabled and
  // neither replying nor queueing (disconnected, settings still loading), a
  // reply running with no queue to wait in (`handleSend` keeps the draft and
  // says so), and a held-turn delivery already on its way.
  const outsideSendRoute: ComposerSendRoute | null =
    (disabled && !isPrompting && !queueSends) ||
    (plainSendRoute === "send" && isPrompting) ||
    (plainSendRoute === "deliver" && delivering)
      ? null
      : plainSendRoute
  // Translate and send (`translate_and_send`, ⌃↵ on macOS): `handleSend`, once
  // the text is in the language of Settings › General.
  const translateSend = useTranslateSend({
    editorRef,
    message: `${effectiveDraftStorageKey ?? ""}|${editingItemId ?? ""}`,
    busyRef: translatingRef,
    sendRefused: () => {
      const editor = editorRef.current?.getEditor()
      const sideQuestion =
        editor &&
        parseSideQuestionCommand(serializeDocToDisplayText(editor.state.doc))
      if (sideQuestion) return isEditingQueueItem || !onSideQuestion
      return (
        hasUploadingImage || (!isEditingQueueItem && outsideSendRoute == null)
      )
    },
    send: handleSend,
  })
  const outsideSendRef = useRef<(text: string) => ComposerSendRoute | null>(
    () => null
  )
  const outsideInsertRef = useRef<(text: string) => boolean>(() => false)
  const handleEditorFocus = useCallback(() => {
    caretPlacedRef.current = true
    onFocus?.()
  }, [onFocus])
  useLayoutEffect(() => {
    outsideSendRef.current = (text) => {
      if (outsideSendRoute == null || !text.trim()) return null
      // As for a typed send: what goes out replaces the prediction offered.
      if (promptSuggestion) setDismissedSuggestionId(promptSuggestion.id)
      sendDraftByRoute(textPromptDraft(text), outsideSendRoute)
      return outsideSendRoute
    }
    outsideInsertRef.current = (text) => {
      const handle = editorRef.current
      const editor = handle?.getEditor()
      if (!handle || !editor) return false
      if (isComposerEmpty(editor)) {
        // Nothing to keep: the prompt is the message, caret after it.
        handle.setText(text)
        handle.focus()
      } else {
        // The draft is kept whole and the prompt goes where the caret is, on
        // a line of its own. A caret never placed means the draft's end.
        if (!caretPlacedRef.current) {
          editor.commands.setTextSelection(editor.state.doc.content.size)
        }
        handle.insertTextAtCursor(prepareOwnLineInsert(editor, text))
      }
      setComposerEmpty(false)
      return true
    }
  })
  useEffect(() => {
    if (!composerBridgeKey) return
    return registerComposerBridge(composerBridgeKey, {
      sendRoute: outsideSendRoute,
      isReplying: isPrompting,
      send: (text) => outsideSendRef.current(text),
      insert: (text) => outsideInsertRef.current(text),
    })
  }, [composerBridgeKey, outsideSendRoute, isPrompting])
  // ⌘/Ctrl+Enter on the empty composer. RichComposer only asks when neither
  // the send nor the newline binding claims the chord; declining (no Continue
  // on offer) keeps the editor's default for it.
  const handleContinueShortcut = useCallback((): boolean => {
    if (!showContinue) return false
    handleContinue()
    return true
  }, [showContinue, handleContinue])
  const isMac = useIsMac()
  // The faint "⌥↵ Save for later" beside the send button: only while there is
  // text to save, on the user's own binding, and never on a touch screen.
  const saveShortcut = shortcuts.save_to_prompts ?? ""
  const showSaveHint =
    saveToPrompts.available &&
    Boolean(saveShortcut) &&
    !composerEmpty &&
    !translateSend.translating
  const continueShortcutBound =
    !shortcutsConflict(shortcuts.send_message, CONTINUE_SHORTCUT) &&
    !shortcutsConflict(shortcuts.newline_in_message, CONTINUE_SHORTCUT)
  const continueTitle = continuePending
    ? t("continueWaiting")
    : continueShortcutBound
      ? t("continueHintShortcut", {
          shortcut: formatShortcutLabel(CONTINUE_SHORTCUT, isMac),
        })
      : t("continueHint")

  // Navigation/confirm/escape keys for the `/` (commands) and `$` (Codex skills)
  // runtime menu, routed from inside the editor (RichComposer.onExternalMenuKeyDown)
  // because ProseMirror's DOM handler fires before a host capture handler could.
  // Returns true for keys the menu consumed; false (e.g. a letter that filters)
  // lets normal editing proceed.
  const handleExternalMenuKeyDown = useCallback(
    (event: KeyboardEvent): boolean => {
      if (isImeCompositionKey(event)) return false
      if (!slashMenuVisible) return false
      if (event.key === "Escape") {
        closeSlashMenu()
        return true
      }
      if (slashAutocompleteCount === 0) {
        // Loading row: own the navigation/confirm keys so nothing submits or
        // moves the caret under an open panel, but insert nothing. Same
        // treatment the `@` panel gives its own stale state.
        return ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(event.key)
      }
      if (event.key === "ArrowDown") {
        setSlashSelectedIndex((i) =>
          i < slashAutocompleteCount - 1 ? i + 1 : 0
        )
        return true
      }
      if (event.key === "ArrowUp") {
        setSlashSelectedIndex((i) =>
          i > 0 ? i - 1 : slashAutocompleteCount - 1
        )
        return true
      }
      if (event.key === "Enter" || event.key === "Tab") {
        // The merged list is [commands, skills].
        if (slashSelectedIndex < filteredSlashCommands.length) {
          handleSlashSelect(filteredSlashCommands[slashSelectedIndex])
        } else {
          const skill =
            filteredSlashSkills[
              slashSelectedIndex - filteredSlashCommands.length
            ]
          if (skill) handleSkillAutocompleteSelect(skill)
        }
        return true
      }
      return false
    },
    [
      slashMenuVisible,
      slashAutocompleteCount,
      slashSelectedIndex,
      filteredSlashCommands,
      filteredSlashSkills,
      handleSlashSelect,
      handleSkillAutocompleteSelect,
      closeSlashMenu,
    ]
  )

  // Escape cancels a queue edit. ProseMirror doesn't consume Escape, so it
  // bubbles up to this container handler. Skipped while the slash menu is open
  // (the editor handles that Escape to close the menu first).
  const cancelTranslation = translateSend.cancel
  const handleContainerKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (isImeCompositionKey(e)) return
      if (e.key === "Escape" && cancelTranslation()) {
        e.preventDefault()
        return
      }
      if (
        isEditingQueueItem &&
        e.key === "Escape" &&
        !slashMenuVisible &&
        onCancelQueueEdit
      ) {
        e.preventDefault()
        onCancelQueueEdit()
        return
      }
      // Esc closes the side-question panel above the composer. Marked handled,
      // so the window-level Esc (taking back a pending action, stopping read
      // aloud) leaves it alone.
      if (
        sideQuestionOpen &&
        e.key === "Escape" &&
        !slashMenuVisible &&
        onCloseSideQuestion
      ) {
        e.preventDefault()
        onCloseSideQuestion()
      }
    },
    [
      cancelTranslation,
      isEditingQueueItem,
      slashMenuVisible,
      onCancelQueueEdit,
      sideQuestionOpen,
      onCloseSideQuestion,
    ]
  )

  // Clicking (or tapping) the input's empty chrome — its padding, the blank
  // space below a short message, the gaps in the action bar — focuses the
  // editor at that point. See the hook for why it takes one event per pointer
  // kind, and why it is not gated on `disabled`.
  const chromeFocus = useComposerChromeFocus(editorRef)

  const hasImageAttachments = imageAttachments.length > 0
  const showDragActive = attach.isDragActive && !disabled

  // The box's floor and the editable area's are two halves of one number — see
  // composer-sizing.ts for the arithmetic and for why stating both is what
  // keeps the layout off free-space distribution (#746).
  const boxMinHeight = composerBoxMinHeight(tall)
  const editableMinHeight = composerEditableMinHeight(tall, hasImageAttachments)

  // The agent's settings — its config options, or the legacy mode list for an
  // agent that publishes none (the two never show together, see
  // `showModeSelector`) — as the one ordered list the settings chip edits.
  const sessionSettings = useMemo(
    () =>
      buildSessionSettings({
        configOptions: availableConfigOptions,
        modes: showModeSelector ? availableModes : [],
        currentModeId: showModeSelector ? effectiveModeId : null,
        modeTitle: t("modeLabel"),
        agentType,
      }),
    [
      availableConfigOptions,
      showModeSelector,
      availableModes,
      effectiveModeId,
      t,
      agentType,
    ]
  )
  const handleSessionSettingChange = useCallback(
    (target: SessionSettingTarget, value: string) => {
      if (target.type === "mode") handleModeSelect(value)
      else onConfigOptionChange?.(target.configId, value)
    },
    [handleModeSelect, onConfigOptionChange]
  )

  const actionButtons = isEditingQueueItem ? (
    <div className="flex items-center gap-1">
      <Button
        onClick={onCancelQueueEdit}
        variant="ghost"
        size="icon"
        className="h-8 w-8"
        title={tQueue("cancelEdit")}
      >
        <X className="size-4" />
      </Button>
      <Button
        onClick={handleSend}
        disabled={!hasSendableContent}
        size="icon"
        className="h-8 w-8"
        title={tQueue("saveEdit")}
      >
        <Check className="size-4" />
      </Button>
    </div>
  ) : isPrompting && onCancel && heldTurnReady && onDeliverNow ? (
    // The turn is only held open for background work and the agent is idle:
    // the primary action SENDS (delivers into the held turn now), and the
    // queue stays one click away for a message meant for the turn's end.
    <div className="flex items-center gap-1" data-testid="held-turn-actions">
      <Button
        onClick={onCancel}
        variant="destructive"
        size="icon"
        className="h-8 w-8"
        title={t("cancel")}
      >
        <Square className="size-4" />
      </Button>
      <div className="flex items-center">
        <Button
          onClick={handleSend}
          disabled={delivering || !hasSendableContent}
          size="icon"
          className={cn("h-8 w-8", onEnqueue && "rounded-r-none")}
          title={t("heldTurnSend")}
        >
          <Send className="size-4" />
        </Button>
        {onEnqueue && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                disabled={delivering || !hasSendableContent}
                size="icon"
                className="h-8 w-5 rounded-l-none border-l border-primary-foreground/20"
                aria-label={t("heldTurnQueue")}
              >
                <ChevronUp className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" side="top">
              <DropdownMenuItem
                onSelect={handleQueueUntilTurnEnd}
                disabled={delivering}
              >
                <Clock className="h-4 w-4" />
                {t("heldTurnQueue")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </div>
  ) : isPrompting && onCancel ? (
    onSteer && onEnqueue && hasSendableContent ? (
      // Sessions with a working live-feedback channel surface the mid-turn
      // actions that already exist but were keyboard-only/invisible: the
      // primary half of the split queues the draft (what Enter has always
      // done here), the dropdown sends it over the channel — a native push
      // inserts into the RUNNING turn, a pull-tool session records a waiting
      // note for the agent's next check (label keyed on `steerChannel`).
      // Without `onSteer` this branch stays pixel-identical to the
      // historical Stop-only form below.
      <div className="flex items-center gap-1">
        <Button
          onClick={onCancel}
          variant="destructive"
          size="icon"
          className="h-8 w-8"
          title={t("cancel")}
        >
          <Square className="size-4" />
        </Button>
        <div className="flex items-center">
          <Button
            onClick={handleSend}
            disabled={steering}
            size="icon"
            className="h-8 w-8 rounded-r-none"
            title={t("queueMessage")}
          >
            <Send className="size-4" />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                disabled={steering}
                size="icon"
                className="h-8 w-5 rounded-l-none border-l border-primary-foreground/20"
                aria-label={t(
                  steerChannel === "pull" ? "steerAsNote" : "steerIntoTurn"
                )}
              >
                <ChevronUp className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" side="top">
              <DropdownMenuItem
                onSelect={() => void handleSteerClick()}
                disabled={steering}
              >
                {/* Icon carries the same promise as the label: the bolt is
                    the instant insert, the clock is the note that waits —
                    the very glyph the notes strip uses for `pending`. */}
                {steerChannel === "pull" ? (
                  <Clock className="h-4 w-4" />
                ) : (
                  <Zap className="h-4 w-4" />
                )}
                {t(steerChannel === "pull" ? "steerAsNote" : "steerIntoTurn")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    ) : (
      <Button
        onClick={onCancel}
        variant="destructive"
        size="icon"
        className="h-8 w-8"
        title={t("cancel")}
      >
        <Square className="size-4" />
      </Button>
    )
  ) : (
    <div className="flex items-center gap-1">
      {/* The click twin of Tab for a keyboard without one (a phone reaching
          the web build): fills the predicted follow-up prompt into the empty
          composer, sending nothing, and counts as accepting it. Shown exactly
          while the ghost text is, so never with prompt suggestions off. */}
      {ghostSuggestion && (
        <Button
          onClick={() => acceptGhostSuggestion()}
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          title={t("usePromptSuggestion")}
          aria-label={t("usePromptSuggestion")}
        >
          <Lightbulb className="size-4" />
        </Button>
      )}
      <Button
        onClick={handleSend}
        disabled={disabled || !hasSendableContent}
        size="icon"
        className="h-8 w-8"
        title={queueSends && onEnqueue ? t("queueMessage") : t("send")}
      >
        <Send className="size-4" />
      </Button>
    </div>
  )

  return (
    <div
      ref={containerRef}
      className={cn(
        "relative",
        // Sessions dragged from the sidebar are over this chat (the drag sets
        // the attribute, see `lib/chat-drop-target`): drawn over the box, so
        // it reads the same with and without the row attached below it.
        "data-[chat-drop-target]:after:pointer-events-none data-[chat-drop-target]:after:absolute data-[chat-drop-target]:after:inset-0 data-[chat-drop-target]:after:z-20 data-[chat-drop-target]:after:rounded-xl data-[chat-drop-target]:after:border-2 data-[chat-drop-target]:after:border-primary/60 data-[chat-drop-target]:after:bg-primary/8 data-[chat-drop-target]:after:content-['']"
      )}
      // Marks this composer as a file-tree drop zone. On desktop Tauri's webview
      // swallows the HTML5 `drop`, so a dragged entry is committed from Tauri's
      // native drag-drop event by hit-testing the drop point; this attribute
      // lets that hit-test route the drop to this session's input (see the tree
      // tab's desktop commit). Absent when there's no tab to attach to.
      data-tree-drop-composer={attachmentTabId ?? undefined}
      onKeyDown={handleContainerKeyDown}
      {...attach.containerDragProps}
    >
      {slashMenuVisible && (
        <div
          data-testid="slash-menu"
          className="absolute bottom-full left-0 right-0 mb-1 z-50 flex max-h-[min(16rem,40dvh)] flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-lg"
        >
          {/* No search box: the user types the filter inline after `/` (like the
              `@` panel); navigation is routed from the editor's keydown. */}
          <div ref={slashMenuListRef} className="flex-1 overflow-y-auto p-1">
            {slashLoading && (
              // The connection is still coming up, so the agent hasn't named its
              // commands yet. Holding the panel open (instead of ignoring the
              // `/`) tells the user the list is on its way; the rows replace
              // this the moment `availableCommands` lands. The panel takes no
              // focus, so the wait is announced through a polite live region —
              // the same treatment the `@` panel gives its own loading state.
              <div role="status" aria-live="polite">
                <SelectorLoadingChip label={t("slashLoading")} />
              </div>
            )}
            {filteredSlashCommands.map((cmd, i) => (
              <button
                key={`cmd-${cmd.name}`}
                type="button"
                data-slash-row=""
                className={cn(
                  "flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm",
                  i === slashSelectedIndex
                    ? "bg-accent text-accent-foreground"
                    : "hover:bg-muted"
                )}
                onMouseDown={(e) => {
                  e.preventDefault()
                  handleSlashSelect(cmd)
                }}
              >
                <CommandOptionLabel
                  command={cmd}
                  skill={skillCommandNames.has(cmd.name)}
                  kindColumn={skillCommandNames.size > 0}
                />
              </button>
            ))}
            {filteredSlashSkills.map((skill, i) => {
              const absoluteIndex = filteredSlashCommands.length + i
              return (
                <button
                  key={`skill-${skill.scope}-${skill.id}`}
                  type="button"
                  data-slash-row=""
                  className={cn(
                    "flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left text-sm",
                    absoluteIndex === slashSelectedIndex
                      ? "bg-accent text-accent-foreground"
                      : "hover:bg-muted"
                  )}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    handleSkillAutocompleteSelect(skill)
                  }}
                >
                  <BookOpenText className="mt-0.5 size-4 shrink-0 text-primary/80" />
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="shrink-0 font-medium">{skill.name}</span>
                    <span
                      className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                      title={skill.description ?? undefined}
                    >
                      {skill.description ?? `${skillPrefix}${skill.id}`}
                    </span>
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      )}
      {/* Attached, this group clips the composer and the folder/branch row
          below it into one rounded box (`overflow-hidden rounded-xl`); the
          drag-active ring rides the wrapper so it isn't clipped. Standalone it
          stays a plain block, never `display:contents`, because the row comes
          and goes under a mounted editor (on a cold start it appears once the
          restored tab's folder loads): some Blink builds (Chromium 111,
          WebView2 145; not Chrome 153) drop the layout boxes inside the chrome
          below, a size container (`@container`), when this ancestor flips
          between `contents` and a box in either direction, leaving the editor
          0x0 and unable to take input. */}
      <div
        className={cn(
          "block",
          folderBranchPickerAttached &&
            "overflow-hidden rounded-xl transition-colors",
          folderBranchPickerAttached &&
            showDragActive &&
            "ring-1 ring-primary/40"
        )}
      >
        <ContextMenu onOpenChange={handleContextMenuOpenChange}>
          {/* Disabled in non-secure web (no async clipboard read) so the native
              context menu — whose Paste still works over the editor text — is
              not suppressed. Desktop/secure-web get the full custom menu. */}
          <ContextMenuTrigger asChild disabled={!clipboardReadSupported}>
            <div
              {...chromeFocus}
              onContextMenuCapture={handleComposerContextMenu}
              className={cn(
                // `codeg-composer-chrome` paints the text I-beam across the box's
                // blank areas (padding, the dead space below a short message, the
                // action-bar gaps) so the whole input reads as clickable-to-type;
                // interactive controls re-assert their own cursor (see globals.css).
                // Resting border uses `border-foreground/20` (a touch darker than
                // the default `border-input`, which is near-invisible at rest and
                // vanishes over a workspace background image); it adapts per theme
                // (dark ink in light mode, light ink in dark) and stays legible.
                // Focus still swaps to `border-ring` below.
                "codeg-composer-chrome @container relative flex flex-col rounded-xl border border-foreground/20 bg-transparent transition-colors",
                boxMinHeight,
                // Standard focus ring — always shown when the composer is
                // focused (the plain default input style). `bg-background
                // ws-transparent-bg`: opaque surface normally, but with a
                // workspace-bg image the composer goes transparent to reveal the
                // real image like the rest of the canvas (no frosted treatment) —
                // the border stays. Off (no image) it's the plain background,
                // unchanged. When the folder/branch row is attached below, the
                // solid surface + an INSET focus ring live here so the shared
                // rounded box (clipped by the wrapper) reads as one control and
                // the ring isn't clipped away.
                folderBranchPickerAttached
                  ? "bg-background ws-transparent-bg focus-within:border-ring focus-within:ring-[3px] focus-within:ring-inset focus-within:ring-ring/50"
                  : "focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50",
                // Active session, tiled across multiple sessions: a gradient
                // flows around the border to mark which tile is active — but ONLY
                // while the composer itself is not focused. Focusing it hides the
                // flow (globals.css) so the default focus ring above takes over.
                // A lone/non-tiled session (showActiveFlow=false) and inactive
                // tiles show the plain default border.
                showActiveFlow && "codeg-composer-flow",
                !folderBranchPickerAttached &&
                  showDragActive &&
                  "ring-1 ring-primary/40",
                className
              )}
            >
              {showActiveFlow && (
                <span aria-hidden="true" className="codeg-composer-flow-ring" />
              )}
              <ConversationContextBar
                hasExtraContent={hasImageAttachments}
                scrollEndTrigger={attachments.length}
                extraContent={
                  <ComposerImageThumbnails
                    attachments={imageAttachments}
                    onRemove={attach.removeAttachment}
                  />
                }
              />
              <RichComposer
                ref={editorRef}
                // The ghost text takes the placeholder's place while it shows.
                placeholder={ghostSuggestion ? "" : resolvedPlaceholder}
                ariaLabel={resolvedPlaceholder}
                ghostText={ghostSuggestion?.text ?? null}
                ghostHint={t("suggestionTabHint")}
                onTabAccept={
                  ghostSuggestion ? acceptGhostSuggestion : undefined
                }
                autoFocus={autoFocus}
                referenceSearch={referenceSearch}
                mentionUiLabels={mentionUiLabels}
                tabLabels={referenceGroupLabels}
                // The `@` panel spans the whole composer and opens above it —
                // the same box the `/` menu hangs off (this container), so the
                // two read as one affordance.
                mentionAnchorRef={containerRef}
                knownInvocations={knownInvocations}
                onChange={handleComposerChange}
                onReady={handleComposerReady}
                onSubmit={handleSend}
                onFocus={handleEditorFocus}
                onPasteFiles={attach.handlePasteFiles}
                onDropFiles={attach.handleEditorDrop}
                onPlainPaste={handlePlainPasteShortcut}
                submitShortcut={shortcuts.send_message}
                newlineShortcut={shortcuts.newline_in_message}
                saveShortcut={shortcuts.save_to_prompts}
                onSaveShortcut={saveToPrompts.save}
                translateShortcut={shortcuts.translate_and_send}
                onTranslateShortcut={translateSend.start}
                isExternalMenuOpen={slashMenuVisible}
                onExternalMenuKeyDown={handleExternalMenuKeyDown}
                onHistoryKeyDown={handleHistoryKeyDown}
                onContinueShortcut={handleContinueShortcut}
                followChatTextSize
                // `grow`, not `flex-1`: a content flex basis, so the editable
                // area is always at least as tall as the text it holds even
                // where no free space is handed out. A zero basis (`flex-1`)
                // collapses it to 0px there and strands the action row at the
                // top of the box (#746). `editableMinHeight` states its floor
                // (see above); RichComposer explains the basis.
                className={cn("grow", editableMinHeight)}
              />
              {draftSync.notice && (
                <DraftSyncNoticeBar
                  notice={draftSync.notice}
                  onTakeRemote={takeRemoteDraft}
                  onKeepLocal={keepLocalDraft}
                />
              )}
              {sideQuestionRefusal && (
                <p
                  role="status"
                  data-testid="composer-btw-notice"
                  className="shrink-0 px-3 pb-1 text-xs text-muted-foreground"
                >
                  {t(SIDE_QUESTION_REFUSAL_LABEL[sideQuestionRefusal])}
                </p>
              )}
              <div className="flex shrink-0 items-end justify-between gap-1 px-2 pb-2">
                <div className="flex min-w-0 items-end gap-1">
                  <ComposerAddMenu
                    disabled={disabled}
                    attachments={attach}
                    shortcuts={menuShortcuts}
                    slashCommands={slashCommands}
                    onAddFeedback={onAddFeedback}
                    feedbackAddDisabled={feedbackAddDisabled}
                  />
                  {hasAnySelector && (
                    <>
                      {showSelectorsAwaitConnection && (
                        <SelectorAwaitConnectionNote
                          label={t("selectorsLoadOnConnect")}
                        />
                      )}
                      <SessionSettingsPicker
                        agentType={agentType ?? null}
                        settings={sessionSettings}
                        loadingLabel={
                          showSelectorsLoading
                            ? showConfigLoading
                              ? t("loadingSettings")
                              : t("loadingMode")
                            : null
                        }
                        onChange={handleSessionSettingChange}
                      />
                    </>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {translateSend.translating && (
                    <span
                      role="status"
                      data-testid="composer-translating"
                      className="me-1 inline-flex items-center gap-1 whitespace-nowrap text-2xs text-muted-foreground"
                    >
                      <Loader2 aria-hidden className="size-3 animate-spin" />
                      {t("translating")}
                      <Keycap className="hidden opacity-100 @[30rem]:inline-flex">
                        Esc
                      </Keycap>
                    </span>
                  )}
                  {showSaveHint && (
                    // Decorative, like the ghost text's Tab key: the chord is
                    // listed in Settings → Shortcuts. Only where the row has
                    // room for it beside the selector chips.
                    <span
                      aria-hidden="true"
                      data-testid="composer-save-hint"
                      className="me-1 hidden select-none @[30rem]:flex"
                    >
                      <span className="inline-flex items-center gap-1 whitespace-nowrap text-2xs text-muted-foreground/60 pointer-coarse:hidden">
                        <Keycap className="opacity-100">
                          {formatShortcutLabel(saveShortcut, isMac).replace(
                            "Enter",
                            "↵"
                          )}
                        </Keycap>
                        {t("saveForLater")}
                      </span>
                    </span>
                  )}
                  {showContinue && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleContinue}
                      title={continueTitle}
                      aria-label={
                        continuePending ? t("continueWaiting") : t("continue")
                      }
                      aria-busy={continuePending || undefined}
                      data-testid="composer-continue"
                      data-waiting={continuePending ? "true" : undefined}
                      className="h-8 px-2.5"
                    >
                      {continuePending ? (
                        <Loader2
                          aria-hidden
                          className="size-3.5 animate-spin"
                        />
                      ) : (
                        <Play aria-hidden className="size-3.5" />
                      )}
                      {/* Icon-only in a narrow composer, where the selector
                          chips need the row more than the word does. */}
                      <span className="hidden @[20rem]:inline">
                        {t("continue")}
                      </span>
                    </Button>
                  )}
                  {actionButtons}
                </div>
              </div>
              {showDragActive && (
                <div className="pointer-events-none absolute inset-1 z-20 flex items-center justify-center rounded-md border border-dashed border-primary/50 bg-background/80 text-xs text-muted-foreground">
                  {t("dropFilesToAttach")}
                </div>
              )}
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent>
            {contextToken && composerTokenOpenTarget(contextToken) !== null && (
              <>
                <ComposerTokenAction token={contextToken} />
                <ContextMenuSeparator />
              </>
            )}
            <ContextMenuItem
              disabled={disabled || !contextSelectionActive}
              onSelect={() => void handleContextCut()}
            >
              <Scissors className="size-4" />
              {t("cut")}
            </ContextMenuItem>
            <ContextMenuItem
              disabled={!contextSelectionActive}
              onSelect={() => void handleContextCopy()}
            >
              <Copy className="size-4" />
              {t("copy")}
            </ContextMenuItem>
            <ContextMenuItem
              disabled={disabled}
              onSelect={() => {
                void handleContextPaste()
              }}
            >
              <ClipboardPaste className="size-4" />
              {t("pasteAsPlainText")}
            </ContextMenuItem>
            <ContextMenuItem
              disabled={disabled}
              onSelect={() => handleContextSelectAll()}
            >
              <TextSelect className="size-4" />
              {t("selectAll")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuSub>
              <ContextMenuSubTrigger disabled={disabled}>
                <MessageSquareText className="size-4" />
                {t("quickMessages")}
              </ContextMenuSubTrigger>
              <ContextMenuSubContent
                className="min-w-40 overflow-y-auto"
                style={{
                  maxWidth: "min(20rem, calc(100vw - 1rem))",
                  maxHeight:
                    "min(32rem, var(--radix-context-menu-content-available-height))",
                }}
              >
                {menuShortcuts.quickMessagesLoading &&
                menuShortcuts.quickMessages.length === 0 ? (
                  <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                    {t("quickMessagesLoading")}
                  </div>
                ) : menuShortcuts.quickMessages.length === 0 ? (
                  <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                    {t("quickMessagesEmpty")}
                  </div>
                ) : (
                  menuShortcuts.quickMessages.map((message) => (
                    <ContextMenuItem
                      key={message.id}
                      onSelect={() => menuShortcuts.insertQuickMessage(message)}
                    >
                      <span className="truncate">
                        {message.title || (
                          <span className="italic text-muted-foreground">
                            {t("quickMessageUntitled")}
                          </span>
                        )}
                      </span>
                    </ContextMenuItem>
                  ))
                )}
              </ContextMenuSubContent>
            </ContextMenuSub>
          </ContextMenuContent>
        </ContextMenu>
        {hasFolderBranchPicker && (
          // `px-2` mirrors the action bar so this row lines up with the composer
          // above. The row only renders while attached below the composer, so
          // it always takes the rounded-bottom box treatment. Pickers sit at the
          // left edge; the context-usage circle + agent connection status
          // right-align at the trailing edge.
          <div className="flex items-center justify-between gap-2 rounded-b-xl px-2 pt-1 text-xs text-muted-foreground">
            {/* `ps-1` centres the folder icon on the "+" icon's column (u =
                `--spacing`, which canvas cards pin, hence no rem here). The
                "+" is a `size-8` square inside the composer's 1px border and
                the action bar's `px-2`, so its `size-4` icon is centred at
                1px + 2u + 4u; the folder chip's `size-3` icon sits behind this
                row's `px-2`, `ps-1`, the chip's 1px border and `px-1.5`:
                2u + 1u + 1px + 1.5u + 1.5u — the same 1px + 6u. Logical side,
                so it mirrors with the row in RTL. */}
            <div className="flex min-w-0 items-center gap-1 ps-1">
              <ConversationFolderBranchPicker
                tabId={attachmentTabId}
                override={folderPickerOverride}
              />
            </div>
            {/* The connection icon's trailing edge lines up with the plain
                send button's icon above: that `size-4` icon is centred in a
                `size-8` button (2u inset, u = `--spacing`) that sits INSIDE
                the composer's 1px border and the action bar's `px-2`, while
                this row sits outside the border — hence 2u + 1px on top of the
                row's `px-2`. (The live-feedback split ends in a narrower
                chevron trigger, so it doesn't line up there.) Padding, not a
                centring slot: the `size-3.5` heart would land 0.25u further in
                than the `size-4` send icon. Logical side, so it mirrors in
                RTL. */}
            <div className="flex shrink-0 items-center gap-3 pe-[calc(var(--spacing)*2+1px)]">
              <ComposerContextUsage tabId={attachmentTabId ?? null} />
              <ComposerConnectionStatus tabId={attachmentTabId ?? null} />
            </div>
          </div>
        )}
      </div>
      {!attach.showNativePaperclip && (
        <ServerFileBrowserDialog
          open={attach.serverFilePickerOpen}
          onOpenChange={attach.setServerFilePickerOpen}
          onSelect={attach.handleServerFilesSelected}
          initialPath={defaultPath ?? undefined}
        />
      )}
    </div>
  )
}
