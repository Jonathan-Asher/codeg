/**
 * Which files a reply shows under its text: the ones the agent clearly made or
 * pointed at, never a name that merely appears in code. The rules are the
 * iPhone app's (`MediaDetector`), so both apps show the same files:
 *
 * - **Prose**: Markdown links, `file://` autolinks, and paths written out in
 *   full, absolute or in the home (`/tmp/a.png`, `~/Movies/b.mov`), in the text
 *   or in a code span. A bare or relative name has no base it is known to be
 *   relative to, so it is left out, and so is fenced code.
 * - **Tool calls**: what a Write / Edit / apply_patch call wrote, and a "Saved
 *   to …" / "Wrote …" line in what a tool printed. A command's own text is
 *   never read: names in code are templates, dictionary keys and sed
 *   expressions, not files. A relative name a command printed counts only
 *   against the `cd <dir> &&` that command opens with.
 * - Anything with `{`, `}`, `$` or `*` in or around the name is a template.
 *
 * One thing differs: a Markdown picture (`![…](…)`) is drawn in the text here,
 * so it is not shown a second time underneath.
 */

import type { MessageTurn } from "@/lib/types"
import { resolveLocalImage } from "@/lib/markdown-local-image"
import { normalizeToolName } from "@/lib/tool-call-normalization"
import { MEDIA_EXTENSIONS, mediaFormat, type MediaFormat } from "./formats"

/** Where in the reply a file was found. */
export type MediaOrigin =
  /** A Markdown link. */
  | "link"
  /** A path written out in the text. */
  | "mention"
  /** A file a write or edit call wrote. */
  | "written"
  /** A file a tool's printout said it saved. */
  | "printed"

export interface MediaRef {
  /** Absolute, with no `.` or `..` left in it. */
  path: string
  format: MediaFormat
  origin: MediaOrigin
}

/** What relative and `~/` paths are resolved against. */
export interface MediaPathContext {
  /** The session's folder, null when it has none. */
  folder: string | null
  /** The home folder of the machine the session runs on, null until known. */
  home: string | null
}

/** At most this many files under one reply. */
export const MEDIA_REFS_MAX = 24
/** One printout names at most this many saved files. */
const PRINTED_MAX = 12
/** How much of a printout is read. */
const PRINTED_CHARS = 64 * 1024

// ── Paths ────────────────────────────────────────────────────────────────────

const URL_SCHEME = /^[a-z][a-z\d+\-.]*:/i
const LINE_SUFFIX = /:\d+(?::\d+)?$/
const CONTROL = /[\u0000-\u001f\u007f]/

/** `.` and `..` and repeated slashes resolved; null when `..` climbs past `/`. */
export function normalizeMediaPath(absolute: string): string | null {
  const parts: string[] = []
  for (const part of absolute.split("/")) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (parts.pop() === undefined) return null
      continue
    }
    parts.push(part)
  }
  return `/${parts.join("/")}`
}

/**
 * `raw` as an absolute path of the session's machine, or null when it names no
 * file there: a web link, another scheme, a network share, a relative path
 * with no folder to anchor it, a `~/` path before the home is known. `decode`:
 * the text is a link destination, percent-encoded, perhaps with a query or a
 * fragment.
 */
export function resolveMediaPath(
  raw: string,
  context: MediaPathContext,
  { decode = false }: { decode?: boolean } = {}
): string | null {
  let text = raw.trim()
  if (text.startsWith("<") && text.endsWith(">")) text = text.slice(1, -1)
  if (!text) return null

  if (/^file:/i.test(text)) {
    try {
      const url = new URL(text)
      if (url.host && url.host.toLowerCase() !== "localhost") return null
      text = decodeURIComponent(url.pathname)
    } catch {
      return null
    }
  } else {
    if (URL_SCHEME.test(text)) return null
    if (text.startsWith("//") || text.startsWith("\\\\")) return null
    if (decode) {
      text = text.split(/[?#]/, 1)[0]
      try {
        text = decodeURIComponent(text)
      } catch {
        // Not an escape: a `%` of the name's own.
      }
    }
  }
  text = text.replace(LINE_SUFFIX, "")
  if (!text || CONTROL.test(text)) return null

  if (text === "~" || text.startsWith("~/")) {
    if (!context.home?.startsWith("/")) return null
    return normalizeMediaPath(`${context.home}/${text.slice(2)}`)
  }
  if (text.startsWith("/")) return normalizeMediaPath(text)
  if (!context.folder?.startsWith("/")) return null
  return normalizeMediaPath(`${context.folder}/${text}`)
}

/** Whether a path names its place by itself: absolute, `~/`, or `file:`. */
function isAnchored(text: string): boolean {
  return text.startsWith("/") || text.startsWith("~/") || /^file:/i.test(text)
}

// ── Patterns ─────────────────────────────────────────────────────────────────

/** `[label](dest)` and `![alt](<dest with spaces> "title")`, with escapes in
 *  the label and balanced parentheses in the destination. */
const MARKDOWN_LINK =
  /(!?)\[(?:[^\]\\\n]|\\.)*\]\(\s*(<[^>\n]+>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"\n]*")?\s*\)/g
const AUTOLINK = /<(file:[^>\s]+)>/gi
const FENCE =
  /^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]*\1[^\n]*$|$(?![\s\S]))/gm
