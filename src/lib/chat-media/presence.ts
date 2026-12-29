/**
 * Whether the files replies name are there, asked of the machine the session
 * runs on (`stat_paths`) in batches and remembered: a card shows only for a
 * file that exists, and a path is a link only if it opens something.
 *
 * Only what is drawn near the view asks. Nothing polls: an answer that has
 * gone stale is renewed when its path is drawn again, one that could not be
 * had for want of a connection when the connection is back.
 */

import { useCallback, useSyncExternalStore } from "react"

import { statPaths, type PathStat } from "@/lib/api"
import { extractAppCommandError } from "@/lib/app-error"
import { onTransportReady, onTransportReconnect } from "@/lib/platform"
import { mediaDirectory, mediaFormat } from "./formats"
import { canKeepCopies, newestKept } from "./kept"
import { knownFile, noteKnownFile } from "./known"
import { measurePictures } from "./measure"

export type FileFact =
  | {
      state: "present"
      size: number | null
      modifiedMs: number | null
    }
  | { state: "missing" }
  /** The machine can't be reached, and the file was never asked about. */
  | { state: "away" }
  /** It could not say (outside the path rules, an older server). */
  | { state: "unsure" }

/** What an absolute path may be looked for under, besides its own folder. */
export interface FileRoots {
  folder?: string | null
  home?: string | null
}

const PRESENT_MS = 10 * 60 * 1000
const MISSING_MS = 30 * 1000
const UNSURE_MS = 60 * 1000
/** Rows mounting together ask together. */
const GATHER_MS = 25
/** The server's caps per request. */
const BATCH_PATHS = 200
const BATCH_ROOTS = 32
const FACTS_MAX = 4000

interface PresenceDeps {
  stat: (paths: string[], roots: string[]) => Promise<PathStat[]>
  /** The version of a file kept on this Mac, for when the machine can't be
   *  asked. */
  kept: (path: string) => Promise<{ size: number; modifiedMs: number } | null>
  /** Note the sizes of pictures that are there, before they are told of. */
  measure: (files: readonly PathStat[]) => Promise<void>
  now: () => number
  /** Calls back when a connection that was lost is there again. */
  onReconnect: (callback: () => void) => void
}

const NO_SUCH_CALL = /\bHTTP (?:4\d\d|501)\b/

/** Whether a call failed because the machine could not be reached, rather
 *  than because of what was asked. */
export function isAwayError(error: unknown): boolean {
  const appError = extractAppCommandError(error)
  if (appError) {
    // An answer without codeg's own body comes as a network error too: one
    // that says the call does not exist was given by a machine that is there.
    return (
      appError.code === "network_error" && !NO_SUCH_CALL.test(appError.message)
    )
  }
  if (error instanceof TypeError) return true
  return error instanceof Error && error.message === "Request timed out"
}

const inside = (path: string, root: string) =>
  root === "/" || path.startsWith(root.endsWith("/") ? root : `${root}/`)

/**
 * Requests of at most {@link BATCH_PATHS} paths and {@link BATCH_ROOTS} roots.
 * Paths on another volume go apart: one that no longer answers would hold up
 * every path asked about with it. Exported for unit tests.
 */
export function statBatches(
  wanted: ReadonlyMap<string, readonly string[]>
): { paths: string[]; roots: string[] }[] {
  const batches: { paths: string[]; roots: string[] }[] = []
  const filling = new Map<string, { paths: string[]; roots: string[] }>()
  for (const [path, roots] of wanted) {
    const volume = /^\/Volumes\/[^/]+/.exec(path)?.[0] ?? ""
    let batch = filling.get(volume)
    const more = roots.filter((root) => !batch?.roots.includes(root))
    if (
      !batch ||
      batch.paths.length >= BATCH_PATHS ||
      batch.roots.length + more.length > BATCH_ROOTS
    ) {
      batch = { paths: [], roots: [] }
      batches.push(batch)
      filling.set(volume, batch)
      more.splice(0, more.length, ...roots)
    }
    batch.paths.push(path)
    batch.roots.push(...more)
  }
  return batches
}

