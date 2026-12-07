/**
 * When each of the server's spaces was last in front on this device: shown
 * in a window the user is in (the window moved to it, or came back to the
 * front showing it). A session that is a tab of two spaces opens in the one
 * of them he was in last (`open-session-in-space`).
 *
 * Kept per server, in localStorage, shared by every window of the device: a
 * write starts from what is stored, so another window's later visit is kept.
 * A window's untitled set is no space and is never recorded. Bounded: a
 * space deleted long ago drops off with the oldest entries.
 */

import { useEffect } from "react"

import {
  currentServerKey,
  currentTabSet,
  subscribeTabSet,
  tabSetKey,
  type TabSetRef,
} from "@/lib/workspace-window"

export const SPACE_RECENCY_KEY_PREFIX = "spaces:shown-at:v1"

/** The most sets kept per server. */
export const SPACE_RECENCY_LIMIT = 64

/** Tab set key (`default`, `s{id}`) → when it was last in front (ms). */
export type SpaceRecency = Readonly<Record<string, number>>

const EMPTY: SpaceRecency = Object.freeze({})

export function spaceRecencyKey(
  serverKey: string = currentServerKey()
): string {
  return `${SPACE_RECENCY_KEY_PREFIX}:${serverKey}`
}

function parse(raw: string | null): SpaceRecency {
  if (!raw) return EMPTY
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return EMPTY
    }
    const out: Record<string, number> = {}
    for (const [key, at] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof at === "number" && Number.isFinite(at)) out[key] = at
    }
    return out
  } catch {
    return EMPTY
  }
}

/** The stored record of `serverKey` (empty when unreadable). */
export function readSpaceRecency(
  serverKey: string = currentServerKey()
): SpaceRecency {
  try {
    return parse(localStorage.getItem(spaceRecencyKey(serverKey)))
  } catch {
    return EMPTY
  }
}

/** `ref` is in front now (or at `at`). A loose set is no space: ignored. */
export function noteSpaceShown(ref: TabSetRef, at: number = Date.now()): void {
  if (ref.kind === "loose") return
  const serverKey = currentServerKey()
  const key = tabSetKey(ref)
  const stored = readSpaceRecency(serverKey)
  if ((stored[key] ?? -Infinity) >= at) return
  const entries = Object.entries({ ...stored, [key]: at })
    .sort((a, b) => b[1] - a[1])
    .slice(0, SPACE_RECENCY_LIMIT)
  try {
    localStorage.setItem(
      spaceRecencyKey(serverKey),
      JSON.stringify(Object.fromEntries(entries))
    )
  } catch {
    /* storage full or unavailable: the bar's order decides instead */
  }
}

function windowInFront(): boolean {
  return typeof document !== "undefined" && document.hasFocus()
}

/**
 * Record the set this window shows whenever it is in front: as the window
 * moves to it, and as the window comes back to the front. Off against a
 * server without spaces.
 */
export function useRecordSpaceRecency(enabled: boolean): void {
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return
    const note = () => noteSpaceShown(currentTabSet())
    if (windowInFront()) note()
    // A move is the user's (a dot, a key, a swipe, a session opened in its
    // space), whether or not the window has the focus yet.
    const offSet = subscribeTabSet(note)
    window.addEventListener("focus", note)
    return () => {
      offSet()
      window.removeEventListener("focus", note)
    }
  }, [enabled])
}
