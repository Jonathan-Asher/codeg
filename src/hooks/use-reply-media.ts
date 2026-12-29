"use client"

import { useEffect, useMemo, useState, useSyncExternalStore } from "react"

import { useTranscriptRoot } from "@/components/ai-elements/markdown-local-image"
import {
  mentionsHome,
  replyMediaRefs,
  type MediaPathContext,
  type MediaRef,
} from "@/lib/chat-media/detect"
import {
  filePresence,
  type FileFact,
  type FileRoots,
} from "@/lib/chat-media/presence"
import { expandHomePath } from "@/lib/file-open-target"
import type { MessageTurn } from "@/lib/types"

/** One file under a reply. */
export interface ReplyMediaItem {
  ref: MediaRef
  /**
   * - `pending`: not known yet whether it is there. Its place is kept, so the
   *   answer doesn't move the text.
   * - `gone`: the reply wrote it, and it is not there any more.
   */
  state: "present" | "pending" | "away" | "gone"
  size: number | null
  modifiedMs: number | null
}

const NO_REFS: MediaRef[] = []

let homeFolder: string | null = null

/** The home folder of the session's machine, asked for once it is needed. */
export function useHomeFolder(needed: boolean): string | null {
  const [home, setHome] = useState(homeFolder)
  useEffect(() => {
    if (!needed || home !== null) return
    let current = true
    void expandHomePath("~").then((path) => {
      // Handed back as it was: the machine could not be asked.
      if (!path.startsWith("/")) return
      homeFolder = path
      if (current) setHome(path)
    })
    return () => {
      current = false
    }
  }, [needed, home])
  return home
}

/** The facts of several paths as one snapshot, the same until one changes. */
function createFactsStore(paths: readonly string[]) {
  let last: (FileFact | null)[] = []
  return {
    subscribe: (listener: () => void) =>
      filePresence.subscribe(paths, listener),
    read: () => {
      const next = paths.map((path) => filePresence.get(path))
      const same =
        next.length === last.length && next.every((f, i) => f === last[i])
      if (!same) last = next
      return last
    },
  }
}

/** What is known about each path, followed as it changes. */
function useFileFacts(paths: readonly string[]): readonly (FileFact | null)[] {
  const store = useMemo(() => createFactsStore(paths), [paths])
  return useSyncExternalStore(store.subscribe, store.read, store.read)
}

function itemOf(ref: MediaRef, fact: FileFact | null): ReplyMediaItem | null {
  const nothing = { size: null, modifiedMs: null }
  switch (fact?.state) {
    case undefined:
      return { ref, state: "pending", ...nothing }
    case "present":
      return {
        ref,
        state: "present",
        size: fact.size,
        modifiedMs: fact.modifiedMs,
      }
    case "away":
      return { ref, state: "away", ...nothing }
    case "missing":
      // Only a file the reply itself wrote is worth saying is gone.
      return ref.origin === "written"
        ? { ref, state: "gone", ...nothing }
        : null
    default:
      return null
  }
}

/** Ask about the files of a finished reply that is about to be drawn. */
export function askAboutReplyMedia(
  turns: readonly MessageTurn[],
  context: MediaPathContext
): void {
  for (const ref of replyMediaRefs(turns, context)) {
    filePresence.want(ref.path, context)
  }
}

/** The files a finished reply shows under its text. */
export function useReplyMedia(
  turns: readonly MessageTurn[] | undefined,
  complete: boolean
): { items: ReplyMediaItem[]; context: MediaPathContext } {
  const folder = useTranscriptRoot()
  const needsHome = useMemo(
    () => complete && turns !== undefined && mentionsHome(turns),
    [complete, turns]
  )
  const home = useHomeFolder(needsHome)
  const context = useMemo(() => ({ folder, home }), [folder, home])
  const refs = useMemo(
    () => (complete && turns ? replyMediaRefs(turns, context) : NO_REFS),
    [complete, turns, context]
  )
  const paths = useMemo(() => refs.map((ref) => ref.path), [refs])
  const facts = useFileFacts(paths)

  useEffect(() => {
    const roots: FileRoots = context
    for (const path of paths) filePresence.want(path, roots)
  }, [paths, context])

  const items = useMemo(
    () =>
      refs.flatMap((ref, i) => {
        const item = itemOf(ref, facts[i] ?? null)
        return item ? [item] : []
      }),
    [refs, facts]
  )
  return { items, context }
}
