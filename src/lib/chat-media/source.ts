/**
 * Where a card gets a file's bytes from, in each kind of window:
 *
 * - a session on this Mac: the disk (a picture through `read_file_base64`, a
 *   video or audio file through `codeg-media://local`);
 * - a remote session in the desktop app: the copy kept on this Mac, else the
 *   server, which fills that copy;
 * - the web client: the server.
 */

import {
  downloadWorkspaceFile,
  openWorkspaceMediaStream,
  readFileBase64,
  revokeWorkspaceMediaStream,
  WORKSPACE_DOWNLOAD_CANCELLED,
  type WorkspaceDownloadResult,
} from "@/lib/api"
import { getActiveRemoteConnectionId } from "@/lib/transport"
import {
  keepingSrc,
  keptMediaSrc,
  type KeptVersion,
} from "@/lib/workspace-media"
import { mediaDirectory, mediaFormat, mediaName } from "./formats"
import {
  canKeepCopies,
  fillKept,
  findDelivered,
  keepable,
  KEEP_WHOLE_MAX_BYTES,
  keptState,
  loadKept,
  saveKept,
} from "./kept"
import { noteKnownFile } from "./known"
import { filePresence, isAwayError } from "./presence"

/** Which version of a file is meant; nulls when the machine never said. */
export interface MediaVersion {
  size: number | null
  modifiedMs: number | null
}

export type MediaFailure =
  /** The other computer can't be reached, and nothing is kept here. */
  | "away"
  /** It is there, and could not be read. */
  | "failed"

export function mediaFailure(error: unknown): MediaFailure {
  return error instanceof MediaAwayError || isAwayError(error)
    ? "away"
    : "failed"
}

class MediaAwayError extends Error {
  constructor() {
    super("The other computer can't be reached")
    this.name = "MediaAwayError"
  }
}

/** Largest picture drawn in a reply. */
export const PICTURE_MAX_BYTES = 60 * 1024 * 1024

/**
 * The version of `path` to open in a remote window: the one given, else what
 * the machine says now (the newest kept here when it can't be asked). Null
 * when copies aren't kept, or the machine can't tell versions.
 */
async function versionToOpen(
  path: string,
  version: MediaVersion | null
): Promise<KeptVersion | null> {
  if (!(await canKeepCopies())) return null
  const known = version && keepable(path, version.size, version.modifiedMs)
  if (known) return known
  const fact = await filePresence.refresh(path)
  if (fact?.state === "present") {
    return keepable(path, fact.size, fact.modifiedMs)
  }
  if (fact?.state === "away") throw new MediaAwayError()
  return null
}

/** A whole file as base64: from the copy kept here where there is one. */
export async function readMediaBase64(
  path: string,
  maxBytes?: number,
  version: MediaVersion | null = null
): Promise<string> {
  const kept = await versionToOpen(path, version)
  if (!kept) {
    return maxBytes === undefined
      ? readFileBase64(path)
      : readFileBase64(path, maxBytes)
  }
  const limit = maxBytes ?? PICTURE_MAX_BYTES
  try {
    return await loadKept(kept, limit)
  } catch (error) {
    if (isAwayError(error)) throw error
    // Written again since it was asked about: read what is there now.
    const now = await filePresence.refresh(path)
    const current =
      now?.state === "present" ? keepable(path, now.size, now.modifiedMs) : null
    if (
      !current ||
      (current.size === kept.size && current.modifiedMs === kept.modifiedMs)
    ) {
      throw error
    }
    return loadKept(current, limit)
  }
}

// ── Pictures ─────────────────────────────────────────────────────────────────

export interface Picture {
  /** An object URL, valid while the picture is held. */
  url: string
  blob: Blob
}

interface PictureEntry {
  picture: Promise<Picture>
  hurry: () => void
  url: string | null
  bytes: number
  holders: number
}

/** Pictures no card holds any more, kept for the ones scrolled back to. */
const IDLE_PICTURES_MAX_BYTES = 48 * 1024 * 1024
/** At once over a line that is shared with the conversation, and off a disk. */
const REMOTE_LOADS = 2
const LOCAL_LOADS = 4

