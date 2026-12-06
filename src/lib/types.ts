/** The built-in agents codeg ships hand-written support for. */
export type BuiltinAgentType =
  | "claude_code"
  | "codex"
  | "open_code"
  | "gemini"
  | "open_claw"
  | "cline"
  | "hermes"
  | "code_buddy"
  | "kimi_code"
  | "minimax_code"
  | "pi"
  | "grok"
  | "cursor"
  | "deepseek"
  | "qoder"
  | "antigravity"
  | "kiro"
  | "zcode"
  | "trae"
  | "command_code"

/**
 * Which agent backs a conversation.
 *
 * Open-ended on purpose: besides the built-ins, a user can register any ACP
 * agent, which arrives as `custom:<registry-id>` (mirrors Rust's
 * `AgentType::Custom`). The `(string & {})` arm keeps editor autocomplete for
 * the built-ins while accepting those ids.
 *
 * Never index a `Record` with this directly — use `getAgentLabel` /
 * `getAgentColor`, which fall back for custom agents.
 */
export type AgentType = BuiltinAgentType | (string & {})

/** Wire prefix marking a custom (user-registered) ACP agent. */
export const CUSTOM_AGENT_PREFIX = "custom:"

/** True for a user-registered ACP agent. */
export function isCustomAgentType(agentType: AgentType): boolean {
  return agentType.startsWith(CUSTOM_AGENT_PREFIX)
}

/** The registry id behind `custom:<id>`, or `null` for a built-in. */
export function customAgentId(agentType: AgentType): string | null {
  return isCustomAgentType(agentType)
    ? agentType.slice(CUSTOM_AGENT_PREFIX.length)
    : null
}

export type AppErrorCode =
  | "invalid_input"
  | "configuration_missing"
  | "configuration_invalid"
  | "not_found"
  | "not_a_git_repository"
  | "already_exists"
  | "permission_denied"
  | "dependency_missing"
  | "network_error"
  | "authentication_failed"
  | "database_error"
  | "io_error"
  | "external_command_failed"
  | "window_operation_failed"
  | "task_execution_failed"
  /** Another process runs the session; see `lib/outside-writer`. */
  | "session_running_elsewhere"
  | (string & {})

export interface AppCommandError {
  code: AppErrorCode
  message: string
  detail?: string | null
  /** Optional dotted i18n key used to render a localized message. */
  i18n_key?: string | null
  /** Optional named parameters substituted into the localized template. */
  i18n_params?: Record<string, string> | null
}

export interface RemoteWorkspaceHeader {
  name: string
  value: string
}

export interface RemoteWorkspaceConnection {
  id: number
  name: string
  base_url: string
  token: string
  headers: RemoteWorkspaceHeader[]
  sort_order: number
  created_at: string
  updated_at: string
}

export interface RemoteWorkspaceConnectionInput {
  name: string
  baseUrl: string
  token: string
  headers: RemoteWorkspaceHeader[]
}

export interface ConversationSummary {
  id: string
  agent_type: AgentType
  folder_path: string | null
  folder_name: string | null
  title: string | null
  started_at: string
  ended_at: string | null
  message_count: number
  model: string | null
  git_branch: string | null
}

export type MessageRole = "user" | "assistant" | "system" | "tool"

export interface AgentToolCall {
  tool_name: string
  input_preview?: string | null
  output_preview?: string | null
  is_error: boolean
}

export interface AgentExecutionStats {
  agent_type?: string | null
  status?: string | null
  total_duration_ms?: number | null
  total_tokens?: number | null
  total_tool_use_count?: number | null
  read_count?: number | null
  search_count?: number | null
  bash_count?: number | null
  edit_file_count?: number | null
  lines_added?: number | null
  lines_removed?: number | null
  other_tool_count?: number | null
  tool_calls?: AgentToolCall[]
  /** The child's thinking/text/tool activity in arrival order, from the same
   *  transcript pass that produced `tool_calls` (Rust mirror:
   *  `AgentExecutionStats.timeline`; a `tool_call` entry's `childIndex`
   *  anchors into `tool_calls` at the same ordinal). Lets the settled card
   *  replay the child's mixed timeline when the live transcript is gone. */
  timeline?: AgentTranscriptEntry[]
  /** What the child's task file filed as its outcome (Qoder): for a
   *  `status: "completed"` run, its final report, recovered after the parent
   *  turn died before the async result was delivered (the card's tool_result
   *  is then an error); other statuses file an error message or a
   *  placeholder. Rendered ONLY on an errored card whose `status` is
   *  `completed` — a normally completed async child delivered its result via
   *  the notification turn, so this field stays invisible there (display
   *  policy lives in the card, parsers attach it blindly). */
  recovered_result?: string
  /** The child's own session id, when the sub-agent ran as a standalone session
   *  on disk instead of as chunks folded into the parent (Grok: every
   *  `spawn_subagent` child). Drives the Agent card's "open the sub-agent's
   *  session" action — `getConversation` resolves it even though the session is
   *  hidden from the sidebar. Absent for every other agent. */
  child_session_id?: string | null
  /** Claude Code: the sub-agent's `agentId`, set only when its own transcript
   *  (`<session>/subagents/agent-<id>.jsonl`) was on disk when the card was
   *  parsed. Lets the Agent card open that thread in a tab of its own. Absent
   *  for every other agent. */
  subagent_id?: string | null
}

/**
 * One entry of a subagent transcript. Two data sources share this shape: the
 * LIVE channel (a running capsule's stream; entries arrive pre-merged — the
 * reducer/backend split blocks only at kind/attribution boundaries, so
 * consecutive same-kind chunks of one subagent are a single growing entry)
 * and history (`AgentExecutionStats.timeline`, parsed from the child's own
 * JSONL by the Rust parsers — one entry per thinking/text/tool block, in
 * arrival order).
 */
export type AgentTranscriptEntry =
  | { type: "text" | "thinking"; text: string }
  | {
      /**
       * A marker into the mixed timeline: the child's OWN tool call, keeping
       * its chronological position among the prose around it. `childIndex` is
       * the call's ordinal among this parent's children — `agent_stats.
       * tool_calls` carries no ids, and both lists are appended in the same
       * arrival pass, so the ordinal is exact.
       */
      type: "tool_call"
      childIndex: number
    }

/**
 * Image payload shared across `ContentBlock::Image` /
 * `ContentBlock::ImageGeneration` / ACP wire `ToolCallImageInfo`. Mirror of
 * Rust `models::message::ImageData`.
 */
export interface ImageData {
  data: string
  mime_type: string
  uri?: string | null
}

export type ContentBlock =
  | { type: "text"; text: string }
  | {
      type: "image"
      data: string
      mime_type: string
      uri?: string | null
    }
  | {
      /**
       * codex-acp v0.14+ image generation. Distinct from `image` because
       * codex-acp positions image generation as a first-class
       * `ToolCall(title="Image generation")` carrying revised_prompt + image.
       * Rendered with the dedicated `<GeneratedImagesBlock>` component, not
       * mixed with regular tool-call cards.
       *
       * Singular `image` (not array): codex-acp emits exactly one image per
       * `ToolCall`. Multi-image turns produce N separate ToolCalls. `null`
       * during the in-flight placeholder window between
       * `ImageGenerationBegin` and `ImageGenerationEnd`.
       *
       * `status` mirrors the underlying ToolCallStatus during live streaming
       * so the renderer can distinguish in-flight vs. failed when no image
       * arrives. Absent on Rust-emitted blocks (JSONL replay only emits
       * blocks with a present image, so absence is treated as success).
       */
      type: "image_generation"
      revised_prompt?: string | null
      image?: ImageData | null
      status?: ToolCallStatus | null
      /** Real tool/page name when this card is not Codex image generation. */
      label?: string | null
    }
  | {
      type: "tool_use"
      tool_use_id: string | null
      tool_name: string
      input_preview: string | null
      /**
       * ACP tool-call status when known. Live and promoted turns forward it
       * from `ToolCallInfo.status` in `buildStreamingTurnsFromLiveMessage`;
       * DB-persisted rows omit it (`undefined`). Lets the render layer tell a
       * still-unsettled orphan (interrupted/retried arg-less call promoted into
       * `localTurns`) from a completed no-op. See `dropEmptyInFlightToolCalls`.
       */
      status?: string | null
      /**
       * ACP extensibility metadata for this tool call. Opaque pass-through
       * — both the live snapshot (`ToolCallState.meta`) and the persisted
       * message-row variant carry the same shape. Delegation writes
       * `meta["codeg.delegation"] = { status, child_connection_id,
       * child_conversation_id, error_code? }` here.
       */
      meta?: Record<string, unknown> | null
    }
  | {
      type: "tool_result"
      tool_use_id: string | null
      output_preview: string | null
      is_error: boolean
      agent_stats?: AgentExecutionStats | null
      /**
       * Images returned in a tool result (e.g. Claude Code's `Read` of a
       * PNG/JPEG, or a multi-page PDF read returning one image per page).
       * Mirror of Rust `ContentBlock::ToolResult.images`. The adapter renders
       * these in-position as `generated-image` cards so the historical (JSONL
       * replay) path matches the live ACP stream — which surfaces the same
       * bytes via `ToolCallInfo.images` and an `image_generation` block.
       * Absent/empty for the common text-only tool result.
       */
      images?: ImageData[] | null
      /**
       * The exit code of a command call's process, when the transcript keeps
       * it as a field (pi, Cursor, Antigravity). Mirror of Rust
       * `ContentBlock::ToolResult.exit_code`; absent means unknown, and the
       * code is read from the output text instead.
       */
      exit_code?: number | null
      /**
       * LIVE-stream data: the in-flight transcript of a native subagent —
       * a marker per child tool call, plus (Claude Code only) the text/
       * thinking chunks attributed to this Agent tool call via
       * `_meta.claudeCode.parentToolUseId` (claude-agent-acp ≥0.63) —
       * rendered inside the live Agent capsule. Still attached at settle so
       * the finished card keeps the interleaved order it showed live; once
       * history reloads from disk, the parsed `agent_stats.timeline` takes
       * over as the card's timeline source.
       */
      agent_transcript?: AgentTranscriptEntry[] | null
    }
  | { type: "thinking"; text: string }
  /**
   * The turn FAILED, in the agent's own words. Mirror of Rust
   * `ContentBlock::TurnError`: a parser puts it alone in a `system` turn
   * closing the round, and the live stream does the same with the failure the
   * adapter reported (`buildStreamingTurnsFromLiveMessage`). Drawn as one muted
   * line, never as a reply.
   */
  | { type: "turn_error"; message: string }
  /**
   * Frontend-only, LIVE-stream synthetic block. It is NEVER persisted and
   * NEVER emitted by the Rust JSONL parsers — the persisted plan path is a
   * `TodoWrite` tool_use block. It exists purely so a live plan can survive
   * `buildStreamingTurnsFromLiveMessage` → `adaptContentBlock` without being
   * down-converted into a `thinking`/reasoning block. Mirrors the reducer's
   * `LiveContentBlock` plan variant in `acp-connections-context.tsx` (NOT the
   * `kind`-tagged snapshot type lower in this file). Because it is live-only,
   * persistence/export switches over `ContentBlock` never receive it.
   */
  | { type: "plan"; entries: PlanEntryInfo[] }

export type TurnRole = "user" | "assistant" | "system"

export interface TurnUsage {
  input_tokens: number
  output_tokens: number
  cache_creation_input_tokens: number
  cache_read_input_tokens: number
}

export interface SessionStats {
  total_usage: TurnUsage | null
  total_tokens?: number | null
  total_duration_ms: number
  context_window_used_tokens?: number | null
  context_window_max_tokens?: number | null
  context_window_usage_percent?: number | null
}

export interface MessageTurn {
  id: string
  role: TurnRole
  blocks: ContentBlock[]
  timestamp: string
  usage?: TurnUsage | null
  duration_ms?: number | null
  model?: string | null
  /** Wall-clock completion time (ISO). Each Rust parser sets this to its
   * own end-marker (e.g. OpenCode's `time.completed`, or just the event-log
   * `timestamp` for agents that log post-generation). Notably this is NOT
   * `timestamp + duration_ms` — those two fields encode unrelated spans in
   * most parsers. */
  completed_at?: string | null
  /** The id the AGENT knows this turn's message by, when codeg can name it the
   * same way the agent does — `id` above is positional (`turn-3`) and names
   * nothing an agent could look up.
   *
   * Present only where the turn can be a fork point ("fork from here"), which
   * today means Claude and DeepSeek assistant turns. Its absence does NOT mean
   * the turn cannot be forked at: codex forks by content fingerprint instead,
   * and DeepSeek falls back to one — all resolved entirely in the backend, so
   * never gate the fork affordance on this. */
  agent_message_id?: string | null
  /** CLIENT-ONLY, never on the wire. The id the PARSER gave this turn.
   *
   * A turn produced in the current session is named
   * `live-<conversationId>-<liveMessageId>` by `buildStreamingTurnsFromLiveMessage`
   * and keeps that name after it settles into `localTurns`. The backend has
   * never heard of it — it resolves turns against a fresh parse, whose turns are
   * `turn-N` — so asking the backend to act on "this turn" by its live id
   * silently finds nothing. "Fork from here" hit exactly that: it degraded to a
   * tail fork, and the forked session came out identical to its parent.
   *
   * Backfilled by the post-turn reparse (`computeTurnMetadataPatches`), which
   * already aligns parsed turns onto local ones to fill in usage/duration.
   * Absent on turns that came from the parser to begin with — those already ARE
   * `turn-N` — so read it as `turn.source_turn_id ?? turn.id`. */
  source_turn_id?: string | null
  /** CLIENT-ONLY, never on the wire. A message the user steered into the
   *  running reply that the agent has not read yet: `sending` until the server
   *  has it, `waiting` until the agent reads it (`waiting_subagent` while a
   *  sub-agent the agent waits on is still running). Absent once read. */
  steer_state?: "sending" | "waiting" | "waiting_subagent" | null
  /** A user turn the user spoke through the phone's Talk mode rather than
   *  typed: it shows a mic marker. Absent on typed messages, on every other
   *  role, and from servers that predate Talk mode. */
  spoken?: boolean
}

export interface ConversationDetail {
  summary: ConversationSummary
  turns: MessageTurn[]
  session_stats?: SessionStats | null
  /**
   * Byte length of the source transcript this parse consumed (Claude only;
   * absent elsewhere). Retires background-overlay turns whose
   * `background_activity` watermark it has caught up to — see
   * `BackgroundOverlayEntry` in the conversation runtime store.
   */
  transcript_watermark?: number | null
}

export interface FolderInfo {
  path: string
  name: string
  agent_types: AgentType[]
  conversation_count: number
}

export interface AgentConversationCount {
  agent_type: AgentType
  conversation_count: number
}

export interface AgentStats {
  total_conversations: number
  total_messages: number
  by_agent: AgentConversationCount[]
}

export interface SidebarData {
  folders: FolderInfo[]
  stats: AgentStats
}

export interface FolderHistoryEntry {
  id: number
  path: string
  name: string
  last_opened_at: string
}

export interface FolderDetail {
  id: number
  name: string
  path: string
  git_branch: string | null
  default_agent_type: AgentType | null
  last_opened_at: string
  sort_order: number
  color: string
  /**
   * Root folder this one was created under (worktree folders only); null for
   * top-level folders. Flattened — a worktree of a worktree still points at the
   * original root. Drives the sidebar merge and worktree-branch detection.
   */
  parent_id: number | null
  /**
   * Folder classification. `chat` folders back folderless chat-mode
   * conversations: kept in `allFolders` so cwd / active-folder resolve, but
   * hidden from user-facing folder lists; their conversations route to the
   * sidebar "Chat" group and folder-bound chrome is hidden while one is active.
   */
  kind: FolderKind
  /**
   * User-supplied display alias, or null when unset. When present, the sidebar
   * folder header and conversation header render `alias [name]`
   * (see `formatFolderLabelWithAlias`). Display-only — never used for the
   * folder's real `path`/`id`.
   */
  alias: string | null
  /**
   * Sidebar folder group this folder sits in, or null for top level. Purely a
   * sidebar-organisation concept: never consulted for cwd, agent or
   * conversation resolution. Always null on worktree children — they follow
   * their repo, which is what carries the whole family into a group.
   *
   * May name a group that no longer exists (deleted in another window between
   * this snapshot and the group list's); `buildSidebarLayout` falls such a
   * folder back to the top level rather than hiding it.
   */
  group_id: number | null
  /**
   * This folder's own archive flag: the sidebar moves it into the "Archived"
   * section and keeps its sessions out of Recent. A folder whose group is
   * archived is archived too, through the group, while this stays false (see
   * `archivedFolderIds`). Absent on servers that predate archiving, which
   * reads as not archived.
   */
  archived?: boolean
}

/**
 * A sidebar folder group: a named, optionally colored band that holds folders.
 * Groups never nest and never hold conversations directly.
 *
 * `sort_order` is its position among TOP-LEVEL siblings, sharing one numeric
 * space with the `sort_order` of ungrouped folders — that shared sequence is
 * what lets groups and loose folders interleave in a single list.
 */
export interface FolderGroupDetail {
  id: number
  name: string
  /**
   * A {@link FolderThemeColor} value, or `"inherit"` for the app theme. Tints
   * only the group's own header row; member folders keep their own color.
   */
  color: string
  sort_order: number
  /** The group, with every folder in it, sits in the "Archived" section.
   *  Absent on servers that predate archiving. */
  archived?: boolean
}

/** Which kind of sidebar entry a {@link SidebarLayoutEntry} names. */
export type SidebarEntryKind = "folder" | "group"

/**
 * One row of the sidebar's desired layout, as submitted after a drag. The
 * client sends the COMPLETE visible layout — the top-level sequence followed by
 * each group's members, in render order — and the backend assigns `sort_order`
 * from a per-container counter. Positional, so the client never computes
 * `sort_order` values itself; idempotent, so a replay is a no-op.
 */
export interface SidebarLayoutEntry {
  kind: SidebarEntryKind
  id: number
  /** Only meaningful for `folder` entries: the group it lands in, or null for
   *  top level. Always null for `group` entries — groups never nest. */
  groupId: number | null
}

/**
 * Payload for the global `folder-group://changed` side-channel. Group CRUD
 * carries its detail so clients apply it without a re-fetch; `layout` carries
 * nothing on purpose — one drag rewrites `group_id`/`sort_order` across every
 * visible folder, so a single "re-read both lists" nudge is smaller and
 * order-independent compared to a burst of per-row upserts. Mirrors the Rust
 * `FolderGroupChange` (serde `tag = "kind"`).
 */
export type FolderGroupChange =
  | { kind: "upsert"; group: FolderGroupDetail }
  | { kind: "deleted"; id: number }
  | { kind: "layout" }

export const FOLDER_GROUP_CHANGED_EVENT = "folder-group://changed"

/**
 * A conversation tag: a label (name + one colour) the user can put on
 * conversations, several per conversation.
 *
 * `folder_id` is the tag's scope: `null` for a GLOBAL tag, offered on every
 * conversation (chat-mode ones included); otherwise the ROOT folder that owns
 * it, offered only on that folder's conversations and its worktrees'. A
 * worktree child never owns tags — creating one there lands on its root.
 *
 * `color` is always a normalized `#rrggbb`; both theme treatments are derived
 * from it (see `tagChipStyle`). `sort_order` is the position within the scope.
 */
export interface ConversationTagDetail {
  id: number
  folder_id: number | null
  name: string
  color: string
  sort_order: number
}

/**
 * The branch tag: every conversation's `git_branch` drawn as a chip beside its
 * tags — whether at all, and in which colour (normalized `#rrggbb`). One
 * setting for the whole app. Mirrors the Rust `ConversationBranchTag`.
 */
export interface ConversationBranchTag {
  enabled: boolean
  color: string
}

/**
 * Payload for `conversation-tag://changed` — tag DEFINITIONS, plus the branch
 * tag setting. Which tags a conversation carries rides on
 * `conversation://changed` instead (the summary's `tag_ids`). `reordered`
 * carries nothing on purpose: re-read the list. Mirrors the Rust
 * `ConversationTagChange` (serde `tag = "kind"`).
 */
export type ConversationTagChange =
  | { kind: "upsert"; tag: ConversationTagDetail }
  | { kind: "deleted"; id: number }
  | { kind: "reordered" }
  | { kind: "branch_tag"; setting: ConversationBranchTag }

export const CONVERSATION_TAG_CHANGED_EVENT = "conversation-tag://changed"

/**
 * Result of `createChatConversation`: the new conversation id plus the hidden
 * chat folder backing it, so the caller can drop the folder straight into
 * `allFolders` (resolving cwd / active-folder) without a refetch.
 */
export interface CreateChatConversationResult {
  conversationId: number
  folderId: number
  folder: FolderDetail
}

/**
 * Result of `createChatDir`: a freshly created chat-mode scratch directory
 * (filesystem only — no DB rows). Used to connect ACP at a real cwd the instant
 * "no-folder mode" is selected; the conversation is still created lazily on the
 * first send, reusing this path.
 */
export interface CreateChatDirResult {
  path: string
}

export interface OpenedTab {
  id: number
  folder_id: number
  conversation_id: number | null
  agent_type: AgentType
  position: number
  is_active: boolean
  /** Not a preview (kept open). */
  is_pinned: boolean
  /** Pinned to the start of the strip ("Pin tab"). Absent from a server that
   *  predates it. */
  is_anchored?: boolean
}

export interface DbConversationSummary {
  id: number
  folder_id: number
  title: string | null
  /** True once the user renamed this conversation by hand; the backend then
   *  stops auto-deriving its title from the session file. */
  title_locked: boolean
  agent_type: AgentType
  status: string
  /** Mirrors `conversation.kind` — drives sidebar visibility and grouping. */
  kind: ConversationKind
  model: string | null
  git_branch: string | null
  external_id: string | null
  message_count: number
  /** Number of direct, non-deleted delegation children (computed by the backend
   *  `fill_child_counts` aggregate). `child_count > 0` means this conversation is
   *  expandable into its sub-session subtree — drives the sidebar chevron. */
  child_count: number
  created_at: string
  /** The last activity: a turn starting, streaming or ending, whoever started
   *  it (this app, a cron or `/loop` prompt, a task notification, a message
   *  from another session). Metadata changes never move it. */
  updated_at: string
  /** When the user last opened this conversation (made it the active tab) on
   *  any client, or null if never. Absent from older servers. The sidebar's
   *  Recent section sorts by the later of this and `updated_at`; the session
   *  switcher by this first (see `lib/recent-sessions`). */
  last_viewed_at?: string | null
  /** When the user pinned this conversation (ISO string), or null if not pinned.
   *  Drives the sidebar's "Pinned" section (sorted by this descending, except
   *  for rows placed by hand — see `pin_order`); a pinned conversation is shown
   *  there instead of in its folder group. */
  pinned_at: string | null
  /** Manual position within the "Pinned" section (0 = top), set when the user
   *  drags the section into an order of their own. Null until then, and again
   *  after every pin / unpin; those rows sort above the placed ones, most
   *  recently pinned first. */
  pin_order?: number | null
  parent_id?: number | null
  parent_tool_use_id?: string | null
  delegation_call_id?: string | null
  /** The directory the session really ran in when that is not its folder's
   *  path: a removed worktree's sessions re-filed under their project, or a
   *  session moved to another project without its files (it keeps running
   *  there). See `working_dir` for whether that directory still exists. */
  origin_cwd?: string | null
  /** Where an agent session of this conversation runs: `origin_cwd` while
   *  that directory still exists, else its folder's path. Every reopen
   *  connects with it. Absent from a server that predates it (use the
   *  folder's path then). */
  working_dir?: string | null
  /** Where the latest turn stands, persisted by the backend: `running` while
   *  one is in flight, `interrupted` when it was cut off (codeg exited, or the
   *  agent process or its connection died mid-turn), `null` otherwise. Absent
   *  (`undefined`) only from a server that predates the field. Unlike
   *  `status` — the review state, which the user can also set by hand — this
   *  says whether an agent is actually working. See `lib/session-activity.ts`. */
  turn_state?: ConversationTurnState | null
  /** The user marked this conversation critical: the backend alerts when it
   *  sits idle (see `lib/critical-sessions.ts`). Absent from a server that
   *  predates the field, which reads as not critical. */
  critical?: boolean
  /** Whether a critical conversation also alerts when a working turn goes
   *  silent ("may be stuck"). On unless turned off for this session. */
  critical_stall?: boolean
  /** Talk mode is on: the user holds a voice conversation with this session
   *  from the phone, so its new messages ask the agent for short spoken
   *  answers (see `lib/talk-mode.ts`). Absent from a server that predates
   *  the field, which reads as off. */
  talk_mode?: boolean
  /** The usage-limit pause: the last turn stopped because the account hit
   *  its usage limit, and the backend continues the session once it resets
   *  (see `lib/limit-continue.ts`). `null` when there is none; absent from a
   *  server that predates the field. */
  limit_pause?: LimitPause | null
  /** Whether this session continues by itself once the usage limit resets
   *  (with the global setting on). On unless turned off for this session. */
  limit_auto_continue?: boolean
  /** What stopped the last turn on a usage limit (Rust
   *  `ConversationLimitReason`): with `limit_pause` while it waits, and kept
   *  once the pause ended without continuing (the turn then reads
   *  `interrupted`). `null` when there is none; absent from an older server,
   *  whose pauses read as the account's own limit. */
  limit_reason?: LimitReason | null
  /** The mode / model / effort this conversation's session last had in
   *  effect, as the backend records it per conversation. A tab whose session
   *  is not attached yet shows these until the agent reports its own (see
   *  `lib/selector-display.ts`). Absent when nothing is recorded yet. */
  selector_state?: ConversationSelectorState | null
  /** The session's background activity from its live connection, as of the
   *  list fetch (see `ConversationBackground`). Absent when there is none, and
   *  from a server that predates it. The sidebar reads the live
   *  `conversation-background-store` instead, which events keep current. */
  background?: ConversationBackground | null
  /** The assistant a delegation child ran as, and its name when the
   *  delegation started (off the child row's snapshot). Absent on every other
   *  row. Prefer the assistant store's current name when it knows the id. */
  assistant_id?: number
  assistant_name?: string
  /** Where the conversation was started from, when not the window: `"cli"`
   *  for a `codeg-cli` run. Absent on every other row; another value (from a
   *  newer build) is shown as nothing. */
  source?: string | null
  /**
   * Ids of the {@link ConversationTagDetail tags} on this conversation,
   * ascending. Absent when it has none (the backend omits an empty list). May
   * name a tag this client has already seen deleted — the tag-deleted broadcast
   * is not followed by per-conversation upserts — so always resolve ids against
   * the tag store and skip unknown ones rather than trusting the count.
   */
  tag_ids?: number[]
  /** "Continue in another agent": the conversation this one continues, whose
   *  agent wrote it a handoff (see `lib/continue-in-agent.ts`). Draws the
   *  "Continued from …" banner here and, read the other way round, the
   *  "Continued in …" one on the old conversation. Absent when it continues
   *  nothing, and from a server that predates it. */
  continued_from_id?: number | null
}

/** One item running for a live session (Rust
 *  `acp::background_status::BackgroundTaskBrief`): a background task, a codeg
 *  delegation, or a sub-agent the running turn waits for. */
export interface BackgroundTaskBrief {
  /** The agent's own task id (a delegation's broker task id, a foreground
   *  sub-agent's tool call id). */
  id: string
  /** `subagent` (a sub-agent the turn waits for), `agent` (async sub-agent),
   *  `delegation` (codeg's `delegate_to_agent`), `shell`, `monitor`,
   *  `workflow`, or `task`; a kind added later arrives as itself. */
  kind: string
  /** The description the agent gave it; absent when it gave none. */
  label?: string
  /** When the server first listed it (RFC 3339): the elapsed time's start. */
  started_at?: string
  /** The tool call that started it, when known: its card in the thread. */
  tool_call_id?: string
  /** A delegation's child agent and conversation. */
  agent_type?: AgentType
  conversation_id?: number
}

/** What a live session is doing in the background (Rust
 *  `acp::background_status::ConversationBackground`): work `turn_state` alone
 *  reads as "not running". */
export interface ConversationBackground {
  /** Background tasks still running. `0` while a turn is held open with no
   *  task known by name. */
  task_count: number
  /** The running tasks, at most a handful (`task_count` has them all). */
  tasks?: BackgroundTaskBrief[]
  /** The agent is working right now on a turn codeg didn't send — woken by
   *  a task notification (a sub-agent finished, a monitor fired) or a cron
   *  prompt. */
  out_of_turn?: boolean
  /** The turn codeg sent is still open only because background work holds
   *  it; the agent itself is idle. */
  held_open?: boolean
}

/** Payload for the global `conversation://background` side-channel: a
 *  session's background activity changed. `background: null` clears. */
export interface ConversationBackgroundChange {
  id: number
  background: ConversationBackground | null
}

export const CONVERSATION_BACKGROUND_EVENT = "conversation://background"

/** One row of the `list_conversation_background` snapshot. */
export interface ConversationBackgroundEntry {
  conversation_id: number
  background: ConversationBackground
}

/** Mirrors Rust `conversation_service::ConversationSelectorState` (camelCase on
 *  the wire): the selector values one conversation's session runs with. */
export interface ConversationSelectorState {
  modeId?: string | null
  configValues?: Record<string, string> | null
}

/** Mirrors Rust `ConversationTurnState`
 *  (src-tauri/src/db/entities/conversation.rs). */
export type ConversationTurnState = "running" | "interrupted"

/** Where a usage-limit pause stands (Rust `ConversationLimitResume`):
 *  waiting for the reset, its continuation being sent, or that continuation's
 *  turn running. */
export type LimitResumeState = "scheduled" | "claimed" | "continuing"

/** What stopped a turn on a usage limit (Rust `ConversationLimitReason`):
 *  the account's own usage limit, or the local account pool answering that
 *  no account behind it can take the request ("all 2 Claude accounts are at
 *  their limit"). */
export type LimitReason = "usage_limit" | "pool_capacity"

/** A conversation paused by the account's usage limit (Rust `LimitPause`). */
export interface LimitPause {
  /** When the limit resets (ISO). The continuation goes out shortly after. */
  resets_at: string
  state: LimitResumeState
  /** Continuations already sent for this pause. */
  attempts: number
}

/** Claude Code plan mode, Settings → Agents → Claude Code (Rust
 *  `ClaudePlanSettings`). `while_planning`: "Don't ask for permission while
 *  planning"; `after_approval`: the mode the plan card's primary button
 *  continues in. */
export type ClaudePlanningPrompts = "when_elevated" | "always" | "off"
export type ClaudeAfterPlanMode = "pre_plan" | "bypass" | "auto" | "ask"
export interface ClaudePlanSettings {
  while_planning: ClaudePlanningPrompts
  after_approval: ClaudeAfterPlanMode
}

/** "Continue automatically when the usage limit resets" (Rust
 *  `LimitContinueSettings`). */
export interface LimitContinueSettings {
  enabled: boolean
}

/** Payload for the global `conversation://changed` side-channel that keeps
 *  every client's sidebar list/status in sync across desktop + browsers.
 *  Mirrors the Rust `ConversationChange` enum (serde `tag = "kind"`). */
export type ConversationChange =
  | { kind: "upsert"; summary: DbConversationSummary }
  | { kind: "deleted"; id: number }
  | { kind: "status"; id: number; status: string }

export const CONVERSATION_CHANGED_EVENT = "conversation://changed"

/** What a live session is blocked on, waiting for the user. Mirrors
 *  `AttentionKind` in `src-tauri/src/acp/session_state.rs`. */
export type AttentionKind = "permission" | "question" | "plan_approval"

/** Payload for the global `conversation://attention` side-channel: a session
 *  started or stopped waiting on the user. `id` is the conversation its
 *  connection is bound to — for a delegation sub-agent that is a hidden child
 *  row, which the `list_conversation_attention` snapshot maps to its visible
 *  root. `kind: null` clears. */
export interface ConversationAttentionChange {
  id: number
  kind: AttentionKind | null
}

export const CONVERSATION_ATTENTION_EVENT = "conversation://attention"

/** One row of the `list_conversation_attention` snapshot. */
export interface ConversationAttentionEntry {
  conversation_id: number
  kind: AttentionKind
  /** The top-level row the sidebar shows for it (itself unless a sub-agent). */
  root_conversation_id: number
  /** What the blocked session also runs in the background, when anything. */
  background?: ConversationBackground | null
}

/** Why `moveConversations` left a conversation where it was. Mirrors the Rust
 *  `MoveSkipReason`. */
export type MoveSkipReason =
  | "not_found"
  | "not_movable"
  | "already_there"
  | "task_owned"
  | "busy"
  | "conflict"
  | "target_unavailable"

/** Result of `moveConversations`: the root conversations moved (their
 *  delegation children moved with them) and, per conversation, why the rest
 *  were left alone. */
export interface MoveConversationsResult {
  moved: number[]
  skipped: { conversationId: number; reason: MoveSkipReason }[]
}