const CODE_SPAN = /`([^`\n]+)`/g
const WEB_URL = /\b[A-Za-z][A-Za-z\d+.-]*:\/\/(?!\/)\S+/g
/** A Hebrew prefix letter joined to a path with a hyphen ("ב-/tmp/a.png"). */
const HEBREW_PREFIX = /([א-ת])[-־](?=[/~])/g

const TEMPLATE = /[{}$*]/
/** Letters, digits, marks and `_` of any script. */
const WORD = String.raw`\p{Alphabetic}\p{M}\p{Nd}\p{Pc}`
const NAME = String.raw`[${WORD}@%+=~.\-]`
const NAME_END = String.raw`[${WORD}@%+=~\-]`
const EXTENSION = MEDIA_EXTENSIONS.join("|")
const NOT_BEFORE = String.raw`(?<![${WORD}.~/\-@%+=$*{}\\])`
const NOT_AFTER = String.raw`(?::\d+(?::\d+)?)?(?![${WORD}/\-{}$*]|\.[${WORD}])`
const pathPattern = (start: string) =>
  String.raw`${NOT_BEFORE}((?:file:\/\/)?${start}(?:${NAME}+\/)*${NAME}*${NAME_END}\.(?:${EXTENSION}))${NOT_AFTER}`

/** A path that says where it is, ending in a known extension. */
const ANCHORED_PATH = new RegExp(pathPattern(String.raw`(?:~\/|\/)`), "giu")
/** Any path or name with one, relative ones too: only in a "Saved …" line. */
const ANY_PATH = new RegExp(pathPattern(String.raw`(?:~\/|\.\.?\/|\/)?`), "iu")
/** A quick no for text that names no media file at all. */
const ANY_EXTENSION = new RegExp(
  String.raw`\.(?:${EXTENSION})(?![${WORD}])`,
  "iu"
)

const SAVED_VERB =
  /\b(?:saved|saving|wrote|written|writing|created|exported|rendered|generated|recorded|output)\b/gi
/** How far after the verb the file may come. */
const SAVED_REACH = 60
/** What may stand between the verb and the file: nothing ("Wrote out.png",
 *  "Saved: …"), or a few words ending in a preposition ("Saved image to"). */
const SAVED_GLUE =
  /^\s*(?:(?:\S+\s+){0,4}?(?:to|as|at|into|in|under|->|→|=>)\s*:?\s*|:\s*)?['"“‘([<]?$/i
/** A line that reports a failure names a file that was not made. */
const FAILURE =
  /\b(?:error|errors|failed|failure|fail|cannot|can't|couldn't|could not|unable|no such|not found|denied|refused|invalid|skipped|skipping)\b/i

/** `cd <dir> &&` or `cd <dir>;` opening a command. */
const LEADING_CD =
  /^\s*cd\s+(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|'"]+))\s*(?:&&|;)/
/** A later change of folder makes the command's base unknown. */
const LATER_CD = /(?:^|[;&|(\s])(?:cd|pushd|popd)(?:\s|$)/

const blank = (match: string) => " ".repeat(match.length)

/** Whether the word `[start, end)` of `text` sits in is a template
 *  (`out/${name}.png`, `f"{f}-short.png"`, `*.png`). */
function inTemplate(text: string, start: number, end: number): boolean {
  while (start > 0 && !/\s/.test(text[start - 1])) start -= 1
  while (end < text.length && !/\s/.test(text[end])) end += 1
  return TEMPLATE.test(text.slice(start, end))
}

function refTo(path: string | null, origin: MediaOrigin): MediaRef | null {
  const format = path === null ? null : mediaFormat(path)
  return path !== null && format ? { path, format, origin } : null
}

// ── Prose ────────────────────────────────────────────────────────────────────

/** Whether a Markdown picture's destination is a file the text itself draws
 *  (`LocalMarkdownImage`): the same file, by its own rules. */
function drawnInText(
  destination: string,
  path: string,
  context: MediaPathContext
): boolean {
  const bare = destination.startsWith("<")
    ? destination.slice(1, -1)
    : destination
  const shown = resolveLocalImage(bare, context.folder)
  if (!shown) return false
  return (
    normalizeMediaPath(
      shown.path.startsWith("/")
        ? shown.path
        : `${context.folder ?? ""}/${shown.path}`
    ) === path
  )
}

/** The media files a stretch of the agent's text refers to. */
export function mediaRefsInText(
  text: string,
  context: MediaPathContext
): MediaRef[] {
  if (!ANY_EXTENSION.test(text)) return []
  const found: MediaRef[] = []
  /** Drawn in the text already. */
  const drawn = new Set<string>()
  const add = (ref: MediaRef | null) => {
    if (ref) found.push(ref)
  }

  // Fenced code is example code and commands, not a product.
  let prose = text.replace(FENCE, blank)

  prose = prose.replace(MARKDOWN_LINK, (match, bang: string, dest: string) => {
    if (TEMPLATE.test(dest)) return blank(match)
    const ref = refTo(resolveMediaPath(dest, context, { decode: true }), "link")
    if (ref && bang && drawnInText(dest, ref.path, context)) drawn.add(ref.path)
    else add(ref)
    return blank(match)
  })
  prose = prose.replace(AUTOLINK, (match, target: string) => {
    if (!TEMPLATE.test(target)) {
      add(refTo(resolveMediaPath(target, context), "link"))
    }
    return blank(match)
  })
  // A code span that is a whole path keeps its spaces.
  prose = prose.replace(CODE_SPAN, (match, inner: string) => {
    const span = inner.trim()
    if (!span.includes(" ") || !isAnchored(span) || TEMPLATE.test(span)) {
      return match
    }
    const ref = refTo(resolveMediaPath(span, context), "mention")
    if (!ref) return match
    found.push(ref)
    return blank(match)
  })
  // Backticks are only delimiters now; what is inside reads like prose.
  prose = prose
    .replace(/`/g, " ")
    // `https://host/a.png` is a web picture, not a file of the machine.
    .replace(WEB_URL, (url) => (/^file:/i.test(url) ? url : blank(url)))
    .replace(HEBREW_PREFIX, "$1 ")
  for (const match of prose.matchAll(ANCHORED_PATH)) {
    if (inTemplate(prose, match.index, match.index + match[0].length)) continue
    add(refTo(resolveMediaPath(match[1], context), "mention"))
  }
  return dedupe(found.filter((ref) => !drawn.has(ref.path)))
}

