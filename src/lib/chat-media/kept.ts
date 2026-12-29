/**
 * The copies of a remote's files kept on this Mac (Rust `commands::kept_media`),
 * for a remote-workspace window of the desktop app. Everywhere else the files
 * are on the disk already, or there is no disk to keep them on.
 */

import { getActiveRemoteConnectionId } from "@/lib/transport"
import { isRemoteDesktopWindow } from "@/lib/platform"
import type { KeptVersion } from "@/lib/workspace-media"

export interface KeptState {
  size: number
  modifiedMs: number
  /** All of it is on this Mac. */
  whole: boolean
  heldBytes: number
}

/** Files over this are played but not kept (Rust `KEPT_FILE_MAX_BYTES`). */
const KEPT_FILE_MAX_BYTES = 1024 * 1024 * 1024
/** A file up to this size is fetched to the end once it was opened. */
export const KEEP_WHOLE_MAX_BYTES = 25 * 1024 * 1024

/** What the app answered about keeping copies; null before it was asked. */
let supported: boolean | null = null
let asking: Promise<boolean> | null = null

/**
 * Whether this window keeps copies. The interface can be newer than the app
 * around it (they are released apart), and an app without the store has none
 * of its commands: files then come from the server each time.
 */
export function keepsCopies(): boolean {
  return isRemoteDesktopWindow() && supported !== false
}

/** The same, once the app was asked. */
export async function canKeepCopies(): Promise<boolean> {
  if (!isRemoteDesktopWindow()) return false
  asking ??= invoke("kept_media_state", {
    connectionId: getActiveRemoteConnectionId(),
    path: "",
  }).then(
    () => true,
    (error) => !isMissingCommand(error)
  )
  supported = await asking
  return supported
}

/** Tauri refuses a command it doesn't know with a sentence naming it; the
 *  app's own errors are objects. */
function isMissingCommand(error: unknown): boolean {
  return typeof error === "string" && error.includes("kept_media_state")
}

export function resetKeptSupportForTests(): void {
  supported = null
  asking = null
}

/** The version of `path` a copy can be kept of; null when it is not known. */
export function keepable(
  path: string,
  size: number | null,
  modifiedMs: number | null
): KeptVersion | null {
  return size !== null &&
    size > 0 &&
    size <= KEPT_FILE_MAX_BYTES &&
    modifiedMs !== null
    ? { path, size, modifiedMs }
    : null
}

async function invoke<T>(
  command: string,
  args: Record<string, unknown>
): Promise<T> {
  const core = await import("@tauri-apps/api/core")
  return core.invoke<T>(command, args)
}

const file = (version: KeptVersion) => ({
  connectionId: getActiveRemoteConnectionId(),
  ...version,
})

/** What is kept of this version. */
export async function keptState(version: KeptVersion): Promise<KeptState> {
  const state = await invoke<KeptState | null>(
    "kept_media_state",
    file(version)
  )
  return (
    state ?? {
      size: version.size,
      modifiedMs: version.modifiedMs,
      whole: false,
      heldBytes: 0,
    }
  )
}

/** The newest version of `path` that is kept whole: for a file whose machine
 *  can't be asked which one is current. */
export async function newestKept(path: string): Promise<KeptVersion | null> {
  const state = await invoke<KeptState | null>("kept_media_state", {
    connectionId: getActiveRemoteConnectionId(),
    path,
  })
  return state ? { path, size: state.size, modifiedMs: state.modifiedMs } : null
}

/** The whole file as base64, fetched and kept first if it isn't yet. */
export function loadKept(
  version: KeptVersion,
  maxBytes: number
): Promise<string> {
  return invoke("kept_media_load", { file: file(version), maxBytes })
}

/** Fetch what is missing of a video, through the capability it played from. */
export function fillKept(
  version: KeptVersion,
  token: string
): Promise<boolean> {
  return invoke("kept_media_fill", { file: file(version), token })
}

/**
 * Look in Downloads for a delivered copy, and keep it. Only on a click: macOS
 * may ask whether the app may read the folder.
 */
export function findDelivered(version: KeptVersion): Promise<boolean> {
  return invoke("kept_media_find_delivered", { file: file(version) })
}

export function saveKept(
  version: KeptVersion,
  savePath: string
): Promise<void> {
  return invoke("kept_media_save", { file: file(version), savePath })
}