const pictures = new Map<string, PictureEntry>()

/** A place among the few loads that run at once. */
export interface LoadTurn {
  /** Resolves when the load may start. */
  ready: Promise<void>
  /** The user is waiting for this one: start it now, beside the others. */
  hurry: () => void
  /** The load is over, or no longer wanted. */
  done: () => void
}

let loading = 0
const waiting: (() => void)[] = []

export function takeLoadTurn(): LoadTurn {
  const limit =
    getActiveRemoteConnectionId() === null ? LOCAL_LOADS : REMOTE_LOADS
  let state: "waiting" | "running" | "over" = "waiting"
  let start = () => {}
  const ready = new Promise<void>((resolve) => (start = resolve))
  const run = () => {
    state = "running"
    loading += 1
    start()
  }
  const leaveQueue = () => {
    const at = waiting.indexOf(run)
    if (at >= 0) waiting.splice(at, 1)
  }
  if (loading < limit) run()
  else waiting.push(run)
  return {
    ready,
    hurry: () => {
      if (state !== "waiting") return
      leaveQueue()
      run()
    },
    done: () => {
      if (state === "over") return
      if (state === "waiting") {
        leaveQueue()
        start()
      } else {
        loading -= 1
      }
      state = "over"
      if (loading < limit) waiting.shift()?.()
    },
  }
}

function base64Blob(data: string, type: string): Blob {
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type })
}

function dropIdlePictures(): void {
  let idle = 0
  for (const entry of pictures.values()) {
    if (entry.holders === 0) idle += entry.bytes
  }
  for (const [key, entry] of pictures) {
    if (idle <= IDLE_PICTURES_MAX_BYTES) break
    if (entry.holders > 0 || entry.url === null) continue
    pictures.delete(key)
    idle -= entry.bytes
    URL.revokeObjectURL(entry.url)
  }
}

const pictureKey = (path: string, version: MediaVersion) =>
  `${path}\n${version.size}\n${version.modifiedMs}`

/** Whether a picture is in memory: drawn without a wait. */
export function hasPicture(path: string, version: MediaVersion): boolean {
  return (pictures.get(pictureKey(path, version))?.url ?? null) !== null
}

/**
 * Hold a picture's bytes for as long as it is drawn. The same picture drawn
 * twice is read once; let go of, it stays a while for a card scrolled back to.
 */
export function holdPicture(
  path: string,
  version: MediaVersion,
  { urgent = false }: { urgent?: boolean } = {}
): { picture: Promise<Picture>; release: () => void } {
  const key = pictureKey(path, version)
  let entry = pictures.get(key)
  if (!entry) {
    const turn = takeLoadTurn()
    const load = async (): Promise<Picture> => {
      await turn.ready
      try {
        const data = await readMediaBase64(path, PICTURE_MAX_BYTES, version)
        const blob = base64Blob(data, mediaFormat(path)?.mime ?? "image/png")
        created.bytes = blob.size
        created.url = URL.createObjectURL(blob)
        return { url: created.url, blob }
      } finally {
        turn.done()
      }
    }
    const created: PictureEntry = {
      picture: load(),
      hurry: turn.hurry,
      url: null,
      bytes: 0,
      holders: 0,
    }
    entry = created
    created.picture.catch(() => {
      // Asked for again the next time it is drawn.
      if (pictures.get(key) === created) pictures.delete(key)
    })
  } else {
    pictures.delete(key)
  }
  pictures.set(key, entry)
  const held = entry
  held.holders += 1
  if (urgent) held.hurry()
  let released = false
  return {
    picture: held.picture,
    release: () => {
      if (released) return
      released = true
      held.holders -= 1
      dropIdlePictures()
    },
  }
}

// ── Videos and audio ─────────────────────────────────────────────────────────

export interface MediaStream {
  src: string
  size: number
  /**
   * It was played, and the player needs no more of it for now: fetch what is
   * still missing of its copy, so it opens offline from here on. A large file
   * only once it was watched to the end.
   */
  keep: (watched: { ended: boolean }) => void
  /** Done with it. A copy being finished is finished first. */
  close: () => void
}

