/**
 * Claude Code's auto mode blocks: a tool call its classifier refused.
 *
 * In auto mode Claude Code does not ask anyone about a call the classifier
 * blocks: the model gets the denial and carries on. Two things make the block
 * visible in codeg:
 *
 * - claude-agent-acp's codeg fork (0.115.0-codeg.3+) asks the user about the
 *   block with an ordinary `session/request_permission` whose presentation
 *   record carries `autoModeBlock` (hoisted onto the card's tool call as
 *   `_meta.permission.autoModeBlock`). The card, the attention marks and the
 *   notification are those of any permission; {@link parseAutoModeBlockRequest}
 *   lets them say what happened.
 * - The blocked call itself gets a notice in the thread that a fold never
 *   hides (the `auto-mode-block` part), also for adapters that do not ask and
 *   for transcripts read back from disk. It is recognized from the denial
 *   Claude Code wrote, matched EXACTLY ({@link parseAutoModeDenialText}), or
 *   from the adapter's structured denial report — never guessed from wording
 *   that merely looks similar.
 */

/**
 * The start of the tool result Claude Code writes for a call its auto mode
 * classifier blocked, up to the reason (Claude Code 2.1.333, the same string
 * its own transcript parser matches).
 */
export const AUTO_MODE_DENIAL_PREFIX =
  "Permission for this action was denied by the Claude Code auto mode classifier. Reason: "

/** What follows the reason in that result. */
const AUTO_MODE_DENIAL_REASON_END = ". If you have other tasks"

/** The prefix a transcript's `toolUseResult` puts before the same text. */
const ERROR_PREFIX = "Error: "

/** The longest reason kept: the classifier's reasons are short categories. */
const MAX_REASON_CHARS = 300

/** A Markdown code fence that opens a block, with its info string. */
const OPENING_FENCE = /^```[^\n]*\n/

/**
 * The classifier's reason from Claude Code's denial text, e.g.
 * "[Destructive or Unwanted Actions]", or `null` when the text is not that
 * denial. The text must start with the exact denial wording (optionally
 * after "Error: ", or as the whole of one code block, which is how
 * claude-agent-acp forwards a tool result live) and carry its fixed
 * continuation, as Claude Code's own parser requires.
 */
export function parseAutoModeDenialText(
  text: string | null | undefined
): string | null {
  if (typeof text !== "string") return null
  let body = text.trimStart()
  const fence = OPENING_FENCE.exec(body)
  if (fence) body = body.slice(fence[0].length)
  if (body.startsWith(ERROR_PREFIX)) body = body.slice(ERROR_PREFIX.length)
  if (!body.startsWith(AUTO_MODE_DENIAL_PREFIX)) return null
  const rest = body.slice(AUTO_MODE_DENIAL_PREFIX.length)
  const end = rest.lastIndexOf(AUTO_MODE_DENIAL_REASON_END)
  if (end <= 0) return null
  const reason = rest.slice(0, end).trim()
  return reason.length > 0 && reason.length <= MAX_REASON_CHARS ? reason : null
}

/** The text claude-agent-acp's denial report starts with. */
const ADAPTER_DENIAL_PREFIX = "Permission denied: "

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * The classifier's reason when a tool call was blocked by auto mode, else
 * `null`. Read from what the call ended with (`errorText`, else `output`):
 * - Claude Code's own denial text (transcript, or an adapter that forwards
 *   the tool result) — {@link parseAutoModeDenialText};
 * - claude-agent-acp's live denial report, "Permission denied: <reason>",
 *   ONLY with its structured `_meta.claudeCode.toolResponse.decisionReasonType
 *   === "classifier"` — the same words follow a deny rule or dontAsk mode.
 */
export function autoModeBlockReason(call: {
  errorText?: string | null
  output?: string | null
  meta?: Record<string, unknown> | null
}): string | null {
  for (const text of [call.errorText, call.output]) {
    const reason = parseAutoModeDenialText(text)
    if (reason) return reason
  }
  const toolResponse = asRecord(
    asRecord(asRecord(call.meta)?.claudeCode)?.toolResponse
  )
  if (toolResponse?.decisionReasonType !== "classifier") return null
  const fromMessage = parseAutoModeDenialText(
    typeof toolResponse.message === "string" ? toolResponse.message : null
  )
  if (fromMessage) return fromMessage
  const text = call.errorText ?? call.output
  if (typeof text !== "string") return null
  const trimmed = text.trim()
  if (!trimmed.startsWith(ADAPTER_DENIAL_PREFIX)) return null
  const reason = trimmed.slice(ADAPTER_DENIAL_PREFIX.length).trim()
  return reason.length > 0 && reason.length <= MAX_REASON_CHARS ? reason : null
}

const TARGET_KEYS = [
  "command",
  "file_path",
  "notebook_path",
  "url",
  "path",
  "pattern",
  "query",
] as const

const MAX_TARGET_CHARS = 160

/** One line of at most `max` characters. */
function clipLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`
}

