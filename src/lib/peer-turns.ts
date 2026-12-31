/**
 * Which turns nobody asked for in person.
 *
 * Another session, or a script, can put a message into a session, and every
 * such message is a turn that ends like any other. Telling the user about each
 * one is noise: they didn't ask, and whoever did is told by the session itself.
 * So "finished responding" is raised only for a turn that is the user's: one
 * they (or their schedule) started, one the agent took up on its own, or one
 * they joined by writing into it or answering its question.
 *
 * What blocks on the user (a permission, a question) is announced whoever
 * started the turn. The phone's notifications follow the same rule on the
 * server (`acp::turn_owner`): keep the two in step.
 */

import { parsePeerMessages } from "./peer-message"
import type { AnswerResolution, EventEnvelope, UserMessageBlock } from "./types"

/** Whether a message came from other sessions alone, with nothing typed. */
export function isPeerPrompt(
  blocks: readonly UserMessageBlock[] | null | undefined
): boolean {
  if (!blocks) return false
  let found = false
  for (const block of blocks) {
    if (block.type !== "text") return false
    if (!block.text.trim()) continue
    const segments = parsePeerMessages(block.text)
    if (!segments || segments.some((s) => s.kind === "text")) return false
    found = true
  }
  return found
}

/** Answered by the user, wherever they did it; not withdrawn, and not settled
 *  by an assistant or a run's own policy. */
function answeredByUser(resolution: AnswerResolution | undefined): boolean {
  if (resolution?.answer == null) return false
  const by = resolution.origin?.kind
  return by !== "assistant" && by !== "cli_policy"
}

interface Turn {
  /** The running turn (or the next one) is another session's. */
  peer: boolean
  open: boolean
  /** The turn that ended last was. Its end can be announced twice. */
  endedPeer: boolean
}

/** Follows the events of every connection, one call per event, in order. */
export class PeerTurns {
  private readonly turns = new Map<string, Turn>()

  /**
   * Take in one event. True when it ends a turn that is not the user's.
   *
   * `openedWith` is the running turn's message as the connection's snapshot
   * had it, for a turn that was already running when this window attached.
   */
  observe(
    envelope: EventEnvelope,
    openedWith?: () => readonly UserMessageBlock[] | null | undefined
  ): boolean {
    const id = envelope.connection_id
    switch (envelope.type) {
      case "status_changed":
        if (envelope.status === "disconnected") this.turns.delete(id)
        else if (envelope.status === "prompting" && !this.turns.get(id)?.open) {
          this.start(id, false)
        }
        return false
      case "user_message":
        this.start(id, isPeerPrompt(envelope.blocks))
        return false
      case "feedback_submitted":
        this.join(id)
        return false
      case "question_resolved":
      case "plan_approval_resolved":
        if (answeredByUser(envelope.resolution)) this.join(id)
        return false
      case "turn_complete": {
        const turn = this.turns.get(id)
        const endedPeer = !turn
          ? isPeerPrompt(openedWith?.())
          : turn.open
            ? turn.peer
            : turn.endedPeer
        this.turns.set(id, { peer: false, open: false, endedPeer })
        return endedPeer
      }
      default:
        return false
    }
  }

  private start(id: string, peer: boolean) {
    const endedPeer = this.turns.get(id)?.endedPeer ?? false
    this.turns.set(id, { peer, open: true, endedPeer })
  }

  /** The user is part of the running turn from here on. */
  private join(id: string) {
    const turn = this.turns.get(id)
    if (!turn) this.start(id, false)
    else if (turn.open) turn.peer = false
  }
}