async function tauriConvertFileSrc() {
  return (await import("@tauri-apps/api/core")).convertFileSrc
}

export async function openMediaStream(
  path: string,
  version: MediaVersion | null = null
): Promise<MediaStream> {
  const directory = mediaDirectory(path)
  const name = mediaName(path)
  const kept = await versionToOpen(path, version)
  if (!kept) {
    const stream = await openWorkspaceMediaStream(directory, name)
    return {
      src: stream.src,
      size: stream.size,
      keep: () => {},
      close: () =>
        void revokeWorkspaceMediaStream(stream.token).catch(() => {}),
    }
  }

  const connection = getActiveRemoteConnectionId()!
  const fromCopy = async (): Promise<MediaStream> => ({
    src: keptMediaSrc(kept, connection, await tauriConvertFileSrc()),
    size: kept.size,
    keep: () => {},
    close: () => {},
  })
  const state = await keptState(kept)
  if (state.whole) return fromCopy()

  let stream: Awaited<ReturnType<typeof openWorkspaceMediaStream>>
  try {
    stream = await openWorkspaceMediaStream(directory, name)
  } catch (error) {
    // What was fetched of it still plays: the first frame, often more.
    if (isAwayError(error) && state.heldBytes > 0) return fromCopy()
    throw error
  }
  const revoke = () =>
    void revokeWorkspaceMediaStream(stream.token).catch(() => {})
  if (stream.size !== kept.size) {
    // Written again since it was asked about: play the file as it is now.
    // Its copy starts the next time, by its new version.
    void filePresence.refresh(path)
    return {
      src: stream.src,
      size: stream.size,
      keep: () => {},
      close: revoke,
    }
  }
  let finishing: Promise<unknown> | null = null
  return {
    src: keepingSrc(stream.src, kept),
    size: kept.size,
    keep: ({ ended }) => {
      if (!ended && kept.size > KEEP_WHOLE_MAX_BYTES) return
      finishing ??= fillKept(kept, stream.token).catch(() => {
        finishing = null
      })
    },
    close: () => {
      if (finishing) void finishing.finally(revoke)
      else revoke()
    },
  }
}

// ── Actions ──────────────────────────────────────────────────────────────────

/** Look for a delivered copy of a file that can't be fetched; true when one
 *  was found, and the file opens from now on. Only on a click. */
export async function lookForDelivered(
  path: string,
  version: MediaVersion | null
): Promise<boolean> {
  if (!version || !(await canKeepCopies())) return false
  const wanted = keepable(path, version.size, version.modifiedMs)
  return wanted ? findDelivered(wanted) : false
}

/** Save a remote file where the user chooses, off its kept copy where it is
 *  whole: with the server away too. */
export async function downloadMedia(
  path: string,
  version: MediaVersion | null
): Promise<WorkspaceDownloadResult> {
  const name = mediaName(path)
  const kept =
    version && (await canKeepCopies())
      ? keepable(path, version.size, version.modifiedMs)
      : null
  if (kept && (await keptState(kept).catch(() => null))?.whole) {
    const { save } = await import("@tauri-apps/plugin-dialog")
    const savePath = await save({ defaultPath: name })
    if (!savePath) return { status: WORKSPACE_DOWNLOAD_CANCELLED }
    await saveKept(kept, savePath)
    return { status: "done", savedPath: savePath, bytes: kept.size }
  }
  return downloadWorkspaceFile(mediaDirectory(path), name, name)
}

/** Remember how large a file is drawn, for the next time it is. */
export function noteMediaSize(
  path: string,
  size: { width: number; height: number; duration?: number }
): void {
  if (!(size.width > 0 && size.height > 0)) return
  noteKnownFile(path, {
    width: size.width,
    height: size.height,
    ...(size.duration !== undefined && Number.isFinite(size.duration)
      ? { duration: size.duration }
      : {}),
  })
}