/**
 * What the blocked call was aimed at, for the notice: the command, the file,
 * the URL… from the call's input. `null` when the input names none.
 */
export function autoModeBlockTarget(input: string | null): string | null {
  if (!input) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(input)
  } catch {
    return null
  }
  const record = asRecord(parsed)
  if (!record) return null
  for (const key of TARGET_KEYS) {
    const value = record[key]
    if (typeof value === "string" && value.trim().length > 0) {
      return clipLine(value, MAX_TARGET_CHARS)
    }
  }
  return null
}

/** What "Always allow" allows, as the adapter's record states it. */
export type AutoModeBlockRule =
  | { kind: "fileEdits"; dir: string }
  | { kind: "command"; command: string }
  | { kind: "webHost"; host: string }
  | { kind: "mcpTool"; toolName: string }

export interface AutoModeBlockRequest {
  toolName: string
  /** The classifier's reason, e.g. "[Unauthorized Access]". */
  reason: string
  /** The narrow rule "Always allow" adds for the session, when offered. */
  rule: AutoModeBlockRule | null
  /**
   * Where "Always allow in this project" saves the same rule, when offered:
   * the project's `.claude/settings.local.json` and the Claude Code
   * permission rule it adds to `permissions.allow`.
   */
  project: { file: string; rule: string } | null
}

/** The option ids of the request (claude-agent-acp `auto-mode-block.ts`). */
export const AUTO_MODE_BLOCK_OPTION_IDS = {
  keepBlocked: "auto-mode-keep-blocked",
  allowOnce: "auto-mode-allow-once",
  allowAlways: "auto-mode-allow-always",
  allowProject: "auto-mode-allow-project",
} as const

/** The record's project option, or `null`: both fields must be there. */
function parseProject(value: unknown): AutoModeBlockRequest["project"] {
  const project = asRecord(value)
  const file = typeof project?.file === "string" ? project.file.trim() : ""
  const rule = typeof project?.rule === "string" ? project.rule.trim() : ""
  return file && rule ? { file, rule } : null
}

function parseRule(value: unknown): AutoModeBlockRule | null {
  const rule = asRecord(value)
  if (!rule) return null
  const text = (key: string) =>
    typeof rule[key] === "string" && (rule[key] as string).length > 0
      ? (rule[key] as string)
      : null
  switch (rule.kind) {
    case "fileEdits": {
      const dir = text("dir")
      return dir ? { kind: "fileEdits", dir } : null
    }
    case "command": {
      const command = text("command")
      return command ? { kind: "command", command } : null
    }
    case "webHost": {
      const host = text("host")
      return host ? { kind: "webHost", host } : null
    }
    case "mcpTool": {
      const toolName = text("toolName")
      return toolName ? { kind: "mcpTool", toolName } : null
    }
    default:
      return null
  }
}

/**
 * The auto mode block a permission card asks about, from the record on its
 * tool call (`_meta.permission.autoModeBlock`, `version: 1` only), or `null`
 * for every other permission request.
 */
export function parseAutoModeBlockRequest(
  toolCall: unknown
): AutoModeBlockRequest | null {
  const meta = asRecord(asRecord(toolCall)?._meta)
  const block = asRecord(asRecord(meta?.permission)?.autoModeBlock)
  if (!block || block.version !== 1) return null
  const reason = typeof block.reason === "string" ? block.reason.trim() : ""
  const toolName =
    typeof block.toolName === "string" ? block.toolName.trim() : ""
  if (!reason || !toolName) return null
  const rule = parseRule(block.rule)
  return {
    toolName,
    reason,
    rule,
    // The project option widens nothing: it saves the session rule.
    project: rule ? parseProject(block.project) : null,
  }
}
