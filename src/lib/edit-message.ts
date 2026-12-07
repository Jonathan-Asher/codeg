import { acpFork, type ForkMode } from "@/lib/api"
import { isLiveTurnId } from "@/stores/conversation-runtime-store"
import type {
  AgentType,
  ContentBlock,
  MessageTurn,
  PromptCapabilitiesInfo,
  PromptDraft,
  PromptInputBlock,
  RewindBlock,
} from "@/lib/types"

/**
 * "Edit message": rewrite a past user message and continue the conversation
 * from there with the new text.
 *
 * In place, where the agent can: an adapter that offers `_session/rewind`
 * (claude-agent-acp 0.112.0, codex-acp 2.12.0; see `acp::rewind`) cuts its own
 * session back to just before the message, and the edited text is sent there
 * in the same step — same session, same row, and the message and every turn
 * after it are gone from it (see `lib/rewind-edit`). The fork below stays the
 * second choice beside it ("Save as a fork", which keeps the original in the
 * sidebar), and the only one for an agent without rewind.
 *
 * By forking, it is built on "Fork from here". The reply right BEFORE the
 * message is the fork point, so the forked session ends exactly where the
 * message was, and the edited text is then sent there as an ordinary prompt.
 * The conversation's row
 * moves to the forked session — same row, id, tab and title — and the edit
 * continues it in place: the original branch is kept on a hidden row (see
 * {@link editForkMode}), or, with "keep the original as a separate
 * conversation" on, stays in the sidebar as a row of its own. Only the
 * conversation rewinds — files the agent changed after that point stay
 * changed.
 *
 * A conversation's first message has no reply before it, so editing it starts
 * a new conversation on the same agent instead.
 */

/**
 * Agents whose adapter forks EXACTLY at a named reply or refuses, on every
 * version codeg runs. Mirrors `honours_fork_point_strictly` in `acp/fork.rs`,
 * which refuses an edit fork for any other agent whose adapter has not said
 * otherwise. A tail fork still holds the message being replaced, so an edit on
 * an adapter that falls back to the tail would quietly continue the original
 * conversation.
 */
const EDITABLE_AGENTS: ReadonlySet<AgentType> = new Set<AgentType>([
  "claude_code",
  "codex",
  "deepseek",
])

/**
 * Whether messages in a conversation with this agent can be edited.
 * `adapterForksStrictly` is what the connection's adapter said at initialize
 * (`ConnectionState.forkStrictPoint`) — how pi-acp, from 0.0.34-steering.3,
 * opts in.
 */
export function supportsMessageEdit(
  agentType: AgentType,
  adapterForksStrictly = false
): boolean {
  return EDITABLE_AGENTS.has(agentType) || adapterForksStrictly
}

/** What the transcript asks its host to do when an edit is saved. */
export interface UserMessageEditRequest {
  /**
   * Id of the reply right before the message — where the session forks — or
   * `null` when the message opens the conversation, in which case the edit
   * starts a new conversation instead.
   *
   * With {@link rewind} it is only where a fork would take the edit instead
   * (the offer made when the rewind is declined), and `null` when no fork
   * could.
   *
   * The parser's id where the reply has one. A reply streamed in this session
   * may still carry only its `live-…` id — see {@link resolveEditForkTurnId},
   * which the host runs to find the parser's id before forking.
   */
  forkFromTurnId: string | null
  /** The edited text. */
  text: string
  /** The message being edited, for the attachments it sends again. */
  sourceTurn: MessageTurn
  /**
   * Edit in place rather than by forking: the agent cuts its session back to
   * just before the message (`_session/rewind`) and the edited text is sent
   * there. `agentMessageId` is the agent's id for the message where the turn
   * on screen carries it; `null` has the host look it up in a fresh read (see
   * {@link resolveRewindMessageId}).
   */
  rewind?: { agentMessageId: string | null }
  /**
   * The fork keeps the original conversation as a row of its own whatever the
   * "keep the original" setting says: "Save as a fork" beside an in-place
   * edit, whose whole point is the original staying in view.
   */
  keepOriginal?: boolean
}