// ── Tool calls ───────────────────────────────────────────────────────────────

const EDIT_TOOLS = new Set([
  "edit",
  "write",
  "apply_patch",
  "multiedit",
  "notebookedit",
  "notebook_edit",
  "create_file",
  "str_replace",
  "str_replace_editor",
  "str_replace_based_edit_tool",
])
const COMMAND_TOOLS = new Set(["bash", "exec_command", "bgj_run"])
/** A Read of a picture already shows it; a search only lists files. */
const QUIET_TOOLS = new Set([
  "read",
  "grep",
  "glob",
  "ls",
  "find",
  "list_dir",
  "file_search",
  "todowrite",
  "todos",
  "taskcreate",
  "taskupdate",
  "tasklist",
  "taskget",
])

/** The media files one tool call wrote, or said it saved. */
export function mediaRefsInToolCall(
  call: {
    name: string
    input: string | null
    output: string | null
    isError: boolean
  },
  context: MediaPathContext
): MediaRef[] {
  if (call.isError) return []
  const name = normalizeToolName(call.name).toLowerCase()
  if (EDIT_TOOLS.has(name)) {
    const refs: MediaRef[] = []
    for (const raw of writtenPaths(call.input)) {
      if (TEMPLATE.test(raw)) continue
      const ref = refTo(resolveMediaPath(raw, context), "written")
      if (ref) refs.push(ref)
    }
    return refs
  }
  if (QUIET_TOOLS.has(name)) return []
  const base = COMMAND_TOOLS.has(name)
    ? commandFolder(commandText(call.input), context)
    : null
  return savedPaths(call.output, base, context)
}