/** Payload for the global `folder://changed` side-channel. A folder created or
 *  updated headlessly — e.g. the automation engine minting a per-run worktree —
 *  reaches every client's workspace list so a conversation produced inside it can
 *  be grouped/rendered in the sidebar. `deleted` is its mirror image: a folder
 *  row that is gone for good (a work task's worktree, once removed from disk) is
 *  dropped from the list without waiting for a full refetch. Mirrors the Rust
 *  `FolderChange` enum (serde `tag = "kind"`). Distinct from
 *  `folder://open-in-workspace`, whose listener also opens + focuses a tab. */
export type FolderChange =
  | { kind: "upsert"; folder: FolderDetail }
  | { kind: "deleted"; id: number }

export const FOLDER_CHANGED_EVENT = "folder://changed"

/** Payload for `folder://links-changed`: a workspace folder's set of linked
 *  directories was created, renamed, repaired, or removed. Carries only the id
 *  — listeners re-fetch, so a dropped event self-heals on the next change.
 *  Mirrors the Rust `FolderLinksChanged`. */
export interface FolderLinksChanged {
  folder_id: number
}

export const FOLDER_LINKS_CHANGED_EVENT = "folder://links-changed"

/** Global side-channel announcing a live-feedback enable/disable (payload is
 *  `FeedbackSettings`). The settings UI runs in a separate window, so the
 *  conversation feedback bar converges on this backend broadcast rather than a
 *  frontend-only cache. Mirrors the Rust `FEEDBACK_SETTINGS_CHANGED_EVENT`. */
export const FEEDBACK_SETTINGS_CHANGED_EVENT = "feedback-settings://changed"

/** Global side-channel announcing a create-from-chat switch move (payload is
 *  `ChatAuthoringSettings`). Load-bearing rather than cosmetic: these two flags
 *  share one record and have two editors — the settings form, which writes the
 *  pair, and the status-bar codeg-mcp popover, which writes one key. Without
 *  this broadcast an open settings form keeps a stale value for the switch it
 *  did not touch and reverts it on the next save. Mirrors the Rust
 *  `CHAT_AUTHORING_SETTINGS_CHANGED_EVENT`. */
export const CHAT_AUTHORING_SETTINGS_CHANGED_EVENT =
  "chat-authoring-settings://changed"

/** Global side-channel announcing a browser-tools switch move (payload is
 *  `BrowserToolsSettings`). The same two-editor problem as
 *  [CHAT_AUTHORING_SETTINGS_CHANGED_EVENT], and for the same reason: the
 *  group and `browser_eval` are two keys of one record, the settings form
 *  writes the pair, and the status-bar codeg-mcp popover — which now carries
 *  both rows — writes one key. Mirrors the Rust
 *  `BROWSER_TOOLS_SETTINGS_CHANGED_EVENT`. */
export const BROWSER_TOOLS_SETTINGS_CHANGED_EVENT =
  "browser-tools-settings://changed"

/** Global side-channel announcing a delegation-settings write (payload is
 *  `DelegationSettings`). Same two-editor problem as
 *  [CHAT_AUTHORING_SETTINGS_CHANGED_EVENT]: the settings form writes all four
 *  keys, the status-bar codeg-mcp popover writes only `enabled`. Mirrors the
 *  Rust `DELEGATION_SETTINGS_CHANGED_EVENT`. */
export const DELEGATION_SETTINGS_CHANGED_EVENT = "delegation-settings://changed"

/** Payload for the global `tabs://changed` side-channel that keeps every
 *  client's open-tab set in sync across desktop + browsers. Mirrors the Rust
 *  `TabsChanged` struct. The full conversation-bound tab set is sent as a
 *  snapshot (idempotent apply); `is_active` marks the focused tab, which is
 *  mirrored across clients. `origin` is echoed so the originator ignores its
 *  own broadcast; the sentinel `"server"` marks cascade changes every client
 *  applies. */
export interface TabsChanged {
  version: number
  origin: string
  tabs: OpenedTab[]
}

export const TABS_CHANGED_EVENT = "tabs://changed"

/** Response of `list_opened_tabs`: the persisted set + current workspace tab
 *  version (clients seed their compare-and-set / echo logic from it). */
export interface OpenedTabsSnapshot {
  items: OpenedTab[]
  version: number
}

/** Response of the `save_opened_tabs` compare-and-set. When `accepted` is false
 *  the save was stale (another client won) and `tabs` is the current truth to
 *  reconcile against. */
export interface SaveTabsOutcome {
  accepted: boolean
  version: number
  tabs: OpenedTab[]
}

/**
 * A space: a named, optionally colored set of open tabs. A window shows one
 * space at a time. Spaces belong to a server; `list_spaces` lists them in bar
 * order. Exactly one has `isDefault`: the tab set that existed before spaces,
 * which `list/save_opened_tabs` and `tabs://changed` keep serving to older
 * clients. Mirrors the Rust `SpaceInfo`.
 */
export interface Space {
  id: number
  name: string
  /** A THEME_COLORS preset name, or null for the app theme. Stored as text,
   *  so a preset this build doesn't know may arrive. */
  color: string | null
  /** An emoji or a short string, or null. */
  icon: string | null
  sortOrder: number
  isDefault: boolean
  /** The space's tab-set version (for Default, the `opened_tabs_version`). */
  tabsVersion: number
}

/** Response of `list_space_tabs` and `append_space_tabs`: a space's persisted
 *  tab set and its version (seed compare-and-set and echo logic from it). */
export interface SpaceTabsSnapshot {
  version: number
  tabs: OpenedTab[]
}

/** Response of `delete_space`: how many of its tabs were closed with it. */
export interface DeleteSpaceResult {
  closedTabs: number
}

/** Payload for the global `spaces://changed` side-channel: every space, in bar
 *  order, after any create, edit, reorder or delete. A snapshot: the last one
 *  received is the truth. */
export interface SpacesChanged {
  spaces: Space[]
}

export const SPACES_CHANGED_EVENT = "spaces://changed"

/** Payload for the global `space-tabs://changed` side-channel: like
 *  {@link TabsChanged}, for the spaces OTHER than Default (whose set stays on
 *  `tabs://changed`). `version` is that space's own clock; `origin` is the
 *  saving client's id, or `"server"` for changes every client applies
 *  (invalidations, `append_space_tabs`). */
export interface SpaceTabsChanged {
  spaceId: number
  version: number
  origin: string
  tabs: OpenedTab[]
}

export const SPACE_TABS_CHANGED_EVENT = "space-tabs://changed"

export interface ImportResult {
  imported: number
  updated: number
  skipped: number
  /** Soft-deleted conversations this import brought back. Only ever non-zero
   *  for the picker, which imports sessions the user checked one by one. */
  restored: number
}

/** Mirrors Rust `ScanSessionStatus` — how one locally-discovered session
 *  reconciles against the DB by `(external_id, agent_type)`. `deleted` means
 *  only soft-deleted rows exist — deletion is a soft delete, so importing such
 *  a session RESTORES the existing row (id, history and all) instead of
 *  inserting a second one. The picker gates that behind an explicit
 *  "include deleted" opt-in so a select-all can never mass-resurrect. */
export type ScanSessionStatus = "new" | "imported" | "deleted"

/** Mirrors Rust `ScanSession`: one locally-discovered agent session in the
 *  import-picker scan. */
export interface ScanSession {
  external_id: string
  agent_type: AgentType
  title: string | null
  started_at: string
  ended_at: string | null
  message_count: number
  model: string | null
  git_branch: string | null
  status: ScanSessionStatus
}

/** Mirrors Rust `ScanFolder`: sessions sharing a normalize-matched cwd, plus
 *  how that path reconciles against the folder table. `exists_in_codeg: false`
 *  with a `folder_id` means the row is soft-deleted and import will reopen it. */
export interface ScanFolder {
  path: string
  name: string
  exists_in_codeg: boolean
  folder_id: number | null
  agent_types: AgentType[]
  sessions: ScanSession[]
}

/** Mirrors Rust `ScanResult` — response of `scan_importable_sessions`. */
export interface ScanResult {
  folders: ScanFolder[]
  /** Sessions with no cwd in their transcript — not importable, count only. */
  no_folder_count: number
  total_sessions: number
  importable_count: number
}

/** Mirrors Rust `SelectedSessionKey` (camelCase over the wire): identifies one
 *  scanned session for `import_selected_sessions`. */
export interface SelectedSessionKey {
  agentType: AgentType
  externalId: string
}

/** Mirrors Rust `ImportFolderOutcome`: per-folder tally of one batch import. */
export interface ImportFolderOutcome {
  path: string
  folder_id: number
  created: boolean
  imported: number
  updated: number
  skipped: number
  restored: number
}

/** Mirrors Rust `ImportSelectedResult` — response of
 *  `import_selected_sessions`. */
export interface ImportSelectedResult {
  imported: number
  updated: number
  skipped: number
  /** Soft-deleted conversations the user re-selected, brought back in place. */
  restored: number
  not_found: number
  failed: number
  created_folders: number
  folders: ImportFolderOutcome[]
  errors: string[]
}

/** Mirrors Rust `ImportScanProgress` — payload of the per-agent
 *  `import-scan://progress` broadcast while `scan_importable_sessions` walks
 *  the local session stores. */
export interface ImportScanProgress {
  agent_type: AgentType
  done: number
  total: number
  session_count: number
}

export const IMPORT_SCAN_PROGRESS_EVENT = "import-scan://progress"

/** Payload of the one-shot `conversations://bulk-changed` nudge a batch import
 *  broadcasts on completion. Clients respond with a single full conversation
 *  refetch (covers inserted rows and refreshed titles alike) instead of
 *  applying thousands of per-row upserts. */
export interface ConversationsBulkChanged {
  imported: number
  updated: number
  folder_ids: number[]
}

export const CONVERSATIONS_BULK_CHANGED_EVENT = "conversations://bulk-changed"

// ─── Conversation canvas ───

/** What a canvas node is bound to. Mirrors the Rust `CanvasNodeKind`. */
export type CanvasNodeKind =
  | "folder"
  | "group"
  | "agent"
  | "conversation"
  | "custom"
  | "note"
  | "file"
  | "terminal"

/** One element on the conversation canvas. Mirrors the Rust `CanvasNode`:
 *  a binding region (folder / folder group / agent / single conversation), a
 *  hand-curated `custom` region, a sticky `note`, a read-only `file` card or a
 *  `terminal`. `folder_id` / `folder_group_id` / `conversation_id` / `path` are
 *  soft references — a binding whose target is gone renders as unresolved. */
export interface CanvasNode {
  id: number
  /** The canvas (`CanvasBoard.id`) this node sits on. Fixed for the node's
   *  life — which is what lets a client scope the global event stream to the
   *  one board it shows. */
  board_id: number
  kind: CanvasNodeKind
  folder_id: number | null
  /** kind=group: the sidebar folder group this region mirrors. */
  folder_group_id: number | null
  agent_type: string | null
  conversation_id: number | null
  /** kind=custom: pinned conversation ids in insertion order; `[]` otherwise. */
  member_ids: number[]
  title: string | null
  content: string | null
  /** kind=file: the document's absolute path. kind=terminal: the working
   *  directory its shell runs in. `null` for every other kind. */
  path: string | null
  color: string | null
  collapsed: boolean
  /**
   * Region grid shape. `0` on an axis means AUTO — columns are derived from the
   * region width, rows are capped by `MAX_VISIBLE_MEMBERS`. A non-zero value
   * pins that axis, which is what makes a resize step by whole cards. Always 0
   * on pinned cards and notes.
   */
  grid_columns: number
  grid_rows: number
  x: number
  y: number
  width: number
  height: number
  created_at: string
  updated_at: string
}

/** Response of `canvas_list_nodes`: one board's full node set plus the
 *  revision it was read at (single read transaction server-side). Seeds
 *  `lastRevision`. The revision is workspace-global, not per board. */
export interface CanvasSnapshot {
  /** The board `nodes` belongs to — echoed so an answer that arrives after the
   *  client switched boards can be recognised as someone else's. */
  board_id: number
  nodes: CanvasNode[]
  revision: number
}

/** Envelope of every canvas mutation: the result plus the revision its single
 *  broadcast event carries. Responses never advance `lastRevision` — the event
 *  stream is the only ordered channel (see canvas-store). */
export interface CanvasMutation<T> {
  value: T
  revision: number
}

export interface CanvasNodeMovePayload {
  id: number
  x: number
  y: number
}

/** Payload for the global `canvas://changed` side-channel: exactly one event
 *  per committed mutation, carrying a dense server revision. Payloads are
 *  full-state and idempotent, so every client — including the originator —
 *  applies them identically. Mirrors the Rust `CanvasChange` enum. */
export type CanvasChange =
  | { kind: "upsert"; node: CanvasNode; revision: number }
  | { kind: "moved"; moves: CanvasNodeMovePayload[]; revision: number }
  | { kind: "deleted"; id: number; revision: number }
  | {
      kind: "detached"
      removed_from: number | null
      node: CanvasNode
      revision: number
    }
  | {
      kind: "grouped"
      node: CanvasNode
      /** Pinned cards the new region absorbed, deleted in the same commit. */
      deleted_ids: number[]
      revision: number
    }
  | {
      kind: "pruned"
      deleted_ids: number[]
      updated: CanvasNode[]
      revision: number
    }

export const CANVAS_CHANGED_EVENT = "canvas://changed"

/** One canvas on the canvas list. Mirrors the Rust `CanvasBoard`. `name` is
 *  null until the user names it (render a localized "Untitled canvas"). */
export interface CanvasBoard {
  id: number
  name: string | null
  description: string | null
  /** Theme-preset color name (FolderThemeColor vocabulary), or null. */
  color: string | null
  created_at: string
  /** Last change to the board OR anything on it — node writes stamp it too,
   *  which is what the list is ordered by. */
  updated_at: string
}

/** One node's footprint on a board's list card. */
export interface CanvasBoardPreviewRect {
  kind: CanvasNodeKind
  x: number
  y: number
  width: number
  height: number
  color: string | null
}

/** Row of `canvas_list_boards`: the board plus what its card shows about the
 *  nodes on it. Mirrors the Rust `CanvasBoardSummary`. */
export interface CanvasBoardSummary {
  board: CanvasBoard
  node_count: number
  /** Terminal cards on the board — shells a board delete would stop. */
  terminal_count: number
  /** Largest-first footprints, capped server-side (a thumbnail, not a render). */
  preview: CanvasBoardPreviewRect[]
}

/** Payload of the `canvas-board://changed` side-channel: a board was created
 *  or edited (full row), or deleted. Mirrors the Rust `CanvasBoardChange`. */
export type CanvasBoardChange =
  | { kind: "upsert"; board: CanvasBoard }
  | { kind: "deleted"; id: number }

export const CANVAS_BOARD_CHANGED_EVENT = "canvas-board://changed"

/**
 * A Claude Code sub-agent's own thread (`get_claude_subagent_thread`): its
 * transcript in the shape a session's tab renders, and whether it is still at
 * work. `detail.summary` is the parent session's row re-labelled for the
 * sub-agent — no `external_id`, `parent_id` naming the session.
 */
export interface ClaudeSubagentThread {
  agent_id: string
  subagent_type?: string | null
  description?: string | null
  running: boolean
  /** The title of the session it is a sub-agent of. */
  parent_title?: string | null
  detail: DbConversationDetail
}

export interface DbConversationDetail {
  summary: DbConversationSummary
  turns: MessageTurn[]
  session_stats?: SessionStats | null
  /** See `ConversationDetail.transcript_watermark` (threaded through the DB
   *  fetch path from the same parser detail). */
  transcript_watermark?: number | null
  /**
   * Id of the persisted user turn the backend identified as the in-flight prompt
   * (present only while a turn is running on this conversation's connection). The
   * timeline uses it to locate — and, while the live reply is in hand, hide — the
   * partial assistant turn some agents (OpenCode, Gemini) persist after the prompt
   * mid-stream, which would otherwise double-render against the live reply.
   * For a run Pi started by itself (no prompt) it names the System turn of its
   * "woken by" divider, or an id no turn carries before Pi wrote the run's
   * first reply.
   */
  in_flight_user_turn_id?: string | null
  /**
   * Turn-window metadata, present only when the request asked for a window
   * (`tailTurns`/`fromIndex`); their absence marks a legacy full response
   * (old server) and disables windowed merging. `turns` then holds
   * `full[turns_offset..]` while every other field still describes the full
   * transcript. See `src/lib/turn-window.ts` for the derivation helpers.
   */
  turns_offset?: number | null
  turns_total?: number | null
  /** Assistant turns in `full[0..turns_offset)` (baseline globalization). */
  assistant_turns_before_offset?: number | null
  /**
   * User turns in `full[0..turns_offset)`: the messages above the loaded
   * window, which the message navigator counts without loading them. Absent
   * from servers that predate the navigator outline
   * (`getFolderConversationOutline`), so it doubles as that capability flag.
   */
  user_turns_before_offset?: number | null
  /**
   * Structural fingerprint of `full[0..turns_offset)` as a fixed-width 16-hex
   * string (a raw u64 JSON number would be rounded past 2^53-1). Compared on
   * window refreshes to detect prefix rewrites (compaction), and used as the
   * seed for client-side chain extension.
   */
  prefix_hash?: string | null
  /**
   * Max timestamp across `full[0..turns_offset)`; absent when the window
   * covers the whole transcript. A background overlay turn may only be
   * retired by the watermark rule when its timestamp is STRICTLY greater
   * than this bound (its persisted twin is then provably inside the window).
   */
  uncovered_prefix_max_ts?: string | null
  /**
   * Set when the agent's own record of this session is gone (its transcript
   * file was deleted): the session can be neither resumed nor forked, so it
   * opens read-only, from the text codeg's search index kept of it. Absent on
   * every readable session, and from older servers.
   */
  history_unavailable?: HistoryUnavailable | null
}

/** Why a session's history is gone, as far as the server can tell:
 *  `agent_cleanup` — the agent deletes sessions past an age, and this one was
 *  past it (`retention_days`); `missing` — the file is gone for a reason it
 *  cannot tell. Unknown values from a newer server read as `missing`. */
export type HistoryUnavailableReason = "agent_cleanup" | "missing"

export interface HistoryUnavailable {
  reason: HistoryUnavailableReason | (string & {})
  /** The age past which the agent deletes a session, in days
   *  (`agent_cleanup` only). */
  retention_days?: number | null
  /** How many turns of the session the search index kept (their text only). */
  saved_turns: number
}

/** One turn's text as the message search kept it. */
export interface SavedTurn {
  /** The turn's position in the session as it was last read. */
  turn_idx: number
  role: "user" | "assistant" | "system"
  content: string
}

/** A session's saved text, ready to hand to a new session: `markdown` inline
 *  when it is short enough to sit in the composer, otherwise `path` — a file
 *  on the machine the agent runs on — and `chars` either way. */
export interface SavedHistoryExport {
  markdown?: string | null
  path?: string | null
  chars: number
  turns: number
}

/** One page of older history for reverse infinite scroll:
 *  `full[turns_offset .. turns_offset + turns.length)`. */
export interface ConversationTurnsPage {
  turns: MessageTurn[]
  turns_offset: number
  turns_total: number
  assistant_turns_before_offset: number
  /** User turns in `full[0..turns_offset)`; absent from older servers. */
  user_turns_before_offset?: number | null
  /** H(0..turns_offset) — adopted as the window fingerprint after a prepend. */
  prefix_hash: string
  /** H(0..min(beforeIndex, total)) — must equal the client's current window
   *  fingerprint for the page to legally join the loaded window. */
  prefix_hash_before_index: string
  uncovered_prefix_max_ts?: string | null
}

/**
 * The message navigator's outline of the history above the loaded window:
 * `full[0..min(beforeIndex, total))`, one entry per turn (`turns[i]` is
 * global turn `i`), each cut down by the backend to what
 * `extractSessionFilesGrouped` reads — so it indexes exactly like the full
 * turns would. Ids, roles and timestamps are kept, so any prefix of it can be
 * fingerprinted and checked against the window before it is used.
 */
export interface ConversationOutline {
  turns: MessageTurn[]
  turns_total: number
  /** H(0..turns.length). */
  prefix_hash: string
}

export type ConversationStatus =
  | "in_progress"
  | "pending_review"
  | "completed"
  | "cancelled"

/** Mirrors Rust `ConversationKind` (src-tauri/src/db/entities/conversation.rs).
 *  `loop` rows belong to the Loop Engineering workbench and never appear in
 *  the sidebar list; `delegate` rows nest under their parent's tool-call view. */
export type ConversationKind = "regular" | "chat" | "loop" | "delegate"

/** Mirrors Rust `FolderKind` (src-tauri/src/db/entities/folder.rs).
 *  `loop_worktree` is reserved for M2+ — add it here when the variant lands. */
export type FolderKind = "regular" | "chat"

export const STATUS_ORDER: ConversationStatus[] = [
  "in_progress",
  "pending_review",
  "completed",
  "cancelled",
]

export const STATUS_LABELS: Record<ConversationStatus, string> = {
  in_progress: "Open",
  pending_review: "Review",
  completed: "Completed",
  cancelled: "Cancelled",
}

export const STATUS_COLORS: Record<ConversationStatus, string> = {
  in_progress: "bg-yellow-400",
  pending_review: "bg-blue-500",
  completed: "bg-green-500",
  cancelled: "bg-red-500",
}

export const AGENT_DISPLAY_ORDER: BuiltinAgentType[] = [
  "codex",
  "claude_code",
  "open_code",
  "gemini",
  "open_claw",
  "cline",
  "hermes",
  "code_buddy",
  "kimi_code",
  "minimax_code",
  "pi",
  "grok",
  "cursor",
  "deepseek",
  "qoder",
  "antigravity",
  "kiro",
  "zcode",
  "trae",
  "command_code",
]

const AGENT_DISPLAY_ORDER_INDEX = new Map<AgentType, number>(
  AGENT_DISPLAY_ORDER.map((agent, index) => [agent, index])
)

/**
 * Sort built-ins into their curated order. Custom agents have no pinned
 * position, so they fall to the end and tie-break alphabetically among
 * themselves — a stable order that does not shuffle as agents are added.
 */
export function compareAgentType(a: AgentType, b: AgentType): number {
  const aIndex = AGENT_DISPLAY_ORDER_INDEX.get(a) ?? Number.MAX_SAFE_INTEGER
  const bIndex = AGENT_DISPLAY_ORDER_INDEX.get(b) ?? Number.MAX_SAFE_INTEGER
  if (aIndex !== bIndex) return aIndex - bIndex
  return a.localeCompare(b)
}

export const ALL_AGENT_TYPES: BuiltinAgentType[] = [
  "claude_code",
  "codex",
  "open_code",
  "gemini",
  "open_claw",
  "cline",
  "hermes",
  "code_buddy",
  "kimi_code",
  "minimax_code",
  "pi",
  "grok",
  "cursor",
  "deepseek",
  "qoder",
  "antigravity",
  "kiro",
  "zcode",
  "trae",
  "command_code",
]

export const MODEL_PROVIDER_AGENT_TYPES: BuiltinAgentType[] = [
  "claude_code",
  "codex",
  "gemini",
]

/**
 * How a Hermes provider's credentials are supplied:
 * - `apiKey`: codeg writes the key to `~/.hermes/.env`.
 * - `oauth`: set through the terminal `--setup` flow (no API-key field).
 * - `aws`: resolved from the AWS SDK credential chain (no API-key field).
 */
export type HermesProviderKind = "apiKey" | "oauth" | "aws"

/**
 * Curated Hermes providers the settings panel edits via structured fields.
 * Mirrors the backend `HERMES_PROVIDERS` table (commands/acp.rs), whose ids and
 * `.env` key vars come from Hermes' own `hermes_cli/auth.py` PROVIDER_REGISTRY.
 * The provider choice drives the linkage between the API key (~/.hermes/.env)
 * and the general config (~/.hermes/config.yaml `model.provider`/`base_url`).
 */
export interface HermesProviderOption {
  /** Canonical `model.provider` id written to config.yaml. */
  id: string
  /** Brand display name shown in the provider dropdown (not localized). */
  label: string
  /** Whether the provider takes a user-supplied base URL (OpenAI-compatible). */
  needsBaseUrl: boolean
  kind: HermesProviderKind
}

