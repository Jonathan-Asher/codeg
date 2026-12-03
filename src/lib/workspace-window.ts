/**
 * Which workspace window this document is, and the keys its device-local
 * records live under.
 *
 * A workspace window is `(server, slot)`. The server is the local backend or
 * one saved remote connection. The slot is the server's PRIMARY window (`main`,
 * `remote-workspace-{id}`, or a browser tab opened without `?win=`) or an EXTRA
 * one, opened by "Move tab to new window" or a tab dragged out, and named by a
 * number drawn when it was made (`?win={n}`, labels `workspace-{n}` and
 * `remote-workspace-{id}-{n}`). The number is never reused, so a new window
 * cannot inherit a closed window's records.
 *
 * The primary window's tab set is the server's (synced with every client); an
 * extra window keeps its own on this device. See `tab-set-backend.ts`.
 */

import { getActiveRemoteConnectionId } from "@/lib/transport"

/** URL query parameter that names an extra window. */
export const WINDOW_ID_PARAM = "win"

export interface WorkspaceWindowSlot {
  /** Null for the server's primary window. */
  windowId: number | null
}

let cachedWindowId: number | null | undefined

function readSearch(): URLSearchParams | null {
  if (typeof window === "undefined") return null
  try {
    return new URLSearchParams(window.location.search)
  } catch {
    return null
  }
}

/** Parse a window id as the URL carries it: a positive integer, spelled the
 *  way `String(n)` spells it, and nothing else. */
export function parseWindowId(raw: string | null | undefined): number | null {
  if (raw == null || raw === "") return null
  if (!/^[1-9]\d{0,9}$/.test(raw)) return null
  const n = Number(raw)
  return Number.isSafeInteger(n) && n <= 0xffffffff ? n : null
}

/**
 * This window's extra-window id, or null for a primary window. Read once from
 * the URL and kept: a later URL rewrite (a deep link clearing its params) does
 * not move a live window to other records.
 */
export function currentWindowId(): number | null {
  if (cachedWindowId === undefined) {
    cachedWindowId = parseWindowId(readSearch()?.get(WINDOW_ID_PARAM))
  }
  return cachedWindowId
}

/** True in an extra window (one that keeps its tab set on this device). */
export function isExtraWorkspaceWindow(): boolean {
  return currentWindowId() != null
}

/** The remote connection this window works on, from the transport once it is
 *  bound, else from the URL (before `RemoteConnectionGate` has configured it —
 *  stores created at module load need the key already). */
export function currentRemoteConnectionId(): number | null {
  const bound = getActiveRemoteConnectionId()
  if (bound != null) return bound
  const raw = readSearch()?.get("remoteConnectionId")
  if (!raw) return null
  const id = Number(raw)
  return Number.isFinite(id) ? id : null
}

/** `local` or `remote-{id}`: which server's records a key belongs to. */
export function serverKeyFor(remoteConnectionId: number | null): string {
  return remoteConnectionId != null ? `remote-${remoteConnectionId}` : "local"
}

export function currentServerKey(): string {
  return serverKeyFor(currentRemoteConnectionId())
}

/** A window's record scope: the server key for its primary window, the server
 *  key and `w{n}` for an extra one. */
export function scopeFor(serverKey: string, windowId: number | null): string {
  return windowId == null ? serverKey : `${serverKey}:w${windowId}`
}

export function currentScope(): string {
  return scopeFor(currentServerKey(), currentWindowId())
}

/** The scope a key was written for, read back: `{serverKey}` or
 *  `{serverKey}:w{n}`. */
export function parseScope(
  scope: string
): { serverKey: string; windowId: number | null } | null {
  const match = /^(local|remote-\d+)(?::w([1-9]\d{0,9}))?$/.exec(scope)
  if (!match) return null
  return {
    serverKey: match[1],
    windowId: match[2] != null ? parseWindowId(match[2]) : null,
  }
}

/** Tauri label of the window `(remoteConnectionId, windowId)`. */
export function workspaceWindowLabel(
  remoteConnectionId: number | null,
  windowId: number | null
): string {
  if (remoteConnectionId == null) {
    return windowId == null ? "main" : `workspace-${windowId}`
  }
  return windowId == null
    ? `remote-workspace-${remoteConnectionId}`
    : `remote-workspace-${remoteConnectionId}-${windowId}`
}

/** The workspace window a Tauri label names, if it names one. */
export function parseWorkspaceWindowLabel(
  label: string
): { remoteConnectionId: number | null; windowId: number | null } | null {
  if (label === "main") return { remoteConnectionId: null, windowId: null }
  let match = /^workspace-([1-9]\d{0,9})$/.exec(label)
  if (match) {
    const windowId = parseWindowId(match[1])
    return windowId == null ? null : { remoteConnectionId: null, windowId }
  }
  match = /^remote-workspace-(0|[1-9]\d*)(?:-([1-9]\d{0,9}))?$/.exec(label)
  if (!match) return null
  const remoteConnectionId = Number(match[1])
  if (!Number.isSafeInteger(remoteConnectionId)) return null
  if (match[2] == null) return { remoteConnectionId, windowId: null }
  const windowId = parseWindowId(match[2])
  return windowId == null ? null : { remoteConnectionId, windowId }
}

/** Draw a new extra-window id (web; the desktop app draws its own in Rust). */
export function drawWindowId(): number {
  const buf = new Uint32Array(1)
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(buf)
  } else {
    buf[0] = Math.floor(Math.random() * 0xffffffff)
  }
  return buf[0] === 0 ? 1 : buf[0]
}

/** Test-only: forget the id read from the URL. */
export function __resetWorkspaceWindowForTests(windowId?: number | null) {
  cachedWindowId = windowId === undefined ? undefined : windowId
}
