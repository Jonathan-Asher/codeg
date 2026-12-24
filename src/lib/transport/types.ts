import type { EventEnvelope, LiveSessionSnapshot } from "@/lib/types"

export type UnsubscribeFn = () => void

/**
 * Health of the link to a codeg server over the network — a browser client's
 * or a remote-workspace window's — as the global connection dialog shows it.
 * Distinct from the per-agent `ConnectionStatus`: this is the client↔server
 * link, not an agent session.
 *   - "connecting":   not connected yet since this window opened
 *   - "reconnecting": was connected, lost the link, retrying on its own
 *   - "unauthorized": the server rejected the token
 *   - "proxyUnauthorized": a 401 that did not come from codeg — the session
 *     of an identity-aware proxy in front of the server expired while the
 *     codeg token is still good (browser client only)
 */
export type ConnectionHealth =
  | "connected"
  | "connecting"
  | "reconnecting"
  | "unauthorized"
  | "proxyUnauthorized"

/** What a transport exposes so the connection dialog can follow its link. */
export interface ConnectionHealthSource {
  getConnectionSnapshot(): ConnectionHealth
  subscribeConnection(callback: () => void): UnsubscribeFn
  /** Retry at once instead of at the end of the current backoff. */
  reconnectNow(): void
  /** A definitive 401 seen outside the transport's own calls. */
  markUnauthorized(): void
}

export interface RemoteTransportConfig {
  id: number
  name: string
  baseUrl: string
  token: string
  windowInstanceId: string
  /**
   * The remote server refused the connection's token: a 401 on an HTTP call
   * or on the event socket's handshake. Network failures never call this:
   * the event socket keeps retrying them.
   */
  onUnauthorized?: () => void
}

/**
 * Reasons the server may end an attach subscription unilaterally.
 * Mirrors `DetachReason` in `src-tauri/src/web/ws_attach.rs`.
 */
export type AttachDetachReason =
  | "connection_gone"
  | "lagged"
  | "server_shutdown"

/**
 * Per-subscription callbacks delivered by `EventStream.attach`. Exactly one
 * of `onSnapshot` / `onReplay` fires first (the response to the attach
 * itself), followed by zero or more `onEvent` calls until either the
 * caller invokes `detach()` or the server emits `onDetached`.
 *
 * `eventSeq` / `highWaterSeq` are the high-water mark after the initial
 * frame; subsequent `onEvent` envelopes have `envelope.seq > highWaterSeq`.
 */
export interface AttachHandlers {
  onSnapshot(snapshot: LiveSessionSnapshot, eventSeq: number): void
  /**
   * What waits for the user, ahead of a snapshot large enough to take a slow
   * line a while: the status, an open approval, question or plan approval.
   * The rest of the session is not in it (no running reply, no commands, no
   * tasks), and `onSnapshot` follows with everything, as of the same moment.
   * A server that predates it sends only the snapshot.
   */
  onSnapshotHead?(head: LiveSessionSnapshot): void
  onReplay(events: EventEnvelope[], highWaterSeq: number): void
  onEvent(envelope: EventEnvelope): void
  onDetached(reason: AttachDetachReason): void
  /**
   * The server had to shrink a frame of this subscription to fit the socket's
   * budget (`frame_cut`): what it carried is an incomplete copy — images by
   * reference, long tool output cut — and the conversation's own detail is
   * the complete one. Called after the frame's own handler, with the kind of
   * frame it was.
   */
  onFrameCut?(frame: "snapshot" | "replay" | "event"): void
}

export interface AttachOptions {
  /**
   * Last seq the consumer has already applied. Omit for a cold start —
   * server responds with a full snapshot. Provide on reconnect to request
   * a batched replay; server still falls back to snapshot if the gap is
   * too large or the cursor is older than the ring buffer.
   */
  sinceSeq?: number
}

export interface EventStreamSubscription {
  /** Server-assigned subscription id (echoed by every related frame). */
  readonly subscriptionId: string
  /**
   * Cancel this subscription. Idempotent — calling twice is a no-op. Sends
   * a `detach` to the server (best-effort) and frees client-side handlers.
   * After detach, neither `onEvent` nor `onDetached` fires for this sub.
   */
  detach(): void
}

/**
 * Subscribe-with-Snapshot event stream — the channel that replaces the
 * legacy global `acp://event` firehose for clients that opt in. See
 * `.docs/dev-design/2026-05-15-event-stream-protocol.md` for the full
 * design rationale.
 *
 * Implementations are responsible for re-attaching active subscriptions
 * after a reconnect (using each sub's running `lastAppliedSeq` as
 * `sinceSeq`), so consumers don't need to handle reconnect explicitly.
 */
export interface EventStream {
  attach(
    connectionId: string,
    options: AttachOptions,
    handlers: AttachHandlers
  ): EventStreamSubscription
}

