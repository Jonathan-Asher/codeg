"use client"

/**
 * This app's "Same on all my servers" state: which groups are synced, and
 * which saves have not reached a server yet.
 *
 * In localStorage on purpose. The switch is a preference of this desktop app,
 * the one that holds the saved connections and does the copying, and every
 * window it opens — the local ones and the remote servers' — shares one
 * origin and so one localStorage. Nothing here is secret: a pending entry
 * names sections, never values, and the key is read again from this
 * machine's key store when the copy is retried.
 *
 * Same reactive plumbing as the other localStorage preferences: a custom
 * event for this window, the native `storage` event for the others.
 */

import { useSyncExternalStore } from "react"

import {
  SYNC_GROUPS,
  SYNC_GROUP_SECTIONS,
  groupOfSection,
  isSyncSection,
  type DictationKeyAction,
  type SyncGroupId,
  type SyncSectionId,
} from "./sections"

export const SYNC_STATE_KEY = "settings-sync:v1"
const SYNC_STATE_EVENT = "codeg:settings-sync-changed"

/** Saves a server has not taken yet, per saved connection id. */
export interface PendingSync {
  sections: SyncSectionId[]
  /** What the missed save did to the dictation key, when it did anything. */
  dictationKey?: Exclude<DictationKeyAction, "skip">
}

export interface SettingsSyncState {
  synced: Partial<Record<SyncGroupId, boolean>>
  pending: Record<string, PendingSync>
}

const EMPTY: SettingsSyncState = { synced: {}, pending: {} }

/** Normalize a stored value; anything damaged reads as nothing. */
export function parseSyncState(raw: unknown): SettingsSyncState {
  if (!raw || typeof raw !== "object") return EMPTY
  const value = raw as Record<string, unknown>
  const synced: SettingsSyncState["synced"] = {}
  if (value.synced && typeof value.synced === "object") {
    for (const group of SYNC_GROUPS) {
      if ((value.synced as Record<string, unknown>)[group] === true) {
        synced[group] = true
      }
    }
  }
  const pending: SettingsSyncState["pending"] = {}
  if (value.pending && typeof value.pending === "object") {
    for (const [id, entry] of Object.entries(
      value.pending as Record<string, unknown>
    )) {
      if (!/^\d+$/.test(id) || !entry || typeof entry !== "object") continue
      const { sections, dictationKey } = entry as Record<string, unknown>
      const list = Array.isArray(sections)
        ? [...new Set(sections.filter(isSyncSection))]
        : []
      if (list.length === 0) continue
      pending[id] = {
        sections: list,
        ...(dictationKey === "copy" || dictationKey === "remove"
          ? { dictationKey }
          : {}),
      }
    }
  }
  return { synced, pending }
}

let cachedRaw: string | null | undefined
let cachedState: SettingsSyncState = EMPTY

function readRaw(): string | null {
  try {
    return window.localStorage.getItem(SYNC_STATE_KEY)
  } catch {
    return null
  }
}

/** The current state; the same object until the stored value changes. */
export function readSyncState(): SettingsSyncState {
  if (typeof window === "undefined") return EMPTY
  const raw = readRaw()
  if (raw === cachedRaw) return cachedState
  cachedRaw = raw
  try {
    cachedState = raw ? parseSyncState(JSON.parse(raw)) : EMPTY
  } catch {
    cachedState = EMPTY
  }
  return cachedState
}

function writeSyncState(next: SettingsSyncState) {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(SYNC_STATE_KEY, JSON.stringify(next))
  } catch {
    // Storage unavailable: the switch still works for this window's saves.
  }
  window.dispatchEvent(new Event(SYNC_STATE_EVENT))
}

function update(change: (state: SettingsSyncState) => SettingsSyncState) {
  writeSyncState(change(readSyncState()))
}

export function subscribeSyncState(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SYNC_STATE_KEY) listener()
  }
  window.addEventListener(SYNC_STATE_EVENT, listener)
  window.addEventListener("storage", onStorage)
  return () => {
    window.removeEventListener(SYNC_STATE_EVENT, listener)
    window.removeEventListener("storage", onStorage)
  }
}

export function useSyncState(): SettingsSyncState {
  return useSyncExternalStore(subscribeSyncState, readSyncState, () => EMPTY)
}

export function isGroupSynced(group: SyncGroupId): boolean {
  return readSyncState().synced[group] === true
}

export function isSectionSynced(section: SyncSectionId): boolean {
  return isGroupSynced(groupOfSection(section))
}

/** Turning a group off also forgets its unsent saves: nothing is owed any
 *  more once the user no longer wants that setting shared. */
export function setGroupSynced(group: SyncGroupId, synced: boolean) {
  update((state) => {
    const next: SettingsSyncState = {
      synced: { ...state.synced },
      pending: state.pending,
    }
    if (synced) next.synced[group] = true
    else {
      delete next.synced[group]
      next.pending = withoutSections(state.pending, SYNC_GROUP_SECTIONS[group])
    }
    return next
  })
}

function withoutSections(
  pending: SettingsSyncState["pending"],
  sections: readonly SyncSectionId[],
  only?: number
): SettingsSyncState["pending"] {
  const next: SettingsSyncState["pending"] = {}
  for (const [id, entry] of Object.entries(pending)) {
    if (only !== undefined && id !== String(only)) {
      next[id] = entry
      continue
    }
    const left = entry.sections.filter((s) => !sections.includes(s))
    if (left.length === 0) continue
    next[id] = {
      sections: left,
      ...(entry.dictationKey && left.includes("dictation")
        ? { dictationKey: entry.dictationKey }
        : {}),
    }
  }
  return next
}

/**
 * Remember that `sections` did not reach server `id`. A key change is kept
 * until a later save sends another one: a retry must still carry the key the
 * user saved, or still remove it.
 */
export function markPending(
  id: number,
  sections: readonly SyncSectionId[],
  dictationKey: DictationKeyAction
) {
  if (sections.length === 0) return
  update((state) => {
    const before = state.pending[String(id)]
    const merged = [...new Set([...(before?.sections ?? []), ...sections])]
    const key =
      sections.includes("dictation") && dictationKey !== "skip"
        ? dictationKey
        : before?.dictationKey
    return {
      synced: state.synced,
      pending: {
        ...state.pending,
        [String(id)]: {
          sections: merged,
          ...(key && merged.includes("dictation") ? { dictationKey: key } : {}),
        },
      },
    }
  })
}

/** `sections` reached server `id`, or no longer need to. */
export function clearPending(id: number, sections: readonly SyncSectionId[]) {
  const pending = readSyncState().pending[String(id)]
  if (!pending || !pending.sections.some((s) => sections.includes(s))) return
  update((state) => ({
    synced: state.synced,
    pending: withoutSections(state.pending, sections, id),
  }))
}

/** Forget a server entirely (its connection was deleted). */
export function dropPendingServer(id: number) {
  update((state) => {
    if (!state.pending[String(id)]) return state
    const pending = { ...state.pending }
    delete pending[String(id)]
    return { synced: state.synced, pending }
  })
}
