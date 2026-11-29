/**
 * Draft sync: the message being written in a conversation's composer follows
 * the user between devices. Every client of a server (the local window, a
 * remote window, a browser, the iPhone app) saves what is typed to the server
 * the conversation lives on, and applies what the others typed.
 *
 * The server keeps one draft per conversation with a revision that grows on
 * every save (Rust `conversation_draft_service`). A client saves against the
 * revision it last saw; when another device saved in between, the save is
 * refused and the newer draft comes back. Every stored save also goes out on
 * `conversation-draft://changed` with the whole draft.
 *
 * What a client does with another device's draft:
 * - Its composer is empty, or still holds exactly what was last in sync: the
 *   draft goes in, live.
 * - The user has edits here the server has not seen: nothing is overwritten.
 *   The composer says "Draft changed on <device>" and offers Use it / Keep
 *   mine; meanwhile this client saves nothing.
 *
 * Sending (a queued message counts) clears the draft everywhere: the clear is
 * saved whatever the revision. Text only: attachments stay on the device they
 * were added on, and so do drafts of conversations that do not exist yet.
 *
 * This module is the logic, with the transport, the timers' delay and the
 * composer passed in, so it is tested without React or an editor;
 * `hooks/use-conversation-draft-sync.ts` binds it to a composer.
 */

import type {
  ConversationDraft,
  ConversationDraftSaveResult,
  DraftDeviceKind,
} from "./types"
import type { SetConversationDraftParams } from "./api"

/** How long typing must pause before the draft is saved. */
export const DRAFT_SYNC_DEBOUNCE_MS = 600

/** What the composer holds, as the server stores it. */
export interface DraftSyncContent {
  /** The composer's plain text (references as their inline token). */
  text: string
  /** The composer's own document, for clients that can show it. */
  doc: unknown | null
}

/** Who this client is, sent with every save. */
export interface DraftSyncIdentity {
  /** One composer of one window: tells its own echo from everyone else's. */
  clientId: string
  /** This browser profile or app install. */
  deviceId: string
  /** What the other devices call this one; null when there is no name. */
  deviceName: string | null
  deviceKind: DraftDeviceKind
}

/** "Draft changed on <device>": another device's draft is waiting because the
 *  user has edits here the server has not seen. */
export interface DraftSyncNotice {
  deviceName: string | null
  deviceKind: string | null
  /** The other device sent its message: taking it empties the composer. */
  cleared: boolean
  rev: number
}

export interface DraftSyncDeps {
  conversationId: number
  identity: () => DraftSyncIdentity
  load: (conversationId: number) => Promise<ConversationDraft | null>
  save: (
    params: SetConversationDraftParams
  ) => Promise<ConversationDraftSaveResult>
  /** The composer's content now; null while it cannot be read (not mounted
   *  yet), which defers whatever needed it. */
  readLocal: () => DraftSyncContent | null
  /** Put another device's draft in the composer (and its local copy). */
  applyRemote: (draft: ConversationDraft) => void
  onNotice: (notice: DraftSyncNotice | null) => void
  debounceMs?: number
}

function isBlank(text: string): boolean {
  return text.trim() === ""
}

function newer(
  a: ConversationDraft | null,
  b: ConversationDraft | null
): ConversationDraft | null {
  if (!a) return b
  if (!b) return a
  return b.rev > a.rev ? b : a
}

/** A draft event's payload, checked: anything else on the channel is ignored. */
export function asConversationDraft(value: unknown): ConversationDraft | null {
  if (!value || typeof value !== "object") return null
  const v = value as Record<string, unknown>
  if (typeof v.conversationId !== "number") return null
  if (typeof v.text !== "string") return null
  if (typeof v.rev !== "number") return null
  const str = (key: string) =>
    typeof v[key] === "string" ? (v[key] as string) : null
  return {
    conversationId: v.conversationId,
    text: v.text,
    doc: v.doc ?? null,
    rev: v.rev,
    updatedAt: str("updatedAt") ?? "",
    clientId: str("clientId"),
    deviceId: str("deviceId"),
    deviceName: str("deviceName"),
    deviceKind: str("deviceKind"),
  }
}

