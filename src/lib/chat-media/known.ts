/**
 * What was learned about the files replies name, remembered between app
 * starts: whether they were there, which version, and how large a picture or
 * video is drawn. A chat opened again then shows its cards at once and at the
 * height they end up with, instead of growing as the answers come in, and with
 * the server away a file is still known by the version a kept copy goes by.
 *
 * Only a first guess: a file is asked about again when its reply shows.
 */

import { getActiveRemoteConnectionId, isDesktop } from "@/lib/transport"

export interface KnownFile {
  /** Null when it is not known; so is a file that was gone. */
  size: number | null
  modifiedMs: number | null
  /** It was not there when last asked about. */
  gone: boolean
  /** Pixels, once it was drawn. */
  width: number | null
  height: number | null
  /** Seconds, for a video. */
  duration: number | null
}

const STORAGE_KEY = "codeg.chat-media.v1"
/** The files used last; a few hundred replies' worth. */
const KNOWN_MAX = 600
const SAVE_DELAY_MS = 1500

/** `[size, modifiedMs, gone, width, height, duration]`, kept short. */
type StoredFile = [
  number | null,
  number | null,
  0 | 1,
  number | null,
  number | null,
  number | null,
]

let files: Map<string, KnownFile> | null = null
let saveTimer: ReturnType<typeof setTimeout> | null = null

/** The machine a path is on: the same path is another file elsewhere. */
function keyOf(path: string): string {
  const remote = getActiveRemoteConnectionId()
  const machine = remote !== null ? `r${remote}` : isDesktop() ? "l" : "w"
  return `${machine}:${path}`
}

const numberOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null

/** A window closed right after something was learned keeps it too. */
function saveOnLeave(): void {
  if (saveTimer === null) return
  clearTimeout(saveTimer)
  save()
}

function load(): Map<string, KnownFile> {
  if (files) return files
  files = new Map()
  window.addEventListener("pagehide", saveOnLeave)
  try {
    const stored: unknown = JSON.parse(
      localStorage.getItem(STORAGE_KEY) ?? "[]"
    )
    if (Array.isArray(stored)) {
      for (const entry of stored) {
        if (!Array.isArray(entry) || typeof entry[0] !== "string") continue
        const value = entry[1]
        if (!Array.isArray(value)) continue
        files.set(entry[0], {
          size: numberOrNull(value[0]),
          modifiedMs: numberOrNull(value[1]),
          gone: value[2] === 1,
          width: numberOrNull(value[3]),
          height: numberOrNull(value[4]),
          duration: numberOrNull(value[5]),
        })
      }
    }
  } catch {
    // No storage, or not what this wrote: nothing is known yet.
  }
  return files
}

function save(): void {
  saveTimer = null
  if (!files) return
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(
        [...files].map(([key, file]): [string, StoredFile] => [
          key,
          [
            file.size,
            file.modifiedMs,
            file.gone ? 1 : 0,
            file.width,
            file.height,
            file.duration,
          ],
        ])
      )
    )
  } catch {
    // Full, or not allowed: the facts last as long as this window.
  }
}

export function knownFile(path: string): KnownFile | null {
  return load().get(keyOf(path)) ?? null
}

/** Remember what is new about a file; what is not given stays. */
export function noteKnownFile(path: string, facts: Partial<KnownFile>): void {
  const known = load()
  const key = keyOf(path)
  const before = known.get(key)
  const next: KnownFile = {
    size: null,
    modifiedMs: null,
    gone: false,
    width: null,
    height: null,
    duration: null,
    ...before,
    ...facts,
  }
  // The most recent last: the oldest go first when there are too many.
  known.delete(key)
  known.set(key, next)
  while (known.size > KNOWN_MAX) known.delete(known.keys().next().value!)
  const same =
    before !== undefined &&
    (Object.keys(next) as (keyof KnownFile)[]).every(
      (field) => before[field] === next[field]
    )
  if (!same) saveTimer ??= setTimeout(save, SAVE_DELAY_MS)
}

/** Test-only: forget everything, or only what is held in memory. */
export function resetKnownFilesForTests({ stored = true } = {}): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer)
    if (!stored) save()
  }
  saveTimer = null
  files = null
  if (stored) localStorage.removeItem(STORAGE_KEY)
}
