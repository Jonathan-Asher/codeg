import type { JSONContent } from "@tiptap/core"

import type { RefineDictationResult } from "@/lib/types"

import { textToInlineContent } from "./plain-text-content"

/**
 * Translate a message being written (`use-translate-send.ts`) without touching
 * what is not prose. Badges, code, links, paths and commands leave the text for
 * numbered marks (`⟦1⟧`), the text goes to the translation service, and each
 * mark in the answer becomes what it stood for. An answer that lost or doubled
 * a mark, or that is not a translation of the whole text, is refused.
 */

/** The translation cannot stand in for the message. */
export class UnusableTranslationError extends Error {
  constructor() {
    super("The answer is not a translation of the whole message.")
    this.name = "UnusableTranslationError"
  }
}

interface Kept {
  content: JSONContent[]
  /** Several lines (a fenced block): it stays on lines of its own. */
  block: boolean
}

export interface TranslationSource {
  /** What opens the message and is no part of its sentence: the commands and
   *  skills an agent only reads at the very start. */
  lead: string
  /** The rest, with a mark for each kept piece. */
  text: string
  kept: Kept[]
}

const OBJECT = "\uFFFC"
const MARK = /⟦\s*(\d+)\s*⟧/g

// A path or a command starts after anything that is not part of a longer one:
// a space, a bracket, or the Hebrew prefix written onto it (`ב-src/a.ts`).
const START = String.raw`(?<![\w./\\~@$%+]|\w-)`
const NO_SPACE = String.raw`[^\s"'<>()[\]{}|,;⟦⟧${OBJECT}]`
const EXTENSIONS =
  "[cm]?[jt]sx?|jsonl?|mdx?|rs|py|go|swift|java|kts?|cc?|cpp|hh?|hpp|cs|rb|php|[bz]?sh|html?|s?css|sql|toml|ya?ml|xml|txt|log|csv|lock|env|png|jpe?g|gif|svg|webp|pdf|mp[34]|wav|zip|dmg|plist"

/** What a translation leaves alone. The first alternative that fits wins. */
const KEPT = new RegExp(
  [
    // A closed fenced block. One that is never closed is read as prose: the
    // words after a stray fence must not go out untranslated.
    "^[ \\t]*(?<fence>`{3,}|~{3,}).*\\n(?:.*\\n)*?[ \\t]*\\k<fence>[ \\t]*$",
    "(?<ticks>`+)(?!`)[^\\n]+?(?<!`)\\k<ticks>(?!`)",
    // A Markdown link, whole.
    String.raw`!?\[[^[\]\n]*\]\([^)\s]+\)`,
    String.raw`(?:\b[a-z][a-z0-9+.-]{0,30}:\/\/|\bwww\.)[^\s<>"⟦⟧${OBJECT}]*(?<![.,;:!?)\]])`,
    String.raw`(?<![\w.%+-])[\w.%+-]+@[\w-]+(?:\.[\w-]+)+`,
    `${START}@\\w(?:[\\w./-]*\\w)?`,
    `${START}\\$[a-z_]\\w*(?::[\\w-]+)*`,
    // `/a/b`, `~/a`, `./a`, `C:\\a` and a typed `/command`.
    `(?<rooted>${START}(?:~|\\.{1,2}|[a-z]:)?[\\\\/]${NO_SPACE}+(?<![.,;:!?]))`,
    `(?<relative>${START}\\w[\\w.@+-]*[\\\\/]${NO_SPACE}+(?<![.,;:!?]))`,
    `${START}\\w[\\w.-]*\\.(?:${EXTENSIONS})(?![\\w-])`,
    // The marks' own brackets, typed by the user, and the badges.
    `[⟦⟧${OBJECT}]`,
  ].join("|"),
  "gim"
)

/** `and/or` and `ו/או` are prose; `src/lib` could be, so it needs more to go
 *  by: a second slash or an extension. */
function isPath(match: RegExpExecArray): boolean {
  const { rooted, relative } = match.groups ?? {}
  const path = rooted ?? relative
  if (path === undefined) return true
  // Without a letter it is a date or a fraction.
  if (!/[a-z]/i.test(path)) return false
  return !relative || /[\\/].*[\\/]|\.[a-z0-9]+$/i.test(relative)
}

/** Take a composer document apart for translation. */
export function translationSource(doc: JSONContent): TranslationSource {
  let flat = ""
  const badges = new Map<number, JSONContent>()
  doc.content?.forEach((block, index) => {
    if (index > 0) flat += "\n"
    for (const node of block.content ?? []) {
      if (node.type === "text") flat += node.text ?? ""
      else if (node.type === "hardBreak") flat += "\n"
      else {
        badges.set(flat.length, node)
        flat += OBJECT
      }
    }
  })

  /** What stood between two places in `flat`. */
  const contentOf = (from: number, to: number): JSONContent[] => {
    const content: JSONContent[] = []
    let start = from
    for (const [at, badge] of badges) {
      if (at < from || at >= to) continue
      content.push(...textToInlineContent(flat.slice(start, at)), badge)
      start = at + 1
    }
    content.push(...textToInlineContent(flat.slice(start, to)))
    return content
  }

  const kept: Kept[] = []
  let text = ""
  let lead = ""
  let last = 0
  for (const match of flat.matchAll(KEPT)) {
    if (!isPath(match)) continue
    const from = match.index
    const badge = badges.get(from)
    const piece = match[0]
    text += flat.slice(last, from)
    last = from + piece.length
    kept.push({ content: contentOf(from, last), block: piece.includes("\n") })
    text += `⟦${kept.length}⟧`
    const command = badge
      ? badge.attrs?.refType === "skill"
      : /^[/$]/.test(piece)
    if (command && /^\s*⟦\d+⟧$/.test(text)) {
      lead += text
      text = ""
    }
  }
  return { lead, text: text + flat.slice(last), kept }
}

