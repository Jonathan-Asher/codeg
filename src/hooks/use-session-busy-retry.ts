"use client"

import { useEffect, useRef } from "react"

import { sessionBusyRetryDelayMs } from "@/stores/session-busy-store"

interface UseSessionBusyRetryOptions {
  /** The session is in front of the user, another client holds it, and the
   *  last open was refused (nothing is trying right now). */
  enabled: boolean
  /** Opens refused so far: sets the wait before the next try. */
  attempts: number
  /** Try to open the session again, the way Reload does. */
  onRetry: () => void
}

/**
 * While another client holds a session the user is looking at: try to open it
 * again after {@link sessionBusyRetryDelayMs}, quietly, until it opens. Each
 * refusal re-arms the wait (the attempt count grows), and a tab that is not in
 * front waits until it is.
 */
export function useSessionBusyRetry({
  enabled,
  attempts,
  onRetry,
}: UseSessionBusyRetryOptions): void {
  const onRetryRef = useRef(onRetry)
  useEffect(() => {
    onRetryRef.current = onRetry
  }, [onRetry])

  useEffect(() => {
    if (!enabled) return
    const timer = setTimeout(
      () => onRetryRef.current(),
      sessionBusyRetryDelayMs(attempts)
    )
    return () => clearTimeout(timer)
  }, [enabled, attempts])
}