/**
 * The files a printout says were saved: "Saved to out.png", "Wrote
 * /tmp/a.mp4". A relative name is resolved against `base`, the command's own
 * `cd`, and dropped without one.
 */
function savedPaths(
  output: string | null,
  base: string | null,
  context: MediaPathContext
): MediaRef[] {
  if (!output) return []
  const text = output.slice(0, PRINTED_CHARS)
  if (!ANY_EXTENSION.test(text)) return []
  const found: MediaRef[] = []
  for (const line of text.split("\n")) {
    if (found.length >= PRINTED_MAX) break
    if (!ANY_EXTENSION.test(line) || FAILURE.test(line)) continue
    for (const verb of line.matchAll(SAVED_VERB)) {
      const start = verb.index + verb[0].length
      const match = firstPathFrom(line, start, start + SAVED_REACH)
      if (!match) continue
      if (inTemplate(line, match.start, match.end)) continue
      if (!SAVED_GLUE.test(line.slice(start, match.start))) continue
      const raw = isAnchored(match.path)
        ? match.path
        : base === null
          ? null
          : `${base}/${match.path}`
      const ref =
        raw === null ? null : refTo(resolveMediaPath(raw, context), "printed")
      if (!ref) continue
      found.push(ref)
      break
    }
  }
  return found
}

/** The first path or name that lies whole within `[start, limit)`. */
function firstPathFrom(
  line: string,
  start: number,
  limit: number
): { path: string; start: number; end: number } | null {
  const reach = line.slice(start, limit)
  const match = ANY_PATH.exec(reach)
  if (!match) return null
  return {
    path: match[1],
    start: start + match.index,
    end: start + match.index + match[0].length,
  }
}

/**
 * The folder a command runs in when it says so itself: the `cd <dir>` it opens
 * with, absolute or in the home, and no other change of folder after it. Null
 * when that is not certain.
 */
export function commandFolder(
  command: string,
  context: MediaPathContext
): string | null {
  const match = LEADING_CD.exec(command)
  if (!match) return null
  const dir = match[1] ?? match[2] ?? match[3] ?? ""
  const placed = dir === "~" || dir.startsWith("~/") || dir.startsWith("/")
  if (!placed || TEMPLATE.test(dir) || dir.includes("`")) return null
  if (LATER_CD.test(command.slice(match[0].length))) return null
  return resolveMediaPath(dir, context)
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** A command call's command line. */
function commandText(input: string | null): string {
  if (!input) return ""
  const parsed = parseJson(input)
  if (typeof parsed === "string") return parsed
  if (!parsed || typeof parsed !== "object") return input
  const record = parsed as Record<string, unknown>
  for (const key of ["command", "cmd", "script", "command_line"]) {
    const value = record[key]
    if (typeof value === "string") return value
    if (Array.isArray(value)) {
      // `["bash", "-lc", "<script>"]`: the script is what runs.
      const words = value.filter((v): v is string => typeof v === "string")
      return /^-\w*c$/.test(words[1] ?? "") ? (words[2] ?? "") : words.join(" ")
    }
  }
  return ""
}

/** The keys a written file's path is read from, as `session-files` does. */
const PATH_KEYS = [
  "file_path",
  "filePath",
  "path",
  "target_file",
  "targetFile",
  "filename",
  "notebook_path",
] as const
const PATCH_FILE =
  /^(?:\*\*\* (?:Add|Update) File:\s+(.+?)\s*$|\+\+\+ (?:b\/)?(.+?)\s*$)/gm
const QUOTED_PATH_KEY =
  /"(?:file_path|filePath|path|target_file|targetFile|notebook_path)"\s*:\s*"((?:[^"\\]|\\.)+)"/g

/** The paths a write or edit call names: its path keys, a few levels deep, the
 *  keys of a `changes` object, and a patch's file headers. */
