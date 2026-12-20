/**
 * "Move to another computer": a session goes to another codeg server the
 * desktop has saved (a remote workspace), with its agent history and, when
 * the folder is missing there, the folder — or, when the user chooses (the
 * plan suggests it for a folder too large to copy, a large one, or a parent
 * of many projects), only the history, with the folder made empty there.
 * See `src-tauri/.../session_transfer`.
 *
 * The plan and the move run on THIS desktop's backend (it holds the saved
 * servers and the session), so they go through the shell transport; the
 * move records belong to whichever server a window shows.
 */

import { getShellTransport, getTransport } from "@/lib/transport"
import type {
  AgentType,
  AppCommandError,
  DbConversationSummary,
} from "@/lib/types"

/** The agents whose history can move. */
export const MOVABLE_AGENTS: ReadonlySet<AgentType> = new Set<AgentType>([
  "claude_code",
  "codex",
  "pi",
])

/** Above this, the dialog asks for a second confirmation (bytes). */
export const CONFIRM_THRESHOLD_BYTES = 200 * 1024 * 1024

export type HistoryRoot =
  | "claude_project"
  | "claude_file_history"
  | "codex_sessions"
  | "codex_archived"
  | "pi_session"

export interface TransferPlanFile {
  root: HistoryRoot
  path: string
  size: number
}

/** A folder's top level (Rust `FolderShape`). */
export interface FolderShape {
  /** The folder itself is a repository or a project build. */
  isProject: boolean
  /** Folders right inside it that are git repositories. */
  repos: number
  /** Folders right inside it that are projects of their own. */
  projects: number
}

/** Why moving only the history is suggested (Rust `HistoryOnlyReason`). */
export type HistoryOnlyReason = "too_large" | "many_projects" | "large"

/** What a folder copy carries (Rust `FolderScan`). */
export interface FolderScan {
  files: number
  dirs: number
  symlinks: number
  bytes: number
  /** Left out (dependencies, caches, build outputs): the first few. */
  excluded: string[]
  excludedCount: number
  /** Could not be read, or not a file, folder or link. */
  skipped: number
}

export type TargetFolderState =
  | "missing"
  | "exists"
  | "not_a_directory"
  | "unknown"

/** The target's answer to the probe (Rust `ImportProbeResponse`). */
export interface ImportProbeResponse {
  version: number
  instanceId?: string | null
  instanceName?: string | null
  home: string
  targetFolder?: string | null
  folderState: TargetFolderState
  folderWritable: boolean
  refusal?: string | null
  existingConversationId?: number | null
  historyExists: boolean
  replaceAllowed: boolean
  maxBundleBytes: number
  /** Free space where the folder lands, when the target can tell. */
  freeBytes?: number | null
  /** It can make a missing folder empty (an older codeg cannot). */
  canCreateFolder?: boolean
}

/** What a move would do (Rust `TransferPlan`). */
export interface TransferPlan {
  conversationId: number
  agentType: AgentType
  serverName: string
  connectionId: number | null
  sourceFolder: string
  sourceCwd: string
  homeRelative: string | null
  targetFolder: string | null
  target: ImportProbeResponse | null
  history: TransferPlanFile[]
  historyBytes: number
  /** The folder is not there: copy it, or move only the history. */
  folderMissing: boolean
  /** The plan's choice: the missing folder is copied. */
  copiesFolder: boolean
  /** The plan's choice: only the history goes, the folder is made empty. */
  historyOnly: boolean
  /** The target can make the folder empty. */
  historyOnlyAvailable: boolean
  /** Why only the history is suggested (and chosen); null: copying is. */
  historyOnlyReason: HistoryOnlyReason | null
  /** What a copy carries, whenever the folder is missing there. */
  folder: FolderScan | null
  folderShape: FolderShape | null
  /** Why copying cannot go (room there) while the history alone can. */
  copyRefusal: AppCommandError | null
  /** What the plan's choice sends. */
  totalBytes: number
  confirmThresholdBytes: number
  needsConfirm: boolean
  duplicate: boolean
  replaceAllowed: boolean
  /** Why the move cannot go, whichever way the folder goes. */
  refusal: AppCommandError | null
}

/** What a move sends for one way of handling the folder. */
export interface FolderChoiceOutcome {
  /** Only the history goes (the folder is missing and made empty). */
  historyOnly: boolean
  copiesFolder: boolean
  totalBytes: number
  needsConfirm: boolean
  refusal: AppCommandError | null
}

/**
 * What `plan` sends when the user picks `historyOnly` (`true`: only the
 * history) for a folder missing there. Without a choice to make (the folder
 * is there, or the target cannot make it empty) it is the plan as it came.
 */
