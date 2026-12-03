"use client"

import { create } from "zustand"

/**
 * A session another client holds open, as far as codeg knows: the agent
 * refused to open it because another process has it (`session_load_failed`
 * with code `session_busy` — Codex's single-writer lock while the ChatGPT app,
 * the CLI or an IDE extension has the thread open; Kimi Code's session lock).
 *
 * Nothing is wrong with the session, so codeg never opens a new one in its
 * place: it says who holds it and tries again quietly until it is free (see
 * `useSessionBusyRetry`).
 */
export interface SessionBusyEntry {
  /** When codeg first found it held (ms since the epoch). */
  since: number
  /** Opens refused for it so far, the first included. */
  attempts: number
}

interface SessionBusyState {
  /** Agent session id → the wait for its other holder to let go. */
  bySession: Record<string, SessionBusyEntry>
}

export const useSessionBusyStore = create<SessionBusyState>()(() => ({
  bySession: {},
}))

/** Another client refused codeg this session (again). */
export function reportSessionBusy(sessionId: string, now = Date.now()): void {
  if (!sessionId) return
  useSessionBusyStore.setState((state) => {
    const previous = state.bySession[sessionId]
    return {
      bySession: {
        ...state.bySession,
        [sessionId]: previous
          ? { ...previous, attempts: previous.attempts + 1 }
          : { since: now, attempts: 1 },
      },
    }
  })
}

/** codeg holds the session now, or it failed for another reason. */
export function clearSessionBusy(sessionId: string | null | undefined): void {
  if (!sessionId) return
  if (!useSessionBusyStore.getState().bySession[sessionId]) return
  useSessionBusyStore.setState((state) => {
    const bySession = { ...state.bySession }
    delete bySession[sessionId]
    return { bySession }
  })
}

export function sessionBusyFor(
  sessionId: string | null | undefined
): SessionBusyEntry | undefined {
  if (!sessionId) return undefined
  return useSessionBusyStore.getState().bySession[sessionId]
}

/**
 * How long to wait before trying a held session again, after `attempts`
 * refusals: soon at first (the holder may be codeg's own fork connection,
 * which codex lets go of about a minute after it closed it), then every 30 s.
 * Each try starts an agent process, so it never gets faster than that.
 */
export function sessionBusyRetryDelayMs(attempts: number): number {
  const steps = [4_000, 8_000, 15_000, 30_000]
  return steps[Math.min(Math.max(attempts, 1), steps.length) - 1]
}
