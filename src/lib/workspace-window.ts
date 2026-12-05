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
 *
 * Which tab set a window shows can change while it is open: a window switches
 * between the server's SPACES in place. The set on screen is a `TabSetRef`:
 *
 *   - `default`: the server's Default space, the set every client has always
 *     synced (`list/save_opened_tabs`). Records under `{serverKey}`.
 *   - `space`: a named space of the server (`list/save_space_tabs`). Records
 *     under `{serverKey}:s{id}`.
 *   - `loose`: an extra window's own untitled set, kept on this device as
 *     before. Records under `{serverKey}:w{n}`.
 *
 * A window starts on its natural set (primary: Default, extra: loose) unless
 * its URL names one (`?space=`), and `setCurrentTabSet` moves it.
 */

import { getActiveRemoteConnectionId } from "@/lib/transport"

/** URL query parameter that names an extra window. */
export const WINDOW_ID_PARAM = "win"

/** URL query parameter that names the space a window shows: a space id, or
 *  `default` for the Default space. Absent: the window's natural set. */
export const SPACE_PARAM = "space"
export const DEFAULT_SPACE_PARAM = "default"

/** The tab set a window shows (see the module comment). */
export type TabSetRef =
  | { kind: "default" }
  | { kind: "space"; spaceId: number }
  | { kind: "loose"; windowId: number }

export interface WorkspaceWindowSlot {
  /** Null for the server's primary window. */
  windowId: number | null
}

let cachedWindowId: number | null | undefined
let currentTabSetRef: TabSetRef | undefined
const tabSetListeners = new Set<() => void>()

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

/** The record scope of the named space `spaceId` of `serverKey`. */
export function spaceScope(serverKey: string, spaceId: number): string {
  return `${serverKey}:s${spaceId}`
}

/** A space id as the URL carries it (same spelling rules as a window id). */
export function parseSpaceId(raw: string | null | undefined): number | null {
  return parseWindowId(raw)
}

function initialTabSet(): TabSetRef {
  const windowId = currentWindowId()
  const raw = readSearch()?.get(SPACE_PARAM)
  if (raw === DEFAULT_SPACE_PARAM) return { kind: "default" }
  const spaceId = parseSpaceId(raw)
  if (spaceId != null) return { kind: "space", spaceId }
  return windowId != null ? { kind: "loose", windowId } : { kind: "default" }
}

/** The tab set this window shows now. */
export function currentTabSet(): TabSetRef {
  if (currentTabSetRef === undefined) currentTabSetRef = initialTabSet()
  return currentTabSetRef
}

export function sameTabSet(a: TabSetRef, b: TabSetRef): boolean {
  return tabSetKey(a) === tabSetKey(b)
}

/** A short stable name of a tab set within its server: `default`, `s{id}`,
 *  `w{n}`. */
export function tabSetKey(ref: TabSetRef): string {
  switch (ref.kind) {
    case "default":
      return "default"
    case "space":
      return `s${ref.spaceId}`
    case "loose":
      return `w${ref.windowId}`
  }
}

/** Where `ref`'s device-local records live. */
export function tabSetScope(
  ref: TabSetRef,
  serverKey: string = currentServerKey()
): string {
  switch (ref.kind) {
    case "default":
      return serverKey
    case "space":
      return spaceScope(serverKey, ref.spaceId)
    case "loose":
      return scopeFor(serverKey, ref.windowId)
  }
}

/**
 * Move this window to another tab set. Only the tab store's in-place reload
 * calls this (`reloadTabSet`): everything keyed by the scope must be read
 * again after it. Returns false when `ref` is the set already on screen.
 */
export function setCurrentTabSet(ref: TabSetRef): boolean {
  if (sameTabSet(currentTabSet(), ref)) return false
  currentTabSetRef = ref
  for (const listener of [...tabSetListeners]) listener()
  return true
}

/** Listen to the window moving to another tab set. */
export function subscribeTabSet(listener: () => void): () => void {
  tabSetListeners.add(listener)
  return () => {
    tabSetListeners.delete(listener)
  }
}

/** The scope of the tab set on screen. */
export function currentScope(): string {
  return tabSetScope(currentTabSet())
}

/** The scope this window was opened with: its loose set's for an extra window
 *  (kept while it shows a space, so it can go back), the server key for a
 *  primary one. */
export function windowHomeScope(): string {
  return scopeFor(currentServerKey(), currentWindowId())
}

/** The scope a key was written for, read back: `{serverKey}`,
 *  `{serverKey}:w{n}` or `{serverKey}:s{id}`. */
export function parseScope(scope: string): {
  serverKey: string
  windowId: number | null
  spaceId: number | null
} | null {
  const match =
    /^(local|remote-\d+)(?::(?:w([1-9]\d{0,9})|s([1-9]\d{0,9})))?$/.exec(scope)
  if (!match) return null
  return {
    serverKey: match[1],
    windowId: match[2] != null ? parseWindowId(match[2]) : null,
    spaceId: match[3] != null ? parseSpaceId(match[3]) : null,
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

/** Test-only: forget the id read from the URL (and the tab set picked from
 *  it); `tabSet` starts the window on another set. */
export function __resetWorkspaceWindowForTests(
  windowId?: number | null,
  tabSet?: TabSetRef
) {
  cachedWindowId = windowId === undefined ? undefined : windowId
  currentTabSetRef = tabSet
}
