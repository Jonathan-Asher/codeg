/**
 * The client's half of an in-place edit (see `lib/edit-message`).
 *
 * The edited message goes out as a prompt carrying a `rewind` target: the
 * backend cuts the agent's session back to just before the message it
 * replaces and admits the prompt in the same step, under the prompt lock
 * (`acpPrompt`, `crate::acp::rewind`). A declined cut changes nothing and
 * sends nothing. This module puts the edited message on screen while it is on
 * its way, takes it back off when it did not go out, and cuts the view the way
 * the session was cut once it did — and says what each answer means for the
 * editor (`rewindEditReport`).
 *
 * It never goes through the message queue's durable send: a message that
 * failed to go out would be resent later as an ordinary prompt, appended at
 * the end instead of replacing the one edited. The editor keeps the text
 * instead, for another try or for a fork.
 */

import type { PoolHold } from "@/lib/pool-hold"
import type { MessageTurn } from "@/lib/types"
import {
  getRuntimeSession,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"

/** What became of an in-place edit's send. Only `sent` changed anything. */
export type RewindEditOutcome =
  | { kind: "sent" }
  /** A turn is running — the backend's busy bounce, or the agent's own
   *  `busy`: wait for it, or stop it, and save again. */
  | { kind: "busy" }
  /** The account pool has no account that could take it (refused before
   *  the agent saw it). */
  | { kind: "poolWait"; resumesAt: PoolHold["resumesAt"] }
  /** The agent declined the cut (`beforeCompaction`, `backgroundWork`,
   *  codeg's `unavailable`, …). */
  | { kind: "refused"; reason: string }
  /** Any other failure: the message could not be named in the agent's
   *  history, the connection went, the request failed. */
  | { kind: "failed"; error: unknown }

/** The send's callbacks, as `useConnectionLifecycle`'s `handleSend` takes
 *  them: exactly one of them runs. */
export interface RewindSendCallbacks {
  onAccepted: () => void
  onRewindRefused: (reason: string) => void
  onTurnInProgress: () => void
  onPoolExhausted: (hold: PoolHold) => void
  /** Returns `true`: the editor's host reports the failure itself. */
  onSendFailed: (error: unknown) => boolean
}

/** The agent's word for "a turn is running" (claude-agent-acp, codex-acp). */
const AGENT_BUSY_REASON = "busy"

/**
 * Refusals no fork can take instead: the message belongs to the history a
 * forked Codex conversation inherited, or is its first after the fork point,
 * and the reply a fork would start from is inherited too — codex-acp holds
 * only the thread's own turns, so it can't fork there either (see
 * `rewindBlockReason`, `acp::rewind::block_reason`).
 */
const NO_FORK_REASONS: ReadonlySet<string> = new Set([
  "forkedHistory",
  "firstTurn",
])

/**
 * Send an edited message in place of `message`, and cut the view once the
 * agent's session was cut.
 *
 * `edited` is the message as it shows while on its way, keyed by the client
 * message id the prompt carries (the server's echo replaces it). `send` makes
 * the request with the rewind target and these callbacks, and resolves once
 * one of them ran.
 */
export async function sendRewindEdit({
  conversationId,
  message,
  agentMessageId,
  edited,
  send,
}: {
  /** The runtime session the tab renders. */
  conversationId: number
  /** The message being replaced, as on screen. */
  message: MessageTurn
  /** The agent's id for it (`PromptRewindTarget.agentMessageId`). */
  agentMessageId: string
  edited: MessageTurn
  send: (callbacks: RewindSendCallbacks) => Promise<unknown>
}): Promise<RewindEditOutcome> {
  const actions = useConversationRuntimeStore.getState().actions
  // The turns this session streamed so far all belong to the history the cut
  // drops: nothing can start on the session between the cut and the edited
  // message (the backend's prompt lock and rewind hold keep it out).
  const staleLiveTurnIds = (
    getRuntimeSession(conversationId)?.localTurns ?? []
  ).map((turn) => turn.id)
  actions.appendOptimisticTurn(conversationId, edited, edited.id)
  actions.setSyncState(conversationId, "awaiting_persist")

  // Written by the callbacks; an object, so the read below isn't narrowed to
  // the initial value.
  const result: { outcome: RewindEditOutcome } = {
    outcome: { kind: "failed", error: new Error("The edit got no answer") },
  }
  try {
    await send({
      onAccepted: () => {
        result.outcome = { kind: "sent" }
      },
      onRewindRefused: (reason) => {
        result.outcome =
          reason === AGENT_BUSY_REASON
            ? { kind: "busy" }
            : { kind: "refused", reason }
      },
      onTurnInProgress: () => {
        result.outcome = { kind: "busy" }
      },
      onPoolExhausted: (hold) => {
        result.outcome = { kind: "poolWait", resumesAt: hold.resumesAt }
      },
      onSendFailed: (error) => {
        result.outcome = { kind: "failed", error }
        return true
      },
    })
  } catch (error) {
    result.outcome = { kind: "failed", error }
  }

  const outcome = result.outcome
  if (outcome.kind !== "sent") {
    // Nothing changed on the agent's side: the message goes, the history
    // stays as it was, and the editor still holds the text.
    actions.removeOptimisticTurn(conversationId, edited.id)
    return outcome
  }
  // The session was cut and the edited message is its turn: cut the view the
  // same way, keeping the new prompt, and anchor the new batch on what is
  // left. A message a reload renamed meanwhile isn't found to cut at: the
  // history comes back from the transcript instead.
  const cut = actions.truncateAtTurn(conversationId, {
    turnId: message.id,
    agentMessageId,
    keepFromTurnId: edited.id,
    staleLiveTurnIds,
  })
  if (!cut) {
    void actions.refetchDetail(conversationId, { preserveLive: true })
  }
  return outcome
}

/** How the host tells the user about an edit that did not go out in place. */
export interface RewindEditReport {
  level: "warning" | "error"
  /** `Folder.conversation` key and its values. */
  title:
    | { key: "editMessageWaitForTurn" }
    | { key: "editMessagePoolWait" }
    | { key: "editMessageRefused"; values: { reason: string } }
    | { key: "editMessageFailed"; values: { error: string } }
    | { key: "editMessageRewindUnsupported" }
  /** Add "save it as a fork instead" to the message, and have the editor
   *  offer the fork. */
  offerFork: boolean
}

/**
 * What to tell the user about an in-place edit that did not go out, and
 * whether to offer the fork. A running turn (or a full pool) only needs
 * waiting for — the same edit goes through afterwards — so it offers nothing;
 * every other refusal does, where a fork can take the edit (`canFork`).
 */
export function rewindEditReport(
  outcome:
    | Exclude<RewindEditOutcome, { kind: "sent" }>
    | { kind: "unsupported" }
    | { kind: "unresolved" },
  canFork: boolean,
  describe: (error: unknown) => string
): RewindEditReport {
  switch (outcome.kind) {
    case "busy":
      return {
        level: "warning",
        title: { key: "editMessageWaitForTurn" },
        offerFork: false,
      }
    case "poolWait":
      return {
        level: "warning",
        title: { key: "editMessagePoolWait" },
        offerFork: false,
      }
    case "refused":
      return {
        level: "warning",
        title: {
          key: "editMessageRefused",
          values: { reason: outcome.reason },
        },
        offerFork: canFork && !NO_FORK_REASONS.has(outcome.reason),
      }
    case "unresolved":
      // The message has no rewind point the agent can name (a message the
      // transcript keeps no record of, one sent mid-turn on Codex): what the
      // agent itself would answer for an id it doesn't know.
      return {
        level: "warning",
        title: { key: "editMessageRefused", values: { reason: "unavailable" } },
        offerFork: canFork,
      }
    case "unsupported":
      return {
        level: "warning",
        title: { key: "editMessageRewindUnsupported" },
        offerFork: canFork,
      }
    case "failed":
      return {
        level: "error",
        title: {
          key: "editMessageFailed",
          values: { error: describe(outcome.error) },
        },
        offerFork: canFork,
      }
  }
}