/** One composer's part in draft sync, for one conversation. */
export class DraftSyncController {
  /** The server revision saves are made against. */
  private rev = 0
  /** The composer's text at the last revision it was in sync with; null
   *  while it never was (a draft that was here before the server's). */
  private syncedText: string | null = null
  /** The server's draft was read at least once. */
  private attached = false
  private attachSeq = 0
  /** Another device's draft the user is being asked about. */
  private pending: ConversationDraft | null = null
  /** A draft that came while it could not be looked at (paused, or before
   *  the first read): looked at once it can. */
  private deferred: ConversationDraft | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private inFlight = false
  /** Typing went on while a save was on its way: save again after it. */
  private again = false
  /** A send happened while a save was on its way: clear after it. */
  private clearAfterFlight = false
  private paused = false
  private disposed = false
  private readonly debounceMs: number

  constructor(private readonly deps: DraftSyncDeps) {
    this.debounceMs = deps.debounceMs ?? DRAFT_SYNC_DEBOUNCE_MS
  }

  /** Read the server's draft and settle the composer with it: when the
   *  composer opens, and again after a reconnect (a save or an event may have
   *  been missed meanwhile). */
  async attach(): Promise<void> {
    const seq = ++this.attachSeq
    let server: ConversationDraft | null
    try {
      server = await this.deps.load(this.deps.conversationId)
    } catch (err) {
      console.debug("[draft-sync] reading the draft failed:", err)
      return
    }
    if (this.disposed || seq !== this.attachSeq) return
    const firstTime = !this.attached
    this.attached = true
    const candidate = newer(server, this.deferred)
    this.deferred = null
    this.settle(candidate, firstTime)
  }

  private settle(server: ConversationDraft | null, firstTime: boolean) {
    if (this.paused) {
      this.deferred = newer(this.deferred, server)
      return
    }
    const local = this.deps.readLocal()
    if (!local) {
      this.deferred = newer(this.deferred, server)
      return
    }
    if (!firstTime && this.syncedText !== null) {
      // Back after a reconnect: only what changed while away matters.
      if (server && server.rev > this.rev) {
        this.receive(server)
      } else {
        // The server is where it was (or behind it: a restored database).
        if (server && server.rev < this.rev) this.rev = server.rev
        if (local.text !== this.syncedText) this.schedulePush(0)
      }
      return
    }
    const text = local.text
    if (!server) {
      this.rev = 0
      this.syncedText = ""
      if (text !== "") this.schedulePush(0)
      return
    }
    if (text === server.text) {
      this.adopt(server.rev, server.text)
      return
    }
    if (isBlank(text)) {
      this.apply(server)
      return
    }
    // The composer has a draft of its own (restored from this device). It
    // wins when the server has nothing, or when what the server has was
    // saved from this device (an older copy of the same draft).
    if (
      server.text === "" ||
      (server.deviceId != null &&
        server.deviceId === this.deps.identity().deviceId)
    ) {
      this.rev = server.rev
      this.syncedText = server.text
      this.schedulePush(0)
      return
    }
    this.ask(server)
  }

  /** Another device's draft: from the event, or a refused save's answer. */
  receive(draft: ConversationDraft): void {
    if (this.disposed) return
    if (draft.conversationId !== this.deps.conversationId) return
    if (draft.rev <= this.rev) return
    if (this.pending && draft.rev <= this.pending.rev) return
    if (!this.attached || this.paused) {
      this.deferred = newer(this.deferred, draft)
      return
    }
    if (draft.clientId === this.deps.identity().clientId) {
      // Our own save, seen before its answer (or after a lost one).
      this.adopt(draft.rev, draft.text)
      const local = this.deps.readLocal()
      if (!this.inFlight && local && local.text !== draft.text) {
        this.schedulePush(0)
      }
      return
    }
    const local = this.deps.readLocal()
    if (!local) {
      this.deferred = newer(this.deferred, draft)
      return
    }
    if (local.text === draft.text) {
      this.adopt(draft.rev, draft.text)
      this.setPending(null)
      return
    }
    if (
      isBlank(local.text) ||
      (this.syncedText !== null && local.text === this.syncedText)
    ) {
      this.apply(draft)
      return
    }
    this.ask(draft)
  }

  /** The user changed the composer. */
  localChanged(): void {
    if (this.disposed || this.paused || !this.attached || this.pending) return
    this.schedulePush(this.debounceMs)
  }

  /** The composer's content was sent (or queued): clear the draft for
   *  every client. */
  sent(): void {
    if (this.disposed || this.paused) return
    this.cancelTimer()
    this.again = false
    this.syncedText = ""
    this.setPending(null)
    if (this.inFlight) {
      this.clearAfterFlight = true
      return
    }
    void this.clear()
  }

  /** Take the other device's draft into the composer. */
  takeRemote(): void {
    const draft = this.pending
    if (!draft || this.disposed) return
    this.apply(draft)
  }