export const HERMES_PROVIDERS: HermesProviderOption[] = [
  // API-key providers — codeg writes the key var to ~/.hermes/.env.
  {
    id: "openrouter",
    label: "OpenRouter",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "openai-api",
    label: "OpenAI / Compatible",
    needsBaseUrl: true,
    kind: "apiKey",
  },
  // Hermes' built-in `custom` provider: a user-supplied OpenAI-compatible
  // endpoint. Unlike `openai-api` (key in ~/.hermes/.env), `custom` stores its
  // key + endpoint INLINE in config.yaml (`model.api_key`/`model.base_url`);
  // the backend routes them there. Shows both API Key + API URL fields.
  {
    id: "custom",
    label: "Custom (OpenAI-compatible)",
    needsBaseUrl: true,
    kind: "apiKey",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "gemini",
    label: "Google AI Studio",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "xai",
    label: "xAI Grok",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "zai",
    label: "Z.AI / GLM",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "minimax",
    label: "MiniMax",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "minimax-cn",
    label: "MiniMax (China)",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "kimi-coding",
    label: "Kimi / Moonshot",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "kimi-coding-cn",
    label: "Kimi / Moonshot (China)",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "nvidia",
    label: "NVIDIA NIM",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "alibaba",
    label: "Qwen (DashScope)",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "alibaba-coding-plan",
    label: "Alibaba Coding Plan",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "copilot",
    label: "GitHub Copilot",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "lmstudio",
    label: "LM Studio",
    needsBaseUrl: true,
    kind: "apiKey",
  },
  {
    id: "azure-foundry",
    label: "Azure Foundry",
    needsBaseUrl: true,
    kind: "apiKey",
  },
  {
    id: "stepfun",
    label: "StepFun",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "arcee",
    label: "Arcee AI",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "gmi",
    label: "GMI Cloud",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "huggingface",
    label: "Hugging Face",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "kilocode",
    label: "Kilo Code",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "opencode-zen",
    label: "OpenCode Zen",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "opencode-go",
    label: "OpenCode Go",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "xiaomi",
    label: "Xiaomi MiMo",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "tencent-tokenhub",
    label: "Tencent TokenHub",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "ollama-cloud",
    label: "Ollama Cloud",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  {
    id: "novita",
    label: "Novita AI",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  // New in Hermes 0.20.0.
  {
    id: "ai-gateway",
    label: "Vercel AI Gateway",
    needsBaseUrl: false,
    kind: "apiKey",
  },
  // OAuth / external providers — credentials set via the terminal `--setup` flow.
  {
    id: "nous",
    label: "Nous Portal",
    needsBaseUrl: false,
    kind: "oauth",
  },
  {
    id: "openai-codex",
    label: "OpenAI Codex",
    needsBaseUrl: false,
    kind: "oauth",
  },
  {
    id: "minimax-oauth",
    label: "MiniMax",
    needsBaseUrl: false,
    kind: "oauth",
  },
  {
    id: "xai-oauth",
    label: "xAI Grok",
    needsBaseUrl: false,
    kind: "oauth",
  },
  {
    id: "qwen-oauth",
    label: "Qwen",
    needsBaseUrl: false,
    kind: "oauth",
  },
  {
    id: "google-gemini-cli",
    label: "Gemini CLI",
    needsBaseUrl: false,
    kind: "oauth",
  },
  {
    id: "copilot-acp",
    label: "GitHub Copilot ACP",
    needsBaseUrl: false,
    kind: "oauth",
  },
  // AWS Bedrock — credentials from the AWS SDK chain.
  {
    id: "bedrock",
    label: "AWS Bedrock",
    needsBaseUrl: false,
    kind: "aws",
  },
  // Google Vertex AI (Hermes 0.20.0) — service-account JSON / application-
  // default credentials, configured via the terminal `--setup` flow like the
  // other no-key providers, hence `oauth` (no API-key or base-URL field).
  {
    id: "vertex",
    label: "Google Vertex AI",
    needsBaseUrl: false,
    kind: "oauth",
  },
]

/**
 * Normalized Hermes config projection returned in `AcpAgentInfo.config_json`
 * for `agent_type === "hermes"` (parsed from ~/.hermes/.env + config.yaml).
 */
export interface HermesLocalConfig {
  provider?: string
  model?: string
  baseUrl?: string
  apiKey?: string
  hermesHome?: string
  setupCommand?: string
  modelCommand?: string
}

export const AGENT_LABELS: Record<BuiltinAgentType, string> = {
  claude_code: "Claude Code",
  codex: "Codex",
  open_code: "OpenCode",
  gemini: "Gemini CLI",
  open_claw: "OpenClaw",
  cline: "Cline",
  hermes: "Hermes Agent",
  code_buddy: "CodeBuddy",
  kimi_code: "Kimi Code",
  minimax_code: "MiniMax Code",
  pi: "Pi",
  grok: "Grok",
  cursor: "Cursor",
  deepseek: "DeepSeek Harness",
  qoder: "Qoder",
  antigravity: "Google Antigravity",
  kiro: "Kiro CLI",
  zcode: "ZCode",
  trae: "TRAE CLI",
  command_code: "Command Code",
}

export const AGENT_COLORS: Record<BuiltinAgentType, string> = {
  claude_code: "bg-[#D97757]",
  codex: "bg-[#7A9DFF]",
  open_code: "bg-black",
  gemini: "bg-[#3186FF]",
  open_claw: "bg-emerald-600",
  cline: "bg-purple-500",
  hermes: "bg-amber-500",
  code_buddy: "bg-[#0052D9]",
  kimi_code: "bg-[#1783FF]",
  minimax_code: "bg-[#F23F5D]",
  pi: "bg-[#0D9488]",
  grok: "bg-neutral-900",
  cursor: "bg-zinc-800",
  deepseek: "bg-[#4D6BFE]",
  qoder: "bg-[#6C4CF1]",
  antigravity: "bg-[#1A73E8]",
  kiro: "bg-[#9046FF]",
  zcode: "bg-[#111827]",
  trae: "bg-[#32F08C]",
  command_code: "bg-black",
}

// ACP connection status (matches Rust ConnectionStatus)
export type ConnectionStatus =
  | "connecting"
  | "connected"
  | "prompting"
  | "disconnected"
  | "error"

/**
 * How far a connection has got towards a usable session (matches Rust
 * `AttachPhase`). `status` turns `connected` as soon as the agent answers
 * `initialize`; for a resumed session the agent then still has to open it,
 * which runs the user's SessionStart hooks and can take a while. The UI shows
 * this phase ("Resuming session · 14 s") until it reaches `ready`.
 */
export type AttachPhase =
  | "queued"
  /** Every account of the local account pool is at its limit: nothing is
   *  started until one frees up (`pool_resumes_at`). */
  | "pool_wait"
  | "starting"
  | "resuming"
  | "loading"
  | "creating"
  | "configuring"
  | "ready"
  | "failed"

export interface PromptCapabilitiesInfo {
  image: boolean
  audio: boolean
  embedded_context: boolean
}

export type PromptInputBlock =
  | { type: "text"; text: string }
  | {
      type: "image"
      data: string
      mime_type: string
      uri?: string | null
    }
  | {
      type: "resource"
      uri: string
      mime_type?: string | null
      text?: string | null
      blob?: string | null
    }
  | {
      type: "resource_link"
      uri: string
      name: string
      mime_type?: string | null
      description?: string | null
    }

export interface PromptDraft {
  blocks: PromptInputBlock[]
  displayText: string
}

// Permission option info from agent
export interface PermissionOptionInfo {
  option_id: string
  name: string
  kind: string
  /**
   * The option's ACP `_meta`, forwarded verbatim from the wire. codex-acp
   * ≥1.1.8 and claude-agent-acp ≥0.64.1 hang
   * `permission: {version: 1, changes: [...]}` here — see
   * `parsePermissionOptionChanges` in `lib/permission-request.ts`. Absent for
   * agents that send no option metadata.
   */
  meta?: Record<string, unknown> | null
}

/** Command-line access on this runtime (Rust `cli_run::CliAccessStatus`). */
export interface CliAccessStatus {
  enabled: boolean
  /** Listening, with the endpoint file published. */
  running: boolean
  /** The endpoint file this runtime publishes, whether or not it exists. */
  endpointFile: string
  /** Why access is on but not running. */
  error?: string | null
}

/** Rust `CommandToolStatus`: the desktop app's `codeg-cli` on the user's
 *  PATH (Settings → "Install command-line tool"). */
export interface CliToolStatus {
  /** `link`, `path`, `package` (on PATH already), or `none`. */
  method: "link" | "path" | "package" | "none"
  /** `codeg-cli`, or `codeg-cli-dev` for a development build. */
  command: string
  installed: boolean
  location?: string
  /** Another `codeg-cli` in the way, left as it is. */
  conflict?: string
  note?: string
}

// Who answered a permission request (Rust `PermissionAnswerOrigin`).
export type PermissionAnswerOrigin =
  | { kind: "user" }
  | { kind: "chat_channel" }
  | { kind: "cli_policy"; run_id: string }

/**
 * One answered permission request, as a record about its tool call (Rust
 * `ToolApprovalInfo`): live on the `tool_approval` event and the snapshot's
 * `tool_approvals`, and kept by the backend for reopened conversations.
 */
export interface ToolApprovalInfo {
  tool_call_id: string
  /** The chosen option's ACP kind (`allow_once`, `allow_always`,
   *  `reject_once`, `reject_always`), verbatim. */
  option_kind: string
  /** The chosen option's label in the agent's own words. */
  option_name: string
  /** `PermissionAnswerOrigin.kind` of whoever answered. */
  origin: string
  /** ISO timestamp. */
  decided_at: string
}

// --- ask_user_question (mirror of Rust `crate::acp::question`) ---

/** One selectable choice in an `ask_user_question` (mirror of `QuestionOption`). */
export interface QuestionOption {
  label: string
  description: string
}

/** A single multiple-choice question (mirror of Rust `QuestionSpec`). `id` is
 *  the backend-minted correlation key the answer is submitted against. Empty
 *  `options` means free-text: the card renders only its "Other" input (codex
 *  elicitation / MCP-server forms ask open questions this way). `is_secret`
 *  masks that input (absent on the wire for non-secret sources). */
export interface QuestionSpec {
  id: string
  question: string
  header: string
  multi_select: boolean
  options: QuestionOption[]
  is_secret?: boolean
  allow_other?: boolean
}

/** Awaiting-answer question set on the session (mirror of `PendingQuestionState`). */
export interface PendingQuestionState {
  question_id: string
  questions: QuestionSpec[]
  created_at: string
}

/** One question's answer submitted to `acp_answer_question`. `labels` carries
 *  the selected option labels plus any free-text "Other" the user typed. */
export interface QuestionAnswerItem {
  questionId: string
  labels: string[]
}

/** The full submission to `acp_answer_question`. `declined` is set when the
 *  user dismissed the card without choosing. */
export interface QuestionAnswer {
  answers: QuestionAnswerItem[]
  declined: boolean
}

// --- plan approval (mirror of Rust `crate::acp::plan_approval`) ---

/** Awaiting-decision Grok `exit_plan_mode` approval on the session (mirror of
 *  Rust `PendingPlanApprovalState`). The agent is blocked until the user acts. */
export interface PendingPlanApprovalState {
  approval_id: string
  tool_call_id: string
  plan_markdown: string
  created_at: string
}

/** Which action the user took on the plan-approval card (mirror of Rust
 *  `PlanApprovalDecision`). */
export type PlanApprovalDecision = "approve" | "request_changes" | "abandon"

/** The user's decision submitted to `acp_answer_plan_approval` (mirror of Rust
 *  `PlanApprovalAnswer`). `feedback` carries the freeform revision notes for a
 *  `request_changes` decision. */
export interface PlanApprovalAnswer {
  decision: PlanApprovalDecision
  feedback?: string | null
}

export interface SessionModeInfo {
  id: string
  name: string
  description?: string | null
}

export interface SessionModeStateInfo {
  current_mode_id: string
  available_modes: SessionModeInfo[]
}

export interface SessionConfigSelectOptionInfo {
  value: string
  name: string
  description?: string | null
}

export interface SessionConfigSelectGroupInfo {
  group: string
  name: string
  options: SessionConfigSelectOptionInfo[]
}

export interface SessionConfigSelectInfo {
  current_value: string
  options: SessionConfigSelectOptionInfo[]
  groups: SessionConfigSelectGroupInfo[]
}

/** An on/off toggle config option (ACP's unstable boolean config kind). Cline
 *  3.0.50+ ships one as `auto_approve` ("Auto-approve tools"). */
export interface SessionConfigBooleanInfo {
  current_value: boolean
}

export type SessionConfigKindInfo =
  | ({ type: "select" } & SessionConfigSelectInfo)
  | ({ type: "boolean" } & SessionConfigBooleanInfo)

export interface SessionConfigOptionInfo {
  id: string
  name: string
  description?: string | null
  category?: string | null
  kind: SessionConfigKindInfo
  /** The value the AGENT recommends (JetBrains AIR `recommendedValue`; codex-acp
   *  1.11.0+ names its default model and the current model's default reasoning
   *  effort, claude-agent-acp 0.76.0+ the same pair for model and effort).
   *  A hint only — `current_value` still says what is selected, and a
   *  recommendation matching no option simply marks nothing. Absent for agents
   *  that publish none, and on payloads predating the field. */
  recommended_value?: string | null
}

export interface AgentOptionsSnapshot {
  modes: SessionModeStateInfo | null
  config_options: SessionConfigOptionInfo[]
  /** Slash commands captured during the same transient probe as modes/config
   *  (empty when the agent advertises none in the probe window). */
  available_commands: AvailableCommandInfo[]
  /** What the agent accepts in a prompt, from the same probe. Lets a composer
   *  with no live session (the to-do task boxes) encode an attached image the
   *  way this agent takes it. Null when the agent advertised none. */
  prompt_capabilities?: PromptCapabilitiesInfo | null
  /** The options the probe was asked to set but did not end up holding —
   *  `model` here means the snapshot describes the agent's OTHER model, not
   *  the one asked for (the applied options' `current_value` is rewritten to
   *  the agent's own pick, so nothing else tells). Always sent by current
   *  backends; absent only from one that predates it. */
  unapplied_config_ids?: string[]
}

export interface AgentDelegationDefaults {
  mode_id?: string | null
  config_values: Record<string, string>
}

// ─── Assistants ────────────────────────────────────────────────────────────
// Mirrors src-tauri/src/models/assistant.rs (snake_case wire form). An
// assistant is a delegation preset the composer can @-mention: an identity, an
// agent with EVERY option it advertises picked explicitly, and standing
// instructions handed to the delegated child.

/** Palette keys an avatar colour is picked from (not colours: the UI maps each
 *  to its own light/dark treatment). Same list as the backend validates. */
export const ASSISTANT_AVATAR_COLORS = [
  "slate",
  "red",
  "orange",
  "amber",
  "green",
  "teal",
  "sky",
  "blue",
  "violet",
  "pink",
] as const
export type AssistantAvatarColor = (typeof ASSISTANT_AVATAR_COLORS)[number]

export type AssistantAvatar =
  | { kind: "monogram"; color: AssistantAvatarColor }
  | { kind: "emoji"; emoji: string; color: AssistantAvatarColor }
  /** A cropped, downscaled `data:image/(png|jpeg|webp);base64,…` URL. */
  | { kind: "image"; data_url: string }

export type AssistantOptionKind = "select" | "boolean"

/** One option of a saved selection, with the names the editor showed. */
export interface AssistantOptionLabel {
  id: string
  kind: AssistantOptionKind
  name: string
  /** The picked value's display name. A boolean's is drawn from its value. */
  value_label: string
}

/** The option list a selection was saved against. The settings list reads its
 *  names without probing; the backend checks the selection is complete
 *  against it. */
export interface AssistantLabelSnapshot {
  agent: string
  mode: string | null
  options: AssistantOptionLabel[]
}

/** The agent, its complete selection and the option list — always submitted
 *  together. */
export interface AssistantAgentConfig {
  agent_type: AgentType
  agent_options: AgentDelegationDefaults
  label_snapshot: AssistantLabelSnapshot
}

export interface AssistantInfo {
  id: number
  uid: string
  name: string
  description: string
  avatar: AssistantAvatar
  agent_type: AgentType
  /** May arrive without `config_values` when empty (serde skips it). */
  agent_options: AgentDelegationDefaults
  label_snapshot: AssistantLabelSnapshot
  instructions: string
  enabled: boolean
  sort_order: number
  /** Bumped by every write; a client keeps the higher one of two copies. */
  revision: number
  created_at: string
  updated_at: string
  /** Set on a soft-deleted assistant. Tombstones are kept so history can
   *  still draw it. */
  deleted_at: string | null
}

export interface AssistantDraft {
  name: string
  description: string
  avatar: AssistantAvatar
  agent_config: AssistantAgentConfig
  instructions: string
  enabled: boolean
}

/** An edit: only the fields present change. */
export interface AssistantPatch {
  name?: string
  description?: string
  avatar?: AssistantAvatar
  agent_config?: AssistantAgentConfig
  instructions?: string
  enabled?: boolean
}

/** Payload for `assistant://changed` — always whole rows. Mirrors the Rust
 *  `AssistantChange` (serde `tag = "kind"`). `resync`: re-read the list. */
export type AssistantChange =
  | { kind: "upsert"; assistant: AssistantInfo }
  | { kind: "reordered"; assistants: AssistantInfo[] }
  | { kind: "resync" }

export const ASSISTANT_CHANGED_EVENT = "assistant://changed"

// ─── Automations ───────────────────────────────────────────────────────────
// Mirrors src-tauri/src/models/automation.rs. Wire form is snake_case (serde
// default), matching AgentDelegationDefaults.

export type AutomationTriggerKind = "schedule" | "manual"
export type AutomationIsolation = "worktree_per_run" | "shared_in_root"
export type AutomationRunStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "skipped"

/** Display-only cache so the editor can render a value the live agent no longer
 *  offers (marked unavailable) instead of silently dropping it. */
export interface AutomationLabelSnapshot {
  agent_label?: string
  mode_label?: string
  config_labels?: Record<string, string>
  folder_label?: string
  branch_label?: string
}

/** What firing the automation does. Optional in stored configs — absent means
 *  the legacy `launch_session`. */
export type AutomationAction = "launch_session" | "enqueue_task"

/** The captured composer snapshot stored in `automation.config`. `mode_id` +
 *  `config_values` are exactly AgentDelegationDefaults; the model rides inside
 *  `config_values["model"]`, never as its own field. */
export interface AutomationConfig {
  action?: AutomationAction
  prompt_blocks: PromptInputBlock[]
  display_text: string
  mode_id?: string | null
  config_values: Record<string, string>
  label_snapshot?: AutomationLabelSnapshot | null
}

export interface Automation {
  id: number
  name: string
  enabled: boolean
  trigger_kind: AutomationTriggerKind
  cron: string | null
  timezone: string
  next_run_at: string | null
  agent_type: AgentType
  root_folder_id: number | null
  isolation: AutomationIsolation
  branch: string | null
  is_remote_branch: boolean
  // Serialized from an opaque JSON column; the backend falls back to `null`
  // when a stored blob fails to parse, so readers must guard against it.
  config: AutomationConfig | null
  last_run_at: string | null
  last_run_status: string | null
  last_run_conversation_id: number | null
  unseen_failures: number
  created_at: string
  updated_at: string
}

export interface AutomationRun {
  id: number
  automation_id: number
  status: AutomationRunStatus
  trigger: string
  scheduled_for: string | null
  started_at: string | null
  ended_at: string | null
  conversation_id: number | null
  worktree_folder_id: number | null
  stop_reason: string | null
  error: string | null
  summary: string | null
  created_at: string
}

/** Full create/update payload — the editor saves the whole automation wholesale. */
export interface AutomationDraft {
  name: string
  enabled: boolean
  trigger_kind: AutomationTriggerKind
  cron: string | null
  timezone: string
  agent_type: AgentType
  root_folder_id: number | null
  isolation: AutomationIsolation
  branch: string | null
  is_remote_branch: boolean
  config: AutomationConfig
}

// ─── Work tasks ────────────────────────────────────────────────────────────
// Mirrors src-tauri/src/models/work_task.rs. Wire form is snake_case like
// Automations. (Named WorkTask* because `Task` is taken by task-context.tsx.)

export type WorkTaskStatus =
  | "todo"
  | "queued"
  /** Out of the queue, setting up: worktree, init command, agent spawn. */
  | "preparing"
  | "running"
  | "awaiting_input"
  | "review"
  | "merging"
  | "done"
  | "failed"
  | "canceled"

/** The captured composer snapshot stored in `work_task.config`. Optional
 *  agent/mode/config fields are per-task overrides; empty = inherit the
 *  folder's task settings at launch. */
export interface WorkTaskConfig {
  prompt_blocks: PromptInputBlock[]
  display_text: string
  agent_type?: AgentType | null
  mode_id?: string | null
  config_values: Record<string, string>
  label_snapshot?: AutomationLabelSnapshot | null
  /** The branch this task is FOR: its worktree branches from that branch's tip
   *  and the merge lands back onto it. Absent/blank = the project folder's
   *  current branch when the task starts (and what every task created before
   *  the choice existed does). The branch actually used is recorded on
   *  `WorkTask.base_branch` once the worktree exists. */
  base_branch?: string | null
}

export interface WorkTask {
  id: number
  folder_id: number
  title: string
  // Serialized from an opaque JSON column; guard against a null parse fallback.
  config: WorkTaskConfig | null
  status: WorkTaskStatus
  /** agent_error | setup_error | verdict_blocked | interrupted */
  failure_reason: string | null
  last_error: string | null
  run_seq: number
  sort_order: number
  worktree_folder_id: number | null
  /** A worktree is recorded but unusable — its folder row was removed or its
   *  directory is gone from disk. Merge cannot run; review offers "complete"
   *  instead. Absent = false (stamped by the list/get commands). */
  worktree_missing?: boolean
  /** The agent that runs — or ran — this task, resolved by the list/get
   *  commands the way the engine resolves it at launch (the conversation that
   *  actually ran, else the task's override, else the folder's task settings,
   *  else the folder default). Absent/null = nothing configured anywhere. */
  agent_type?: AgentType | null
  conversation_id: number | null
  /** Live ACP connection of the current generation; stale after a settle —
   *  gate on status before attaching. */
  connection_id: string | null
  base_branch: string | null
  base_sha: string | null
  work_branch: string | null
  /** null = nothing pending; "failed" = worktree cleanup failed (retryable). */
  cleanup_state: string | null
  verdict: string | null
  result_summary: string | null
  files_changed: number | null
  additions: number | null
  deletions: number | null
  merge_commit: string | null
  /** How a done task ended: 'merged' | 'delivered_pr' |
   *  'accepted_without_merge'. Absent on live tasks and on rows finished
   *  before the column existed. */
  completion_kind?: string | null
  /** Acceptance red/green light of the current review, if a preflight
   *  command ran. */
  preflight: WorkTaskPreflight | null
  /** The merge this reviewed task is waiting to run — the user clicked merge
   *  while another task of the same project was landing. Absent/null = not
   *  queued; the rank comes from ordering the folder's queued tasks by
   *  `queued_at`. */
  merge_queued?: WorkTaskQueuedMerge | null
  archived_at: string | null
  /** Planned start of a to-do task (ISO); null = no plan. Consumed the moment
   *  the task is claimed, by the scheduler or by hand. */
  scheduled_at: string | null
  /** The user put this reviewed / failed task aside to handle later (ISO
   *  instant; "以后处理"): the board files it under Done and the attention badge
   *  stops counting it, while it stays as resumable as it was. Cleared by every
   *  way out of review / failed — a follow-up, retry, merge, completion or
   *  cancel. Absent/null = not put aside (read it through `isDeferred`). */
  deferred_at?: string | null
  /** Forge provenance ('forge_issue' | 'forge_pr'); absent = not forge-sourced. */
  source_kind?: string | null
  /** Canonical source key ({provider}:{host}:{owner_repo}:{kind}:{number}). */
  source_key?: string | null
  /** Source snapshot (url, title, numbers …); shape mirrors ForgeSourceMeta. */
  source_meta?: ForgeSourceMeta | null
  /** Where a task WITHOUT forge provenance delivered its work, and the pull
   *  request it opened there (mirrors Rust WorkTaskDelivery). Absent until such
   *  a task is first delivered, and always on a forge-sourced task — that
   *  one's pull request is `source_meta.result_pr`. */
  delivery?: WorkTaskDelivery | null
  /** The reply drafted for each thread of a forge-sourced task, keyed by item
   *  number (JSON object keys are strings) — what the write-back posts once
   *  the task is accepted. Absent = no draft: the comment is then the outcome
   *  line alone. */
  writeback_drafts?: Record<string, string> | null
  /** Latest agent_progress milestone OF THIS GENERATION — present on live
   *  (preparing/running/awaiting/merging) rows only. Scoped by run_seq, so a
   *  merge in flight never narrates the work round it is landing. */
  latest_progress?: string | null
  /** This generation is parked on its pre-prompt context compaction: the agent
   *  is working, but on shrinking the session rather than on the task. The one
   *  thing that explains a card sitting in 准备中 / 合并中 for minutes. */
  compacting?: boolean
  /** This generation's turn has ended but the agent still has background work
   *  going (a background shell, a monitor, the turn Claude Code starts on its
   *  own to read their results, a delegation), so the engine holds the run
   *  open instead of settling it — settling would end that work (mirrors Rust
   *  WorkTaskBackgroundWait). Absent when not waiting. */
  background_wait?: WorkTaskBackgroundWait | null
  created_at: string
  updated_at: string
  started_at: string | null
  settled_at: string | null
  finished_at: string | null
}

/** What a run held open past its turn's end is waiting for. */
export interface WorkTaskBackgroundWait {
  /** When the turn ended and the wait began. */
  since: string
  /** The work still running then, one short description each (a snapshot). */
  tasks: string[]
}

/** Provenance snapshot of a forge-triggered task (mirrors Rust ForgeSourceMeta). */
export interface ForgeSourceMeta {
  provider: ForgeProviderId
  server_host: string
  api_base: string
  account_id: string
  owner_repo: string
  number: number
  /** Canonical html URL, server-derived. */
  url: string
  /** Issue/PR title at trigger time. */
  title: string
  /** PR-only fields (absent on issues; filled by trigger-time hydration in M8). */
  base_ref?: string | null
  head_ref?: string | null
  head_sha?: string | null
  head_repo?: string | null
  /** URL of the PR the latest delivery reached — on a `done` task the one it
   *  finished in, on a task still in review the one its next delivery pushes
   *  into. */
  result_pr?: string | null
  /** Number of `result_pr`, recorded with it (absent on older rows). */
  result_pr_number?: number | null
  /** PR head the task's last push-back went onto (where the PR ended below
   *  the task's own work); absent until a push-back. */
  pushed_onto?: string | null
  /** The trigger dialog's write-back answer, frozen at trigger time. Absent on
   *  rows minted before the choice lived here — those stay silent. */
  writeback?: boolean | null
  /** Every issue of a task made from several related issues, lead first (the
   *  lead is also `number` / `url` / `title`). Absent on a one-item task. */
  items?: ForgeSourceItem[]
  /** Which of `items` the task's pull request closes — chosen at its first
   *  delivery and fixed from then on. Absent until then, and always on a
   *  one-item task. */
  pr_closes?: number[] | null
}

/** One issue of a task made from several related issues. */
export interface ForgeSourceItem {
  number: number
  url: string
  title: string
}

/** Where a task without forge provenance delivered its work: the repository
 *  and account its first delivery resolved from the project's `origin`
 *  (pinned from then on), and the pull request it reached there. Mirrors Rust
 *  `forge::WorkTaskDelivery`. */
export interface WorkTaskDelivery {
  provider: ForgeProviderId
  server_host: string
  account_id: string
  owner_repo: string
  pr_url: string
  pr_number: number
}

export type ForgeTab = "issues" | "prs"

/** Normalized across both forges. `merged` only reaches a pull request row —
 *  GitHub reports merged ones as plain `closed`, so the backend derives it. */
export type ForgeItemState = "open" | "closed" | "merged"

/** How the workbench list is ordered (mirrors Rust ForgeSort). Four NAMED
 *  orders rather than a field/direction pair: the two forges spell their sort
 *  fields differently and accept different sets, so this is the intersection. */
export type ForgeSort =
  | "newest"
  | "oldest"
  | "recently_updated"
  | "least_recently_updated"

/** One label as the forge paints it (mirrors Rust ForgeLabel). */
export interface ForgeLabel {
  name: string
  /** `#rrggbb`, normalized from GitHub's bare digits and GitLab's hashed ones —
   *  or null when the forge sent something that is not hex (GitLab accepts CSS
   *  colour names on write). Null draws the neutral chip. */
  color: string | null
}

/** The repository's label vocabulary (mirrors Rust ForgeLabelList). */
export interface ForgeLabelList {
  labels: ForgeLabel[]
  /** The repository has more labels than one page holds — said out loud so a
   *  filter list that stops at 100 does not read as complete. */
  truncated: boolean
}

/** One row of the forge workbench list (mirrors Rust ForgeIssueRow). */
export interface ForgeIssueRow {
  number: number
  title: string
  /** Capped body from the list payload — the trigger snapshot's source. */
  body: string | null
  state: string
  /** Draft / work-in-progress pull request. Always false for issues. */
  draft: boolean
  labels: ForgeLabel[]
  author: string | null
  /** The author's picture, `http(s)` only — under the same rule (and from the
   *  same sanitizer) as `ForgeComment.author_avatar`. Rides along with the list
   *  row on both forges, so the panel's author avatar costs no request. */
  author_avatar: string | null
  updated_at: string | null
  html_url: string
  is_pr: boolean
  /** Human comments (GitHub `comments` / GitLab `user_notes_count`) — system
   *  timeline events are excluded by both, which is what makes it mean
   *  "there is a discussion here". */
  comments: number
}

/** One page of the workbench list (mirrors Rust ForgeIssueList). */
export interface ForgeIssueList {
  rows: ForgeIssueRow[]
  /** 1-based page actually served (already clamped by the backend). */
  page: number
  per_page: number
  /** Matching items, or null when the forge declines to count — GitLab omits
   *  its totals past 10k rows, and its locally-filtered closed-MR query would
   *  report a count that includes rows the user cannot see. Null means the UI
   *  must fall back to previous/next instead of page numbers. */
  total_count: number | null
  /** How many of those matches the forge will actually PAGE through, when that
   *  is fewer than `total_count`. GitHub Search serves only the first 1000
   *  results and answers 422 past them, so page NUMBERS come from this and the
   *  "N results" summary from `total_count`. Null means every match is
   *  reachable (always so on GitLab). */
  reachable_count: number | null
  has_next: boolean
  /** GitHub search timed out; this page is partial. */
  incomplete: boolean
}

/** Who a write against a folder goes out as (mirrors Rust ForgeIdentity).
 *
 *  Resolved by the backend from the origin remote's host and an optional
 *  pinned account — the panel has no way to work it out, and the default
 *  account would be the wrong answer on any folder that is not on it.
 *  Deliberately carries no token: it is derived from the value that holds one. */
export interface ForgeIdentity {
  username: string
  /** `http(s)` only, like every other avatar the panel renders. */
  avatar_url: string | null
}

/** One human comment on a work item (mirrors Rust ForgeComment).
 *
 *  "Human" is the selection rule the backend applies: GitHub's review comments
 *  live on another endpoint and GitLab's system events ("changed the
 *  milestone") are filtered out, so this thread is exactly the set
 *  `ForgeIssueRow.comments` counts. */
export interface ForgeComment {
  /** The forge's own id, stringified — a React key and the de-duplication
   *  handle across pages, never a number to do arithmetic with. */
  id: string
  author: string | null
  /** `http(s)` only; null when the forge sent nothing usable. */
  author_avatar: string | null
  body: string
  created_at: string | null
  /** Present only when the comment was EDITED — both forges stamp an
   *  `updated_at` on creation, and the backend drops the ones that merely
   *  repeat `created_at`. */
  updated_at: string | null
  html_url: string | null
}

/** One page of an item's discussion (mirrors Rust ForgeCommentList). No total:
 *  neither forge counts this collection cheaply, and the count the panel shows
 *  is `ForgeIssueRow.comments`, which the list already paid for. */
export interface ForgeCommentList {
  comments: ForgeComment[]
  page: number
  per_page: number
  /** Whether the FORGE has another page. Not "the page came back full": GitLab
   *  drops system notes after paginating, so a page can hold no comments at
   *  all and still have a discussion behind it. */
  has_next: boolean
}

/** What the panel's state button does to an item (mirrors Rust
 *  ForgeStateAction). Two VERBS rather than a target state — that is what
 *  GitLab's API takes and what a button means. Merging is deliberately absent:
 *  it is a different operation with its own preconditions, not a state. It has
 *  its own door — see `ForgeMergeMethod`. */
export type ForgeStateAction = "close" | "reopen"

/** How a change is joined to its base branch (mirrors Rust ForgeMergeMethod).
 *
 *  One vocabulary, two very different offers behind it. GitHub takes the method
 *  per merge and lets a repository forbid any of the three. GitLab takes no
 *  method at all — the PROJECT picks between a merge commit, a rebase-merge and
 *  a fast-forward — and the only thing a caller chooses is whether to squash,
 *  so `rebase` never reaches it. Which is why the menu is built from
 *  `ForgeMergeOptions` rather than from this union. */
export type ForgeMergeMethod = "merge" | "squash" | "rebase"

/** What `merge` actually DOES to the history (mirrors Rust
 *  ForgeMergeStrategy).
 *
 *  The method and the result are the same question on GitHub — `merge` writes a
 *  merge commit, full stop. On GitLab they are not: the project's own setting
 *  picks between a merge commit, a rebase-then-merge and a fast-forward, and
 *  the API offers no override. This is what stops the menu promising a merge
 *  commit to a fast-forward-only project. */
export type ForgeMergeStrategy =
  | "merge_commit"
  | "rebase_merge"
  | "fast_forward"

/** The merge methods one repository permits (mirrors Rust ForgeMergeOptions).
 *
 *  Asked for separately from `ForgeChangeDetail` and only when the panel is
 *  about to draw the button: it is a REPOSITORY fact, and folding it into the
 *  detail would spend a request on every change opened merely to read it. */
export interface ForgeMergeOptions {
  /** In the order to offer them. EMPTY means the forge would not say — a token
   *  that reads the change but not the repository's settings gets this — and
   *  the panel then offers `merge` alone rather than entries that can only
   *  fail. */
  methods: ForgeMergeMethod[]
  /** Which one starts selected. Always a member of `methods` when that is
   *  non-empty. */
  default_method: ForgeMergeMethod
  /** What `merge` will do here — see `ForgeMergeStrategy`. */
  merge_strategy: ForgeMergeStrategy
}

/** How a check ended up, in ONE vocabulary (mirrors Rust ForgeCheckState).
 *
 *  GitHub crosses `status` with `conclusion` and keeps a second legacy
 *  commit-status vocabulary; GitLab has its own eleven job statuses. All three
 *  are folded by the backend, so this switches on five values instead of
 *  eighteen. `neutral` is deliberately not `success`: a skipped required check
 *  is not a pass. */
export type ForgeCheckState =
  | "queued"
  | "running"
  | "success"
  | "failure"
  | "neutral"

/** One CI check on a change's head commit (mirrors Rust ForgeCheck). */
export interface ForgeCheck {
  id: string
  name: string
  state: ForgeCheckState
  /** One-line detail — GitHub's status description, GitLab's stage. */
  summary: string | null
  /** `http(s)` only; null when the forge sent nothing usable. */
  url: string | null
  /** A failure here does not block the change (GitLab's `allow_failure`;
   *  always false on GitHub, which has no per-check equivalent). */
  allow_failure: boolean
}

/** A change's checks, and how much of the answer arrived (mirrors Rust
 *  ForgeCheckList).
 *
 *  `available: false` is NOT "no checks ran" — it means the forge would not
 *  say (a token without `checks:read`, CI disabled). An empty list under
 *  `available: true` means nothing is configured. Collapsing the two prints
 *  "no checks" over a repository whose pipeline is red.
 *
 *  `partial` is the same distinction one level down: GitHub keeps its checks
 *  in TWO collections behind TWO fine-grained permissions, so a token granted
 *  only one of them gets a 403 from one endpoint and an empty list from the
 *  other. That half answer must not be drawn as a complete one. */
export interface ForgeCheckList {
  checks: ForgeCheck[]
  available: boolean
  /** Some checks could not be read; this list may be missing entries. Always
   *  false when `available` is false — there is no partial answer to qualify. */
  partial: boolean
}

/** What a proposed change is, beyond what its list row says (mirrors Rust
 *  ForgeChangeDetail).
 *
 *  Every counter is nullable because the two forges answer different halves:
 *  GitHub's pull object carries additions/deletions/changed_files/commits,
 *  GitLab's merge request carries none of them. A zero would claim the change
 *  touches nothing, so absent stays absent. */
export interface ForgeChangeDetail {
  number: number
  /** Where it would land. */
  base_ref: string
  /** What would land. */
  head_ref: string
  /** `owner/repo` of the head, present ONLY when it is a fork. */
  head_repo: string | null
  head_sha: string | null
  draft: boolean
  state: string
  /** Tri-state on BOTH forges: null is "the server has not worked it out yet"
   *  (GitHub computes it asynchronously, GitLab says `unchecked`), which is a
   *  different answer from false. */
  mergeable: boolean | null
  /** The forge's own word for the situation, for a tooltip — the two
   *  vocabularies do not line up and a translation would read as a diagnosis. */
  merge_state: string | null
  additions: number | null
  deletions: number | null
  changed_files: number | null
  commits: number | null
  checks: ForgeCheckList
  /** Workflow runs held for a maintainer's approval (GitHub fork changes
   *  only). Null when there is nothing to say — not GitHub, not a fork, or
   *  Actions not readable. Held runs have produced NO check yet, which is why
   *  this sits beside `checks` rather than in it. */
  workflow_approval: ForgeWorkflowApproval | null
}

/** A workflow run held for approval (mirrors Rust ForgePendingRun). */
export interface ForgePendingRun {
  id: string
  name: string
  url: string | null
}

/** Runs a change waits on a maintainer for (mirrors Rust
 *  ForgeWorkflowApproval). */
export interface ForgeWorkflowApproval {
  runs: ForgePendingRun[]
  /** The search was cut short; there may be held runs not listed here. */
  incomplete: boolean
  /** The runs cannot be tied to this change alone (another open change from
   *  the same fork branch) — approve on the forge, not here. */
  ambiguous: boolean
  /** Whether the account can push (what approving needs); null = unknown. */
  can_approve: boolean | null
}

/** What an approval did (mirrors Rust ForgeApproveResult). */
export interface ForgeApproveResult {
  approved: number
  failed: { name: string; message: string }[]
  incomplete: boolean
}

/** A whole change's CI as one word (mirrors Rust ForgeCheckVerdict). */
export type ForgeCheckVerdict = "failure" | "running" | "success" | "neutral"

/** Mirrors Rust ForgeCheckCounts. */
export interface ForgeCheckCounts {
  passing: number
  failing: number
  pending: number
  neutral: number
  total: number
}

/** One list row's CI (mirrors Rust ForgeCheckSummary). */
export interface ForgeCheckSummary {
  number: number
  /** null = the forge says this change has no checks. */
  verdict: ForgeCheckVerdict | null
  /** null where the forge gives a verdict without a breakdown. */
  counts: ForgeCheckCounts | null
  /** Workflow runs held for approval (GitHub only; 0 elsewhere). */
  awaiting_approval: number
}

/** One page's CI summaries. A change missing from `items` is UNKNOWN — not
 *  the same as `verdict: null` — and both draw nothing. */
export interface ForgeCheckSummaryList {
  available: boolean
  items: ForgeCheckSummary[]
}

/** How a file was touched (mirrors Rust ForgeFileStatus). */
export type ForgeFileStatus = "added" | "removed" | "modified" | "renamed"

/** One file a change touches (mirrors Rust ForgeChangedFile). */
export interface ForgeChangedFile {
  /** Path AFTER the change (the old one for a deletion). */
  path: string
  /** Where a rename came from; null otherwise. */
  previous_path: string | null
  status: ForgeFileStatus
  /** Null when the forge does not count — a binary file has no line counts on
   *  either forge. */
  additions: number | null
  deletions: number | null
  binary: boolean
  /** The file's own unified diff, as the forge shipped it with the page — it
   *  costs no extra request, the backend simply stopped discarding it.
   *
   *  Null means there is nothing to open onto, for either of two reasons: the
   *  content is binary, or the forge WITHHELD the diff (GitHub omits it past
   *  its own size limit while still reporting the line counts). Neither is an
   *  empty diff, which is why the row offers no reveal rather than a reveal
   *  onto nothing. */
  patch: string | null
}

/** One page of a change's file list (mirrors Rust ForgeChangedFileList). */
export interface ForgeChangedFileList {
  files: ForgeChangedFile[]
  page: number
  per_page: number
  /** From the forge's own pagination signal, never from the row count. */
  has_next: boolean
}

/** Cached image resource; account credentials and bytes stay off JSON/IPC. */
export interface ForgeImage {
  mime_type: string
  url: string
}

/** A folder's `origin` remote parsed into forge coordinates. */
export interface ForgeRemote {
  server_host: string
  owner_repo: string
  remote_url: string
  /** The instance's web root — scheme, host, port and mount path — as the
   *  account the backend reads this host with spells it (`https://{host}`
   *  when there is none). What an SSH remote's repository link is built on.
   *  Absent from a server that predates the field — a remote codeg-server can
   *  be older than the app connected to it. */
  web_origin?: string
  /** Which forge this host is — decided by the backend from the configured
   *  accounts and the hostname, never chosen here. */
  provider: ForgeProviderId
  /** Whether `provider` is KNOWN rather than assumed — an account configured
   *  for the host, or a hostname naming one of the supported forges. `false` is
   *  a remote that parsed perfectly well but lives somewhere codeg cannot read
   *  (Bitbucket, Gitee): the panel names the forges it does support rather than
   *  spending a call that fails as a raw API error. */
  supported: boolean
}

/** Latest task (any state) for a source key — the row chip's data. */
export interface ForgeTaskLink {
  source_key: string
  task_id: number
  status: WorkTaskStatus
  /** The task was put aside to handle later (see `WorkTask.deferred_at`) —
   *  the chip names that instead of its review / failure. Absent = false. */
  deferred?: boolean
  verdict: string | null
  updated_at: string
  /** The numbers of every item the task handles, lead first — more than one
   *  for a task made from several related issues. Absent on older servers. */
  items?: number[]
}

/** How the trigger dialog asks the work item to be handled. A template NAME
 *  the server resolves into its own instruction text — prompt text never
 *  crosses the wire. `fix`/`plan_first` are issue scenarios,
 *  `review_fix`/`review_only` are PR/MR scenarios.
 *
 *  Both issue templates confirm the reported problem is real before acting on
 *  it, which is why there is no "investigate only" entry: the server refuses
 *  that retired name rather than mapping it onto one of these. */
export type ForgeScenarioId =
  | "fix"
  | "plan_first"
  | "review_fix"
  | "review_only"

/** Trigger payload (client supplies coordinates + display snapshot only —
 *  the server derives everything trusted). */
export interface ForgeTaskDraftInput {
  folder_id: number
  source: {
    kind: "issue" | "pr"
    provider: ForgeProviderId
    server_host: string
    account_id?: string | null
    owner_repo: string
    number: number
  }
  snapshot: {
    title: string
    body?: string | null
    labels?: string[]
    author?: string | null
  }
  /** Absent/null = the kind's default (`fix` for issues, `review_fix` for
   *  proposed changes). */
  scenario?: ForgeScenarioId | null
  instruction?: string | null
  /** Comment the outcome back on this item once the task finishes — the
   *  trigger dialog's own box, recorded on the task and frozen at trigger
   *  time. Always sent explicitly by the dialog; ABSENT is read server-side as
   *  "silent", not as the dialog's default, because a request without it came
   *  from a client that never showed the question. */
  writeback?: boolean | null
  agent_type?: string | null
  force?: boolean
}

/** One scope's repository-panel preferences — mirrors
 *  `forge::settings::ForgePanelSettings`.
 *
 *  What lives here is the dimension this page adds on top of a folder's
 *  task-settings stage prompts: how you like an ISSUE handled, and what you
 *  always want said for a review as opposed to a fix. */
export interface ForgePanelSettings {
  /** Scenario the trigger dialog preselects for an issue; null = the built-in
   *  default. Consumed by the DIALOG — the request it then sends always names
   *  a scenario outright. */
  default_issue_scenario?: ForgeScenarioId | null
  /** Same, for a pull/merge request. */
  default_pr_scenario?: ForgeScenarioId | null
  /** What the trigger dialog's write-back switch starts as. Only the starting
   *  position: the switch is on screen every time, and what it says when the
   *  user presses Create is what the task records. */
  writeback_default: boolean
  /** End every comment codeg posts with the "🤖 Generated with Codeg" line.
   *  Optional here because a blob from a build that predates it has none,
   *  which the backend reads as on — the default. */
  comment_footer?: boolean
  /** Standing instructions appended after a scenario's built-in wording,
   *  keyed by scenario id plus the reserved `all` (every scenario). */
  scenario_prompts: Record<string, string>
  /** Auto-processing for this scope. Always sent by the backend; optional here
   *  because a blob from a build that predates it has none, which reads as
   *  auto-processing off. */
  auto?: ForgeAutoSettings
}

/** Auto-processing of one scope — mirrors `forge::settings::ForgeAutoSettings`.
 *
 *  Matching OPEN items become tasks, each at most once, picked up by a
 *  schedule, a webhook, or both. Rule patterns are case-insensitive and `*`
 *  matches any run of characters (`area/*`, `*[bot]`); exclusions always win
 *  over inclusions. */
export interface ForgeAutoSettings {
  /** Scan the repository on a timer. */
  schedule: boolean
  /** Minutes between scheduled scans (1–1440; clamped server-side). */
  interval_minutes: number
  /** Scan as soon as the forge delivers a webhook for the repository. */
  webhook: boolean
  /** What the forge signs deliveries with. Generated on save when the webhook
   *  is on and none is set; kept when it is switched off. */
  webhook_secret: string | null
  issues: boolean
  pull_requests: boolean
  /** Scenario an automatic issue task runs; null = the kind's default. */
  issue_scenario: string | null
  pr_scenario: string | null
  include_labels: string[]
  exclude_labels: string[]
  include_authors: string[]
  exclude_authors: string[]
  skip_drafts: boolean
  /** Queue the task as soon as it exists (subject to the folder's concurrency
   *  limit) instead of leaving it in To-do. */
  auto_start: boolean
  /** Comment the outcome back on the item when the task finishes. */
  writeback: boolean
  /** Also pick up items already open, untouched, before switch-on. */
  include_existing: boolean
  /** When auto-processing was switched on (ISO). SERVER-STAMPED — a value
   *  sent from here is ignored. */
  enabled_at: string | null
}

/** What set an auto-processing scan off. */
export type ForgeAutoTrigger = "schedule" | "webhook" | "manual"

/** Why a listed item was passed over — the first rule that ruled it out. */
export type ForgeAutoSkip =
  | "kind"
  | "not_open"
  | "draft"
  | "excluded_label"
  | "excluded_author"
  | "missing_label"
  | "author_not_included"

/** One scan's report — mirrors `forge::auto::ScanReport`. */
export interface ForgeAutoScanReport {
  trigger: ForgeAutoTrigger
  started_at: string
  finished_at: string
  /** Why the scan stopped before it could look at anything. */
  error: string | null
  /** The window's start; null = every open item. */
  since: string | null
  examined: number
  matched: number
  already_handled: number
  created: {
    number: number
    is_pr: boolean
    title: string
    task_id: number
    started: boolean
    start_error: string | null
  }[]
  failed: { number: number; is_pr: boolean; error: string }[]
  skipped: Partial<Record<ForgeAutoSkip, number>>
  /** The listing hit its page bound; the next scan re-reads the same window. */
  truncated: boolean
}

/** Where auto-processing stands for one folder — mirrors
 *  `forge::auto::ForgeAutoStatus`. In-memory on the backend: a restart starts
 *  the record afresh. */
export interface ForgeAutoStatus {
  /** False in a codeg that does not run auto-processing (another process
   *  holds the task engine for this data directory). */
  available: boolean
  scanning: boolean
  last_scan: ForgeAutoScanReport | null
  next_scan_at: string | null
  last_delivery_at: string | null
}

/** Every scope of the panel's preferences — mirrors
 *  `forge::settings::ForgeSettingsStore`.
 *
 *  Scoped the same way task settings are: a global row plus optional per-folder
 *  overrides, and an override wins WHOLESALE rather than merging field by
 *  field. Sent as one value because the settings dialog shows one folder while
 *  saying whether that folder is following the global row, which takes both. */
export interface ForgeSettingsStore {
  global: ForgePanelSettings
  /** Keyed by folder id (JSON has no integer keys, so they arrive as strings).
   *  A folder with no entry follows `global` — absence IS the answer, so there
   *  is no separate "follows global" flag to keep in sync. */
  folders: Record<string, ForgePanelSettings>
}

/** Reserved `scenario_prompts` key applied to every scenario. */
export const FORGE_SCENARIO_PROMPT_ALL = "all"

/** Discriminated trigger outcome — duplicate/mismatch are answers, not errors. */
export type ForgeCreateResult =
  | { outcome: "created"; task: WorkTask }
  | { outcome: "duplicate"; existing: WorkTask }
  | { outcome: "folder_mismatch"; folder_remote: ForgeRemote | null }

/** Several related issues handled as ONE task (one agent, one worktree, one
 *  pull request) — coordinates and display snapshots only, like
 *  `ForgeTaskDraftInput`. */
export interface ForgeIssuesTaskDraftInput {
  folder_id: number
  source: {
    provider: ForgeProviderId
    server_host: string
    account_id?: string | null
    owner_repo: string
  }
  /** At least two distinct issues. */
  items: {
    number: number
    snapshot: ForgeTaskDraftInput["snapshot"]
  }[]
  /** `fix` or `plan_first`; absent = `fix`. */
  scenario?: ForgeScenarioId | null
  instruction?: string | null
  /** One answer for every issue — each gets its own comment, or none does. */
  writeback?: boolean | null
  agent_type?: string | null
  force?: boolean
}

/** One issue a live task already handles, and that task. */
export interface ForgeCreateConflict {
  number: number
  existing: WorkTask
}

/** `ForgeCreateResult` for several issues: a dedup hit names every issue a
 *  live task already handles. */
export type ForgeIssuesCreateResult =
  | { outcome: "created"; task: WorkTask }
  | { outcome: "duplicate"; conflicts: ForgeCreateConflict[] }
  | { outcome: "folder_mismatch"; folder_remote: ForgeRemote | null }

/** A merge parked on a reviewed task while its project lands another one. */
export interface WorkTaskQueuedMerge {
  /** The commit message the user typed; null = the agent writes it. */
  message: string | null
  delete_worktree: boolean
  /** Extra directions for the merge agent, kept so a merge that waited its turn
   *  lands under what the user asked for when they queued it. */
  instructions?: string | null
  /** Place in line (ISO instant) — the order the engine's pump dispatches in. */
  queued_at: string
}

/** Result of the folder's preflight command for one review generation. */
export interface WorkTaskPreflight {
  status: "running" | "passed" | "failed"
  /** Display name of the folder command that ran. */
  command: string
  exit_code?: number | null
  /** Trailing combined output — present when the light is red. */
  output_tail?: string | null
}

/** One append-only timeline entry ("how the task advanced"). */
export interface WorkTaskEvent {
  id: number
  task_id: number
  kind: string
  actor: string
  payload: Record<string, unknown> | null
  created_at: string
}

export interface WorkTaskDraft {
  folder_id: number
  title: string
  config: WorkTaskConfig
}

/** A saved task blueprint (global; the folder is picked at creation time).
 *  Saving under an existing name replaces that template. */
export interface WorkTaskTemplate {
  id: number
  name: string
  title: string
  // Serialized from an opaque JSON column; guard against a null parse fallback.
  config: WorkTaskConfig | null
  created_at: string
  updated_at: string
}

/** Per-folder task defaults (work_task_settings.config). */
export interface WorkTaskFolderSettings {
  default_agent_type?: AgentType | null
  mode_id?: string | null
  config_values: Record<string, string>
  label_snapshot?: AutomationLabelSnapshot | null
  auto_process: boolean
  /** 0 = unlimited. */
  max_concurrent: number
  merge_strategy: "squash" | "merge"
  /** Land reviewed tasks automatically: when a task settles into review and is
   *  actually mergeable, the engine dispatches the same merge the button would
   *  (agent-written commit message, worktree per `delete_worktree_default`). */
  auto_merge: boolean
  delete_worktree_default: boolean
  /** Directory new task worktrees are created IN — each task still gets its
   *  own `<repo>-task-<id>` directory under it. Null/blank keeps them next to
   *  the project folder; `~` expands and a relative path resolves against the
   *  project folder. */
  worktree_root?: string | null
  /** folder_command id run in the worktree when a task settles into review
   *  (the acceptance red/green light); null = no preflight. */
  preflight_command_id?: number | null
  /** Free-form preflight shell line; wins over `preflight_command_id`. */
  preflight_command?: string | null
  /** Shell line run inside a freshly created worktree before the agent
   *  starts (deps install, env seeding). */
  init_command?: string | null
  /** Context-window occupancy (percent) at or above which a round that RESUMES
   *  the task's session compacts first: the engine sends `compact_command`,
   *  waits for that turn to land, and only then sends the round's own message.
   *  0 = off. A fresh session is never compacted — it starts empty. */
  auto_compact_percent: number
  /** The command sent to compact, verbatim (e.g. `/compact`). Null/blank
   *  resolves per agent: what the live session advertises, else a built-in
   *  default for the agents codeg knows first-hand. */
  compact_command?: string | null
  /** Extra instructions appended after the built-in prompt of a launch stage.
   *  Keys are the engine's stage ids (`work` | `retry` | `return` | `merge`)
   *  plus the reserved `all`, which applies to every stage. */
  stage_prompts?: Record<string, string> | null
}

/** Changed file of a task worktree vs its recorded base. */
export interface WorkTaskChangedFile {
  file: string
  additions: number
  deletions: number
}

/** A file a task worktree holds uncommitted — what a delivery commits first
 *  when the user agrees to. `status`: `A` added or untracked, `M` modified,
 *  `D` deleted, `R` renamed or copied. */
export interface WorkTaskUncommittedFile {
  file: string
  status: "A" | "M" | "D" | "R"
}

// --- Token usage dashboard (mirror of src-tauri/src/models/token_usage.rs) ---

export type TokenUsageBucket = "hour" | "day" | "week" | "month"

export interface TokenUsageFilter {
  /** Inclusive lower bound, ISO-8601. Omit for "since the first recorded turn". */
  start?: string | null
  /** Exclusive upper bound, ISO-8601. Omit for "up to now". */
  end?: string | null
  /** Selected folders; each is expanded server-side to its worktree children. */
  folderIds?: number[] | null
  /** `conversation.agent_type` wire names. */
  agentTypes?: string[] | null
  models?: string[] | null
  bucket: TokenUsageBucket
  /** `-new Date().getTimezoneOffset()` — all buckets are local-time buckets. */
  tzOffsetMinutes: number
  /** Also compute the equally-long window before `start`, for delta chips. */
  comparePrevious?: boolean
}

export interface TokenUsageTotals {
  input_tokens: number
  output_tokens: number
  cache_creation_tokens: number
  cache_read_tokens: number
  total_tokens: number
  turn_count: number
  conversation_count: number
  /** Summed generation time of the counted turns, not time spent in the app. */
  duration_ms: number
  active_days: number
}

export interface TokenUsagePoint {
  /** `YYYY-MM-DD` (day/week) or `YYYY-MM` (month), in the viewer's local time. */
  bucket_key: string
  start: string
  end: string
  input_tokens: number
  output_tokens: number
  cache_creation_tokens: number
  cache_read_tokens: number
  total_tokens: number
  turn_count: number
  conversation_count: number
}

export interface TokenUsageBreakdownItem {
  /** Folder id as a string, agent wire name, or model name. */
  key: string
  label: string
  input_tokens: number
  output_tokens: number
  cache_creation_tokens: number
  cache_read_tokens: number
  total_tokens: number
  turn_count: number
  conversation_count: number
}

export interface TokenUsageHeatCell {
  /** 0 = Monday … 6 = Sunday, local time. */
  weekday: number
  /** 0–23, local time. */
  hour: number
  total_tokens: number
  turn_count: number
}

export interface TokenUsageConversationItem {
  conversation_id: number
  title: string | null
  agent_type: string
  folder_label: string | null
  total_tokens: number
  turn_count: number
  last_activity_at: string
}

export interface TokenUsageStreak {
  longest_days: number
  current_days: number
  current_ends_on: string | null
}

export interface TokenUsageReport {
  range_start: string | null
  range_end: string | null
  bucket: TokenUsageBucket
  totals: TokenUsageTotals
  previous_totals: TokenUsageTotals | null
  series: TokenUsagePoint[]
  by_folder: TokenUsageBreakdownItem[]
  by_agent: TokenUsageBreakdownItem[]
  by_model: TokenUsageBreakdownItem[]
  heatmap: TokenUsageHeatCell[]
  top_conversations: TokenUsageConversationItem[]
  streak: TokenUsageStreak
  first_activity_at: string | null
  last_activity_at: string | null
  /** The scan hit its row cap — the numbers cover only the most recent slice. */
  truncated: boolean
}

export interface TokenUsageFolderFacet {
  folder_id: number
  /** Compact display name: the alias when set, else the folder name. The filter
   *  list renders `alias [ name ]` from `name` + `alias` instead. */
  label: string
  /** The folder's real (on-disk) directory name, alias or not. */
  name: string
  /** User-set display alias, or null when unset. */
  alias: string | null
  path: string
  parent_id: number | null
}

export interface TokenUsageFacets {
  folders: TokenUsageFolderFacet[]
  agents: string[]
  models: string[]
  data_start: string | null
  data_end: string | null
}

export interface TokenUsageSyncStatus {
  total_conversations: number
  synced_conversations: number
  stale_conversations: number
  fact_rows: number
  last_synced_at: string | null
  running: boolean
}

export interface TokenUsageSyncResult {
  scanned: number
  synced: number
  skipped: number
  /** Real faults — retried next pass. The only counter that warrants a toast. */
  failed: number
  /** Transcripts that are gone for good: facts kept, stamp settled, never
   *  retried. Deliberately silent — the reader cannot act on it. */
  lost: number
  turns_written: number
  tokens_written: number
  pruned_conversations: number
}

// ─── Usage by session, thread and account (mirrors the tail of
// `models/token_usage.rs`) ───

/** The account key of calls no pool record matched. */
export const TOKEN_USAGE_NO_ACCOUNT = "__none__"

export interface TokenUsageSessionsQuery {
  filter: TokenUsageFilter
  /** `null` counts every call; a list counts only calls the named accounts
   *  served (`TOKEN_USAGE_NO_ACCOUNT` for unmatched ones). */
  accounts: string[] | null
  limit?: number | null
}

/** `cost_usd` is at API list prices; `pct` is percent of the serving
 *  account's weekly limit (0–100). Both are `null` where unknown. */
export interface TokenUsageSlice {
  tokens: number
  cost_usd: number | null
  pct: number | null
  calls: number
}

export interface TokenUsageAccountShare {
  account: string
  usage: TokenUsageSlice
}

export interface TokenUsageThreadItem {
  /** `""` for the main thread, else the sub-agent's agent id. */
  key: string
  main: boolean
  label: string | null
  agent_type: string | null
  usage: TokenUsageSlice
  by_account: TokenUsageAccountShare[]
}

export interface TokenUsageSessionItem {
  conversation_id: number
  title: string | null
  agent_type: string
  folder_label: string | null
  last_activity_at: string | null
  usage: TokenUsageSlice
  /** Per-call data: threads and the account split are filled (Claude). */
  detail: boolean
  by_account: TokenUsageAccountShare[]
  threads: TokenUsageThreadItem[]
}

export interface TokenUsageAccountItem {
  account: string
  /** `claude`, `provider`, `link` (through a linked pool) or `none`. */
  kind: string
  usage: TokenUsageSlice
  pool_cost_usd: number
  pool_pct: number
  pool_calls: number
  pool_metered_pct: number
  usd_per_pct: number | null
  usd_per_pct_measured: boolean
}

export interface TokenUsagePoolState {
  configured: boolean
  reachable: boolean
  error: string | null
  last_pulled_at: string | null
  records_since: string | null
}

export interface TokenUsageSessionsReport {
  pool: TokenUsagePoolState
  accounts: TokenUsageAccountItem[]
  sessions: TokenUsageSessionItem[]
  /** Some Claude sessions are still being read; ask again shortly. */
  indexing: boolean
}

// ─── Subscription plan usage (mirrors `commands/plan_usage.rs`) ───

export type PlanUsageAgent = "claude_code" | "codex" | "grok"

/** `session` is the short rolling window (5 hours), `weekly_model` a weekly
 *  cap scoped to one model family (Opus / Sonnet). */
export type PlanUsageWindowKind =
  | "session"
  | "weekly"
  | "weekly_model"
  | "other"

/** `live` — pushed by a running agent; `transcript` — read from the agent's
 *  own session log; `saved` — a live reading kept across a codeg restart;
 *  `asked` — asked of the agent through its own method (Grok's billing). */
export type PlanUsageSource = "live" | "transcript" | "saved" | "asked"

/** `usd` — US dollars; `credits` — the provider's own credits, not money. */
export type PlanUsageBalanceUnit = "usd" | "credits"

/** Money or credits beside a provider's windows: Grok's pay-as-you-go
 *  spending (`pay_as_you_go`) and prepaid credits (`prepaid`), Codex's
 *  purchased credits (`credits`). Only what the source states is filled. */
export interface PlanUsageBalance {
  id: string
  unit: PlanUsageBalanceUnit
  /** What is left to spend. */
  remaining: number | null
  /** Spent so far against `limit`. */
  used: number | null
  /** The cap `used` counts against; `0` allows none. */
  limit: number | null
  /** No cap at all. */
  unlimited: boolean
}

export interface PlanUsageWindow {
  /** Claude's `rateLimitType` (`five_hour`, `seven_day`, `seven_day_opus`…)
   *  or Codex's `primary` / `secondary`. */
  id: string
  kind: PlanUsageWindowKind
  /** Short, language-neutral label from the backend: `5h`, `7d`, `Opus`. */
  label: string
  /** 0–100. */
  used_percent: number
  /** Epoch seconds. */
  resets_at: number | null
  window_minutes: number | null
  /** Epoch seconds this window was last reported at. */
  observed_at: number | null
}

export interface PlanUsageSnapshot {
  agent: PlanUsageAgent
  windows: PlanUsageWindow[]
  plan_label: string | null
  /** `ok` | `warning` | `limited` | `overage`, when the source says. */
  status: string | null
  /** Epoch seconds the newest numbers were observed at. */
  observed_at: number
  source: PlanUsageSource
  /** Balances the source states beside its windows; absent for most. */
  balances?: PlanUsageBalance[]
}

/** How the newest ask of a provider went (`commands/plan_usage/providers.rs`). */
export type ProviderReadState =
  | "ok"
  | "not_installed"
  | "not_signed_in"
  | "team_managed"
  | "unsupported"
  | "failed"

export interface GrokUsageRead {
  state: ProviderReadState
  /** The agent's own words for a state other than `ok`. */
  message: string | null
  /** Epoch seconds of the ask. */
  checked_at: number
  snapshot: PlanUsageSnapshot | null
}

/** An agent codeg ran lately whose plan limits nothing reports. Tokens are
 *  codeg's own count from the session logs. */
export interface UnreportedAgentUsage {
  agent_type: string
  tokens_7d: number
  tokens_30d: number
  sessions_30d: number
  /** Epoch seconds of the newest counted turn. */
  last_used_at: number | null
}

export interface ProviderUsageReport {
  grok: GrokUsageRead
  unreported: UnreportedAgentUsage[]
}

export interface PlanUsageReport {
  /** One entry per agent that has data. */
  snapshots: PlanUsageSnapshot[]
  /** Where Codex rollouts were looked for. */
  codex_sessions_dir: string | null
  /** Any Codex rollout exists there, with or without limits. */
  codex_rollouts_found: boolean
  /** The local account pool the agent's requests go through, when one is
   *  configured (`commands/usage_pool.rs`). Absent otherwise. */
  pool?: PlanUsagePool | null
}

// ─── Usage-limit resets (mirrors `commands/limit_resets.rs`) ───

/** What a reset refills: the short window, the weekly one, every limit, or
 *  — a pool grant only — one model family's own weekly limit and not the
 *  general one (`model_weekly`). `other`: what it refills isn't known. */
export type LimitResetKind =
  | "session"
  | "weekly"
  | "model_weekly"
  | "full"
  | "other"

/** One Codex reset credit. Claude Code offers its resets only in its own
 *  apps; a pool's Claude accounts carry theirs on the pool reading
 *  ({@link PlanUsagePoolResets}). */
export interface LimitResetItem {
  /** The provider's id, which `use_limit_reset` takes. `null` when only a
   *  count is known and the provider picks. */
  id: string | null
  kind: LimitResetKind
  /** The provider's own name for it ("Full reset"). */
  label: string | null
  description: string | null
  /** Resets it holds; a Codex credit is one. */
  count: number
  /** Epoch seconds. */
  expires_at: number | null
}

export type LimitResetSource = "codex_app_server"

export type LimitResetErrorCode =
  | "not_installed"
  | "not_logged_in"
  | "not_eligible"
  | "unsupported_version"
  | "network"
  | "busy"
  | "failed"

export interface LimitResetError {
  code: LimitResetErrorCode
  /** English; the UI shows its own words for `code`. */
  message: string
  /** The provider's reason code (e.g. the sign-in type that has none). */
  reason?: string | null
}

export interface ProviderLimitResets {
  provider: PlanUsageAgent
  /** Resets left (Codex's `availableCount`). */
  available: number
  /** Soonest to expire first. */
  items: LimitResetItem[]
  source: LimitResetSource
  /** The account they belong to, when known. */
  account: string | null
  error: LimitResetError | null
  /** Epoch seconds. */
  fetched_at: number
}

export interface LimitResetsReport {
  providers: ProviderLimitResets[]
}

/** `reset`: it went through. `unconfirmed`: no answer came; a retry reuses
 *  the same attempt, so it can't use a second reset. The rest used nothing. */
export type LimitResetOutcome =
  | "reset"
  | "nothing_to_reset"
  | "no_reset"
  | "already_used"
  | "unconfirmed"

export interface UseLimitResetResult {
  provider: PlanUsageAgent
  outcome: LimitResetOutcome
  /** The resets read again after the attempt. */
  resets: ProviderLimitResets | null
  /** Codex sessions paused at their limit, which could continue now — not
   *  counting `continued`. */
  paused_conversations: number[]
  /** The paused session whose continuation went out with the reset. */
  continued: number | null
}

// ─── A pool account's usage-limit resets (mirrors
// `commands/usage_pool/resets.rs`) ───

/** One reset grant of a pool account. */
export interface PlanUsagePoolResetGrant {
  /** The pool's id for it, which a redeem takes. */
  id: string
  label: string | null
  /** What it refills. */
  kind: LimitResetKind
  /** The model family whose own weekly limit a `model_weekly` grant
   *  refills ("Fable"). */
  model: string | null
  /** The account's windows it refills, by id in its `windows`
   *  (`five_hour`, `seven_day`, `seven_day_fable`). Empty when what it
   *  refills isn't known: such a grant is never used from here. */
  refills: string[]
  /** Resets it still holds. */
  count: number
  /** Epoch seconds. */
  expires_at: number | null
  /** It can be used now (not paused, in date, offered now). */
  usable_now: boolean
  /** It only works once a limit it refills is reached. */
  requires_limit: boolean
  /** Using it also gives back to the general weekly limit what the model
   *  used of it this week — only that much. */
  gives_back_weekly: boolean
}

/** A pool account's resets, as the pool last listed them. */
export interface PlanUsagePoolResets {
  /** Resets left over its grants still in date. */
  available: number
  /** Soonest to expire first. */
  grants: PlanUsagePoolResetGrant[]
  /** The grant the provider would use next, when it says. */
  next_grant_id: string | null
  /** No reset can be used on the account before then (epoch seconds). */
  cooldown_until: number | null
  /** Offered resets at all; `null` before the pool has listed them. */
  eligible: boolean | null
  /** The pool would use one by itself at its next check. */
  auto_redeem: boolean
  /** Epoch seconds. */
  checked_at: number | null
  /** The account's windows at their limit at this reading, by id in its
   *  `windows` (`five_hour`, `seven_day`, a model's `seven_day_<family>`):
   *  what a reset has to refill to free it. */
  limits_reached: string[]
  /** The pool finds the account at a limit it can't serve past. Absent from
   *  an older pool, as are the fields below. */
  at_wall?: boolean
  /** The limits it is at, as the pool names them: `general` (the weekly
   *  limit), `session` (the 5-hour one) or a model family (`fable`). */
  wall?: string[]
  /** The share of its general weekly limit used, 0 to 1, when known. */
  weekly_utilization?: number | null
  /** When its own weekly limit renews by itself (epoch seconds, ahead). */
  weekly_renews_at?: number | null
  /** The limit it is at renews by itself within the pool's claim guard
   *  ({@link PlanUsagePool.reset_claim_guard_secs}): the pool refuses a
   *  reset on it unless asked to go ahead (`force`). */
  renews_soon?: boolean
  /** The pool would use a reset on it now. */
  recommended?: boolean
  /** The grant it would use for that; the provider's next when null. */
  recommended_grant_id?: string | null
  /** The pool's reason, in English: shown only as a hint. */
  advice?: string | null
}

/** `unconfirmed`: no answer came; it may have gone through. */
export type PlanUsagePoolResetOutcome = "reset" | "already_used" | "unconfirmed"

export interface PlanUsagePoolRedeemResult {
  account: string
  outcome: PlanUsagePoolResetOutcome
  /** The pool read again after it. */
  pool: PlanUsagePool | null
  /** The paused session sent on, when one was named and the reset landed. */
  continued: number | null
}

export interface PlanUsagePoolRecheckResult {
  account: string
  /** The pool read the account's usage. */
  read: boolean
  /** A hold the new reading no longer justified was lifted. */
  lifted: boolean
  pool: PlanUsagePool | null
}

/** What the pool says of an account's own health. */
export type PlanUsagePoolAccountStatus =
  | "active"
  | "throttled"
  | "exhausted"
  | "error"
  | "unknown"

/** Where an account stands for taking requests, most severe first.
 *  `reserved` — held by its own reserve; `at_threshold` — past the pool's
 *  switch threshold. Either way requests go to another account until the
 *  window resets. */
export type PlanUsagePoolAccountState =
  | "disabled"
  | "failing"
  | "exhausted"
  | "reserved"
  | "at_threshold"
  | "cooling_down"
  | "available"

export type PlanUsagePoolError =
  | "unreachable"
  | "timeout"
  | "unauthorized"
  | "http_status"
  | "invalid_response"
  | "config_unreadable"

export interface PlanUsagePoolAccount {
  name: string
  enabled: boolean
  status: PlanUsagePoolAccountStatus
  state: PlanUsagePoolAccountState
  /** When the account takes requests again, if held back (epoch seconds). */
  blocked_until: number | null
  /** The account the pool sends new requests to now. */
  serving: boolean
  /** The account the pool's routing prefers while it has headroom. */
  preferred: boolean
  /** 5h, 7d, then each model-scoped weekly window in effect. */
  windows: PlanUsageWindow[]
  limit_status: "allowed" | "allowed_warning" | "rejected" | null
  weekly_state:
    | "normal"
    | "soft"
    | "reserve"
    | "critical"
    | "exhausted"
    | "capped"
    | "unknown"
    | null
  cooling_until: number | null
  in_flight: number
  /** Usage probes failed in a row, and the last one's HTTP status. */
  probe_failures: number
  probe_error_status: number | null
  /** The account's sign-in can no longer be refreshed. */
  refresh_failed: boolean
  observed_at: number | null
  /** An API provider the pool also routes to (GLM, Kimi), not a Claude
   *  subscription: it can't be the preferred account. Absent = false. */
  provider?: boolean
  /** Its place in the pool's order as configured (lower serves first);
   *  absent or null when the pool has no order. */
  priority?: number | null
  /** The part of each window (5h and weekly) it keeps back, if any. */
  reserve?: PlanUsagePoolReserve | null
  /** Its usage-limit resets, when the pool lists them. */
  resets?: PlanUsagePoolResets | null
  /** How much of each window's use came through the pool and how much from
   *  elsewhere, by window id (`five_hour`, `seven_day`), when the pool
   *  estimates it. */
  sources?: Record<string, PlanUsagePoolWindowSources> | null
}

/** The pool's estimate of where one window's use came from: its own
 *  requests, or elsewhere (claude.ai, the Claude apps, Claude Code outside
 *  the pool, other people on the account). Percents of the window. */
export interface PlanUsagePoolWindowSources {
  /** `learning`: the pool sent requests on the account this period but has
   *  not seen enough of its meter yet to say what they used. */
  state: "estimated" | "learning"
  /** The reading the pool split. */
  used_percent: number
  pool_percent: number | null
  elsewhere_percent: number | null
  /** The band the pool puts elsewhere in. */
  elsewhere_low: number | null
  elsewhere_high: number | null
  /** Use elsewhere seen for certain: the reading rose while the pool sent
   *  nothing on the account. */
  evidence_percent: number
  confidence: "high" | "medium" | "low" | null
  /** The pool's records begin after the period did. Absent = false. */
  partial?: boolean
  /** Nothing went through the pool this period. Absent = false. */
  no_pool_use?: boolean
  /** When the period began (epoch seconds). */
  period_start: number | null
}

/** An account's reserve: the pool stops sending it new requests at
 *  `100 - percent` used of either window. `fixed` never spends the reserve;
 *  `dynamic` releases it over the second half of each window. */
export interface PlanUsagePoolReserve {
  percent: number
  mode: "fixed" | "dynamic"
}

export interface PlanUsagePool {
  kind: "maxpool"
  agent: PlanUsageAgent
  version: string | null
  accounts: PlanUsagePoolAccount[]
  current_account: string | null
  preferred_account: string | null
  routing_mode: string | null
  /** Percent of the 5-hour window at which the pool moves off an account. */
  switch_threshold: number
  /** Every enabled account is held back. */
  exhausted: boolean
  /** When the first held-back account frees up, if known (epoch seconds). */
  resumes_at: number | null
  observed_at: number | null
  checked_at: number
  /** The last ask failed (`error`); `accounts` is the reading before it, or
   *  empty when there never was one. */
  stale: boolean
  error: PlanUsagePoolError | null
  error_status: number | null
  /** The pool lists its accounts' resets and can use one or read an account
   *  again on request; absent for an older pool. */
  resets_supported?: boolean
  /** How close to an account's own renewal the pool holds a reset back
   *  unless asked to go ahead (seconds), when it says. */
  reset_claim_guard_secs?: number | null
}

/** Why a pasted sign-in code did not work — fixed codes, never the CLI's
 *  own words. `retry` on the outcome means the same sign-in still waits. */
export type SignInFailure =
  | "invalid_code"
  | "rejected"
  | "timeout"
  | "expired"
  | "failed"

export interface SignInOutcome {
  ok: boolean
  reason: SignInFailure | null
  retry: boolean
}

/** Where a pending sign-in stands; one can finish without a paste. */
export type SignInState = "waiting" | "succeeded" | "failed" | "expired"

/** A started sign-in: the link to open, and the handle to answer it with. */
export interface SignInStart {
  handle: string
  url: string
}

/** How Claude Code's CLI is signed in on the codeg host. */
export type ClaudeAuthMethod =
  | "claude_ai"
  | "console"
  | "api_key"
  | "oauth_token"
  | "third_party"
  | "none"
  | "other"

export interface ClaudeAuthStatus {
  loggedIn: boolean
  method: ClaudeAuthMethod
  email: string | null
  /** `max`, `pro`, … for a claude.ai sign-in. */
  subscription: string | null
  provider: string | null
}

/** Whether a removal or rename waits for the pool's server to restart. */
export type PoolReloadState = "idle" | "waiting" | "needs_restart"

export interface PoolManageInfo {
  /** A pool is configured on the host and its CLI can be run. */
  available: boolean
  reload: PoolReloadState
}

/** How an account change reaches the running pool. */
export type PoolApply = "live" | "restarting" | "needs_restart"

export interface PoolChange {
  applied: PoolApply
}

/** Payload of the `token-usage-sync://progress` event. */
export interface TokenUsageSyncProgress {
  done: number
  total: number
  current_title: string | null
  /** Present only on the final tick. */
  result: TokenUsageSyncResult | null
}

export interface PlanEntryInfo {
  content: string
  priority: string
  status: string
}

export interface AvailableCommandInfo {
  name: string
  description: string
  input_hint?: string | null
  /** The agent marks the command as a skill (claude-agent-acp's AIR
   *  `kind: "skill"`). Absent when it does not. A `/` menu shows the mark only
   *  for a list the agent has marked in full; see `skillMarkedCommands`. */
  skill?: boolean
  /** The skill's `SKILL.md`, when the agent sent its path. A skill bundled
   *  with the agent CLI has none. */
  skill_path?: string | null
}

/**
 * Claude Code's Remote Control for a session that has it on (mirror of Rust
 * `RemoteControlInfo`): the session can be continued from claude.ai/code or the
 * Claude app on a phone for as long as the agent CLI runs.
 */
export interface RemoteControlInfo {
  /** The remote session's claude.ai/code URL; `null` when Claude Code turned
   *  Remote Control on without returning one. */
  session_url: string | null
}

export interface SessionUsageUpdateInfo {
  used: number
  size: number
}

/**
 * Wire-level image attached to a tool call (e.g. codex image generation).
 * Mirrors Rust's `ToolCallImageInfo`. Reused by snapshot endpoints and
 * live `tool_call(_update)` events.
 */
export interface ToolCallImageWire {
  data: string
  mime_type: string
  uri?: string | null
}

// ACP events pushed from Rust backend (discriminated by "type" field)
/**
 * One background task settled by a `<task-notification>` transcript record
 * (mirror of Rust `BackgroundSettledInfo`). `task_id` is the launch ack's
 * `agentId` (async sub-agent) or `backgroundTaskId` (background shell);
 * `status` is the notification's `<status>` verbatim (`"completed"` on
 * success). The same id may settle more than once (a resumed sub-agent
 * notifies again).
 *
 * `tool_use_id`/`result` come from the same notification's `<tool-use-id>`/
 * `<result>` tags. The `background_activity` handler uses them to flip the
 * launch card in-memory (rewriting its `[[codeg-background-task]]` marker via
 * `resolveBackgroundTask`) instead of a `refetchDetail` — which double-rendered
 * the #870-held turn and raced the transcript's last write. `tool_use_id` is
 * the launching tool call's id (`toolu_…`), NOT `task_id`. A background shell's
 * notification names its `Bash` call too, whose card has no marker to flip (the
 * store leaves it alone); absent when the notification names no call (an MCP
 * call moved to the background).
 *
 * `interim` (absent unless true) marks a notification whose note says the
 * sub-agent will notify again: it stopped while background work of its own
 * still runs, or it is being resumed. Its result may be interim, it is not the
 * task's end, and it raises no "finished" notification.
 */
export interface BackgroundSettledInfo {
  task_id: string
  status: string
  summary?: string | null
  tool_use_id?: string | null
  result?: string | null
  interim?: boolean
}

/**
 * One launched-but-unresolved background task (mirror of Rust
 * `BackgroundOutstandingTask`), as the producer of `background_activity`
 * accounts it: the Claude transcript watcher, or OpenCode's / Grok's live
 * state. `task_id` is the id its settle carries; `tool_use_id` the launching
 * call (the card a row takes its title from), absent when the launch was never
 * seen; `description` the launch's own words, capped.
 *
 * `kind: "shell"` (Claude's background shells) is also on the AIR async-task
 * channel, which lists it with a stop, so the composer's running list takes
 * only `"agent"` from here.
 */
export interface BackgroundOutstandingTask {
  task_id: string
  kind: "agent" | "shell"
  tool_use_id?: string | null
  description?: string | null
  /** When the producer first saw it launched (or resumed), Unix ms. */
  started_at_ms: number
}

/** One entry of a live snapshot's `tool_cards`: a call and its card's
 *  `_meta` (`SessionState::tool_cards` in `acp/session_state.rs`). */
export interface ToolCardState {
  tool_call_id: string
  meta: Record<string, unknown>
}

export type AcpEvent =
  /**
   * `parent_tool_use_id` = subagent attribution (claude-agent-acp ≥0.63 with
   * the `subagent-transcript` capability): chunks of a live subagent carry the
   * launching Agent tool call's id and route into its capsule, never the main
   * thread. Absent/null = main-thread content (every other agent, and Claude
   * main-thread chunks).
   */
  | { type: "content_delta"; text: string; parent_tool_use_id?: string | null }
  | { type: "thinking"; text: string; parent_tool_use_id?: string | null }
  | {
      type: "claude_sdk_message"
      session_id: string
      message: unknown
    }
  | {
      type: "tool_call"
      tool_call_id: string
      title: string
      kind: string
      status: string
      content: string | null
      raw_input: string | null
      raw_output: string | null
      locations?: unknown
      meta?: unknown
      /** Present iff agent attached images (e.g. codex-acp v0.14+ image gen). */
      images?: ToolCallImageWire[]
    }
  | {
      type: "tool_call_update"
      tool_call_id: string
      title: string | null
      status: string | null
      content: string | null
      raw_input: string | null
      raw_output: string | null
      raw_output_append?: boolean
      locations?: unknown
      meta?: unknown
      /**
       * Wire-level partial update: present means "replace prior images with
       * this vec", absent means "preserve prior images". Mirrors the
       * `Option<Vec<...>>` semantics on the Rust side.
       */
      images?: ToolCallImageWire[]
    }
  | {
      type: "permission_request"
      request_id: string
      tool_call: unknown
      options: PermissionOptionInfo[]
      /**
       * How many FURTHER permission requests are queued behind this card. Only
       * one card shows at a time, so this is what tells the user "the agent is
       * waiting on me three more times" instead of leaving the rest looking
       * like a hang. Optional: absent on pre-#442 persisted envelopes.
       */
      queued?: number
    }
  | {
      type: "permission_resolved"
      request_id: string
      /** The option that took effect; absent when the request was withdrawn or drained. */
      option_id?: string
      /** Who gave the answer that took effect; absent exactly when `option_id` is. */
      origin?: PermissionAnswerOrigin
    }
  | {
      /**
       * What an answer decided about the card's tool call. Follows the
       * `permission_resolved` that retired the card, only for answers.
       */
      type: "tool_approval"
      approval: ToolApprovalInfo
    }
  | {
      /**
       * Depth-only update: a new request queued up behind the visible card,
       * which publishes no `permission_request` of its own. Without this the
       * card's `queued` count would go stale.
       */
      type: "permission_queue_depth"
      depth: number
    }
  | {
      type: "turn_complete"
      session_id: string
      stop_reason: string
    }
  | {
      // Synthetic notification-only event (chat-channel "user message" push).
      // The frontend reducer has no case for it — it is consumed backend-side.
      type: "user_prompt_sent"
      text_preview: string
    }
  | {
      type: "session_started"
      session_id: string
    }
  | {
      type: "conversation_linked"
      conversation_id: number
      folder_id: number
    }
  | {
      // Agent published a live ACP session title. The backend writes the
      // conversation row and broadcasts `conversation://changed`; the
      // frontend does not apply this event itself.
      type: "native_session_title"
      title: string
    }
  | {
      // Claude `/clear` rolled the on-disk transcript to a new uuid. The
      // backend re-points conversation.external_id; the frontend does not
      // apply this event itself.
      type: "transcript_rolled_over"
      transcript_id: string
    }
  | {
      type: "conversation_status_changed"
      conversation_id: number
      status: ConversationStatus
    }
  | {
      type: "session_modes"
      modes: SessionModeStateInfo
    }
  | {
      type: "session_config_options"
      config_options: SessionConfigOptionInfo[]
    }
  | {
      // The agent settled a `session/set_config_option` somewhere other than
      // where the pick asked. Correlated backend-side (see the Rust
      // `ConfigOptionRejected`) because only that side can tell a request's
      // answer from an unsolicited option update. `requested` / `actual` are
      // display labels, already resolved against the option's value list.
      type: "config_option_rejected"
      config_id: string
      option_name: string
      requested: string
      actual: string
      /** The same two as RAW value ids — what `agent-label-vocabulary` keys on.
       *  Optional so a client stays compatible with a server that predates
       *  them. */
      requested_value?: string
      actual_value?: string
    }
  | {
      type: "selectors_ready"
    }
  | {
      type: "prompt_capabilities"
      prompt_capabilities: PromptCapabilitiesInfo
    }
  | {
      type: "fork_supported"
      supported: boolean
      /** The adapter forks exactly at a named reply or refuses — what
       *  editing a sent message needs. Absent from older backends. */
      strict_point?: boolean
      /** The adapter forks into a new conversation while a turn runs. */
      while_running?: boolean
    }
  | {
      /** The codeg extensions the adapter offers (codeg's claude-agent-acp
       *  build): `/btw` side questions and prompt suggestions. Emitted once at
       *  initialize, only by an adapter that offers one. */
      type: "codeg_extensions"
      side_question: boolean
      prompt_suggestions: boolean
    }
  | {
      /** The prompt Claude Code expects the user to send next, predicted a
       *  few seconds after a turn ends, or `null`: the one shown no longer
       *  applies. */
      type: "prompt_suggestion"
      suggestion: PromptSuggestionInfo | null
      /** The conversation the session served when it arrived. */
      conversation_id?: number
    }
  | {
      type: "mode_changed"
      mode_id: string
    }
  | {
      type: "plan_update"
      entries: PlanEntryInfo[]
    }
  | {
      type: "status_changed"
      status: ConnectionStatus
    }
  | {
      type: "attach_progress"
      phase: AttachPhase
      /** Milliseconds since the agent process was spawned. */
      elapsed_ms: number
      /** With `pool_wait`: when the account pool's first held-back account
       *  frees up (epoch seconds), if known. */
      pool_resumes_at?: number | null
    }
  | {
      type: "error"
      message: string
      agent_type: string
      /** Stable backend error identifier for localization (e.g. "initialize_timeout"). */
      code: string | null
      /**
       * Diagnostic evidence for errors the backend *inferred* rather than
       * received — the `turn_failed_empty*` family, where the agent reported
       * success and the wire carried no error. Agent stderr tail plus a
       * summary of updates the backend could not parse.
       *
       * Already redacted and length-bounded by the backend. Render it in the
       * alert detail only: it must not reach the OS notification or the
       * connection-status tooltip.
       */
      details?: string | null
    }
  | {
      // codex-acp #289: a retryable turn error that keeps the turn alive (codex
      // auto-retries). NOT a turn failure — rendered as a transient retry
      // indicator that reuses the Claude API-retry banner and clears at the
      // next turn boundary. `error_status` is the HTTP status when codex's
      // `codexErrorInfo` carried one. With AIR advertised, codex 1.2+ replaces
      // this channel with severity-"warning" `session_failure` records, so it
      // now serves only legacy paths.
      //
      // pi shares this channel (#525): pi-acp announces `auto_retry_start` as
      // ordinary prose, so the backend classifies it out of the transcript and
      // routes it here. pi sends an EMPTY `message` — it forwards no error text,
      // only the counters below — and the banner renders its own localized line
      // in that case. All three counters are absent for codex, which reports
      // none of them.
      type: "turn_retrying"
      message: string
      error_status?: number
      attempt?: number
      max_retries?: number
      retry_delay_ms?: number
    }
  | {
      // JetBrains AIR typed session failure upsert
      // (`_meta.jetbrains.air.sessionFailure`, claude-agent-acp 0.67+/
      // codex-acp 1.2+; published because codeg advertises the client
      // capability). Wire carries UPSERTS ONLY — the reducer applies the same
      // monotonic id+revision merge as the backend snapshot store, and infers
      // resolution (warnings settle at turn boundaries; errors stay active).
      type: "session_failure"
      record: SessionFailureRecord
    }
  /**
   * One ACP Session Notice (claude-agent-acp 0.81+/codex-acp 1.13+; published
   * because codeg advertises `clientCapabilities.session.notices`).
   *
   * NOT a record — no id, no revision, no history position, and never replayed
   * (the backend drops these on the replay seam). Every emission is a distinct
   * event, so the consumer raises a toast rather than merging anything. The
   * `warning`/`error` mirror into `sessionFailures` is a presentation choice
   * made in `acp-connections-context`, not something the wire carries.
   */
  | {
      type: "session_notice"
      notice: SessionNotice
    }
  /**
   * Plugins Claude Code could not load (CLI 2.1.283+, see `PluginLoadFailure`).
   * The backend reads them off the raw SDK stream's `system/init` frames and
   * forwards a set once per connection, again only when it changes. NOT
   * replayed and not kept in the snapshot — like a notice, it is an event.
   */
  | {
      type: "plugin_load_failures"
      failures: PluginLoadFailure[]
    }
  /**
   * A JetBrains AIR async-task delta (claude + codex, and Grok workflows
   * translated to the same shape — see `AsyncTaskDelta`).
   * PARTIAL by design: the reducer merges it into the connection's task table
   * by the same rule the backend snapshot applies, and only a `spawned` delta
   * may create a row.
   */
  | {
      type: "async_task"
      delta: AsyncTaskDelta
    }
  /**
   * A Pi sub-agent run's or background job's newest card (`acp::pi_meta`):
   * `meta` is the call's whole card `_meta` in the history parser's shape
   * (`codeg.subagentRun` / `codeg.backgroundJob`) and replaces the previous
   * one. The call may sit in an earlier turn or in history.
   */
  | {
      type: "tool_card"
      tool_call_id: string
      meta: Record<string, unknown>
    }
  | {
      type: "session_load_failed"
      session_id: string
      message: string
      /**
       * Stable backend identifier: `"resource_not_found"`,
       * `"session_unavailable"`, `"session_archived"`, `"session_busy"`, or
       * `"provider_mismatch"`.
       *
       * `"provider_mismatch"` does not mean gone either: codex (0.166+) keeps a
       * conversation on the model provider it started with and refuses it under
       * any other, and switching back opens it. `message` is then codex's own
       * sentence, which names both providers.
       *
       * The first three mean the session is gone. `"session_busy"` does not —
       * another live holder has it open (another Codex client — the app, the
       * CLI or an IDE extension — or, for about a minute after a fork, the
       * forking session, until codex unloads the parent it closed; for Kimi
       * Code, another Kimi process on the same home until it has been idle
       * for 3 s), and it clears when that one lets go.
       */
      code: string
    }
  | {
      type: "available_commands"
      commands: AvailableCommandInfo[]
    }
  | {
      type: "usage_update"
      used: number
      size: number
    }
  /**
   * Whether the prompting turn is held open only for background work (Claude
   * Code): the agent answered and is idle, but claude-agent-acp keeps the
   * prompt pending until the background sub-agents it spawned finish. Only
   * emitted while prompting; the turn boundary clears it.
   */
  | {
      type: "awaiting_background"
      awaiting: boolean
      /** Whether the session has the native `_session/steering` channel a
       *  message is delivered into the held turn through. */
      native_steering?: boolean
    }
  /**
   * Claude Code's Remote Control turned on (an object) or off (`null`), read
   * from claude-agent-acp 0.93.0's reply to a `/remote-control` prompt.
   * Current state, like `prompt_suggestion`: the snapshot carries it while it
   * is on.
   */
  | {
      type: "remote_control"
      remote_control: RemoteControlInfo | null
    }
  /**
   * Out-of-turn activity surfaced from the agent's own session transcript by
   * the backend watcher (Claude only): async sub-agent / background-shell
   * `<task-notification>` completions, the agent's continued work after them,
   * and cron//loop autonomous turns (which produce no wire events at all).
   * `turns` are UPSERTs keyed by `MessageTurn.id` into the conversation
   * runtime store's background overlay; `settled` entries each raise one OS
   * notification; `outstanding` mirrors into the connection for the idle-sweep
   * exemption, and `outstanding_tasks` — the same tasks one by one, the
   * producer's WHOLE current set on every event (absent = none) — feeds the
   * composer's running list.
   */
  | {
      type: "background_activity"
      session_id: string
      turns?: MessageTurn[]
      outstanding: number
      outstanding_tasks?: BackgroundOutstandingTask[]
      settled?: BackgroundSettledInfo[]
      watermark: number
    }
  /**
   * A live progress tick for a background sub-agent whose launch card has left
   * the live message (Grok: its launching turn ended, or a later turn runs).
   * `meta` is merged into the launch card's own `meta` in memory, the way a
   * settle rewrites its lifecycle marker; nothing is persisted.
   */
  | {
      type: "background_task_progress"
      session_id: string
      tool_use_id: string
      task_id: string
      meta: Record<string, unknown>
    }
  /**
   * A `delegate_to_agent` MCP tool call from the parent agent has spawned a
   * child sub-session and the child's prompt is in flight. Emitted as soon as
   * the broker registers the pending call. Frontend uses this to build the
   * parent ↔ child mapping the delegation row reads.
   */
  | {
      type: "delegation_started"
      parent_connection_id: string
      parent_tool_use_id: string
      child_connection_id: string
      child_conversation_id: number
      agent_type: AgentType
      /** Bounded preview of the delegated task text. Labels the card on
       *  hosts whose parent tool call never carries the arguments in
       *  `raw_input` (Cursor). Optional for older-backend tolerance. */
      task_preview?: string | null
      /** Broker-minted task id (the `task_id=` embedded in the running ack). */
      task_id?: string | null
      /** The assistant the child runs as (`agent_type` is then its agent).
       *  Absent for a plain agent delegation. */
      assistant_id?: number | null
      assistant_name?: string | null
    }
  /**
   * The child sub-session has finished (or errored / timed out / been
   * canceled). The MCP tool_result has been delivered to the parent agent;
   * frontend settles the delegation row from "running" to ok/err.
   */
  | {
      type: "delegation_completed"
      parent_connection_id: string
      parent_tool_use_id: string
      child_connection_id: string
      child_conversation_id: number
      /** Child agent type. Carried so a frontend that missed the
       *  `delegation_started` event (mounted mid-flight, reconnect, or
       *  snapshot replay) can bind the correct agent instead of a default. */
      agent_type: AgentType
      result: DelegationResultSummary
      /** Mirrors `delegation_started`'s assistant identity. */
      assistant_id?: number | null
      assistant_name?: string | null
    }
  /**
   * A codeg delegation of this (parent) connection started (`running`) or
   * reached a terminal state. Lifecycle accounting only: unlike the two events
   * above it also covers a delegation whose parent tool call couldn't be
   * identified (no card), which still dies with its parent.
   */
  | {
      type: "delegation_child_running"
      child_connection_id: string
      running: boolean
    }
  /**
   * The user's submitted prompt, broadcast on the connection stream so OTHER
   * clients viewing this conversation synthesize the user turn in real time.
   * The sending client renders its own optimistic turn and ignores this echo.
   * Emitted only for root sends (delegation children synthesize kickoff text
   * separately).
   */
  | {
      type: "user_message"
      message_id: string
      blocks: UserMessageBlock[]
      /** Spoken through the phone's Talk mode; absent on a typed message. */
      spoken?: boolean
    }
  /**
   * The user submitted a live-feedback note while the agent is mid-turn (the
   * `check_user_feedback` steering path). Broadcast so every client viewing
   * this conversation renders the pending note; also captured in the snapshot.
   */
  | {
      type: "feedback_submitted"
      item: FeedbackItem
    }
  /**
   * The agent read one or more pending feedback notes via `check_user_feedback`.
   * Carries the note ids + the delivery instant; clients flip those notes to
   * `delivered` (they already hold the text from `feedback_submitted` / snapshot).
   */
  | {
      type: "feedback_consumed"
      ids: string[]
      delivered_at: string
    }
  /**
   * An agent called `ask_user_question`: a blocking multiple-choice prompt the
   * user must answer. Broadcast so every client renders the interactive card
   * above the input box; also captured in the snapshot for mid-turn attach.
   */
  | {
      type: "question_request"
      question_id: string
      questions: QuestionSpec[]
    }
  /**
   * A pending question was answered (from any client) or canceled (tool call
   * aborted / connection drained). Clients clear the matching card.
   */
  | {
      type: "question_resolved"
      question_id: string
    }
  /**
   * A Grok `exit_plan_mode` call: the agent finished planning and is blocked on
   * the user's approval of the plan. Broadcast so every client renders the
   * interactive plan-approval card; also captured in the snapshot for attach.
   */
  | {
      type: "plan_approval_request"
      approval_id: string
      tool_call_id: string
      plan_markdown: string
    }
  /**
   * A pending plan approval was answered (from any client) or canceled
   * (connection drained). Clients clear the matching card.
   */
  | {
      type: "plan_approval_resolved"
      approval_id: string
    }
  /**
   * The agent's effective settings (env vars / model provider / native config)
   * changed AFTER this connection spawned, so the running process is still on
   * its launch-time config. The frontend shows a "restart to apply" banner.
   * `stale: false` means a prior drift was reverted (the setting was changed
   * back) and the banner should clear. Mirrored into `LiveSessionSnapshot` so a
   * snapshot attach (reconnect, refresh, new tile) recovers the state.
   */
  | {
      type: "session_config_stale"
      stale: boolean
      kind: ConfigStaleKind
    }

/** Which settings surface drifted (mirror of Rust `ConfigStaleKind`), used to
 *  word the "restart to apply" banner. */
export type ConfigStaleKind = "agent_config" | "model_provider"

/** A block of a broadcast user prompt (mirror of Rust `UserMessageBlock`).
 *  Narrower than the persisted `ContentBlock`: only what a viewer needs to
 *  render the user turn. Resource/resource-link prompt blocks are folded into
 *  `text` markdown links backend-side. */
export type UserMessageBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mime_type: string }

/**
 * Mirror of Rust `DelegationResultSummary`. `kind` discriminates Ok vs Err;
 * Ok carries `duration_ms` (broker-measured) and an optional `text_preview`
 * (≤ ~2 KiB of the child's final assistant text, so the parent card can render
 * the result inline without re-fetching the child session); Err carries a
 * stable code from the `DelegationError` taxonomy (e.g. `"timeout"`,
 * `"canceled"`).
 */
export type DelegationResultSummary =
  | { kind: "ok"; duration_ms: number; text_preview?: string | null }
  | { kind: "err"; error_code: string }

/**
 * Wire envelope for all ACP events. JSON shape is flat via Rust's serde
 * flatten: { seq, connection_id, type, ...variant fields }. Expressed in TS
 * as an intersection that distributes over the AcpEvent discriminated union,
 * so `envelope.type` narrows the variant fields just like on AcpEvent.
 *
 * `seq` is a monotonically-increasing per-connection sequence number. Phase 0
 * always emits 0 (placeholder); Phase 1 wires it to the real counter, after
 * which clients use it as a dedup anchor between snapshot fetches and the
 * live event stream (drop events with seq <= last_event_seq from snapshot).
 *
 * 所有 ACP 事件统一通过此 envelope 发出，详见 spec phase 0/1。
 */
export type EventEnvelope = {
  seq: number
  connection_id: string
} & AcpEvent

// --- LiveSessionSnapshot wire types (mirror src-tauri/src/acp/session_state.rs) ---

export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed"

export type ToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "other"

export type ToolCallOutput =
  | { kind: "text"; content: string }
  | { kind: "error"; message: string }
  | { kind: "json"; value: unknown }

export interface ToolCallState {
  id: string
  kind: ToolKind
  label: string
  status: ToolCallStatus
  input: unknown | null
  output: ToolCallOutput | null
  content: string | null
  /** File locations affected by this tool call. Opaque pass-through. */
  locations: unknown | null
  /** ACP extensibility metadata. Opaque pass-through. */
  meta: Record<string, unknown> | null
  /**
   * Images attached to this tool call (e.g. codex-acp v0.14+ image gen).
   * Persisted on the snapshot so a frontend reconnecting mid-turn / after
   * refresh sees the same image. May be absent on older snapshots.
   */
  images?: ToolCallImageWire[]
}

export type LiveContentBlock =
  /** `parent_tool_use_id`: see `AcpEvent.content_delta` — subagent attribution. */
  | { kind: "text"; text: string; parent_tool_use_id?: string | null }
  | { kind: "thinking"; text: string; parent_tool_use_id?: string | null }
  | { kind: "tool_call_ref"; tool_call_id: string }
  | { kind: "plan"; entries: unknown }

export interface LiveMessage {
  id: string
  role: MessageRole
  content: LiveContentBlock[]
  started_at: string
  /** Where the messages the user sent into this turn sit in `content`, in
   *  order (Rust `LiveMessage::steers`); the text of each is the snapshot's
   *  `feedback` note with the same id. Absent when there are none, and from a
   *  server that predates it. */
  steers?: LiveSteer[]
}

/** One message the user sent into a running turn: it follows the first
 *  `after` blocks of `content` (Rust `LiveSteer`). */
export interface LiveSteer {
  id: string
  after: number
  /** Read with the agent's feedback tool rather than pushed into the turn. */
  pull?: boolean
}

export interface PendingPermissionState {
  request_id: string
  tool_call_id: string
  /**
   * Raw ACP tool_call JSON forwarded from the agent (rawInput / content /
   * locations / patch / plan all preserved). Frontend's
   * `parsePermissionToolCall` consumes this directly to render the approval
   * dialog after a refresh; flattening to a description loses everything
   * except the title.
   */
  tool_call: unknown
  options: PermissionOptionInfo[]
  created_at: string
  /** Requests queued behind this card; kept live by `permission_queue_depth`. */
  queued?: number
}

/**
 * Snapshot-recoverable record of an in-flight (running) sub-agent delegation,
 * keyed by `parent_tool_use_id`. Mirror of Rust `ActiveDelegationState`. Only
 * running delegations are carried here — completed ones are removed (recovered
 * instead from the child's persisted DB row via `inject_delegation_meta`, or
 * the live `DelegationProvider` binding). Unlike `active_tool_calls`, these
 * survive the parent's `TurnComplete`, so a web/server client can recover the
 * running parent↔child binding from the snapshot on any attach — even when it
 * missed the transient `delegation_started` event.
 */
export interface ActiveDelegationState {
  parent_tool_use_id: string
  child_connection_id: string
  child_conversation_id: number
  agent_type: AgentType
  /** Task label + broker task id mirrored from `delegation_started` so a
   *  snapshot re-attach reseeds the binding WITH its label (required on
   *  hosts whose tool call `raw_input` never carries the arguments). */
  task_preview?: string | null
  task_id?: string | null
  /** The assistant the child runs as, mirrored for the same reason. */
  assistant_id?: number | null
  assistant_name?: string | null
}

/** Lifecycle of a live-feedback note (mirror of Rust `FeedbackStatus`). */
export type FeedbackStatus = "pending" | "delivered"

/**
 * A user-submitted live-feedback ("steering") note (mirror of Rust
 * `FeedbackItem`). Turn-scoped: the backend clears the set when the next turn's
 * `user_message` arrives. `delivered_at` is set once the agent reads it.
 */
export interface FeedbackItem {
  id: string
  text: string
  created_at: string
  status: FeedbackStatus
  delivered_at?: string | null
  /** What the user actually sent, when the note carried more than plain text
   *  (image attachments). Absent for a text-only note — every pull-channel one,
   *  and the historical native one — where `text` is the whole message.
   *
   *  Needed because `text` is the DISPLAY form the composer collapses a draft
   *  into, so a steered image would otherwise reach the live transcript as
   *  words about an image. Backend-projected by `user_blocks_from_prompt`
   *  after hydration, the same shape `user_message` broadcasts. */
  blocks?: UserMessageBlock[] | null
  /** Spoken through the phone's Talk mode; absent on a typed note. */
  spoken?: boolean
}

/** Snapshot of the most recent ACP runtime error. */
export interface SessionLastError {
  message: string
  code?: string | null
  /** Mirrors `AcpEvent` error `details`; already redacted by the backend. */
  details?: string | null
}

/**
 * One JetBrains AIR typed session failure record (mirror of Rust
 * `SessionFailureRecord`; claude-agent-acp 0.67+/codex-acp 1.2+, published
 * only because codeg advertises `clientCapabilities._meta.jetbrains.air`).
 *
 * The wire carries UPSERTS ONLY: a record is revised in place through
 * `id`+`revision` (per-id, from 1), and adapters never publish resolution —
 * consumers reject `revision <=` the stored one and infer lifecycle
 * themselves (see `lib/session-failures.ts`): severity-"warning" records
 * settle at CLEAN (`end_turn`) turn ends only — a cancelled/failed exit did
 * not recover, and a failed turn's terminal record arrives just before its
 * `turn_complete` (riding the prompt response) as a same-id higher-revision
 * error escalation — while severity-"error" records stay active until the
 * user acts (a new prompt settles everything; a recurrence re-arms via a
 * higher revision on the same id). Entries are retained resolved so each
 * doubles as its id's revision watermark — dropping one would let a delayed
 * stale upsert resurrect it.
 */
/**
 * One ACP Session Notice (mirror of Rust `SessionNotice`) — fire-and-forget
 * advisory text from the Session Notices RFD.
 *
 * Replaces, on connections that advertise the capability, the `**bold label:**`
 * agent-message line both adapters used to fold these into, and it OUTRANKS the
 * AIR advisory lane — which is why `warning`/`error` notices are mirrored into
 * a synthetic {@link SessionFailureRecord} so the banner keeps working.
 */
export interface SessionNotice {
  /** `info` | `warning` | `error` today; an unrecognized level renders as
   *  `info` rather than being dropped. */
  severity: string
  /** Adapter-authored, non-empty, in the adapter's own English — passed through
   *  verbatim, exactly as `SessionFailureRecord.title` already is. */
  title: string
  description?: string | null
}

/**
 * One entry of Claude Code's `system/init.plugin_errors` (CLI 2.1.283+): a
 * plugin that did not load, or loaded without one of its components.
 */
export interface PluginLoadFailure {
  /** `name@marketplace`, or the positional `inline[N]` / `synced[N]` tag of a
   *  directory entry that failed before it had a name. */
  plugin: string
  /** The CLI's category, from an open set (`path-not-found`, `generic-error`,
   *  `manifest-validation-error`, `dependency-unsatisfied`, …). */
  kind: string
  /** CLI-authored English, shown verbatim. */
  message: string
  /** The entry's path, for a directory entry that did not load at all. */
  path?: string | null
}

export interface SessionFailureRecord {
  id: string
  /** Per-id upsert revision, from 1. */
  revision: number
  /** AIR category — `connection|access|limit|request|service|unknown` today;
   *  unrecognized values fall back to the `unknown` rendering. */
  category: string
  /** `"warning"` (transient, auto-recovering) or `"error"` (terminal). */
  severity: string
  /** Adapter-authored user-facing text; may be empty (the banner then falls
   *  back to the localized category label). */
  title: string
  details?: string | null
  /** Suggested recovery actions — subset of `retry|login|new_session` today;
   *  unrecognized entries are not rendered. */
  actions?: string[]
  /** Client-inferred lifecycle (never on the wire). */
  resolved?: boolean
  /** Set when the USER closed the strip (client-local, never on the wire).
   *  Implies `resolved`, but must NOT render as "recovered": the incident was
   *  silenced, not fixed — saying otherwise would be a lie whenever the
   *  connection is still down. */
  dismissed?: boolean
}

/**
 * Cumulative cost of one async task (mirror of Rust `AsyncTaskUsage`). All
 * three counters are present together or the object is absent — the adapter
 * drops a partial one.
 */
export interface AsyncTaskUsage {
  total_tokens: number
  tool_uses: number
  duration_ms: number
}

/**
 * One JetBrains AIR async task (mirror of Rust `AsyncTaskRecord`;
 * claude-agent-acp 0.73+ and codex-acp 1.10+, published only because codeg
 * advertises the `asyncTasks` AIR capability — plus Grok's background
 * workflows, which the backend translates from Grok's own `workflow_updated`).
 *
 * The agent's NON-AGENT background work: Claude's background shells, workflows
 * and monitors; codex's background terminals; Grok's workflows. Sub-agents are
 * excluded by the adapters themselves. This is the MERGED row, not a wire
 * frame — the adapter announces a task once and then revises it with partial
 * deltas (`AsyncTaskDelta`), and the reducer applies the same merge as the
 * backend's `SessionState::apply_event` so a client hydrating from the snapshot
 * and one that saw every delta agree.
 *
 * codex fills in far less than claude: no `description`, `usage` or
 * `output_file_path`, and `task_id` simply EQUALS `tool_call_id` for a
 * root-session task. Every one of those is optional by design, so the strip
 * degrades to a name-only row rather than rendering blanks.
 */
export interface AsyncTaskRecord {
  task_id: string
  /** Adapter-authored label — claude: the workflow name, else the description;
   *  codex: the launching tool call's title, else the raw command; Grok: the
   *  workflow name. */
  name: string
  /** Already friendly: `shell` | `workflow` | `monitor` | `task`, or an
   *  unmapped future value rendered as itself. NOT the SDK's raw type.
   *  codex publishes `shell` for every background terminal. claude 0.97.0+
   *  publishes `turn` for a turn Claude Code started on its own
   *  (`AUTONOMOUS_TURN_TASK_TYPE`), and 0.98.0+ `monitor` for the task of a
   *  `Monitor` call. */
  task_type: string
  description: string
  /** Whether the task earns its own transcript card upstream. The strip renders
   *  either way and does not read this today; `false` marks work already drawn
   *  as an ordinary tool call (a background `Bash` is). */
  show_in_transcript: boolean
  /** Whether `_session/async_task/stop` is offered for this task. Always
   *  `false` for Grok, which has no such request, and for a Claude Code
   *  monitor (claude-agent-acp 0.98.0+), which the adapter will not stop. */
  can_stop: boolean
  /** `running` | `paused` | `completed` | `failed` | `stopped`. Anything
   *  outside the terminal three is treated as still live. */
  state: string
  summary?: string | null
  last_tool_name?: string | null
  usage?: AsyncTaskUsage | null
  /** Absolute path to the task's output file, when the adapter recovered one. */
  output_file_path?: string | null
  /** The tool call this task belongs to, when it has one. */
  tool_call_id?: string | null
  /** The phase a multi-step task is in (a Grok workflow's current phase).
   *  Empty = none right now. */
  phase?: string | null
  /** The child agent the task is running right now (a Grok workflow's current
   *  agent). Empty = none right now. */
  current_agent?: string | null
}

/**
 * One async-task delta as it arrived on the wire (mirror of Rust
 * `AsyncTaskDelta`). `task_id` says which row, `spawned` says whether this
 * frame may CREATE one, and every other field is an optional revision —
 * ABSENT MEANS UNCHANGED, never "clear it".
 */
export interface AsyncTaskDelta {
  task_id: string
  /** True only for a frame carrying a task's identity: AIR's
   *  `async_task_spawned`, and every Grok workflow frame (each restates the
   *  whole run). A delta naming an unknown task is dropped rather than
   *  creating a nameless placeholder row. */
  spawned: boolean
  name?: string | null
  task_type?: string | null
  description?: string | null
  show_in_transcript?: boolean | null
  can_stop?: boolean | null
  state?: string | null
  summary?: string | null
  last_tool_name?: string | null
  usage?: AsyncTaskUsage | null
  output_file_path?: string | null
  tool_call_id?: string | null
  /** Grok restates its whole workflow on every frame, so an EMPTY string here
   *  means "none any more" — absent still means unchanged. */
  phase?: string | null
  current_agent?: string | null
}

export interface LiveSessionSnapshot {
  connection_id: string
  conversation_id: number | null
  folder_id: number | null
  status: ConnectionStatus
  external_id: string | null
  live_message: LiveMessage | null
  active_tool_calls: ToolCallState[]
  pending_permission: PendingPermissionState | null
  /** Awaiting-answer `ask_user_question`, recoverable on mid-turn attach.
   *  Absent (omitted) when no question is pending. */
  pending_question?: PendingQuestionState | null
  /** Awaiting-decision Grok `exit_plan_mode` approval, recoverable on mid-turn
   *  attach. Absent (omitted) when no approval is pending. */
  pending_plan_approval?: PendingPlanApprovalState | null
  /** In-flight user prompt for the current turn — lets a client attaching
   *  mid-turn render the user turn. Absent (omitted) when no turn is in flight. */
  pending_user_message?: {
    message_id: string
    blocks: UserMessageBlock[]
    /** Spoken through the phone's Talk mode; absent on a typed prompt. */
    spoken?: boolean
  } | null
  /** Live sub-agent delegations recoverable from the snapshot. May be absent
   *  on older server payloads (then treated as `[]`). */
  active_delegations?: ActiveDelegationState[]
  /** Child connection ids of every codeg delegation still running, card or
   *  not (see `delegation_child_running`). Absent when empty / on older
   *  servers (then treated as `[]`). */
  delegated_children?: string[]
  /** Live-feedback notes for the current turn. Absent on older payloads /
   *  when empty (then treated as `[]`). */
  feedback?: FeedbackItem[]
  /** Launched-but-unresolved background tasks (async sub-agents / background
   *  shells) accounted from the transcript. Lets a client attaching
   *  mid-episode recover the pending count the one-shot `background_activity`
   *  events won't replay. Absent / omitted when zero. */
  background_outstanding?: number
  /** The prompting turn is held open only for background work: the agent
   *  answered and is idle while background sub-agents run. Absent / omitted
   *  when false. */
  awaiting_background?: boolean
  /** Those tasks one by one (see `BackgroundOutstandingTask`). Absent /
   *  omitted when empty. */
  background_outstanding_tasks?: BackgroundOutstandingTask[]
  /** Whether this agent has the `check_user_feedback` tool (fixed at launch).
   *  The frontend gates the feedback bar on this — the agent's real capability —
   *  not the (possibly later-toggled) global setting. Absent → `false`. */
  feedback_tool_available?: boolean
  /** Whether feedback notes ride the native `_session/steering` push channel
   *  (synthesized backend-side from advertisement + registry policy + runtime
   *  version proof — the frontend must NOT re-derive it from agent type).
   *  Absent → `false`. */
  native_steering_available?: boolean
  modes: SessionModeStateInfo | null
  current_mode: string | null
  config_options: SessionConfigOptionInfo[] | null
  prompt_capabilities: PromptCapabilitiesInfo | null
  usage: SessionUsageUpdateInfo | null
  /** Claude Code's Remote Control while it is on (see the `remote_control`
   *  event). Absent when it is off. */
  remote_control?: RemoteControlInfo | null
  fork_supported: boolean
  /** See the `fork_supported` event's `strict_point`. */
  fork_strict_point?: boolean
  /** See the `fork_supported` event's `while_running`. */
  fork_while_running?: boolean
  /** The adapter answers `/btw` side questions (see the `codeg_extensions`
   *  event). Absent → `false`. */
  side_question_supported?: boolean
  /** The adapter publishes prompt suggestions. Absent → `false`. */
  prompt_suggestions_supported?: boolean
  /** The latest prompt suggestion, absent while there is none. */
  prompt_suggestion?: PromptSuggestionInfo | null
  available_commands: AvailableCommandInfo[]
  selectors_ready: boolean
  /** Whether the running session is on stale (launch-time) config after a later
   *  settings save. Absent on older server payloads (then treated as `false`). */
  config_stale?: boolean
  /** Which settings surface drifted; present only while `config_stale`. */
  config_stale_kind?: ConfigStaleKind | null
  /** Latest agent/runtime error recoverable after reconnect. */
  last_error?: SessionLastError | null
  /** How the last completed turn ended (`end_turn`, `max_tokens`, …). Absent
   *  before the first turn ends, while a turn runs, and on older servers. */
  last_stop_reason?: string | null
  /** AIR typed session failure table — resolved entries and their revision
   *  watermarks included, so an attaching client seeds the same monotonic
   *  merge the live path applies. Absent while empty (the common case). */
  session_failures?: SessionFailureRecord[]
  /** The connection's recent approval records, oldest first, one per tool
   *  call. Absent while empty (the common case). */
  tool_approvals?: ToolApprovalInfo[]
  /** AIR async tasks, merged. Terminal rows included: they carry the ids the
   *  subsequent live deltas revise, so a client seeded without them would
   *  re-create a settled task as a running one on its next correction. Absent
   *  while empty (the common case). */
  async_tasks?: AsyncTaskRecord[]
  /** The newest card per Pi sub-agent run and background job (see the
   *  `tool_card` event). Omitted when empty and by older servers. */
  tool_cards?: ToolCardState[]
  /** Goal-control action vocabulary the goal card gates its buttons on: the
   *  advertised `_meta.goal.actions` for neutral-goal adapters (claude has no
   *  "pause"), else the legacy ["pause","clear"] pair. `null` while the
   *  connection is still initializing (nothing known yet — stay fail-closed
   *  and re-read); absent only on a server too old to carry the field. */
  goal_actions?: string[] | null
  /** Where the connection is on its way to a usable session. Absent on
   *  servers that predate it, which only returned an open session. */
  attach_phase?: AttachPhase
  /** Milliseconds since the agent process was spawned, at snapshot time. */
  attach_elapsed_ms?: number
  /** While `attach_phase` is `pool_wait`: when the account pool's first
   *  held-back account frees up (epoch seconds), if known. */
  pool_resumes_at?: number | null
  event_seq: number
}

// Connection info returned by acp_list_connections
export interface ConnectionInfo {
  id: string
  agent_type: AgentType
  status: ConnectionStatus
}

// Live connection bound to a conversation, returned by
// acp_find_connection_for_conversation. `null` means no live connection (read
// persisted detail instead of attaching). `event_seq` is the connection's
// progress at discovery time — informational only; viewers always cold-attach
// (full snapshot, no cursor), since they've applied no prior events.
export interface ConversationConnectionInfo {
  connection_id: string
  event_seq: number
}

// ACP agent info returned by acp_list_agents
export interface AcpAgentInfo {
  agent_type: AgentType
  /**
   * Whether this agent has a codeg-known skill store — every built-in, and
   * custom agents that declared the shared `.agents/skills` store. Gates the
   * skills matrices.
   */
  skills_capable: boolean
  registry_id: string
  registry_version: string | null
  /**
   * Whether "install a specific version" can actually fetch that version.
   *
   * NOT the same as `registry_version != null`, which is what this page used to
   * infer it from: a binary agent's custom install substitutes the requested
   * version into the pinned download URL, and Antigravity's URLs carry a Google
   * build id rather than its registry version — so the substitution is a no-op
   * and the install would relabel the same bytes under a version that was never
   * fetched. The backend answers per-platform.
   */
  supports_custom_version: boolean
  name: string
  description: string
  available: boolean
  distribution_type: string
  /**
   * Whether codeg's entry for this agent is a third-party ACP *adapter*
   * wrapping a vendor CLI of a different name (Claude Code → claude-agent-acp,
   * Codex → codex-acp). Surfaces without a preflight result use it to say "the
   * ACP adapter isn't installed" rather than "the agent isn't" — the single
   * most-reported confusion.
   */
  is_acp_adapter: boolean
  /**
   * The vendor's install page for an agent codeg launches but never installs
   * (`distribution_type === "system"`, e.g. Kiro CLI). Absent for every agent
   * codeg installs itself.
   */
  install_url?: string | null
  /** Whether that install can be upgraded from Settings through the vendor's
   * own updater (`acpUpdateSystemAgent`). */
  supports_self_update?: boolean
  /**
   * For custom agents, where the definition came from ("registry" | "manual");
   * null for built-ins. A manual definition's registry_version is user-typed,
   * so the version-status check shows only the local version for those.
   */
  custom_source: string | null
  enabled: boolean
  sort_order: number
  installed_version: string | null
  env: Record<string, string>
  /**
   * The RESOLVED `CODEG_ACP_HOST_TOOLS` verdict: whether the next launch hands
   * the `fs/*` + `terminal/*` channels — and, with them, codeg-mcp's delegation
   * tools — back to the agent. Resolved by the same Rust function the launch
   * uses, so it covers BOTH the per-agent `env` above and codeg's own process
   * env; reading `env` here would miss the second.
   */
  host_tools_agent_mode: boolean
  config_json: string | null
  config_file_path: string | null
  system_instructions_file_path?: string | null
  system_instructions_content?: string | null
  codex_auth_json: string | null
  codex_config_toml: string | null
  /** Compact structured codex model-catalog source (the custom-model list),
   *  round-tripped into the settings editor. Codex + api-key mode only. */
  codex_model_catalog: string | null
  /** Parsed sandbox / approval keys backing the Codex panel's structured
   * controls. Codex agent only; derived from codex_config_toml. */
  codex_sandbox_settings: CodexSandboxSettings | null
  cline_secrets_json: string | null
  /** Raw ~/.hermes/config.yaml text, for the Hermes panel's advanced editor. */
  hermes_config_yaml: string | null
  /** Raw ~/.grok/config.toml text, for the Grok panel's config-file editor. */
  grok_config_toml: string | null
  /** Parsed scalar settings backing the Grok panel's structured controls. Only
   * populated for the Grok agent; derived from grok_config_toml. */
  grok_settings: GrokSettings | null
  /** Raw ~/.cursor/cli-config.json text, for the Cursor panel's advanced view. */
  cursor_cli_config_json: string | null
  /** Parsed scalar settings backing the Cursor panel's structured controls
   * (sandbox / permission rules; the Run Everything permission mode is a
   * launch flag, not a config key). Cursor agent only. */
  cursor_settings: CursorSettings | null
  /** The /model picker ids codeg adds for its Claude sessions while no model
   *  provider is bound (a bound provider keeps its own in its model JSON).
   *  Claude Code only. */
  claude_model_picker?: string[] | null
  model_provider_id: number | null
  /** Display icon for a custom ACP agent — normally an inlined
   *  `data:image/…;base64,…` URL. Always null for built-ins, which ship
   *  hand-drawn marks in `agent-icon.tsx`. */
  icon_url: string | null
}

/** Parsed sandbox / approval keys from ~/.codex/config.toml. Serialized
 * snake_case to match AcpAgentInfo.
 *
 * These only matter for turns codex starts SERVER-side — `/goal`, `/review`,
 * `/compact` — because codex-acp attaches its own policy to every ordinary
 * turn from the composer's mode preset. Without them a user on
 * "Agent (full access)" still gets a workspace-write sandbox inside /goal. */
export interface CodexSandboxSettings {
  /** on-request | never, or the retired `untrusted` (read so the panel can say
   * it has to go: codex refuses to load a config carrying it; never written).
   * The legacy `on-failure` spelling is a serde alias of on-request upstream
   * and is normalized on read. Null when absent or when the granular table
   * form is in use. */
  approval_policy: string | null
  /** approval_policy = { granular = { … } } — mutually exclusive with the
   * string form (the upstream enum is externally tagged). */
  granular: CodexGranularApproval | null
  /** read-only | workspace-write | danger-full-access. Null = absent, in which
   * case codex falls back to workspace-write for any directory with a
   * [projects] trust decision (read-only otherwise). */
  sandbox_mode: string | null
  /** [sandbox_workspace_write] — only consulted when the effective mode is
   * workspace-write. */
  workspace_write: CodexWorkspaceWrite
  /** default_permissions is set, so codex resolves permissions through the
   * profile pipeline and IGNORES sandbox_mode entirely. */
  shadowed_by_default_permissions: boolean
  /** A [permissions] profile table exists (a hard startup error upstream when
   * default_permissions is absent). */
  has_permissions_table: boolean
}

/** GranularApprovalConfig upstream. snake_case in BOTH directions (unlike the
 * camelCase parent payload) so one shape serves read and write. All five keys
 * are always written together: sandbox_approval / rules / mcp_elicitations have
 * no upstream default, so a partial table makes codex refuse to load. */
export interface CodexGranularApproval {
  sandbox_approval: boolean
  rules: boolean
  skill_approval: boolean
  request_permissions: boolean
  mcp_elicitations: boolean
}

/** [sandbox_workspace_write]. Every field defaults to false/empty upstream, so
 * codeg writes only the non-default ones. */
export interface CodexWorkspaceWrite {
  /** Extra writable folders. MUST be absolute: codex does not reject a
   * relative entry, it resolves it against CODEX_HOME (so "rel/dir" silently
   * becomes ~/.codex/rel/dir). */
  writable_roots: string[]
  network_access: boolean
  exclude_tmpdir_env_var: boolean
  exclude_slash_tmp: boolean
}

/** Structured-control values the Codex settings panel sends on save, merged
 * format-preservingly onto ~/.codex/config.toml server-side. camelCase on the
 * wire except the nested `granular` object.
 *
 * This is a per-field PATCH, not a snapshot: an ABSENT field leaves its key
 * exactly as the merge base has it. The panel sends the raw config.toml text
 * alongside this patch and the patch is applied last, so carrying the whole
 * group would silently revert any of these keys the user had hand-edited in the
 * raw editor — a surface the panel never parses back into its controls.
 *
 * `approvalPolicy` and `granular` move as a pair (upstream they are one
 * externally tagged key): both absent leaves it, both `null` removes it,
 * exactly one non-null writes that form. For the workspace-write fields, absent
 * leaves the key and `false`/`[]` removes it (identical to codex's defaults). */
export interface CodexSandboxStructuredConfig {
  approvalPolicy?: string | null
  granular?: CodexGranularApproval | null
  sandboxMode?: string | null
  writableRoots?: string[]
  networkAccess?: boolean
  excludeTmpdirEnvVar?: boolean
  excludeSlashTmp?: boolean
}

/** Parsed keys from ~/.grok/config.toml. `null` means the key is absent.
 * Serialized snake_case to match AcpAgentInfo. The stock per-session model is
 * NOT here — it's chosen from the composer. But a codeg-managed custom (BYO
 * endpoint) model IS: it's the `[model.<id>]` block whose id equals
 * [models].default, read back through the custom_* fields. */
export interface GrokSettings {
  default_reasoning_effort: string | null
  permission_mode: string | null
  /** The codeg-managed custom model id ([model.<id>] == [models].default). */
  custom_model_id: string | null
  /** [model.<id>].base_url — null ⇒ Grok's official xAI endpoint. */
  custom_base_url: string | null
  /** [model.<id>].api_key — inline key scoped to the custom endpoint. */
  custom_api_key: string | null
  /** [model.<id>].api_backend — chat_completions | responses | messages. */
  custom_api_backend: string | null
  /** [model.<id>].context_window — context size in tokens. */
  custom_context_window: number | null
  /** [model.<id>].reasoning_efforts — the levels the custom model declares,
   * each the lowercased `value` Grok sends to the provider, in file order.
   * Empty when absent: Grok then only has its own model catalog's levels for
   * this id (never the custom base_url's model list). */
  custom_reasoning_efforts: string[]
  /** The endpoint's other models codeg added beside the managed one: the
   * [model.<id>] tables on codeg's [model_providers.codeg]. */
  custom_extra_models?: string[]
  /** [session].auto_compact_threshold_percent — 0–100 (Grok default 85). */
  auto_compact_threshold_percent: number | null
}

/** Structured-control values the Grok settings panel sends on save. Each
 * non-null value sets its config.toml key; each null removes it. camelCase on
 * the wire to match the request body. A non-empty customModelId writes (or
 * renames to) [model.<id>] + [models].default; empty/null removes the managed
 * block. Within an active model, an empty sub-field omits its key. */
export interface GrokStructuredConfig {
  defaultReasoningEffort: string | null
  permissionMode: string | null
  customModelId: string | null
  customBaseUrl: string | null
  customApiKey: string | null
  customApiBackend: string | null
  customContextWindow: number | null
  /** The custom model's reasoning_efforts levels. Unlike the fields above,
   * null leaves the key as it is (the panel sends levels only once its chips
   * moved, so a list typed into the raw editor survives); an empty list
   * removes it. */
  customReasoningEfforts: string[] | null
  /** The endpoint's other models to offer beside the managed one; null keeps
   * the ones codeg added, a list makes them exactly those. */
  customExtraModels?: string[] | null
  autoCompactThresholdPercent: number | null
}

/** Parsed keys from ~/.cursor/cli-config.json (shared with the Cursor CLI's
 * own /config UI). Only the codeg-managed subset is projected; everything
 * else is preserved verbatim on write. */
export interface CursorSettings {
  /** sandbox.mode — "enabled" | "disabled". */
  sandbox_mode: string | null
  /** permissions.allow rules, e.g. Shell(ls). */
  permissions_allow: string[]
  /** permissions.deny rules. */
  permissions_deny: string[]
}

/** Structured-control values the Cursor settings panel sends on save. Null
 * fields leave the key untouched; non-null fields replace it (lists
 * wholesale; an empty-string scalar removes the key). camelCase on the wire
 * to match the request body. */
export interface CursorStructuredConfig {
  sandboxMode?: string | null
  permissionsAllow?: string[] | null
  permissionsDeny?: string[] | null
}

/** Result of probing `cursor-agent status --format json` (auth card). */
export interface CursorAuthStatus {
  installed: boolean
  is_authenticated: boolean
  raw_status: string | null
  email: string | null
  membership: string | null
  error: string | null
  /** Absolute path to the cursor-agent binary codeg would launch; the panel
   * builds a copy-pasteable `"<binary_path>" login` command from it (the
   * managed binary isn't on PATH). Null when not installed. */
  binary_path?: string | null
  /** Whether the stored login actually worked against Cursor's backend, as
   * opposed to merely existing on disk. `is_authenticated` only means "both
   * tokens are present" — the CLI never checks the access token's expiry there,
   * while the ACP path does and has no refresh-token grant to recover with. So
   * `false` here is the state where the card would otherwise show a green
   * "signed in" next to sessions that all fail with `Authentication required`.
   * Null when there is no login to verify. */
  credential_verified?: boolean | null
}

/** One `cursor-agent models` entry: `<id> - <label> [(default)]`. The picker
 * shows `label` (falling back to `id`) and passes `id` to the CLI as --model. */
export interface CursorModelInfo {
  id: string
  label: string
  is_default: boolean
}

/** Result of `cursor-agent models` (model picker). */
export interface CursorModelsResult {
  models: CursorModelInfo[]
  default_model: string | null
  error: string | null
}

/** Result of probing `qoder status -o json` (auth card). A probe that could
 * not run reports `error` with `logged_in: false`; the panel renders that as
 * "could not check", never as "signed out". */
export interface QoderAuthStatus {
  installed: boolean
  logged_in: boolean
  username: string | null
  email: string | null
  /** Account tier, e.g. `personal_standard`. */
  user_type: string | null
  /** Version the probed binary reports — the one that would actually launch,
   * not necessarily the version codeg's registry pins. */
  version: string | null
  allow_byok: boolean | null
  error: string | null
  /** Absolute path to the qoder binary codeg would launch; the panel builds a
   * copy-pasteable `"<binary_path>" login` command from it. */
  binary_path?: string | null
}

// The newest upstream release of an agent, newer than codeg's pinned version,
// returned by acp_fetch_agent_latest_release. Unreviewed by codeg; `version` is
// already in the form Custom install accepts.
export interface AgentLatestRelease {
  version: string
}

// Lightweight agent status returned by acp_get_agent_status
export interface AcpAgentStatus {
  agent_type: AgentType
  available: boolean
  enabled: boolean
  installed_version: string | null
  /** See AcpAgentInfo.is_acp_adapter. */
  is_acp_adapter: boolean
}

// Environment diagnostics (returned by acp_env_diagnostics). Mirrors the Rust
// AgentDiagnosticsReport in src-tauri/src/acp/types.rs (snake_case response DTO).
export type DiagLevel = "ok" | "warn" | "fail" | "info"

export interface DiagCheck {
  label: string
  value: string
  status: DiagLevel
  hint: string | null
}

export interface DiagSection {
  title: string
  checks: DiagCheck[]
}

export interface DiagnosticsVerdict {
  level: DiagLevel
  // Stable id localized via DiagnosticsSettings.verdict.<code>.
  code: string
  // Pre-formatted English sentence; used only in plain_text (copy blob).
  summary: string
}

export interface AgentDiagnosticsReport {
  generated_at: string
  agent_type: AgentType | null
  verdict: DiagnosticsVerdict
  sections: DiagSection[]
  // Backend-rendered text for the "copy all" button.
  plain_text: string
}

export type AgentSkillScope = "global" | "project"
export type AgentSkillLayout = "markdown_file" | "skill_directory"

export interface AgentSkillLocation {
  scope: AgentSkillScope
  path: string
  exists: boolean
}

export interface AgentSkillItem {
  id: string
  name: string
  scope: AgentSkillScope
  layout: AgentSkillLayout
  path: string
  description: string | null
  read_only: boolean
  /** Where the entry's link points; `null` for a real folder or file. Absent
   *  from a backend older than the skills engine. */
  link_target?: string | null
  /**
   * Whose skill it is: Codeg's, linked from one of its packs, from a Harness
   * install or from a Custom skill (`pack`, `harness`, `custom` — read only in
   * place), the agent's own (`agent`), a link outside Codeg's store
   * (`linked_elsewhere`), or a dangling link (`broken`, listed only when asked
   * for). Absent from an older backend.
   */
  owner?: string
  /** `owner: "pack"`: which pack. */
  pack?: string | null
  /** A copy Codeg made where no link could be made. */
  codeg_copy?: boolean
}

export interface AgentSkillsListResult {
  supported: boolean
  message: string | null
  locations: AgentSkillLocation[]
  skills: AgentSkillItem[]
}

export interface AgentSkillContent {
  skill: AgentSkillItem
  content: string
}

/**
 * Built-in expert skills, sourced from obra/superpowers v7.0.2 and bundled into
 * the codeg binary. Experts live in a central store at `~/.codeg/skills/`
 * and are linked into agent skill directories on demand.
 */
export interface ExpertMetadata {
  id: string
  category: string
  icon: string | null
  sort_order: number
  display_name: Record<string, string>
  description: Record<string, string>
  bundled_hash: string
}

export interface ExpertListItem {
  metadata: ExpertMetadata
  installed_centrally: boolean
  user_modified: boolean
  central_path: string
  /** A skill of another origin holds this expert's id in the store: the pack
   *  leaves it alone. Absent from an older backend. */
  name_taken?: boolean
}

export type ExpertLinkState =
  | "not_linked"
  | "linked_to_codeg"
  | "linked_elsewhere"
  | "blocked_by_real_directory"
  | "broken"

export interface ExpertInstallStatus {
  expertId: string
  agentType: AgentType
  state: ExpertLinkState
  linkPath: string
  targetPath: string | null
  expectedTargetPath: string
  copyMode: boolean
}

/** A single enable/disable request for one (skill, agent) pair. For office
 *  tools, `expertId` carries the office skill id. */
export interface LinkOp {
  expertId: string
  agentType: AgentType
  enable: boolean
}

/** Per-op outcome of a batch apply. A failed op never aborts the rest. */
export interface LinkOpResult {
  expertId: string
  agentType: AgentType
  ok: boolean
  /** Present on a successful enable; null for disables and failures. */
  status: ExpertInstallStatus | null
  error: string | null
  /** A failure's stable code (`acknowledgement_required`, `name_taken`, …).
   *  Absent from an older backend. */
  code?: string | null
}

/**
 * A user-authored "custom" skill. The fourth skill pack: unlike the bundled
 * experts/science/office packs, these are created/edited/imported/deleted by
 * the user, but live in the SAME central store (`~/.codeg/skills/<id>/`) and
 * reuse the experts link primitives. A skill is "custom" iff its central-store
 * directory id is not claimed by any bundled pack. Link statuses reuse
 * `ExpertInstallStatus`/`LinkOp`/`LinkOpResult` (the `expertId` field carries
 * the custom skill id).
 */
export interface CustomSkillItem {
  id: string
  /** Frontmatter `name:` if present, else the id. */
  name: string
  /** Best-effort one-line description from the SKILL.md frontmatter. */
  description: string | null
  central_path: string
}

/** Per-skill outcome of a batch delete (delete is skill-scoped, not per-agent). */
export interface CustomDeleteResult {
  id: string
  ok: boolean
  error: string | null
  /** A failure's stable code. Absent from an older backend. */
  code?: string | null
}

/**
 * Per-skill outcome of importing an agent's own skills into the central store.
 * `skipped` means the skill is already in the shared store (a linked built-in
 * skill or one imported earlier) — an idempotent no-op, not a failure.
 */
export interface CustomImportResult {
  id: string
  name: string
  ok: boolean
  skipped: boolean
  error: string | null
  /** A failure's stable code. Absent from an older backend. */
  code?: string | null
}

/**
 * Built-in scientific-research skills, curated from
 * K-Dense-AI/scientific-agent-skills and bundled into the codeg binary. They
 * share the central store (`~/.codeg/skills/`) and link primitives with
 * experts; link statuses reuse `ExpertInstallStatus`/`LinkOp`/`LinkOpResult`
 * (the `expertId` field carries the science skill id).
 */
export interface ScienceMetadata {
  id: string
  category: string
  icon: string | null
  sort_order: number
  /** Surface as a card in the new-session "Scientific Research" tab. */
  featured: boolean
  /** Color key indexing the ACCENTS map in quick-actions.tsx (featured only). */
  accent: string | null
  /** Primary workflow requires an external API key. */
  needs_key: boolean
  /** Ships scripts that may need a Python/uv environment. */
  needs_env: boolean
  display_name: Record<string, string>
  description: Record<string, string>
  bundled_hash: string
}

export interface ScienceListItem {
  metadata: ScienceMetadata
  installed_centrally: boolean
  user_modified: boolean
  central_path: string
  /** A skill of another origin holds this skill's id in the store. */
  name_taken?: boolean
}

export interface OfficecliInfo {
  installed: boolean
  version: string | null
  path: string | null
  // Set when the binary file is present (`installed = true`) but running it
  // failed — e.g. a missing system library (libicu) on a slim Linux server.
  // Carries an actionable diagnostic; null when officecli runs fine.
  runtimeError: string | null
}

export interface OfficecliSkill {
  id: string
  category: string
  icon: string
  sortOrder: number
  displayName: Record<string, string>
  description: Record<string, string>
  installedCentrally: boolean
  /** A skill of the user's holds this id in the store: Sync leaves it alone.
   *  Absent from an older backend. */
  nameTaken?: boolean
}

export interface SkillSyncReport {
  synced: number
  errors: string[]
  /** The same problems with their codes (`name_taken`, `command_failed`, …).
   *  Absent from an older backend. */
  issues?: { code: string; path?: string; detail?: string }[]
}

export interface SystemProxySettings {
  enabled: boolean
  proxy_url: string | null
  // Hosts that bypass the proxy, comma-separated. Optional because a server
  // that predates the setting (a remote workspace) never sends it.
  no_proxy?: string | null
}

export type AppLocale =
  | "en"
  | "zh_cn"
  | "zh_tw"
  | "ja"
  | "ko"
  | "es"
  | "de"
  | "fr"
  | "pt"
  | "ar"
export type LanguageMode = "system" | "manual"

export interface SystemLanguageSettings {
  mode: LanguageMode
  language: AppLocale
}

export interface SystemTerminalSettings {
  default_shell: string | null
  /**
   * Force ANSI color out of agent-run commands (`CLICOLOR=1`,
   * `CLICOLOR_FORCE=1`, `FORCE_COLOR=1` and `TERM=xterm-256color` on the agent
   * process) so their output renders colored in the transcript's terminal card.
   * Off by default: those are inherited by every command the agent runs, the
   * force flags outrank `NO_COLOR`, and so they break machine parsing of things
   * like `gh … --json`.
   */
  colorize_command_output: boolean
}

export interface TerminalShellOption {
  id: string
  label_key: string
  value: string | null
  exists: boolean
  accepts_custom_path: boolean
}

export interface AvailableTerminalShells {
  options: TerminalShellOption[]
  resolved_shell: string
}

export interface SystemRenderingSettings {
  disable_hardware_acceleration: boolean
}

/** "Launch at login". The OS registration is the source of truth, so an update
 * returns the state the system actually settled on — which can differ from what
 * was requested (e.g. Windows Task Manager vetoing the Run entry). */
export interface SystemAutostartSettings {
  enabled: boolean
}

/**
 * What a desktop launch opens: the local workspace (`null`) or the saved remote
 * workspace connection with this id. The backend reads an id whose connection
 * was deleted back as `null`, so a stale choice never reaches the UI.
 */
export interface SystemStartupWorkspaceSettings {
  remote_connection_id: number | null
}

/**
 * What the main window's close button does.
 *
 * `ask` is the shipped default and exists for discoverability: codeg has always
 * hidden to tray, and a user who believes the app exited never goes looking for
 * a preference. The first close offers the choice, then pins itself to one of
 * the other two.
 */
export type CloseWindowBehavior = "ask" | "minimize" | "exit"

/**
 * What the settings UI reads: the stored preference plus a live platform
 * capability, same shape of pairing as {@link LogSettingsView}. `tray_available`
 * is never persisted — where the tray is unusable (Linux without one, failed
 * tray install) hiding the window would strand the workspace, so the close
 * button force-exits and the preference cannot apply; the UI disables the
 * control and says so.
 *
 * Named for the Rust `SystemCloseBehaviorSettingsView` it mirrors: the Rust
 * `SystemCloseBehaviorSettings` is the stored row alone and has no
 * `tray_available`.
 */
export interface SystemCloseBehaviorSettingsView {
  behavior: CloseWindowBehavior
  tray_available: boolean
}

/** What decided whether the running codeg has a window. */
export type WindowlessSource = "flag" | "env" | "file"

/**
 * "Run without a window" (Rust `windowless::WindowlessSettingsView`). Answered
 * by whichever codeg the transport reaches, so a remote workspace shows the
 * switch of the machine it is connected to.
 */
export interface WindowlessSettingsView {
  /** False where the switch does nothing (codeg-server, Windows, Linux). */
  supported: boolean
  /** The persisted switch, which the next start follows. */
  enabled: boolean
  /** Whether the running codeg has no window. */
  active: boolean
  /** What decided the running codeg's mode; `null` when nothing did. */
  source: WindowlessSource | null
  /** Whether the web service starts with the app (else nothing reaches it). */
  web_service_auto_start: boolean
}

/**
 * `ask` — offer both actions plus "remember my choice".
 * `confirm_terminals` — the action is already pinned to exit; confirm the loss
 * of `running_terminals` live terminals.
 */
export interface CloseRequestPayload {
  mode: "ask" | "confirm_terminals"
  running_terminals: number
}

// --- Resume after restart ---

/** One prompt suggestion (Rust `prompt_suggestions::PromptSuggestion`).
 *  `id` grows with every prediction the backend receives, so a report names
 *  exactly the one on screen. */
export interface PromptSuggestionInfo {
  id: number
  text: string
}

/** What a client reports about the prediction on its screen. */
export type PromptSuggestionAction = "shown" | "accepted"

/** "Claude prompt suggestions" (Rust `PromptSuggestionSettings`). */
export interface PromptSuggestionSettings {
  enabled: boolean
}

/** How the predictions have been used (Rust `PromptSuggestionStats`). */
export interface PromptSuggestionStats {
  received: number
  shown: number
  accepted: number
}

/** One `/btw` exchange (Rust `side_question::SideQuestionRecord`). `id` and
 *  `conversationId` are null for one asked of a connection no conversation was
 *  bound to: answered, and kept nowhere. */
export interface SideQuestionRecord {
  id: number | null
  conversationId: number | null
  question: string
  /** Null when the agent answered with nothing at all. */
  answer: string | null
  /** The answer is a notice from Claude Code, not the model's own words. */
  synthetic: boolean
  /** Claude Code's note that a fallback model answered after a refusal. */
  fallbackNotice: string | null
  createdAt: string
}

/**
 * A message the user prepared for one conversation, listed in the right-hand
 * panel's Prompts tab (Rust `PreparedPromptInfo`). Kept on the server the
 * conversation lives on, so a remote window lists its server's prompts.
 */
export interface PreparedPrompt {
  id: number
  conversationId: number
  content: string
  /** Position in the conversation's list, top to bottom. */
  sortOrder: number
  /** When it was last sent from the panel; null until then. */
  lastSentAt: string | null
  createdAt: string
  updatedAt: string
}

/** A conversation's prepared prompts changed: re-read its list (Rust
 *  `PreparedPromptsChange`). */
export interface PreparedPromptsChange {
  conversationId: number
}

export const PREPARED_PROMPTS_CHANGED_EVENT = "prepared-prompt://changed"

/** What kind of client saved a shared draft (Rust `device_kind`). */
export type DraftDeviceKind = "desktop" | "web" | "ios"

/**
 * A conversation's composer draft as its server keeps it, shared by every
 * client of that server (Rust `ConversationDraftInfo`). Also the payload of
 * {@link CONVERSATION_DRAFT_CHANGED_EVENT}.
 */
export interface ConversationDraft {
  conversationId: number
  /** What every client shows; empty once the message was sent. */
  text: string
  /** The desktop composer's document when a desktop wrote it (badges survive
   *  the trip); other clients write none and show `text`. */
  doc: unknown | null
  /** Grows by one on every save; 0 when nothing was saved yet. */
  rev: number
  updatedAt: string
  /** The client that saved it (one composer of one window). */
  clientId: string | null
  /** The device that saved it (stable per browser profile / app install). */
  deviceId: string | null
  /** What to call that device in "Draft changed on …". */
  deviceName: string | null
  deviceKind: DraftDeviceKind | string | null
}

/** How `set_conversation_draft` went: `conflict` means another device changed
 *  the draft since the revision the save named, and `draft` is the newer one. */
export type ConversationDraftSaveStatus = "saved" | "unchanged" | "conflict"

export interface ConversationDraftSaveResult {
  status: ConversationDraftSaveStatus
  draft: ConversationDraft
}

/** A conversation's shared draft changed (Rust
 *  `CONVERSATION_DRAFT_CHANGED_EVENT`); the payload is the whole draft. */
export const CONVERSATION_DRAFT_CHANGED_EVENT = "conversation-draft://changed"

/** "Resume interrupted sessions after restart" (Rust `AutoResumeSettings`),
 *  and under it "Also resume sessions whose background work was stopped". */
export interface AutoResumeSettings {
  enabled: boolean
  /** Absent from a server that predates it, which never resumes them. */
  background?: boolean
}

/** Why a session is in the resume batch (Rust
 *  `ConversationAutoResumeReason`): `turn` — a turn was cut off;
 *  `background` — the turn had ended and only its background work was
 *  stopped. */
export type AutoResumeReason = "turn" | "background"

/** Where one conversation of a resume batch stands (Rust
 *  `AutoResumeItemState`). */
export type AutoResumeItemState =
  | "pending"
  | "resuming"
  | "resumed"
  | "failed"
  | "stopped"
  | "skipped"

export interface AutoResumeItem {
  conversation_id: number
  folder_id: number
  agent_type: AgentType
  title: string | null
  state: AutoResumeItemState
  error: string | null
  /** Absent from a server that predates it (every item was a turn). */
  reason?: AutoResumeReason
}

/** The backend's resume batch for this start (Rust `AutoResumeStatus`).
 *  `started_at` is null when there was nothing to resume. */
export interface AutoResumeStatus {
  started_at: string | null
  items: AutoResumeItem[]
  stopped: boolean
}

// --- iPhone push (Rust `crate::push`) ---

export type ApnsEnvironment = "production" | "sandbox"

/** "iPhone push" settings, minus the `.p8` key (which never leaves the
 *  backend's keyring). */
export interface PushSettings {
  team_id: string
  key_id: string
  bundle_id: string
  /** Environment of a device that registers without saying. */
  environment: ApnsEnvironment
  /** App language the notifications are worded in. */
  language: string
}

export interface PushSettingsView extends PushSettings {
  has_key: boolean
  /** The keyring would not open. */
  key_error: string | null
  /** This server's push identity, sent in every notification. */
  server_id: string
  configured: boolean
}

/** When a kind of push goes out (Rust `push::prefs::Delivery`). */
export type PushDelivery = "always" | "away" | "off"

export interface PushDevicePrefs {
  turn_finished: PushDelivery
  needs_you: PushDelivery
  critical: boolean
  errors: boolean
}

export interface PushDevice {
  id: number
  name: string
  platform: string
  environment: string
  bundle_id: string
  /** The token's tail, "…1a2b3c4d". */
  token_hint: string
  prefs: PushDevicePrefs
  created_at: string
  last_seen_at: string
}

export interface TestPushResult {
  device_id: number
  name: string
  ok: boolean
  error: string | null
  /** Apple said the token is dead; the device was removed. */
  removed: boolean
}

// --- Dictation clean-up and translation ---

/** Rust `dictation_refine::RefineProvider`. */
export type DictationRefineProviderId =
  | "groq"
  | "cerebras"
  | "openai"
  | "anthropic"
  | "google"
  | "custom"

/** Rust `DictationRefineSettings`. Keys are never part of it. */
export interface DictationRefineSettings {
  provider: DictationRefineProviderId
  /** Model override; "" uses the provider's default. */
  model: string
  /** The custom provider's base URL. */
  endpoint: string
  targetLanguage: string
  refine: boolean
  translate: boolean
  instructions: string
}

export interface DictationRefineProvider {
  id: DictationRefineProviderId
  label: string
  hasKey: boolean
  /** null for Google (no model) and custom (no default). */
  defaultModel: string | null
}

export interface DictationRefineSettingsView extends DictationRefineSettings {
  /** The selected provider can be called. */
  configured: boolean
  providers: DictationRefineProvider[]
  /** The key store would not open. */
  keyError: string | null
}

/** A partial update: absent fields keep their value. `apiKey` replaces the
 *  key of `keyProvider` (default: the provider after the update); "" removes
 *  it. */
export interface DictationRefineSettingsUpdate {
  provider?: DictationRefineProviderId
  model?: string
  endpoint?: string
  targetLanguage?: string
  refine?: boolean
  translate?: boolean
  instructions?: string
  apiKey?: string
  keyProvider?: DictationRefineProviderId
}

/** `refine_dictation`'s arguments; null/absent falls back to the settings. */
export interface RefineDictationArgs {
  text: string
  translate?: boolean | null
  refine?: boolean | null
  targetLanguage?: string | null
  sourceLanguage?: string | null
}

export interface RefineDictationResult {
  text: string
  /** The provider id, or "none" when neither step was asked for. */
  provider: string
  model: string
  elapsedMs: number
}

// --- Pending items (what waits on the user) ---

/** What a pending item waits on (Rust `pending::PendingKind`). */
export type PendingKind = "permission" | "question" | "plan"

/** Where the session holds it, which is also how it is answered:
 *  `acp_respond_permission`, `acp_answer_question`, `acp_answer_plan_approval`. */
export type PendingSource = "permission" | "question" | "plan_approval"

export interface PendingOption {
  /** A permission option's id; a question option's label. */
  id: string
  label: string
  /** A permission option's ACP kind (`allow_once`, `reject_once`, …). */
  kind?: string | null
}

export interface PendingQuestionDetail {
  /** The first question's own id (`answers[].questionId`). */
  item_id: string
  header: string
  multi_select: boolean
  /** How many questions the set asks. */
  count: number
  /** The answer is a secret the card masks (absent when not). */
  secret?: boolean
}

/** One thing waiting on the user (Rust `pending::PendingItem`). */
export interface PendingItem {
  id: string
  kind: PendingKind
  source: PendingSource
  /** The session that asks (a sub-agent's own row for a delegated one). */
  conversation_id: number
  /** The session to open: itself, or the top of its delegation chain. */
  root_conversation_id: number
  folder_id: number | null
  folder_name: string | null
  /** The title of the session to open. */
  title: string | null
  /** The stored agent id of the session to open. */
  agent_type: AgentType | null
  /** The asking agent's display name. */
  agent_label: string
  connection_id: string
  request_id: string
  /** When the session started waiting (RFC 3339). */
  asked_at: string
  text: string
  options: PendingOption[]
  question?: PendingQuestionDetail | null
  queued: number
  reminders_sent: number
  last_reminded_at: string | null
  next_reminder_at: string | null
  phone_notified: boolean
}

/** `list_pending_items` and the `app://pending-items` event: the whole list,
 *  oldest first. */
export interface PendingItemsSnapshot {
  items: PendingItem[]
  count: number
}

/** `app://pending-reminder`: post a desktop notification now. `id` is unique
 *  per firing. */
export interface PendingReminder {
  id: string
  /** 1 for the first reminder. */
  attempt: number
  item: PendingItem
}

/** "Reminders" (Rust `pending::ReminderSettings`). Stored by the backend
 *  that owns the sessions. */
export interface PendingReminderSettings {
  enabled: boolean
  /** When to remind, in seconds after the ask, ascending. */
  steps_secs: number[]
  /** After the last step, remind again this often (seconds); 0 = stop. */
  repeat_secs: number
  quiet_hours: boolean
  /** Minutes after midnight, in `timezone`. */
  quiet_start_min: number
  quiet_end_min: number
  /** IANA zone of the quiet hours; empty = the backend machine's. */
  timezone: string
}

// --- Critical sessions ---

/** "Critical sessions" (Rust `CriticalSessionSettings`). Stored by the
 *  backend that runs the watchdog. */
export interface CriticalSessionSettings {
  /** Idle time before the first alert, in seconds. */
  idle_secs: number
  /** How often an unacknowledged alert repeats, in seconds; 0 = never. */
  repeat_secs: number
  /** Silence in a working turn before "may be stuck", in seconds. */
  stall_secs: number
  sound: boolean
  send_to_channel: boolean
}

/** What a critical alert is about (Rust `CriticalAlertKind`). */
export type CriticalAlertKind =
  | "idle"
  | "needs_you"
  | "interrupted"
  | "stalled"
  | "background_stalled"
  /** One-off: paused on the usage limit until `resets_at`. */
  | "limit_paused"
  /** One-off: the limit reset and the session continued by itself. */
  | "limit_continued"

/** One critical alert (Rust `CriticalAlert`). `id` is unique per firing. */
export interface CriticalAlert {
  id: string
  conversation_id: number
  folder_id: number
  agent_type: AgentType
  title: string | null
  kind: CriticalAlertKind
  /** When the idle stretch or the silence began. */
  since: string
  /** 1 for the first alert, 2+ for repeats. */
  count: number
  fired_at: string
  sound: boolean
  /** For `limit_paused`: when the usage limit resets. */
  resets_at?: string
  /** For `idle`: the start of the last line of the reply the turn ended on,
   *  and whether it asks the user something. */
  last_line?: { text: string; asks: boolean }
}

/** The alerts waiting for an acknowledgement (Rust
 *  `CriticalAlertsSnapshot`). */
export interface CriticalAlertsSnapshot {
  alerts: CriticalAlert[]
}

// --- Talk mode ---

/** The language Talk mode answers in. `auto`: the language of the user's
 *  last message, Hebrew when unsure. */
export type TalkLanguage = "auto" | "he" | "en"

/** How Talk mode addresses the user in Hebrew. `auto` avoids gendered
 *  second-person forms. */
export type TalkAddress = "auto" | "masculine" | "feminine"

/** "Talk mode" (Rust `TalkSettings`): global, stored by the backend. The
 *  phone's Talk mode replies follow them; a change reaches every session with
 *  its next message. An unknown stored value reads as `auto`. */
export interface TalkSettings {
  language: TalkLanguage
  address: TalkAddress
}

// --- Logging ---

export type LogLevel = "off" | "error" | "warn" | "info" | "debug" | "trace"

/** A per-target level override, e.g. `codeg_lib::acp` at `debug` while the
 * global level stays `info`. `target` is a tracing target (a Rust module path). */
export interface TargetDirective {
  target: string
  level: LogLevel
}

export interface LogSettings {
  level: LogLevel
  /** Omitted by the backend when empty; treat `undefined` as `[]`. */
  targets?: TargetDirective[]
}

/** What the Logs settings UI reads: the persisted level + per-target overrides,
 * plus whether an env var (CODEG_LOG/RUST_LOG) currently locks the controls
 * (env owns the live level). */
export interface LogSettingsView {
  level: LogLevel
  targets: TargetDirective[]
  env_locked: boolean
}

/** One enclosing span in an event's scope: its name + recorded fields. Ordered
 * root→leaf in `LogRecord.spans`. */
export interface SpanInfo {
  name: string
  fields: Record<string, string>
}

/** One captured log event. `level` is tracing's uppercase string
 * ("ERROR".."TRACE"); `target` is the emitting module path. `fields` holds the
 * event's own key-value fields and `spans` the enclosing span chain; both are
 * empty for plain-message logs. */
export interface LogRecord {
  seq: number
  timestamp_ms: number
  level: string
  target: string
  message: string
  fields: Record<string, string>
  spans: SpanInfo[]
}

export interface LogFileInfo {
  name: string
  size_bytes: number
  modified_ms: number
}

/** One crash report from the iPhone app (Rust `ClientDiagnosticSummary`). */
export interface ClientDiagnosticSummary {
  id: string
  receivedAtMs: number
  /** `crash`, `hang`, `cpu_exception`, `disk_write_exception`,
   * `app_launch`, `uncaught_exception` or `caught_exception`. */
  kind: string
  source: string | null
  occurredAt: string | null
  appVersion: string | null
  appBuild: string | null
  deviceModel: string | null
  os: string | null
  exceptionType: string | null
  signal: string | null
  exceptionName: string | null
  reason: string | null
  context: string | null
  topFrames: string[]
  breadcrumbCount: number
  sizeBytes: number
}

// --- Version Control ---

export interface GitCredentials {
  username: string
  password: string
}

export interface GitDetectResult {
  installed: boolean
  version: string | null
  path: string | null
}

export interface PackageManagerInfo {
  name: string
  installed: boolean
  version: string | null
}

/** Per-agent install status of the HyperFrames agent skills. */
export interface HyperframesSkillAgent {
  agent: string
  installed: boolean
}

export interface GitSettings {
  custom_path: string | null
}

/** A stored forge credential. Despite the name (kept for the wire format),
 *  this is any host's account — GitHub, GitLab, or a plain git remote. */
export interface GitHubAccount {
  id: string
  server_url: string
  username: string
  scopes: string[]
  avatar_url: string | null
  is_default: boolean
  created_at: string
  /** Which forge the token is for. Absent on accounts stored before GitLab
   *  support (and on plain git credentials), where it keeps meaning "a
   *  credential for this host, whichever forge lives there". */
  provider?: ForgeProviderId | null
}

/** Mirrors `forge::ForgeProvider`. `"gitea"` covers Forgejo too — it is a
 *  Gitea fork serving the same `/api/v1`, and one wire value keeps one
 *  instance's accounts and provenance keys from splitting in two. `"cnb"` is
 *  Tencent's CNB (cnb.cool), whose OpenAPI lives on its own host. */
export type ForgeProviderId = "github" | "gitlab" | "gitea" | "cnb"

export interface GitHubAccountsSettings {
  accounts: GitHubAccount[]
}

export interface GitHubTokenValidation {
  success: boolean
  username: string | null
  scopes: string[]
  avatar_url: string | null
  message: string | null
}

export type McpAppType =
  | "claude_code"
  | "codex"
  | "gemini"
  | "open_claw"
  | "open_code"
  | "cline"
  | "hermes"
  | "code_buddy"
  | "kimi_code"
  | "minimax_code"
  | "grok"
  | "cursor"
  | "deepseek"
  | "qoder"
  | "antigravity"
  | "kiro"
  | "zcode"
  | "trae"
  | "command_code"
  | "pi"

export interface LocalMcpServer {
  id: string
  spec: Record<string, unknown>
  apps: McpAppType[]
}

/** One agent whose MCP config the scan could not read. */
export interface LocalMcpSourceWarning {
  app: McpAppType
  message: string
}

/**
 * A local MCP scan: everything codeg could read, plus a warning per source it
 * could not. A single unreadable config degrades to a warning instead of
 * failing the whole scan (issue #632).
 */
export interface LocalMcpScan {
  servers: LocalMcpServer[]
  warnings: LocalMcpSourceWarning[]
}

export interface McpMarketplaceProvider {
  id: string
  name: string
  description: string
}

export interface McpMarketplaceItem {
  provider_id: string
  server_id: string
  name: string
  description: string
  homepage: string | null
  remote: boolean
  verified: boolean
  icon_url: string | null
  latest_version: string | null
  protocols: string[]
  owner: string | null
  namespace: string | null
  downloads: number | null
  score: number | null
  is_deployed: boolean | null
}

export interface McpMarketplaceInstallParameter {
  key: string
  label: string
  description: string | null
  required: boolean
  secret: boolean
  kind: string
  default_value: unknown | null
  placeholder: string | null
  enum_values: string[]
  location: string | null
}

export interface McpMarketplaceInstallOption {
  id: string
  protocol: string
  label: string
  description: string | null
  spec: Record<string, unknown>
  parameters: McpMarketplaceInstallParameter[]
}

export interface McpMarketplaceServerDetail {
  provider_id: string
  server_id: string
  name: string
  description: string
  homepage: string | null
  remote: boolean
  verified: boolean
  icon_url: string | null
  latest_version: string | null
  protocols: string[]
  owner: string | null
  namespace: string | null
  downloads: number | null
  score: number | null
  is_deployed: boolean | null
  default_option_id: string | null
  install_options: McpMarketplaceInstallOption[]
  spec: Record<string, unknown>
}

export interface FolderCommand {
  id: number
  folder_id: number
  name: string
  command: string
  sort_order: number
  /** Run by the desktop app on its own machine, detached, instead of in a
   *  terminal on the folder's host. Absent from older servers' rows (then
   *  treated as `false`). */
  run_local?: boolean
  created_at: string
  updated_at: string
}

export interface QuickMessage {
  id: number
  title: string
  content: string
  sort_order: number
  created_at: string
  updated_at: string
}

export interface GitStatusEntry {
  status: string
  file: string
}

/**
 * A file's raw bytes at a git ref (mirrors Rust `GitBlobBase64`). The binary
 * counterpart of `gitShowFile`, which refuses anything with a NUL byte — image
 * diffs read their "before" side through this.
 */
export interface GitBlobBase64 {
  /** False when the path does not exist at that ref: an added or deleted file. */
  exists: boolean
  /** True when the *revision* is what did not resolve, rather than the path in
   *  it — only the caller knows whether that is expected (the parent of a root
   *  commit) or a failure (a branch that stopped resolving). */
  ref_missing: boolean
  /** Base64 of the blob; empty when `exists` is false or `too_large` is true. */
  data: string
  /** Size git records for the blob, reported even when the bytes were skipped. */
  byte_size: number
  too_large: boolean
}

export type GitResetMode = "soft" | "mixed" | "hard" | "keep"

export interface GitBranchList {
  local: string[]
  remote: string[]
  /** Branches checked out in some *other* worktree than the queried path. */
  worktree_branches: string[]
  /**
   * The branch checked out in the repo's main working tree, when that is not the
   * queried path itself. It appears in `worktree_branches` like any other — but
   * its checkout is the repo, so it can neither be deleted nor removed.
   */
  main_worktree_branch: string | null
}

/**
 * State of a working tree's HEAD (mirrors Rust `GitHeadInfo`). Distinguishes a
 * non-repo, a detached HEAD, and being on a branch — the branch-only
 * `getGitBranch` contract collapsed the last two into `null`, hiding git
 * operations for detached repos (issue #279).
 */
export interface GitHeadInfo {
  is_repo: boolean
  /** Branch name when on a branch (incl. unborn); null when detached or non-repo. */
  branch: string | null
  detached: boolean
  /** Short commit hash, present when detached. */
  short_sha: string | null
}

/**
 * Where a branch is checked out, resolved against registered folders (mirrors
 * Rust `WorktreeResolution`). `path` is the canonical worktree/main-tree path
 * hosting the branch, or null when it is not checked out in any worktree.
 * `folder_id` is the registered folder owning that path, or null for an
 * external/unregistered worktree. Drives the branch selector's navigate-vs-
 * checkout decision.
 */
export interface WorktreeResolution {
  path: string | null
  folder_id: number | null
}

/**
 * What removing a worktree actually did (mirrors Rust `GitWorktreeRemoval`).
 * `worktree_path` is null when the branch had no worktree left to remove — what
 * a retry after a partially applied removal sees. `folder_id` is the workspace
 * folder dropped along with the directory (only the "…and branch" variant drops
 * one), and `reparented` counts the conversations it moved to the repo folder.
 */
export interface GitWorktreeRemoval {
  worktree_path: string | null
  branch_deleted: boolean
  folder_id: number | null
  reparented: number
}

export interface GitConflictInfo {
  has_conflicts: boolean
  conflicted_files: string[]
  operation: string
  upstream_commit?: string | null
}

export interface GitPullResult {
  updated_files: number
  conflict?: GitConflictInfo | null
}

export interface GitPushResult {
  pushed_commits: number
  upstream_set: boolean
}

export interface GitPushInfo {
  branch: string
  remotes: GitRemote[]
  tracking_remote: string | null
}

export interface GitMergeResult {
  merged_commits: number
  conflict?: GitConflictInfo | null
}

export interface GitRebaseResult {
  message: string
  conflict?: GitConflictInfo | null
}

export interface GitConflictFileVersions {
  base: string
  ours: string
  theirs: string
  merged: string
}

export interface GitCommitResult {
  committed_files: number
}

/** How the commit message generator runs (`commit_message` on the backend).
 *  With no agent it follows the active session, then the folder's default. */
/** How commit messages are written: globally, or for one project folder,
 *  whose own settings replace the global ones whole. */
export interface CommitMessageSettings {
  /** The agent that writes them with every option it offers picked — an
   *  assistant's kind of selection. `null` follows the active session. */
  agent: AssistantAgentConfig | null
  /** Standing instructions, e.g. "write in Chinese". */
  instructions: string
  /** Commit as soon as the message is written. */
  auto_commit: boolean
}

export interface GeneratedCommitMessage {
  message: string
  agent_type: AgentType
  /** The settings the run used want the message committed right away. */
  auto_commit: boolean
}

export interface GitRemote {
  name: string
  url: string
}

export interface GitStashEntry {
  index: number
  message: string
  branch: string
  date: string
  ref_name: string
}

export type FileTreeNode =
  | { kind: "file"; name: string; path: string }
  | {
      kind: "dir"
      name: string
      path: string
      children: FileTreeNode[]
      /**
       * The directory is a symlink on disk. Omitted (rather than `false`) for
       * ordinary directories to keep the broadcast tree snapshot small. The
       * backend does not descend through links, so `children` arrives empty
       * and the panel lazy-loads it on expand.
       */
      symlink?: boolean
    }

/** Flat gitignore-aware workspace entry returned by `list_workspace_files`. */
export interface WorkspaceFileEntry {
  name: string
  /** Path relative to the workspace root, always forward-slashed. */
  path: string
  kind: "file" | "dir"
}

/** One matching line from `search_workspace_content`. */
export interface WorkspaceContentSearchLine {
  /** 1-based line number. */
  line: number
  /** The line without indentation, cut around the first match (`…` marks a cut). */
  preview: string
  /** Highlighted `[start, end)` ranges in `preview`, in UTF-16 code units. */
  ranges: [number, number][]
}

export interface WorkspaceContentSearchFile {
  /** Path relative to the workspace root, always forward-slashed. */
  path: string
  name: string
  matches: WorkspaceContentSearchLine[]
}

/** Result of `search_workspace_content` (mirrors `ContentSearchResult`). */
export interface WorkspaceContentSearchResult {
  files: WorkspaceContentSearchFile[]
  /** Matching lines returned across all files. */
  result_count: number
  /** More lines matched than were returned. */
  truncated: boolean
  /** The walk stopped at the backend's file limit. */
  file_limit_reached: boolean
  /** A newer search with the same key (or a cancel) stopped this one. */
  cancelled: boolean
  files_searched: number
  /** Binary files and files over the size limit. */
  files_skipped: number
}

/**
 * A directory the user symlinked into a workspace folder, turning one root into
 * a multi-folder workspace. `name` is the subdirectory the link occupies inside
 * the root; `targetPath` is the real directory it points at.
 */
export interface FolderLinkDetail {
  id: number
  folderId: number
  name: string
  targetPath: string
  status: FolderLinkStatus
}

/**
 * Live state of a link, recomputed from disk on every list.
 * - `ok` — the symlink is there and resolves to `targetPath`
 * - `missing` — nothing at `<root>/<name>` any more
 * - `conflicted` — a real directory (or a link elsewhere) took the name
 * - `broken` — the link is there but its target no longer resolves
 */
export type FolderLinkStatus = "ok" | "missing" | "conflicted" | "broken"

/** Why a picked directory cannot be linked. */
export type FolderLinkRejection =
  | "not_found"
  | "not_a_directory"
  | "same_as_root"
  | "ancestor_of_root"
  | "inside_root"
  | "already_linked"
  | "name_unavailable"

/**
 * Dry-run result for one picked directory: the name it would get and why it
 * would be skipped. Computed server-side so the dialog reflects what is
 * actually on disk rather than guessing.
 */
export interface FolderLinkPlan {
  targetPath: string
  /** Name derived from the directory, before disambiguation. */
  baseName: string
  /** Name that would be created; empty when `rejection` is set. */
  name: string
  /** True when `name` had to differ from `baseName`. */
  renamed: boolean
  /** The collision was with a real entry already in the root, not another link. */
  collidesWithExistingEntry: boolean
  rejection: FolderLinkRejection | null
  /** Name of the existing link, when `rejection` is `already_linked`. */
  existingLinkName: string | null
}

/** One directory to link, with an optional user-chosen name. */
export interface FolderLinkRequestItem {
  path: string
  name?: string
}

export interface DirectoryEntry {
  name: string
  path: string
  hasChildren: boolean
}

export interface DirectoryItem {
  name: string
  path: string
  isDir: boolean
  hasChildren: boolean
  size: number | null
}

export interface UploadAttachmentResult {
  path: string
  name: string
  size: number
  mimeType: string | null
}

export interface FilePreviewContent {
  path: string
  content: string
}

export interface FileEditContent {
  path: string
  content: string
  etag: string
  mtime_ms: number | null
  readonly: boolean
  line_ending: "lf" | "crlf" | "mixed" | "none"
}

export interface FileSaveResult {
  path: string
  etag: string
  mtime_ms: number | null
  readonly: boolean
  line_ending: "lf" | "crlf" | "mixed" | "none"
}

export interface WorkspaceGitEntry {
  path: string
  status: string
  additions: number
  deletions: number
}

export type WorkspaceDelta =
  | { kind: "tree_replace"; nodes: FileTreeNode[] }
  | { kind: "git_replace"; entries: WorkspaceGitEntry[] }
  | { kind: "meta"; reason: string }

export interface WorkspaceDeltaEnvelope {
  seq: number
  kind: "fs_delta" | "git_delta" | "meta" | "resync_hint" | string
  payload: WorkspaceDelta[]
  requires_resync: boolean
  changed_paths?: string[]
}

export interface WorkspaceStateEvent {
  root_path: string
  seq: number
  version: number
  kind: "fs_delta" | "git_delta" | "meta" | "resync_hint" | string
  payload: WorkspaceDelta[]
  requires_resync: boolean
  changed_paths?: string[]
}

export interface WorkspaceSnapshotResponse {
  root_path: string
  seq: number
  version: number
  full: boolean
  tree_snapshot: FileTreeNode[] | null
  git_snapshot: WorkspaceGitEntry[] | null
  deltas: WorkspaceDeltaEnvelope[]
  degraded: boolean
  is_git_repo: boolean
}

export interface GitLogResult {
  entries: GitLogEntry[]
  has_upstream: boolean
}

export interface GitLogEntry {
  hash: string
  full_hash: string
  author: string
  date: string
  message: string
  files: GitLogFileChange[]
  pushed: boolean | null
}

export interface GitLogFileChange {
  path: string
  status: string
  additions: number
  deletions: number
}

// Terminal types
export interface TerminalInfo {
  id: string
  title: string
}

export interface TerminalEvent {
  terminal_id: string
  data: string
  /** Cumulative chunk counter, this chunk included. A viewer that subscribes
   *  before asking for a `TerminalSnapshot` uses it to drop the events the
   *  snapshot already contains (`seq <= snapshot.seq`). Absent on the exit
   *  event, which carries no output. */
  seq?: number
  generation?: string
}

/** Recent output of a live or completed terminal.
 *  When `alive` is false, `exists` distinguishes retained final output
 *  from a missing session. */
export interface TerminalSnapshot {
  /** False after a backend restart or explicit close. Absent on old servers. */
  exists?: boolean
  /** Process exit code when a completed PTY reported one. */
  exit_code?: number | null
  generation?: string | null
  alive: boolean
  data: string
  seq: number
  /** The PTY's size, which `data` was laid out for. Absent on old servers. */
  cols?: number | null
  rows?: number | null
}

export interface TokenBreakdown {
  input: number
  output: number
  cache_input: number
  cache_output: number
}

export interface DailyTokenStats {
  date: string
  breakdown: TokenBreakdown
  total: number
}

// Preflight check types
export type FixActionKind =
  | "open_url"
  | "redownload_binary"
  | "retry_connection"
  | "open_agents_settings"
  | "manage_opencode_plugins"
  | "install_uv"

export interface FixAction {
  label: string
  kind: FixActionKind
  payload: string
}

export type CheckStatus = "pass" | "fail" | "warn"

export interface CheckItem {
  check_id: string
  label: string
  status: CheckStatus
  message: string
  fixes: FixAction[]
}

/**
 * Structured explainer data for agents whose codeg entry is a third-party ACP
 * adapter rather than the vendor's own CLI (Claude Code, Codex). The backend
 * ships only facts — the wording lives in i18n, the same way buildVersionCheck
 * owns the version card's copy.
 */
export interface AdapterInfo {
  /** npm spec codeg installs, e.g. "@agentclientprotocol/codex-acp@1.3.0". */
  adapter_package: string
  /** Command the launch gate resolves, e.g. "codex-acp". */
  adapter_cmd: string
  adapter_installed: boolean
  /** The vendor CLI, e.g. "codex". */
  native_cmd: string
  /** Display name for the vendor CLI, e.g. "Codex CLI". */
  native_label: string
  /** Where the vendor CLI was found; required runtimes use this installation. */
  native_path: string | null
  native_required?: boolean
  /** Config dir both read, so installing the adapter needs no second login. */
  shared_config_dir: string
  docs_url: string
}

export interface PreflightResult {
  agent_type: AgentType
  agent_name: string
  passed: boolean
  checks: CheckItem[]
  /** Null unless this agent is an ACP adapter. Never affects `passed`. */
  adapter: AdapterInfo | null
}

// ─── OpenCode Plugins ───

// ─── Leaked temp reclamation ───

/** One reclaimable artifact left by an agent launch from before temp isolation. */
export interface LeakedTempEntry {
  path: string
  bytes: number
  age_hours: number
  is_dir: boolean
}

export interface LeakedTempScan {
  root: string
  entries: LeakedTempEntry[]
  total_bytes: number
  /** Matched the leak shape but is still in use, or too recent to touch. */
  skipped: number
}

export interface LeakedTempReclaim {
  removed: number
  freed_bytes: number
  failed: string[]
}

/**
 * What an OpenCode plugin entry names: an npm or git package (OpenCode
 * installs it itself when a session starts), a local plugin directory, or a
 * directive (`-name` turns a plugin off; `*`, `name.*` and `opencode.*` select
 * built-in plugins).
 */
export type OpencodePluginKind = "package" | "path" | "directive"

/** What is at the directory a local plugin entry resolves to. */
export type OpencodePluginPathState = "directory" | "missing" | "not_directory"

export interface OpencodePluginEntry {
  /** As declared: the string, or the `package` of an object or 1.x pair. */
  spec: string
  kind: OpencodePluginKind
  /** Declared under OpenCode 1's `plugin` key rather than `plugins`. */
  legacy: boolean
  has_options: boolean
  /** For a local plugin: the directory OpenCode 2 loads. */
  resolved_path: string | null
  path_state: OpencodePluginPathState | null
}

export interface OpencodePluginList {
  config_path: string
  /** In the order OpenCode applies them: 1.x `plugin` entries first. */
  plugins: OpencodePluginEntry[]
}

// ─── OpenCode Provider Catalog (models.dev) ───

/** A model entry under a catalog provider, normalized from models.dev. */
export interface OpenCodeCatalogModel {
  id: string
  name: string
  reasoning: boolean
  tool_call: boolean
  context: number | null
  cost_in: number | null
  cost_out: number | null
  cost_cache_read: number | null
  cost_cache_write: number | null
}

/**
 * One provider from the models.dev catalog (the same registry OpenCode reads).
 * `auth_kind` is `"oauth"` for providers OpenCode signs into via a browser flow
 * (ChatGPT, GitHub Copilot, GitLab Duo), `"api"` otherwise.
 */
export interface OpenCodeCatalogProvider {
  id: string
  name: string
  npm: string | null
  env: string[]
  doc: string | null
  auth_kind: "api" | "oauth"
  models: OpenCodeCatalogModel[]
}

export type AgentInstallEventKind = "started" | "log" | "completed" | "failed"

export interface AgentInstallEvent {
  task_id: string
  kind: AgentInstallEventKind
  payload: string
}

export type OfficecliInstallEventKind =
  | "started"
  | "log"
  | "completed"
  | "failed"

export interface OfficecliInstallEvent {
  task_id: string
  kind: OfficecliInstallEventKind
  payload: string
}

// ─── Chat Channels ───

export type ChannelType = "lark" | "telegram" | "weixin"

/** One configured event-notification webhook sink. */
export interface WebhookConfig {
  url: string
  enabled: boolean
}

export type ChannelConnectionStatus =
  | "connected"
  | "connecting"
  | "disconnected"
  | "error"

export interface ChatChannelInfo {
  id: number
  name: string
  channel_type: ChannelType
  enabled: boolean
  config_json: string
  event_filter_json: string | null
  daily_report_enabled: boolean
  daily_report_time: string | null
  created_at: string
  updated_at: string
}

export interface ChannelStatusInfo {
  channel_id: number
  name: string
  channel_type: ChannelType
  status: ChannelConnectionStatus
}

export interface ChatChannelMessageLog {
  id: number
  channel_id: number
  direction: "outbound" | "inbound"
  message_type: string
  content_preview: string
  status: "sent" | "failed"
  error_detail: string | null
  created_at: string
}

export interface ModelProviderInfo {
  id: number
  name: string
  api_url: string
  api_key: string
  api_key_masked: string
  agent_type: AgentType
  /**
   * Model value, interpretation depends on agent_type:
   * - claude_code: JSON `ClaudeProviderModel` — {main, reasoning, haiku,
   *   sonnet, opus, fable}, the custom model option trio and `pickerModels`
   *   (`parseClaudeProviderModel`)
   * - codex: JSON `CodexModelConfig` — {customs, excludedOfficials?,
   *   default?, catalog?} (`parseCodexModelConfig`, which also reads a legacy
   *   bare slug)
   * - gemini / others: plain model name string
   */
  model: string | null
  created_at: string
  updated_at: string
}

/** Result of `updateModelProvider` (mirror of Rust `UpdateModelProviderResult`):
 *  the updated provider plus how many running sessions the credential/model
 *  cascade left on stale (launch-time) config — for the settings-side
 *  "N sessions need restart" toast. */
export interface UpdateModelProviderResult {
  provider: ModelProviderInfo
  affectedRunningSessions: number
}

export interface ClaudeProviderModel {
  main?: string
  reasoning?: string
  haiku?: string
  sonnet?: string
  opus?: string
  fable?: string
  /** ANTHROPIC_CUSTOM_MODEL_OPTION — id of a custom entry appended to the
   *  in-session /model picker (e.g. a model the gateway serves). */
  customOption?: string
  /** ANTHROPIC_CUSTOM_MODEL_OPTION_NAME — display name for that entry. */
  customOptionName?: string
  /** ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION — description for that entry. */
  customOptionDescription?: string
  /** Extra /model picker rows codeg adds for codeg's own Claude sessions
   *  (src-tauri/src/acp/claude_model_picker.rs). */
  pickerModels?: string[]
}

/** Trimmed ids, each once, in order. */
export function normalizeModelIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of ids) {
    const id = raw.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

export function parseClaudeProviderModel(
  raw: string | null
): ClaudeProviderModel {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") return {}
    const out: ClaudeProviderModel = {}
    const keys: Exclude<keyof ClaudeProviderModel, "pickerModels">[] = [
      "main",
      "reasoning",
      "haiku",
      "sonnet",
      "opus",
      "fable",
      "customOption",
      "customOptionName",
      "customOptionDescription",
    ]
    for (const k of keys) {
      const v = (parsed as Record<string, unknown>)[k]
      if (typeof v === "string" && v.trim()) out[k] = v.trim()
    }
    const picker = (parsed as Record<string, unknown>).pickerModels
    if (Array.isArray(picker)) {
      const ids = normalizeModelIds(
        picker.filter((id): id is string => typeof id === "string")
      )
      if (ids.length > 0) out.pickerModels = ids
    }
    return out
  } catch {
    return {}
  }
}