/**
 * What became of a saved edit:
 * - `true` — it went out (or waits at the head of the queue);
 * - `false` — it did not, the host said why, and the editor keeps the text;
 * - `"forkOffered"` — the in-place edit was declined and a fork can still
 *   take it: the editor keeps the text and offers "Save as a fork".
 */
export type UserMessageEditResult = boolean | "forkOffered"

/** Whether saving `request` opens a new conversation (the first message). */
export function editStartsNewConversation(
  request: UserMessageEditRequest
): boolean {
  return !request.rewind && request.forkFromTurnId === null
}

type ImageBlock = Extract<ContentBlock, { type: "image" }>

function isImageBlock(block: ContentBlock): block is ImageBlock {
  return block.type === "image" && block.data.length > 0
}

/** The images a user message carries — sent again, unchanged, with its edit. */
function userMessageImages(turn: MessageTurn): ImageBlock[] {
  return turn.blocks.filter(isImageBlock)
}

/**
 * The text an edit starts from: the message's text blocks exactly as they
 * were sent. The composer sends one; a file mention rides inside it as an
 * inline `[label](uri)` link, which stays editable like any other text. Joined
 * the way the retry action reads a prompt (`lastUserPromptText`).
 */
export function editableUserMessageText(turn: MessageTurn): string {
  return turn.blocks
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim()
}