  /** Keep the composer as it is and save it over the other device's draft. */
  keepLocal(): void {
    const draft = this.pending
    if (!draft || this.disposed) return
    this.rev = draft.rev
    this.syncedText = draft.text
    this.setPending(null)
    this.schedulePush(0)
  }

  /** The composer shows something that is not the draft (a queued message
   *  being edited): nothing is saved or applied meanwhile. */
  setPaused(paused: boolean): void {
    if (this.disposed || paused === this.paused) return
    this.paused = paused
    if (paused) {
      this.cancelTimer()
      if (this.pending) {
        this.deferred = newer(this.deferred, this.pending)
        this.setPending(null)
      }
      return
    }
    const deferred = this.deferred
    this.deferred = null
    if (deferred && this.attached) this.receive(deferred)
  }

  dispose(): void {
    this.disposed = true
    this.cancelTimer()
  }

  /** For tests and the hook: a save or a clear is on its way. */
  get busy(): boolean {
    return this.inFlight || this.timer != null
  }

  private adopt(rev: number, text: string) {
    this.rev = rev
    this.syncedText = text
  }

  private apply(draft: ConversationDraft) {
    this.cancelTimer()
    this.deps.applyRemote(draft)
    // What the composer holds now, in its own words: a document can read
    // back a little differently from the text it was made from.
    this.adopt(draft.rev, this.deps.readLocal()?.text ?? draft.text)
    this.setPending(null)
  }

  private ask(draft: ConversationDraft) {
    this.cancelTimer()
    this.setPending(draft)
  }

  private setPending(draft: ConversationDraft | null) {
    const had = this.pending
    this.pending = draft
    if (!draft) {
      if (had) this.deps.onNotice(null)
      return
    }
    this.deps.onNotice({
      deviceName: draft.deviceName,
      deviceKind: draft.deviceKind,
      cleared: draft.text === "",
      rev: draft.rev,
    })
  }

  private cancelTimer() {
    if (this.timer != null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private schedulePush(delay: number) {
    this.cancelTimer()
    this.timer = setTimeout(() => {
      this.timer = null
      void this.push()
    }, delay)
  }

  private params(content: DraftSyncContent, force: boolean) {
    const identity = this.deps.identity()
    return {
      conversationId: this.deps.conversationId,
      text: content.text,
      doc: content.text === "" ? null : content.doc,
      baseRev: this.rev,
      force,
      clientId: identity.clientId,
      deviceId: identity.deviceId,
      deviceName: identity.deviceName,
      deviceKind: identity.deviceKind,
    } satisfies SetConversationDraftParams
  }

  private async push(): Promise<void> {
    if (this.disposed || this.paused || !this.attached || this.pending) return
    if (this.inFlight) {
      this.again = true
      return
    }
    const local = this.deps.readLocal()
    if (!local) return
    if (this.syncedText !== null && local.text === this.syncedText) return
    this.inFlight = true
    let result: ConversationDraftSaveResult
    try {
      result = await this.deps.save(this.params(local, false))
    } catch (err) {
      // Not saved (offline, or a draft too long to share): it stays here,
      // and the next edit or reconnect tries again.
      console.debug("[draft-sync] saving the draft failed:", err)
      this.inFlight = false
      this.afterFlight()
      return
    }
    this.inFlight = false
    if (this.disposed) return
    if (result.status === "conflict") {
      this.receive(result.draft)
    } else if (result.draft.rev >= this.rev) {
      this.adopt(result.draft.rev, local.text)
    }
    this.afterFlight()
  }

  private afterFlight() {
    if (this.disposed) return
    if (this.clearAfterFlight) {
      this.clearAfterFlight = false
      void this.clear()
      return
    }
    if (this.again) {
      this.again = false
      this.schedulePush(0)
    }
  }

  private async clear(): Promise<void> {
    this.inFlight = true
    let result: ConversationDraftSaveResult | null = null
    try {
      result = await this.deps.save(this.params({ text: "", doc: null }, true))
    } catch (err) {
      console.debug("[draft-sync] clearing the draft failed:", err)
    }
    this.inFlight = false
    if (this.disposed) return
    if (result && result.draft.rev >= this.rev) {
      this.rev = result.draft.rev
      // Typing may have started again meanwhile; `syncedText` says the
      // server's draft is empty, so that typing is what gets saved next.
      this.syncedText = result.draft.text
    }
    this.afterFlight()
  }
}