export function serializeClaudeProviderModel(
  obj: ClaudeProviderModel
): string | null {
  const cleaned: ClaudeProviderModel = {}
  if (obj.main?.trim()) cleaned.main = obj.main.trim()
  if (obj.reasoning?.trim()) cleaned.reasoning = obj.reasoning.trim()
  if (obj.haiku?.trim()) cleaned.haiku = obj.haiku.trim()
  if (obj.sonnet?.trim()) cleaned.sonnet = obj.sonnet.trim()
  if (obj.opus?.trim()) cleaned.opus = obj.opus.trim()
  if (obj.fable?.trim()) cleaned.fable = obj.fable.trim()
  if (obj.customOption?.trim()) cleaned.customOption = obj.customOption.trim()
  if (obj.customOptionName?.trim())
    cleaned.customOptionName = obj.customOptionName.trim()
  if (obj.customOptionDescription?.trim())
    cleaned.customOptionDescription = obj.customOptionDescription.trim()
  const picker = normalizeModelIds(obj.pickerModels ?? [])
  if (picker.length > 0) cleaned.pickerModels = picker
  return Object.keys(cleaned).length === 0 ? null : JSON.stringify(cleaned)
}

// ── Codex structured model catalog ──
//
// Codex custom models are stored as a compact list (each entry = a snapshot
// `base` slug + sparse `overrides`) inside the same single `model` string
// column used for Claude. The backend expands each entry into a full codex
// `ModelInfo` (cloning `base` from the bundled snapshot, forcing
// `visibility:"list"` + `supported_in_api:true`) and writes a
// `model_catalog_json` file. See src-tauri/src/acp/codex_model_catalog.rs.