const LETTER = /\p{L}/u

/** There are words to translate, not only badges, code and numbers. */
export function hasProse(source: TranslationSource): boolean {
  return LETTER.test(source.text.replace(MARK, ""))
}

/** The most one request carries. A provider has 10 s for its answer and some
 *  stop at 2,048 tokens: a longer text would time out or come back cut. */
const PART_CHARS = 2500

/** Cut `text` where a paragraph, else a line, a sentence or a word ends, into
 *  parts of at most {@link PART_CHARS}. Joined, they are `text` again. */
export function translationParts(text: string): string[] {
  const parts: string[] = []
  let rest = text
  while (rest.length > PART_CHARS) {
    const head = rest.slice(0, PART_CHARS)
    let cut = PART_CHARS
    for (const end of [/\n\s*\n/g, /\n/g, /[.!?]\s|[。！？]/g, /\s/g]) {
      const at = [...head.matchAll(end)].pop()
      const after = at ? at.index + at[0].length : 0
      if (after > PART_CHARS / 3) {
        cut = after
        break
      }
    }
    // Never through a mark, in a text without a space to cut at.
    const open = head.lastIndexOf("⟦", cut - 1)
    if (open > 0 && !head.slice(open, cut).includes("⟧")) cut = open
    parts.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  parts.push(rest)
  return parts
}

/** Scripts of a single language: their letters are gone from a translation,
 *  but for a name or a quoted label. */
const ONE_LANGUAGE_SCRIPTS = [
  /\p{Script=Hebrew}/gu,
  /\p{Script=Greek}/gu,
  /\p{Script=Hangul}/gu,
  /\p{Script=Hiragana}/gu,
  /\p{Script=Thai}/gu,
]
const NOT_LATIN = /[^\P{L}\p{Script=Latin}]/u
/** Written densely: a full translation is much shorter in characters. */
const DENSE = /\p{Script=Han}|\p{Script=Hangul}/u

const marksIn = (text: string) =>
  [...text.matchAll(MARK)].map((match) => match[1]).sort()

/** `answer` can replace `source` (one part, without the space around it). */
export function isUsableTranslation(source: string, answer: string): boolean {
  if (marksIn(source).join() !== marksIn(answer).join()) return false
  const before = source.replace(MARK, "").trim()
  const after = answer.replace(MARK, "").trim()
  // A mark the service broke.
  if (/[⟦⟧]/.test(after)) return false
  if (!LETTER.test(after)) return false
  // Most of it is missing.
  if (
    before.length > 200 &&
    after.length * 2 < before.length &&
    !DENSE.test(after)
  ) {
    return false
  }
  // Handed back as it was written. Only text in Latin letters may be in the
  // target language already, as far as can be told from here.
  if (after === before) return !NOT_LATIN.test(before)
  return ONE_LANGUAGE_SCRIPTS.every((script) => {
    const had = before.match(script)?.length ?? 0
    const left = after.match(script)?.length ?? 0
    // More than there was: that is the language it was translated to.
    return had === 0 || left > had || left * 3 <= had * 2
  })
}

/** Requests on their way at once, for a message of several parts. */
const PARALLEL = 3

/**
 * The document of the translated message, or null when the translation reads
 * exactly like the message (it was in the target language). Rejects with the
 * service's error, or {@link UnusableTranslationError}.
 */
export async function translateSource(
  source: TranslationSource,
  translate: (text: string) => Promise<RefineDictationResult>
): Promise<JSONContent | null> {
  const parts = translationParts(source.text)
  const translatePart = async (part: string): Promise<string> => {
    const core = part.trim()
    if (!LETTER.test(core.replace(MARK, ""))) return part
    const answer = await translate(core)
    // Models end a list's lines with the two spaces of a Markdown break.
    const text = answer.text.replace(/[ \t]+$/gm, "")
    if (answer.keptOriginal || !isUsableTranslation(core, text)) {
      throw new UnusableTranslationError()
    }
    // The answer comes back trimmed; the space around a part is the message's.
    const start = part.indexOf(core)
    return part.slice(0, start) + text + part.slice(start + core.length)
  }
  const out: string[] = []
  for (let at = 0; at < parts.length; at += PARALLEL) {
    const batch = parts.slice(at, at + PARALLEL)
    out.push(...(await Promise.all(batch.map(translatePart))))
  }
  const text = out.join("")
  if (text === source.text) return null
  return translatedDoc(source.lead + text, source.kept)
}

/** Put the kept pieces back where their marks are. */
function translatedDoc(text: string, kept: Kept[]): JSONContent {
  const content: JSONContent[] = []
  let ownLine = false
  const add = (nodes: JSONContent[]) => {
    for (const node of nodes) {
      if (ownLine && node.type !== "hardBreak") {
        content.push({ type: "hardBreak" })
      }
      ownLine = false
      const last = content[content.length - 1]
      if (node.type === "text" && last?.type === "text") {
        content[content.length - 1] = {
          type: "text",
          text: `${last.text}${node.text}`,
        }
      } else {
        content.push(node)
      }
    }
  }
  let last = 0
  for (const match of text.matchAll(MARK)) {
    add(textToInlineContent(text.slice(last, match.index)))
    last = match.index + match[0].length
    const piece = kept[Number(match[1]) - 1]
    if (piece.block && content.length > 0) {
      ownLine = content[content.length - 1].type !== "hardBreak"
    }
    add(piece.content)
    ownLine = piece.block
  }
  add(textToInlineContent(text.slice(last)))
  return { type: "doc", content: [{ type: "paragraph", content }] }
}