/** Text compared as a person reads it: runs of whitespace are one space. */
function comparableText(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

/**
 * The reply an edit forks at, found in a freshly parsed transcript instead of
 * on screen — for a reply this session streamed that was never given the
 * parser's name (see {@link resolveEditForkTurnId}).
 *
 * The message is found by position: `userOrdinal` is its index among the user
 * turns on screen, which line up one for one with the user turns of a parse
 * read from the same starting turn. Its text has to match too: if anything
 * shifted the count — a command the transcript keeps out of its turns, a turn
 * not written yet — the edit fails rather than forking somewhere else.
 *
 * The fork point is then the turn right before the message, stepping over
 * empty ones: the LAST turn of the reply before it. Anything other than a
 * reply there (another message, a system note) has no clean point to fork at
 * — the rule `computeUserEditTargets` applies on screen. `null` when the
 * message or its reply can't be found.
 */
export function resolveEditForkPointInTranscript(
  turns: MessageTurn[],
  userOrdinal: number,
  messageText: string
): string | null {
  let userIndex = -1
  let usersSeen = 0
  for (let i = 0; i < turns.length; i++) {
    if (turns[i].role !== "user") continue
    if (usersSeen === userOrdinal) {
      userIndex = i
      break
    }
    usersSeen += 1
  }
  if (userIndex < 0) return null
  if (
    comparableText(editableUserMessageText(turns[userIndex])) !==
    comparableText(messageText)
  ) {
    return null
  }
  for (let i = userIndex - 1; i >= 0; i--) {
    if (turns[i].blocks.length === 0) continue
    return turns[i].role === "assistant" ? turns[i].id : null
  }
  return null
}

/**
 * The parser's id of the reply an edit forks at — the one the backend can
 * resolve.
 *
 * A reply streamed in this session is named `live-…` until the post-turn
 * reparse gives it the parser's name, and that reparse is cancelled when the
 * next reply lands first: a follow-up sent within seconds leaves the reply
 * before it unnamed for as long as the session is open (see
 * `computeTurnMetadataPatches`). Rather than wait on that, read the
 * transcript afresh — a full parse names every turn — and find the reply
 * there by the message's place among the user turns.
 *
 * `thread` is the settled turns on screen, in order; `readTranscript` returns
 * a fresh parse starting at the same turn the thread does. `null` when the
 * reply can't be found; a failed read rejects.
 */
export async function resolveEditForkTurnId({
  forkFromTurnId,
  message,
  thread,
  readTranscript,
}: {
  forkFromTurnId: string
  message: MessageTurn
  thread: MessageTurn[]
  readTranscript: () => Promise<MessageTurn[]>
}): Promise<string | null> {
  if (!isLiveTurnId(forkFromTurnId)) return forkFromTurnId
  const userOrdinal = thread
    .filter((turn) => turn.role === "user")
    .findIndex((turn) => turn.id === message.id)
  if (userOrdinal < 0) return null
  return resolveEditForkPointInTranscript(
    await readTranscript(),
    userOrdinal,
    editableUserMessageText(message)
  )
}

/** The message an in-place edit rewinds to, as the agent names it. */
export interface RewindMessage {
  /** The agent's id for it (`agent_message_id`). */
  agentMessageId: string
  /** Why the agent can't cut its session back there after all, as the
   *  transcript tells it (`MessageTurn.rewind_block`); `null` when nothing
   *  is known against it. */
  rewindBlock: RewindBlock | null
}

/**
 * The refusal reason a {@link RewindBlock} stands for — the backend's word for
 * the same thing (`acp::rewind::block_reason`), so either side refusing reads
 * the same (`editMessageRefused`).
 */
export function rewindBlockReason(block: RewindBlock): string {
  switch (block) {
    case "inherited":
      return "forkedHistory"
    case "first_own_turn":
      return "firstTurn"
    case "history_format":
      return "notRewindable"
  }
}

/**
 * Where `message` sits among `parsed`'s user turns, matched against the user
 * turns on screen (`shown`, holding `message`): its index there, or -1.
 *
 * Every rule checks the text, so a match never names another message:
 * 1. by place from the top — the message is the n-th user turn on both sides;
 * 2. by place from the bottom — for a message after something only one side
 *    holds, such as a prompt stopped before the agent recorded it (Codex keeps
 *    no trace of one it never started), which the screen still shows;
 * 3. by text — the n-th of the user turns with this text, where both sides
 *    hold as many of them.
 */
function findUserTurn(
  parsed: MessageTurn[],
  shown: MessageTurn[],
  message: MessageTurn
): number {
  const index = shown.findIndex((turn) => turn.id === message.id)
  if (index < 0) return -1
  const text = comparableText(editableUserMessageText(message))
  const same = (turn: MessageTurn | undefined) =>
    turn !== undefined && comparableText(editableUserMessageText(turn)) === text
  if (same(parsed[index])) return index
  const fromEnd = parsed.length - (shown.length - index)
  if (fromEnd >= 0 && same(parsed[fromEnd])) return fromEnd
  const parsedSame = parsed.flatMap((turn, i) => (same(turn) ? [i] : []))
  const shownSame = shown.flatMap((turn, i) => (same(turn) ? [i] : []))
  if (parsedSame.length !== shownSame.length) return -1
  return parsedSame[shownSame.indexOf(index)] ?? -1
}

/**
 * The message an in-place edit rewinds to, as the agent names it — the user
 * record's uuid for Claude Code, the turn id for Codex, which the parser puts
 * on the user turn (`agent_message_id`) — and whatever the transcript says
 * against rewinding there (`rewind_block`).
 *
 * The turn on screen has it once a parse named it: always for history that
 * was loaded, and for a message this session sent once the post-turn reparse
 * matched it up (`computeTurnMetadataPatches`), which a quick follow-up — or a
 * stopped prompt the agent never recorded — can leave undone. Then it comes
 * from a fresh read of the transcript, the message found among its user turns
 * by place and text ({@link findUserTurn}), so a shifted count never names
 * another message. `null` when it can't be found (or the agent named none); a
 * failed read rejects.
 */
export async function resolveRewindMessageId({
  message,
  thread,
  readTranscript,
}: {
  message: MessageTurn
  /** The settled turns on screen, in order. */
  thread: MessageTurn[]
  /** A fresh parse starting at the same turn `thread` does. */
  readTranscript: () => Promise<MessageTurn[]>
}): Promise<RewindMessage | null> {
  const own = message.agent_message_id?.trim()
  if (own) {
    return { agentMessageId: own, rewindBlock: message.rewind_block ?? null }
  }
  const shown = thread.filter((turn) => turn.role === "user")
  if (!shown.some((turn) => turn.id === message.id)) return null
  const parsed = (await readTranscript()).filter((turn) => turn.role === "user")
  const match = parsed[findUserTurn(parsed, shown, message)]
  const agentMessageId = match?.agent_message_id?.trim()
  return agentMessageId
    ? { agentMessageId, rewindBlock: match?.rewind_block ?? null }
    : null
}

/**
 * The draft an edit sends: the edited text, then the original message's
 * images, in the order the composer builds a draft in (`buildDraft`). Each
 * image goes back out the way the composer would encode it for this agent — a
 * native `image` block, or the embedded-resource blob an agent that takes
 * embedded context but not images reads (`imageAttachmentToPromptBlock`).
 *
 * `null` when there is nothing to send: no text and no images.
 */
export function buildEditedMessageDraft(
  text: string,
  source: MessageTurn,
  caps?: Pick<PromptCapabilitiesInfo, "image" | "embedded_context"> | null
): PromptDraft | null {
  const trimmed = text.trim()
  const images = userMessageImages(source)
  if (!trimmed && images.length === 0) return null

  const embedImages = caps != null && !caps.image && caps.embedded_context
  const blocks: PromptInputBlock[] = trimmed
    ? [{ type: "text", text: trimmed }]
    : []
  images.forEach((image, index) => {
    blocks.push(
      embedImages
        ? {
            type: "resource",
            uri: image.uri ?? `clipboard://edited-image-${index + 1}`,
            mime_type: image.mime_type,
            text: null,
            blob: image.data,
          }
        : {
            type: "image",
            data: image.data,
            mime_type: image.mime_type,
            uri: image.uri ?? null,
          }
    )
  })
  return { blocks, displayText: trimmed }
}

/**
 * The fork an edit asks the backend for (Rust `ForkMode`).
 *
 * A forked edit always changes the agent session id (an in-place edit, on an
 * agent that rewinds, keeps it). What the user sees is up to this:
 * `"edit_in_place"` (the default) keeps showing ONE conversation — the one
 * being edited — and hides the row that holds the original branch; `"edit"`
 * leaves that row in the sidebar as "… (before edit)".
 */
export function editForkMode(keepOriginal: boolean): ForkMode {
  return keepOriginal ? "edit" : "edit_in_place"
}

/**
 * Fork the conversation for an edit and move it onto the forked session.
 *
 * The backend re-points the conversation's OWN row at the fork, so nothing
 * about where the conversation lives changes: `adoptForkedSession` hands the
 * new session id to the runtime session this conversation already has — the
 * one its tab shows — rather than to a new one. Resolves the forked session
 * id; rejects as `acpFork` does.
 */
export async function forkConversationForEdit({
  connectionId,
  conversationId,
  folderId,
  forkPointId,
  keepOriginal,
  adoptForkedSession,
}: {
  connectionId: string
  /** The conversation's row — the one the edit continues. */
  conversationId: number | null
  folderId: number | null
  /** The reply right before the edited message (the parser's id). */
  forkPointId: string
  /** "Keep the original as a separate conversation when editing". */
  keepOriginal: boolean
  adoptForkedSession: (forkedSessionId: string) => void
}): Promise<string> {
  const { forkedSessionId } = await acpFork(
    connectionId,
    conversationId,
    folderId,
    forkPointId,
    editForkMode(keepOriginal)
  )
  adoptForkedSession(forkedSessionId)
  return forkedSessionId
}