/** A codex `ModelInfo` entry (from `codex debug models`). Friendly fields are
 *  typed; the rest stay opaque for the advanced editor + catalog cloning. */
export interface CodexModelInfo {
  slug: string
  display_name?: string
  description?: string | null
  context_window?: number | null
  max_context_window?: number | null
  visibility?: string
  [key: string]: unknown
}

/** One user-configured **custom** codex model, stored compactly. Heavy
 *  ModelInfo fields are cloned from `base` (a live-catalog slug) at
 *  catalog-generation time; `overrides` holds only fields the user changed. */
export interface CodexCustomEntry {
  slug: string
  displayName?: string
  contextWindow?: number
  base: string
  overrides?: Record<string, unknown>
}

/** The shape a provider's model list came in: codex's own catalog
 *  (`{models:[{slug,…}]}`) or an OpenAI-style id list (`{data:[{id}]}`). */
export type CodexCatalogFormat = "native" | "openai_list"

/** Where the officials come from when they are the provider's — fetched
 *  from `base_url + "/models"` with the key, and published as a snapshot.
 *  Mirrors the Rust `CodexCatalogIntent`. */
export interface CodexCatalogSource {
  /** The list URL; omitted ⇒ derived from the base URL. */
  url?: string
  /** The shape the provider answered with when the list was applied. */
  format?: CodexCatalogFormat
  /** OpenAI list only: the ids the user picked (an allowlist, in order). */
  selected?: string[]
}