export function folderChoiceOutcome(
  plan: TransferPlan,
  historyOnly: boolean
): FolderChoiceOutcome {
  const chooses = plan.folderMissing && plan.historyOnlyAvailable
  const onlyHistory = chooses ? historyOnly : plan.historyOnly
  const copiesFolder = plan.folderMissing && !onlyHistory
  const totalBytes =
    plan.historyBytes + (copiesFolder ? (plan.folder?.bytes ?? 0) : 0)
  return {
    historyOnly: onlyHistory,
    copiesFolder,
    totalBytes,
    needsConfirm: totalBytes > plan.confirmThresholdBytes,
    refusal: plan.refusal ?? (copiesFolder ? plan.copyRefusal : null),
  }
}

/** The new conversation there (Rust `ImportResult`). */
export interface ImportResult {
  conversationId: number
  folderId: number
  folderPath: string
  link?: string | null
  instanceId?: string | null
  instanceName?: string | null
  replaced: boolean
  historyFiles: number
  folderCopied: boolean
  /** The folder was missing and made empty (only the history went). */
  folderCreated?: boolean
  bytes: number
}

/** A move that went through (Rust `TransferOutcome`). */
export interface TransferOutcome {
  conversationId: number
  serverName: string
  connectionId: number | null
  target: ImportResult
  /** `codeg://session/<id>?server=<instance>`: opens it in that server's window. */
  link: string
  archived: boolean
}

/** One side of a move (Rust `MoveRecord`). */
export interface MoveRecord {
  serverName?: string | null
  instanceId?: string | null
  conversationId?: number | null
  link?: string | null
  folderPath?: string | null
  connectionId?: number | null
  movedAt: string
}

export interface SessionMoveRecords {
  movedTo: MoveRecord | null
  movedFrom: MoveRecord | null
}

/** Why "Move to another computer" can't run on a session right now. */
export type MoveToServerBlock =
  /** Not Claude Code, Codex or Pi. */
  | "unsupported_agent"
  /** No agent history yet. */
  | "no_session"

/**
 * Whether the menu offers the move for a session at all: a top-level
 * project session (not a chat, not a sub-session).
 */
export function canOfferMoveToServer(
  conversation: Pick<DbConversationSummary, "kind" | "parent_id"> | null
): boolean {
  return (
    conversation != null &&
    conversation.kind === "regular" &&
    conversation.parent_id == null
  )
}

/** Why the move can't run on `conversation`, or `null` when it can. */
export function moveToServerBlock(
  conversation: Pick<DbConversationSummary, "agent_type" | "external_id">
): MoveToServerBlock | null {
  if (!MOVABLE_AGENTS.has(conversation.agent_type)) return "unsupported_agent"
  if (!conversation.external_id) return "no_session"
  return null
}

/** What moving the session to the saved server would do. */
export function planSessionTransfer(
  conversationId: number,
  connectionId: number,
  targetFolder?: string | null
): Promise<TransferPlan> {
  return getShellTransport().call("plan_session_transfer", {
    conversationId,
    connectionId,
    targetFolder: targetFolder?.trim() ? targetFolder.trim() : null,
  })
}

/**
 * Move the session to the saved server, then archive it here.
 * `historyOnly`: a folder missing there is made empty and only the history
 * goes (no effect when the folder is there).
 */
export function runSessionTransfer(
  conversationId: number,
  connectionId: number,
  options: {
    targetFolder?: string | null
    replace?: boolean
    historyOnly?: boolean
  } = {}
): Promise<TransferOutcome> {
  return getShellTransport().call("run_session_transfer", {
    conversationId,
    connectionId,
    targetFolder: options.targetFolder?.trim()
      ? options.targetFolder.trim()
      : null,
    replace: options.replace ?? false,
    historyOnly: options.historyOnly ?? false,
  })
}

/** Where a conversation of this window's server moved to, or came from. */
export function getSessionMoveRecords(
  conversationId: number
): Promise<SessionMoveRecords> {
  return getTransport().call("get_session_move_records", { conversationId })
}

/** Open a moved session in its server's window (the desktop's link handler). */
export function openMovedSession(link: string): Promise<void> {
  return getShellTransport().call("open_deep_link", { url: link })
}

/**
 * The sizes a "too large" refusal names (byte counts in its params): what
 * the move needs, and the target's free space or its limit for one move.
 */
export function refusalSizes(
  error: Pick<AppCommandError, "i18n_params"> | null | undefined
): { needed: number; free: number | null; limit: number | null } | null {
  const params = error?.i18n_params
  const read = (value: string | undefined) => {
    if (value == null || value.trim() === "") return null
    const n = Number(value)
    return Number.isFinite(n) && n >= 0 ? n : null
  }
  const needed = read(params?.needed)
  if (needed == null) return null
  const free = read(params?.free)
  const limit = read(params?.limit)
  if (free == null && limit == null) return null
  return { needed, free, limit }
}

/** The refusal code an error from either side carries, if it is one. */
export function transferRefusalCode(
  error: Pick<AppCommandError, "i18n_key" | "i18n_params"> | null | undefined
): string | null {
  const code = error?.i18n_params?.code
  if (!code || error?.i18n_key !== `errors.${code}`) return null
  return code
}
