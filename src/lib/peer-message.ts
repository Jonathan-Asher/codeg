/**
 * Messages from other sessions.
 *
 * A session writes to another one by putting a prompt into it, so what arrives
 * is a user message nobody typed. The sender wraps it in a tag that names it,
 * followed by a line that tells the receiving agent how to treat it:
 *
 *     <codeg-peer from="Garden plan" machine="box" reply-to="216@box" kind="send" link="codeg://session/216?server=…">
 *     The tomatoes are planted.
 *     </codeg-peer>
 *     (From another codeg session, not typed by …)
 *
 * `codeg-send` writes that one. Claude Code's own messages between sessions on
 * one machine come as `<cross-session-message from="uds:…" from-name="…">`.
 * This reads both out of a message's text, so the transcript can show who
 * wrote instead of the markup. What stands around a tag is the user's own.
 */

export interface PeerMessage {
  /** The sending session's title; null when a script sent it. */
  from: string | null
  /** The machine it runs on, as `codeg-send` names it. */
  machine: string | null
  /** It waits for an answer (`codeg-send ask`). */
  isQuestion: boolean
  /** `codeg://session/…` of the sender, when the tag has one. */
  link: string | null
  body: string
}

export type PeerSegment =
  | { kind: "text"; text: string }
  | { kind: "peer"; message: PeerMessage }

// A title may hold quotes and angle brackets, so each attribute is found by the
// one after it, and the tag ends with its line.
const OPENING =
  /<codeg-peer from="(.*?)" machine="([^"\n]*)"(?: reply-to="[^"\n]*")?(?: kind="([^"\n]*)")?(?: link="([^"\n]*)")?>[ \t]*\r?\n|<cross-session-message from="[^"\n]*"(?: from-name="(.*?)")?(?: from-mode="[^"\n]*")?>[ \t]*\r?\n/g

/** What the receiving agent is told after the tag: one line, or paragraph. */
const NOTES = {
  "codeg-peer": /^\s*\(From another codeg session, not typed by [^\n]*\)[ \t]*/,
  "cross-session-message":
    /^\s*This came from another Claude session [^\n]*(?:\r?\n|$)/,
} as const

const LEAD_IN = /(?:^|\n)Another Claude session sent a message:\s*$/

/** A script without a session of its own signs like this. */
const NO_SESSION = "shell"

/** A message's parts in order, or null when no session wrote any of it. */
export function parsePeerMessages(text: string): PeerSegment[] | null {
  // Nearly every message: no tag, no work.
  if (
    !text.includes("<codeg-peer ") &&
    !text.includes("<cross-session-message ")
  ) {
    return null
  }
  const segments: PeerSegment[] = []
  let found = false
  const addText = (value: string) => {
    if (value.trim()) segments.push({ kind: "text", text: value.trim() })
  }
  let rest = 0
  OPENING.lastIndex = 0
  for (
    let opening = OPENING.exec(text);
    opening;
    opening = OPENING.exec(text)
  ) {
    const tag = opening[0].startsWith("<codeg-peer")
      ? "codeg-peer"
      : "cross-session-message"
    const start = opening.index + opening[0].length
    const end = text.indexOf(`</${tag}>`, start)
    // Cut off: shown as it came.
    if (end < 0) break
    found = true
    addText(text.slice(rest, opening.index).replace(LEAD_IN, ""))
    const from = (tag === "codeg-peer" ? opening[1] : opening[5])?.trim()
    segments.push({
      kind: "peer",
      message: {
        from: !from || from === NO_SESSION ? null : from,
        machine: opening[2]?.trim() || null,
        isQuestion: opening[3] === "ask",
        link: opening[4]?.startsWith("codeg://session/") ? opening[4] : null,
        body: text.slice(start, end).trim(),
      },
    })
    rest = end + tag.length + 3
    const note = NOTES[tag].exec(text.slice(rest))
    if (note) rest += note[0].length
    OPENING.lastIndex = rest
  }
  if (!found) return null
  addText(text.slice(rest))
  return segments
}

/** The text as a person would write it down: the sender's name in front of
 *  what it wrote, no markup. Any other text comes back as it is. */
export function readablePeerText(text: string): string {
  const segments = parsePeerMessages(text)
  if (!segments) return text
  return segments
    .map((segment) =>
      segment.kind === "text"
        ? segment.text
        : segment.message.from
          ? `${segment.message.from}: ${segment.message.body}`
          : segment.message.body
    )
    .join("\n\n")
}