export interface CallOptions {
  /**
   * Override the transport's default request timeout. Tauri ignores
   * this (its invoke() has no timeout); WebTransport uses it instead
   * of `WEB_CALL_TIMEOUT_MS` for this single call.
   *
   * Use only when a command has a backend-side deadline (e.g. a
   * 60 s probe) that the default 60 s transport timeout would race
   * with — leaving the user staring at "Request timed out" before the
   * backend can return its own structured error.
   */
  timeoutMs?: number
}

/** One presence report (Rust `presence::PresenceReport`). */
export interface ClientPresence {
  visible: boolean
  focused: boolean
  /** Seconds since the user last touched this window. */
  idle_secs: number
  /** The sessions this window shows. */
  conversation_ids: number[]
  /** The window holds a Talk with the session in `conversation_ids` (Talk
   *  on this Mac, `docs/talk-mode.md` §6). Absent when not talking. */
  talking?: boolean
}

/** The event-socket frame for a presence report (`ClientMsg::Presence`). */
export function presenceFrame(presence: ClientPresence): object {
  return { action: "presence", ...presence }
}

export interface Transport {
  /**
   * Invoke a backend command (replaces Tauri's invoke()).
   */
  call<T>(
    command: string,
    args?: Record<string, unknown>,
    options?: CallOptions
  ): Promise<T>

  /**
   * Subscribe to a backend event stream (replaces Tauri's listen()).
   * Returns an unsubscribe function.
   */
  subscribe<T>(
    event: string,
    handler: (payload: T) => void
  ): Promise<UnsubscribeFn>

  /**
   * Whether the app is running in a desktop Tauri environment.
   */
  isDesktop(): boolean

  /**
   * Register a callback invoked after a WebSocket-based transport reconnects
   * and the server-side broadcaster receiver is re-subscribed. Used by
   * consumers (e.g. ACP connection store) to recover any events emitted
   * during the disconnect window — the broadcaster drops events when
   * `receiver_count == 0`, so anything fired between `onclose` and the next
   * `__ready__` is lost. Re-fetching backend snapshots is the recovery path.
   *
   * Not fired on a clean initial connect (consumers handle that separately).
   * A transport may notify on its first successful connection if offline
   * startup reads failed and the consumers need to retry hydration.
   * Returns an unsubscribe function. Optional — IPC-only transports (e.g.
   * Tauri) leave this undefined.
   */
  onReconnect?(callback: () => void): UnsubscribeFn
  /** Fires after every server __ready__, including the first after offline startup. */
  onReady?(callback: () => void): UnsubscribeFn

  /**
   * Verify the WebSocket link is actually alive. Meant for wake-up moments
   * (tab becomes visible, lid opened, network restored): a socket that died
   * while the machine slept can sit in OPEN state for minutes without the
   * browser noticing — no close frame ever arrives, so the reconnect path
   * never runs and the event stream silently stays dark. Implementations
   * send a ping and, if no pong (or any other frame) arrives within a short
   * deadline, tear the socket down and reconnect at once; while already
   * reconnecting they skip the remaining backoff instead. Optional — IPC-only
   * transports leave this undefined.
   */
  probeLiveness?(): void

  /**
   * Tell the server whether the user is looking at this window (see
   * `src/lib/presence.ts`). Sent over the event WebSocket and re-sent on
   * every reconnect. Optional — the desktop shell reports through the
   * `report_client_presence` command instead.
   */
  reportPresence?(presence: ClientPresence): void
  /**
   * Whether a turn is streaming in a view the user is looking at. The
   * link's dead-socket detection tightens while it is (see `liveness.ts`).
   * Absent on transports with no link to watch (local IPC).
   */
  setStreamingOnScreen?(streaming: boolean): void

  /**
   * Resolves when the server-side broadcaster receiver is currently
   * subscribed (i.e. the most recent WS connection has received its
   * `__ready__` frame). Callers should await this immediately before
   * invoking HTTP commands that emit events via the WebSocket — without
   * the await, events fired during a WS reconnect window are silently
   * dropped by the broadcaster's `receiver_count == 0` guard.
   *
   * Bounded by a transport-internal timeout; falls through (resolves)
   * rather than rejecting to avoid permanent UI hang. Optional — IPC-only
   * transports leave this undefined (no disconnect window to guard).
   */
  waitForReady?(): Promise<void>

  /**
   * Per-connection event stream (Subscribe-with-Snapshot). Returns
   * `undefined` for transports that don't yet support the attach protocol —
   * callers fall back to the legacy `subscribe()` channel. Implementations
   * are stateful: the same EventStream instance handles re-attach on
   * reconnect transparently to the caller.
   */
  eventStream?(): EventStream

  destroy?(): void
}