/** The compact codex model config stored in a provider's `model` column / the
 *  codex agent's catalog source sidecar. Mirrors the Rust `CodexModelConfig`.
 *  Official models are auto-included from the live catalog (or, with
 *  `catalog`, from the provider's list), so only the user's deviations
 *  (custom additions + removed officials) and the source are persisted. */
export interface CodexModelConfig {
  customs: CodexCustomEntry[]
  excludedOfficials?: string[]
  default?: string
  /** Present ⇒ the officials come from the provider. */
  catalog?: CodexCatalogSource
}

function parseCatalogSource(raw: unknown): CodexCatalogSource | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const source: CodexCatalogSource = {}
  if (typeof obj.url === "string" && obj.url.trim()) source.url = obj.url.trim()
  if (obj.format === "native" || obj.format === "openai_list")
    source.format = obj.format
  if (Array.isArray(obj.selected)) {
    const selected = uniqueIds(obj.selected)
    if (selected.length) source.selected = selected
  }
  return source
}

/** Trimmed, non-empty, first occurrence kept: the user's order is the
 *  picker's order. */
function uniqueIds(ids: unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (typeof id !== "string") continue
    const trimmed = id.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

/** Recursively sort object keys so serialized `overrides` are byte-stable (the
 *  edit dialog diffs `provider.model !== serialize(state)`). */
function sortJsonValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortJsonValue)
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = sortJsonValue((v as Record<string, unknown>)[k])
    }
    return out
  }
  return v
}