function writtenPaths(input: string | null): string[] {
  if (!input) return []
  const paths: string[] = []
  const parsed = parseJson(input)
  if (parsed !== undefined) {
    collectPaths(parsed, 0, paths)
  } else {
    // Cut short by the transcript: the head still names the file.
    for (const match of input.matchAll(QUOTED_PATH_KEY)) {
      paths.push(match[1].replace(/\\\//g, "/"))
    }
  }
  paths.push(...patchPaths(input))
  return paths
}

function collectPaths(value: unknown, depth: number, paths: string[]): void {
  if (depth > 4 || !value || typeof value !== "object") return
  if (Array.isArray(value)) {
    for (const inner of value) collectPaths(inner, depth + 1, paths)
    return
  }
  const record = value as Record<string, unknown>
  for (const key of PATH_KEYS) {
    const path = record[key]
    if (typeof path === "string" && path) paths.push(path)
  }
  const changes = record.changes
  if (changes && typeof changes === "object" && !Array.isArray(changes)) {
    paths.push(...Object.keys(changes).sort())
  }
  for (const [key, inner] of Object.entries(record)) {
    if ((PATH_KEYS as readonly string[]).includes(key)) continue
    if (typeof inner !== "string") {
      collectPaths(inner, depth + 1, paths)
    } else if (
      key === "patch" ||
      key === "input" ||
      key === "diff" ||
      inner.includes("*** ")
    ) {
      paths.push(...patchPaths(inner))
    }
  }
}

function patchPaths(text: string): string[] {
  const paths: string[] = []
  for (const match of text.matchAll(PATCH_FILE)) {
    const path = match[1] ?? match[2]
    if (path && path !== "/dev/null") paths.push(path)
  }
  return paths
}

// ── A reply ──────────────────────────────────────────────────────────────────

/** The first mention of each file, at most {@link MEDIA_REFS_MAX}. */
function dedupe(refs: MediaRef[]): MediaRef[] {
  const seen = new Set<string>()
  const out: MediaRef[] = []
  for (const ref of refs) {
    if (seen.has(ref.path)) continue
    seen.add(ref.path)
    out.push(ref)
    if (out.length === MEDIA_REFS_MAX) break
  }
  return out
}

function turnRefs(turn: MessageTurn, context: MediaPathContext): MediaRef[] {
  if (turn.role !== "assistant") return []
  const results = new Map<string, { output: string | null; isError: boolean }>()
  for (const block of turn.blocks) {
    if (block.type === "tool_result" && block.tool_use_id) {
      results.set(block.tool_use_id, {
        output: block.output_preview,
        isError: block.is_error,
      })
    }
  }
  const found: MediaRef[] = []
  for (const block of turn.blocks) {
    if (block.type === "text") {
      found.push(...mediaRefsInText(block.text, context))
    } else if (block.type === "tool_use") {
      const result = block.tool_use_id
        ? results.get(block.tool_use_id)
        : undefined
      found.push(
        ...mediaRefsInToolCall(
          {
            name: block.tool_name,
            input: block.input_preview,
            output: result?.output ?? null,
            isError: result?.isError ?? false,
          },
          context
        )
      )
    }
    if (found.length > MEDIA_REFS_MAX * 4) break
  }
  return dedupe(found)
}

const turnCache = new WeakMap<
  MessageTurn,
  { folder: string | null; home: string | null; refs: MediaRef[] }
>()

/**
 * The media files of a reply (the assistant turns that make it up), in the
 * order they come. A turn is read once and remembered: rows of the thread
 * mount again and again as it is scrolled.
 */
export function replyMediaRefs(
  turns: readonly MessageTurn[],
  context: MediaPathContext
): MediaRef[] {
  const found: MediaRef[] = []
  for (const turn of turns) {
    let entry = turnCache.get(turn)
    if (
      !entry ||
      entry.folder !== context.folder ||
      entry.home !== context.home
    ) {
      entry = { ...context, refs: turnRefs(turn, context) }
      turnCache.set(turn, entry)
    }
    found.push(...entry.refs)
  }
  return dedupe(found)
}

/** Whether a reply names anything under `~/`, so the home is worth asking
 *  for. */
export function mentionsHome(turns: readonly MessageTurn[]): boolean {
  return turns.some((turn) =>
    turn.blocks.some((block) =>
      block.type === "text"
        ? block.text.includes("~/")
        : block.type === "tool_use"
          ? (block.input_preview?.includes("~") ?? false)
          : block.type === "tool_result"
            ? (block.output_preview?.includes("~/") ?? false)
            : false
    )
  )
}
