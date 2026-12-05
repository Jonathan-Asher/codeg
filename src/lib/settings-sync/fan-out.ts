/**
 * Carry a synced save to every codeg server this app knows.
 *
 * This machine is the hub. When the window saved to a remote server, the
 * same values are written here first; then this machine's backend copies
 * what it now stores to every other saved server (`push_synced_settings`).
 * A server that could not be reached keeps an entry in the pending list
 * (`store.ts`) and is copied to again when it next connects: from this
 * machine's stored values, so nothing has to be kept in the page meanwhile.
 *
 * The dictation provider key follows one rule: it travels when this save set
 * or removed it, and — when the save was made on this machine — the key this
 * machine stores goes along with the rest. A key saved earlier on a remote
 * server cannot be read back from it, so a save there carries a key only when
 * the user typed one.
 */

import { toErrorMessage } from "@/lib/app-error"
import { listRemoteWorkspaceConnections } from "@/lib/remote-workspace"

import {
  applySyncedSettingsLocally,
  pushSyncedSettings,
  type SyncPushOutcome,
  type SyncPushStatus,
} from "./api"
import type { DictationKeyAction, SyncSectionId } from "./sections"
import {
  clearPending,
  dropPendingServer,
  isSectionSynced,
  markPending,
  readSyncState,
} from "./store"

/** A saved remote server, as the sync shows it. */
export interface SyncServer {
  id: number
  name: string
}

/** One machine's result: `local` is this machine. `skipped`: not tried,
 *  because the copy on this machine — the one every push reads — failed. */
export interface SyncServerResult {
  serverId: number | "local"
  name: string
  status: SyncPushStatus | "skipped"
  message?: string | null
  /** Sections an older server does not have. */
  unsupported?: string[]
}

/** What this save did to the dictation key. `apiKey` is the typed key; it
 *  only ever goes to this machine's backend, which the pushes read from. */
export type DictationKeyChange =
  | { action: "set"; apiKey: string }
  | { action: "remove" }

export interface SyncSaveInput {
  /** The saved connection the window saved to; `null` is this machine. */
  sourceId: number | null
  sections: readonly SyncSectionId[]
  /** Each section's values as the source stored them. Used for the copy on
   *  this machine when the source was a remote server. */
  values: Partial<Record<SyncSectionId, unknown>>
  dictationKey?: DictationKeyChange
  /** Every saved remote server. */
  servers: readonly SyncServer[]
  /** How this machine is called on the page ("This Mac"). */
  localName: string
}

/** What a push does with the key (see the module docs). */
export function pushKeyAction(
  sourceIsLocal: boolean,
  change: DictationKeyChange | undefined
): DictationKeyAction {
  if (change?.action === "remove") return "remove"
  if (change?.action === "set") return "copy"
  return sourceIsLocal ? "copy" : "skip"
}

/** The sections to write on this machine for a save made on a server. */
export function localSectionsFor(
  input: Pick<SyncSaveInput, "sections" | "values" | "dictationKey">
): Partial<Record<SyncSectionId, unknown>> {
  const out: Partial<Record<SyncSectionId, unknown>> = {}
  for (const section of input.sections) {
    const value = input.values[section]
    if (value === undefined) continue
    if (section === "dictation" && input.dictationKey) {
      out.dictation = {
        ...(value as Record<string, unknown>),
        apiKey:
          input.dictationKey.action === "set" ? input.dictationKey.apiKey : "",
      }
    } else {
      out[section] = value
    }
  }
  return out
}

/** Keep the pending list in step with what a push to server `id` did. */
function recordOutcome(
  id: number,
  sections: readonly SyncSectionId[],
  keyAction: DictationKeyAction,
  outcome: SyncPushOutcome
) {
  switch (outcome.status) {
    case "ok":
      clearPending(id, sections)
      return
    case "partial": {
      const applied = sections.filter((s) => outcome.applied.includes(s))
      const missing = sections.filter((s) => outcome.unsupported.includes(s))
      clearPending(id, applied)
      // A section an older server lacks goes out again once it is updated.
      markPending(id, missing, keyAction)
      return
    }
    case "unreachable":
    case "unauthorized":
    case "outdated":
      markPending(id, sections, keyAction)
      return
    case "failed":
      // An error the server gave: retrying the same values would only repeat
      // it, so it is shown and not queued.
      return
  }
}