export function createFilePresence(deps: PresenceDeps) {
  const facts = new Map<string, { fact: FileFact; at: number }>()
  const queued = new Map<string, readonly string[]>()
  const asking = new Map<string, Promise<void>>()
  const listeners = new Map<string, Set<() => void>>()
  /** The roots each path was asked with, to ask again after a reconnect. */
  const rootsOf = new Map<string, readonly string[]>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let gathering: { promise: Promise<void>; done: () => void } | null = null
  let watchingLink = false
  let unsupported = false
  /** The last question found no one there. */
  let isAway = false

  const read = (path: string): { fact: FileFact; at: number } | null => {
    const entry = facts.get(path)
    if (entry) return entry
    const known = knownFile(path)
    if (!known || (!known.gone && known.size === null)) return null
    // From an earlier start: shown at once, and asked about again.
    const seeded = {
      fact: known.gone
        ? ({ state: "missing" } as const)
        : ({
            state: "present",
            size: known.size,
            modifiedMs: known.modifiedMs,
          } as const),
      at: -Infinity,
    }
    facts.set(path, seeded)
    return seeded
  }

  const record = (path: string, fact: FileFact) => {
    const before = facts.get(path)?.fact
    const same =
      before?.state === fact.state &&
      (fact.state !== "present" ||
        (before.state === "present" &&
          before.size === fact.size &&
          before.modifiedMs === fact.modifiedMs))
    facts.delete(path)
    facts.set(path, { fact: same ? before : fact, at: deps.now() })
    while (facts.size > FACTS_MAX) facts.delete(facts.keys().next().value!)
    if (mediaFormat(path)) {
      if (fact.state === "present") {
        noteKnownFile(path, {
          size: fact.size,
          modifiedMs: fact.modifiedMs,
          gone: false,
        })
      } else if (fact.state === "missing") {
        noteKnownFile(path, { gone: true })
      }
    }
    if (!same) for (const listener of listeners.get(path) ?? []) listener()
  }

  const settle = (path: string, answer: PathStat | undefined) => {
    if (!answer?.allowed || answer.exists === null) {
      record(path, { state: "unsure" })
    } else if (!answer.exists || !answer.isFile) {
      record(path, { state: "missing" })
    } else {
      record(path, {
        state: "present",
        size: answer.size,
        modifiedMs: answer.modifiedMs,
      })
    }
  }

  const askAgainAway = () => {
    for (const [path, { fact }] of facts) {
      if (fact.state !== "away") continue
      if (listeners.has(path)) queue(path, rootsOf.get(path) ?? [])
      else facts.delete(path)
    }
  }

  const ask = async (batch: { paths: string[]; roots: string[] }) => {
    try {
      const answers = await deps.stat(batch.paths, batch.roots)
      isAway = false
      const byPath = new Map(answers.map((answer) => [answer.path, answer]))
      await deps
        .measure(answers.filter((answer) => answer.isFile))
        .catch(() => {})
      for (const path of batch.paths) settle(path, byPath.get(path))
    } catch (error) {
      const away = isAwayError(error)
      isAway = away
      if (!away && isUnsupportedError(error)) unsupported = true
      if (away && !watchingLink) {
        watchingLink = true
        deps.onReconnect(askAgainAway)
      }
      await Promise.all(
        batch.paths.map(async (path) => {
          if (!away) return record(path, { state: "unsure" })
          // What was known to be there still is, as far as anyone can tell;
          // so is what a copy was kept of.
          const known = facts.get(path)?.fact
          if (known?.state === "present") return record(path, known)
          const kept = mediaFormat(path)
            ? await deps.kept(path).catch(() => null)
            : null
          record(
            path,
            kept
              ? {
                  state: "present",
                  size: kept.size,
                  modifiedMs: kept.modifiedMs,
                }
              : { state: "away" }
          )
        })
      )
    }
  }

  const flush = () => {
    timer = null
    const wanted = new Map(queued)
    queued.clear()
    const finished = gathering
    gathering = null
    const done = Promise.all(statBatches(wanted).map(ask)).then(() => {
      for (const path of wanted.keys()) asking.delete(path)
      finished?.done()
    })
    for (const path of wanted.keys()) asking.set(path, done)
  }

  const queue = (path: string, roots: readonly string[]): Promise<void> => {
    const running = asking.get(path)
    if (running) return running
    queued.set(path, roots)
    if (!gathering) {
      let done = () => {}
      const promise = new Promise<void>((resolve) => (done = resolve))
      gathering = { promise, done }
    }
    timer ??= setTimeout(flush, GATHER_MS)
    return gathering.promise
  }

  const rootsFor = (path: string, roots: FileRoots): string[] => {
    const out = [mediaDirectory(path)]
    for (const root of [roots.folder, roots.home]) {
      if (root?.startsWith("/") && inside(path, root) && !out.includes(root)) {
        out.push(root)
      }
    }
    return out
  }

  const isStale = (entry: { fact: FileFact; at: number }) => {
    const age = deps.now() - entry.at
    switch (entry.fact.state) {
      case "present":
        return age > PRESENT_MS
      case "missing":
        return age > MISSING_MS
      default:
        return age > UNSURE_MS
    }
  }

  return {
    /** What is known about `path`; null when it was never asked about. */
    get: (path: string): FileFact | null => read(path)?.fact ?? null,

    /** Ask about `path` soon, unless the answer at hand is recent. */
    want(path: string, roots: FileRoots = {}): void {
      if (unsupported || asking.has(path) || queued.has(path)) return
      const entry = read(path)
      if (entry && !isStale(entry)) return
      const under = rootsFor(path, roots)
      rootsOf.set(path, under)
      void queue(path, under)
    },

    /** Ask about `path` now, whatever is known. */
    async refresh(
      path: string,
      roots: FileRoots = {}
    ): Promise<FileFact | null> {
      if (!unsupported) {
        const under = rootsFor(path, roots)
        rootsOf.set(path, under)
        await queue(path, under)
      }
      return read(path)?.fact ?? null
    },

    /** Whether the machine could not be reached when it was last asked. */
    isAway: (): boolean => isAway,

    subscribe(paths: readonly string[], listener: () => void): () => void {
      for (const path of paths) {
        let set = listeners.get(path)
        if (!set) listeners.set(path, (set = new Set()))
        set.add(listener)
      }
      return () => {
        for (const path of paths) {
          const set = listeners.get(path)
          set?.delete(listener)
          if (set?.size === 0) listeners.delete(path)
        }
      }
    },
  }
}

/** An older server without `stat_paths`: asking again would change nothing. */
function isUnsupportedError(error: unknown): boolean {
  const message =
    extractAppCommandError(error)?.message ??
    (error instanceof Error ? error.message : String(error))
  return /\b(?:404|405|501)\b|not implemented/i.test(message)
}

export const filePresence = createFilePresence({
  stat: (paths, roots) => statPaths(paths, roots),
  kept: async (path) => ((await canKeepCopies()) ? newestKept(path) : null),
  measure: measurePictures,
  now: () => Date.now(),
  onReconnect: (callback) => {
    onTransportReconnect(callback)
    onTransportReady(callback)
  },
})

/** What is known about one path, followed as it changes. Asking is the
 *  caller's: `filePresence.want`. */
export function useFileFact(path: string | null): FileFact | null {
  const subscribe = useCallback(
    (listener: () => void) =>
      path === null ? () => {} : filePresence.subscribe([path], listener),
    [path]
  )
  return useSyncExternalStore(
    subscribe,
    () => (path === null ? null : filePresence.get(path)),
    () => null
  )
}
