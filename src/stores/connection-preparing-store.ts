/**
 * The views (by connection key, a tab id) holding their connect back while
 * they resolve what to connect to — a reopened conversation confirming its
 * session id with the server first (`preparing` in `useConnectionLifecycle`).
 * The session is opening, not disconnected: the status bar says so from that
 * hook, and the composer's connection heart reads this store to say the same
 * from the first frame of the view. Without it the heart showed the dimmed
 * "disconnected" until `connect()` itself started, a round trip or two later
 * (a space shown for the first time, a tab restored after a restart).
 */

import { create } from "zustand"

interface ConnectionPreparingState {
  /** How many mounted views hold each key's connect back (a view remounted
   *  by a reparent marks the key before its predecessor lets go of it). */
  holds: ReadonlyMap<string, number>
}

const NONE: ReadonlyMap<string, number> = new Map()

export const useConnectionPreparingStore = create<ConnectionPreparingState>()(
  () => ({ holds: NONE })
)

function adjust(key: string, by: 1 | -1) {
  const holds = useConnectionPreparingStore.getState().holds
  const count = (holds.get(key) ?? 0) + by
  const next = new Map(holds)
  if (count > 0) next.set(key, count)
  else next.delete(key)
  useConnectionPreparingStore.setState({ holds: next.size ? next : NONE })
}

/** A view holds `key`'s connect back from now on; returns the let-go. */
export function markConnectionPreparing(key: string): () => void {
  adjust(key, 1)
  let released = false
  return () => {
    if (released) return
    released = true
    adjust(key, -1)
  }
}

/** Whether a view is holding `key`'s connect back while it prepares it. */
export function useConnectionPreparing(key: string | null): boolean {
  return useConnectionPreparingStore(
    (s) => key != null && (s.holds.get(key) ?? 0) > 0
  )
}

/** Test seam. @internal */
export function __resetConnectionPreparingForTests(): void {
  useConnectionPreparingStore.setState({ holds: NONE })
}