/** Parse one custom entry (new `customs` shape or legacy `models` shape — they
 *  are structurally identical). Returns null for a slug-less entry. */
function parseCustomEntry(m: unknown): CodexCustomEntry | null {
  if (!m || typeof m !== "object") return null
  const e = m as Record<string, unknown>
  const slug = typeof e.slug === "string" ? e.slug.trim() : ""
  if (!slug) return null
  const entry: CodexCustomEntry = {
    slug,
    base: typeof e.base === "string" && e.base.trim() ? e.base.trim() : slug,
  }
  if (typeof e.displayName === "string" && e.displayName.trim())
    entry.displayName = e.displayName.trim()
  if (typeof e.contextWindow === "number" && Number.isFinite(e.contextWindow))
    entry.contextWindow = e.contextWindow
  if (
    e.overrides &&
    typeof e.overrides === "object" &&
    !Array.isArray(e.overrides) &&
    Object.keys(e.overrides as object).length > 0
  ) {
    entry.overrides = e.overrides as Record<string, unknown>
  }
  return entry
}

function legacyBareSlug(raw: string): CodexModelConfig {
  const slug = raw.trim()
  return slug
    ? { customs: [{ slug, base: slug }], default: slug }
    : { customs: [] }
}

/** Parse the compact codex model config, with migration:
 *  - new shape `{customs,excludedOfficials,default}` → parsed;
 *  - legacy `{models}` → each model migrated to a custom;
 *  - a bare slug string → a single custom (matches the Rust `parse_model_config`
 *    back-compat so pre-existing providers keep working). */