async function pushOne(
  server: SyncServer,
  sections: readonly SyncSectionId[],
  keyAction: DictationKeyAction
): Promise<SyncServerResult> {
  try {
    const outcome = await pushSyncedSettings(server.id, sections, keyAction)
    recordOutcome(server.id, sections, keyAction, outcome)
    return {
      serverId: server.id,
      name: server.name,
      status: outcome.status,
      message: outcome.message,
      unsupported: outcome.unsupported,
    }
  } catch (err) {
    // The command itself failed here: the connection is gone, or this
    // machine's key store would not open.
    return {
      serverId: server.id,
      name: server.name,
      status: "failed",
      message: toErrorMessage(err),
    }
  }
}

/** Save on this machine (when the source was a server) and every other
 *  saved server. Resolves with one result per machine. */
export async function fanOutSave(
  input: SyncSaveInput
): Promise<SyncServerResult[]> {
  const sourceIsLocal = input.sourceId === null
  const keyAction = pushKeyAction(sourceIsLocal, input.dictationKey)
  const results: SyncServerResult[] = []
  let pushable: SyncSectionId[] = [...input.sections]

  if (input.sourceId !== null) {
    // The source has the newest values now; nothing is owed to it.
    clearPending(input.sourceId, input.sections)
    try {
      const applied = await applySyncedSettingsLocally(localSectionsFor(input))
      pushable = input.sections.filter((s) => applied.applied.includes(s))
      const failure = applied.failed[0]
      results.push({
        serverId: "local",
        name: input.localName,
        status:
          failure || applied.unsupported.length > 0
            ? pushable.length > 0
              ? "partial"
              : "failed"
            : "ok",
        message: failure?.message ?? null,
        unsupported: applied.unsupported,
      })
    } catch (err) {
      pushable = []
      results.push({
        serverId: "local",
        name: input.localName,
        status: "failed",
        message: toErrorMessage(err),
      })
    }
  }

  const targets = input.servers.filter((s) => s.id !== input.sourceId)
  const pushes = await Promise.all(
    targets.map((server) =>
      pushable.length > 0
        ? pushOne(server, pushable, keyAction)
        : Promise.resolve<SyncServerResult>({
            serverId: server.id,
            name: server.name,
            status: "skipped",
          })
    )
  )
  return [...results, ...pushes]
}

const inflight = new Map<number, Promise<SyncServerResult | null>>()

/**
 * Copy what server `id` missed, from this machine's stored values. Sections
 * whose switch has been turned off since are dropped, not sent. One retry
 * per server at a time in this window.
 */
export function retryPendingFor(
  server: SyncServer
): Promise<SyncServerResult | null> {
  const running = inflight.get(server.id)
  if (running) return running
  const task = (async () => {
    const entry = readSyncState().pending[String(server.id)]
    if (!entry) return null
    const wanted = entry.sections.filter(isSectionSynced)
    const dropped = entry.sections.filter((s) => !isSectionSynced(s))
    if (dropped.length > 0) clearPending(server.id, dropped)
    if (wanted.length === 0) return null
    return pushOne(server, wanted, entry.dictationKey ?? "skip")
  })().finally(() => inflight.delete(server.id))
  inflight.set(server.id, task)
  return task
}

/**
 * Retry every server with something pending (or just `only`), skipping
 * `exclude`. A pending entry for a connection that no longer exists is
 * dropped. Never loops: callers run it on a connect or when Settings opens.
 */
export async function retryPendingSyncs(
  options: { only?: number; exclude?: number } = {}
): Promise<SyncServerResult[]> {
  const pendingIds = Object.keys(readSyncState().pending)
    .map(Number)
    .filter(
      (id) =>
        (options.only === undefined || id === options.only) &&
        id !== options.exclude
    )
  if (pendingIds.length === 0) return []
  let servers: SyncServer[]
  try {
    servers = (await listRemoteWorkspaceConnections()).map((c) => ({
      id: c.id,
      name: c.name,
    }))
  } catch {
    return []
  }
  const results: SyncServerResult[] = []
  for (const id of pendingIds) {
    const server = servers.find((s) => s.id === id)
    if (!server) {
      dropPendingServer(id)
      continue
    }
    const result = await retryPendingFor(server)
    if (result) results.push(result)
  }
  return results
}