export function parseCodexModelConfig(raw: string | null): CodexModelConfig {
  if (!raw || !raw.trim()) return { customs: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return legacyBareSlug(raw)
  }
  if (typeof parsed === "string") return legacyBareSlug(parsed)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return legacyBareSlug(raw)
  }
  const obj = parsed as Record<string, unknown>
  const rawList = Array.isArray(obj.customs)
    ? obj.customs
    : Array.isArray(obj.models)
      ? obj.models
      : null
  const customs: CodexCustomEntry[] = []
  for (const m of rawList ?? []) {
    const entry = parseCustomEntry(m)
    if (entry) customs.push(entry)
  }
  const result: CodexModelConfig = { customs }
  if (Array.isArray(obj.excludedOfficials)) {
    const excluded = obj.excludedOfficials
      .filter((s): s is string => typeof s === "string" && !!s.trim())
      .map((s) => s.trim())
    if (excluded.length) result.excludedOfficials = excluded
  }
  if (typeof obj.default === "string" && obj.default)
    result.default = obj.default
  const catalog = parseCatalogSource(obj.catalog)
  if (catalog) result.catalog = catalog
  return result
}

/** Serialize the compact codex model config to canonical JSON (fixed key order,
 *  sorted `overrides` + `excludedOfficials`), or `null` when the user has made
 *  no deviations (no customs, no removed officials, codex's own list as the
 *  source). `serialize(parse(x)) === x` for any canonical `x`, so an unedited
 *  form never reports a spurious change. */
export function serializeCodexModelConfig(
  obj: CodexModelConfig
): string | null {
  const customs = (obj.customs ?? [])
    .filter((m) => m.slug && m.slug.trim())
    .map((m) => {
      const entry: Record<string, unknown> = { slug: m.slug.trim() }
      if (m.displayName?.trim()) entry.displayName = m.displayName.trim()
      if (
        typeof m.contextWindow === "number" &&
        Number.isFinite(m.contextWindow)
      )
        entry.contextWindow = m.contextWindow
      entry.base = m.base?.trim() || m.slug.trim()
      if (m.overrides && Object.keys(m.overrides).length > 0)
        entry.overrides = sortJsonValue(m.overrides)
      return entry
    })
  const excluded = Array.from(
    new Set(
      (obj.excludedOfficials ?? [])
        .filter((s) => s && s.trim())
        .map((s) => s.trim())
    )
  ).sort()
  const catalog = obj.catalog ? serializeCatalogSource(obj.catalog) : null
  // No deviations from codex's own catalog → feature off.
  if (customs.length === 0 && excluded.length === 0 && !catalog) return null
  const out: Record<string, unknown> = { customs }
  if (excluded.length) out.excludedOfficials = excluded
  // Preserve the user's `default` verbatim (it may name an official the
  // serializer can't see); the backend validates it against the live catalog at
  // expand time and falls back if it names no listed model.
  if (obj.default && obj.default.trim()) out.default = obj.default.trim()
  if (catalog) out.catalog = catalog
  return JSON.stringify(out)
}

function serializeCatalogSource(
  source: CodexCatalogSource
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (source.url?.trim()) out.url = source.url.trim()
  if (source.format) out.format = source.format
  const selected = uniqueIds(source.selected ?? [])
  if (selected.length) out.selected = selected
  return out
}

// ── Codex: the provider's model list ──
//
// Mirrors `src-tauri/src/commands/codex_catalog.rs` (the commands) and
// `src-tauri/src/acp/codex_catalog_commit` (what is published).

/** A failed fetch or check. `code` is stable and localized as
 *  `CodexModelEditor.catalogSource.codexCatalog.<code>`. */
export interface CodexCatalogError {
  code: string
  message: string
  params?: Record<string, string>
}

/** Where the key for a fetch comes from. A bound provider's list is always
 *  fetched with the provider's key (the backend refuses `codexAuth` then). */
// ─── OpenCode 2 integrations and credentials ───
// Mirrors `acp::opencode_credentials` (src-tauri). OpenCode lists every
// integration it knows (models.dev providers, providers declared in its
// config, OpenCode Console/Go, …) with the methods that connect it and the
// connections it has. Nothing here ever carries a secret.

/** One field an integration's connect method asks for besides the key
 *  (Azure's resource name, a Cloudflare account id, …): OpenCode's form
 *  schema, passed through. */
export interface OpenCodeFormField {
  key: string
  type: string
  title?: string
  description?: string
  required?: boolean
  /** Not asked interactively: OpenCode uses `default` unless answered. */
  hidden?: boolean
  placeholder?: string
  default?: unknown
  options?: Array<{ value: string; label?: string; description?: string }>
}

export interface OpenCodeIntegrationMethod {
  /** "key", "env", "oauth", "external" or "command". */
  type: string
  id?: string
  label?: string
  form?: OpenCodeFormField[]
  /** The environment variables an "env" method reads. */
  names?: string[]
}

export interface OpenCodeConnection {
  /** "credential" (stored by OpenCode) or "env" (a variable it found). */
  type: string
  /** The credential id, for a stored credential. */
  id?: string
  label?: string
  /** "key", "oauth" or "external", for a stored credential. */
  method?: string
  /** The variable's name, for an environment connection. */
  name?: string
  status?: { status: string; message: string; url?: string }
  /** Whether OpenCode uses this connection (the first one it lists). */
  active: boolean
}

export interface OpenCodeIntegration {
  id: string
  name: string
  methods: OpenCodeIntegrationMethod[]
  connections: OpenCodeConnection[]
}

export interface OpenCodeConnectKeyRequest {
  integrationId: string
  key: string
  /** Answers to the key method's extra form fields. */
  answer?: Record<string, unknown> | null
  /** Replace the integration's stored credentials instead of adding one. */
  replace?: boolean
}

export interface OpenCodeCredentialChange {
  integrations: OpenCodeIntegration[]
  /** Running OpenCode sessions that need a restart to see the change. */
  stale_sessions: number
}

/** A provider's wire protocol, for listing its models. Mirrors
 *  `ModelsProtocol` in src-tauri/src/acp/provider_models.rs. */
export type ProviderModelsProtocol = "openai" | "anthropic" | "gemini"

/** How the key travels, when not the protocol's usual way (`KeyHeader`). */
export type ProviderModelsKeyHeader = "bearer" | "x_api_key" | "x_goog_api_key"

export type ProviderModelsKeySource =
  | { kind: "inline"; apiKey: string }
  | { kind: "provider"; providerId: number; apiKey?: string | null }
  /** The key pi keeps for one of its providers (its auth.json). */
  | { kind: "piAuth"; provider: string }
  /** The key OpenCode 2 stores for one of its integrations, read by the
   *  backend through OpenCode; the panel never sees it. */
  | { kind: "opencodeCredential"; integrationId: string }

export interface ProviderModelsRequest {
  protocol: ProviderModelsProtocol
  baseUrl: string
  keySource: ProviderModelsKeySource
  keyHeader?: ProviderModelsKeyHeader | null
}

/** One model a provider lists (`ListedModel`). */
export interface ListedProviderModel {
  id: string
  displayName?: string
  contextWindow?: number
}

/** A provider's list (`ModelList`): the URL that answered, and the models in
 *  the provider's order. */
export interface ProviderModelList {
  url: string
  models: ListedProviderModel[]
}

export type CodexKeySource =
  | { kind: "inline"; apiKey: string }
  | { kind: "provider"; providerId: number; apiKey?: string }
  | { kind: "codexAuth" }

export interface CodexCatalogRequest {
  baseUrl: string
  catalogUrl?: string | null
  keySource: CodexKeySource
  /** The draft config.toml (its provider `query_params` / `http_headers`). */
  configToml?: string | null
  /** Only a list in this shape counts. */
  format?: CodexCatalogFormat | null
}

/** Which metadata an OpenAI-list id is built from. */
export interface CodexSynthTemplate {
  kind: "official" | "prefix" | "compat"
  slug: string
}

export interface CodexOpenAiIdView {
  id: string
  contextWindow: number | null
  template: CodexSynthTemplate | null
}

export interface CodexCatalogCounts {
  total: number
  listed: number
  usable: number
}

export interface CodexCatalogDiff {
  added: string[]
  removed: string[]
}

/** One fetched (or published, or cached) provider list. */
export interface CodexEndpointCatalogView {
  url: string
  host: string
  format: CodexCatalogFormat
  models: CodexModelInfo[] | null
  ids: CodexOpenAiIdView[] | null
  /** Picked ids the provider no longer returns, as last seen. */
  missing: CodexOpenAiIdView[]
  counts: CodexCatalogCounts
  bytes: number
  elapsedMs: number
  clientVersion: string
  clientVersionConfirmed: boolean
  requestSeq: number
  requestStartedAt: string
  fetchedAt: string
  diff: CodexCatalogDiff
  keyDigest: string
  warnings: string[]
}

export interface CodexCatalogLookup {
  catalog: CodexEndpointCatalogView | null
  /** Why there is none: nothing there, another request, another shape. */
  mismatch: "none" | "request" | "format" | null
}

export interface CodexValidatedRuntime {
  version: string
  codexJs: string
}

/** Provenance of what codeg published (`codeg-model-catalog.meta.json`). */
export interface CodexCatalogMeta {
  version: number
  intentHash: string
  binding: string
  snapshotId?: string | null
  validatedBy: CodexValidatedRuntime[]
  conflict?: CodexValidatedRuntime[]
  officialsVersion?: string
  defaultModel?: string
  counts: CodexCatalogCounts
  url?: string
  format?: CodexCatalogFormat
  clientVersion?: string
  clientVersionConfirmed?: boolean
  requestSeq?: number
  requestStartedAt?: string
  fetchedAt?: string
  /** The last time the provider confirmed its list. */
  checkedAt?: string
  bytes?: number
  /** Why the published list is a stand-in, when it is one. */
  degraded?: string
  /** The list came from another key, parameters or codex version. */
  stale: boolean
  diff: CodexCatalogDiff
  /** A refresh answered in the other shape; not published until re-picked. */
  pendingFormat?: CodexCatalogFormat
}

export interface CodexRefreshStatus {
  inProgress: boolean
  lastAttemptAt: string | null
  lastError: CodexCatalogError | null
  lastErrorAt: string | null
  consecutiveFailures: number
  nextRefreshAt: string | null
  paused: string | null
  scheduled: boolean
}

/** The configuration published under codeg's CODEX_HOME. */
/** What saving a Codex draft would make of the keys codeg manages
 *  (`PlanPreview`). */
export interface CodexPlanPreview {
  finalToml: string
  managesCatalog: boolean
  defaultModel: string | null
  counts: CodexCatalogCounts | null
  warnings: string[]
}

export interface CodexCatalogStatus {
  meta: CodexCatalogMeta | null
  source: CodexCatalogSource | null
  publishesCatalog: boolean
  refresh: CodexRefreshStatus
  refreshHours: number | null
  pendingLocalChanges: boolean
  catalogUrlHint: boolean
  foreignProvider: string | null
  missingSelected: string[]
  newIds: string[]
  runtime: {
    version: string
    confirmed: boolean
    adapterVersion: string | null
  }
  /** "Refresh now" only: why the provider could not be asked. */
  fetchError: CodexCatalogError | null
}

/** Whether a catalog entry is offered in codex's model picker. Codex flips
 *  retired models to `hide` rather than deleting them (they keep an `upgrade`
 *  migration stub), so "official the user can see" always means listable. */
function isListableModel(m: CodexModelInfo): boolean {
  return (m.visibility ?? "list") === "list"
}

/** Drop `excludedOfficials` entries that no longer name a **listable** official.
 *
 *  Codex retires models by flipping them to `visibility:"hide"` (0.147 did this
 *  to `gpt-5.4` / `gpt-5.4-mini`), which turns a past removal into a *ghost*: it
 *  is invisible in the editor yet still counts as a customization, so codeg goes
 *  on replacing codex's whole model table for no benefit. Pruning lets the
 *  config heal itself on the next save.
 *
 *  `officials` empty (catalog still loading, or codex unreachable) means "we
 *  can't tell" — the config is returned untouched so an offline session never
 *  destroys the user's removals. The trade-off when we *can* tell: temporarily
 *  running an older codex that lacks a model forgets that model's removal. That
 *  is rarer and far less harmful than ghosts accumulating forever. */
export function pruneCodexGhostExclusions(
  config: CodexModelConfig,
  officials: CodexModelInfo[]
): CodexModelConfig {
  const excluded = config.excludedOfficials ?? []
  if (!excluded.length || !officials.length) return config
  const listable = new Set(officials.filter(isListableModel).map((m) => m.slug))
  const kept = excluded.filter((slug) => listable.has(slug))
  if (kept.length === excluded.length) return config
  const next: CodexModelConfig = { ...config }
  if (kept.length) next.excludedOfficials = kept
  else delete next.excludedOfficials
  return next
}

/** Whether the user has deviated from codex's own catalog in a way that still
 *  applies — i.e. what actually justifies taking over `model_catalog_json`.
 *  Ghost exclusions (see [[pruneCodexGhostExclusions]]) don't count. */
export function hasCodexCustomization(
  config: CodexModelConfig,
  officials: CodexModelInfo[]
): boolean {
  if (config.customs.length > 0 || config.catalog) return true
  return (
    (pruneCodexGhostExclusions(config, officials).excludedOfficials ?? [])
      .length > 0
  )
}

/** ModelInfo overrides that make a cloned GPT entry speak **plain** OpenAI
 *  Responses, for third-party gateways that only implement the public API.
 *
 *  Verified by capturing what codex 0.147 actually puts on the wire: a stock
 *  `gpt-5.6-sol` sends `tools: []` plus a non-standard `additional_tools`
 *  developer input item, no `instructions`, and `reasoning.context` — nothing a
 *  compatible endpoint can serve. With these overrides the same request becomes
 *  standard: `instructions` + a plain `function` tool array + `reasoning:
 *  {effort}`. `apply_patch_tool_type:null` additionally drops the
 *  `type:"custom"` freeform-grammar tool.
 *
 *  Not included on purpose: the residual `tool_search` / `web_search` /
 *  `namespace` tools come from codex's global feature flags, not from ModelInfo,
 *  so a per-model template cannot (and shouldn't) touch them. */
export const CODEX_COMPAT_OVERRIDES: Record<string, unknown> = {
  tool_mode: null,
  multi_agent_version: null,
  use_responses_lite: false,
  apply_patch_tool_type: null,
  supports_image_detail_original: false,
}

/** Apply (or clear) the compatibility bundle on an entry's overrides, keeping
 *  the sparse-write rule the editor uses everywhere: a value equal to the clone
 *  base carries no override, so `serialize` stays byte-stable. Overrides outside
 *  the bundle are left alone. Clearing drops the bundle keys so each field falls
 *  back to the base again. */
export function applyCodexCompatOverrides(
  entry: CodexCustomEntry,
  base: Record<string, unknown>,
  enabled: boolean
): Record<string, unknown> | undefined {
  const next = { ...(entry.overrides ?? {}) }
  for (const [key, value] of Object.entries(CODEX_COMPAT_OVERRIDES)) {
    if (!enabled || Object.is(value, base[key])) delete next[key]
    else next[key] = value
  }
  return Object.keys(next).length ? next : undefined
}

/** Whether an entry's **effective** values (override, else clone base) match the
 *  compatibility bundle. Derived rather than stored, so the persisted shape
 *  stays "sparse overrides only" — and a base that already ships a compat value
 *  (e.g. `gpt-5.2` has `use_responses_lite:false`) still reads as compatible
 *  even though no override records it. */
export function isCodexCompatEntry(
  entry: CodexCustomEntry,
  base: Record<string, unknown>
): boolean {
  const overrides = entry.overrides ?? {}
  return Object.entries(CODEX_COMPAT_OVERRIDES).every(([key, value]) =>
    Object.is(key in overrides ? overrides[key] : base[key], value)
  )
}

// ── DeepSeek Harness model catalog ──
//
// Mirrors `src-tauri/src/commands/deepseek_settings.rs`, which reads and writes
// the `llm-deepseek.models` section of `$DSH_HOME/settings.yaml` — the advisory
// catalog `deepseek-acp` turns into the composer's model dropdown. Field names
// are the document's own, so the wire shape and the YAML shape are one thing.

/** One entry of the DeepSeek Harness advisory model catalog. Every field but
 *  `id` is optional, and an absent field is not the same as an empty one: the
 *  agent falls back to its own default for what is missing. */
export interface DeepSeekCatalogModel {
  /** Wire model id sent to the endpoint. Required, unique within the list. */
  id: string
  /** Selector label; the agent shows `id` when absent. */
  name?: string
  /** Selector detail, for deployments carrying similar variants. */
  description?: string
  /** Combined request/response capacity, in tokens. */
  contextWindow?: number
  /** Per-request output cap, in tokens. */
  maxTokens?: number
  /** Accepted request modalities; absent means text-only, and sending an image
   *  to a model without `image` here is refused by the agent. */
  inputModalities?: ("text" | "image")[]
  /** Total-pixel budget for one request preview, or `"low"` for the agent's
   *  named low-detail tier (512×512). Vision entries only. */
  imagePixelBudget?: number | "low"
  /** Encoded-byte cap for one request preview. Vision entries only. */
  imageMaxBytes?: number
  /** How the system prompt is delivered to this route; the agent accepts only
   *  `"in-history"`, and its own default entry declares it.
   *
   *  The editor has no control for this — it carries the value through
   *  untouched. Dropping it does not fail: it silently moves that model to the
   *  other delivery mode, which is why it must survive a round trip. */
  systemPromptUpdate?: "in-history"
}

/** What the settings panel reads about the stored catalog. */
export interface DeepSeekModelCatalog {
  /** Resolved `settings.yaml` path (shown so the file can be found by hand). */
  path: string
  /** Whether that document exists at all. */
  exists: boolean
  /** Whether it declares `llm-deepseek.models`. `false` means `models` below is
   *  the agent's built-in list, inherited rather than stored. */
  configured: boolean
  /** The effective catalog: what is stored, else the built-in defaults. */
  models: DeepSeekCatalogModel[]
  /** Why the stored document could not be read. Set only when the file exists
   *  and is unusable — editing is refused rather than overwriting it blind. */
  error: string | null
  /** Why the stored list is one the agent refuses (duplicate ids, a
   *  non-positive context window, image limits on a text-only entry…). The
   *  document was understood, so the rows stay editable — but until they are
   *  fixed, sessions run on the agent's built-in catalog instead. */
  invalid: string | null
}

/** One `llm-pi-ai` provider route: a provider a DeepSeek session may serve
 *  models from, keyed by the route id a request selects with. */
export interface DeepSeekProviderRoute {
  /** Route id (any non-empty key). A stored sign-in addresses it as a
   *  credential-key segment, so catalog ids follow `[a-z][a-z0-9-]*`. */
  id: string
  /** Selector label; absent falls back to the provider's own name. */
  displayName?: string
  /** Credential reference resolved through `$DSH_HOME/.credentials.yaml`;
   *  absent defers to pi-ai's ambient environment discovery for the provider. */
  apiKeyEnv?: string
  /** Wire protocol override; absent takes the pi-ai catalog's protocol. */
  api?:
    | "openai-completions"
    | "openai-responses"
    | "anthropic-messages"
    | "google-generative-ai"
  /** Endpoint override; absent takes the pi-ai catalog's endpoint. */
  baseURL?: string
}

/** What the settings panel reads about the stored provider routes. */
export interface DeepSeekProviderRoutes {
  /** Where a save lands: `$DSH_HOME/deepseek-acp/settings.yaml`. */
  path: string
  /** Whether that document exists at all. */
  exists: boolean
  /** Whether the effective document declares `llm-pi-ai.providers`. */
  configured: boolean
  /** The document the routes on screen came from — the bridge's own document,
   *  or a legacy harness document it imports from until this panel writes one. */
  source: string | null
  routes: DeepSeekProviderRoute[]
  /** Why the effective document could not be read; editing is refused. */
  error: string | null
  /** Why the stored routes are ones the agent refuses. Editable, but sessions
   *  keep the routes they had until the rows are fixed. */
  invalid: string | null
}
