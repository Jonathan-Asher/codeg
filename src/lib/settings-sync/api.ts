/**
 * The two desktop commands behind "Same on all my servers". Both go to THIS
 * machine's backend (the shell transport), whichever server the window is
 * bound to: this machine holds the saved connections, so it is the one that
 * reaches the others.
 */

import { getShellTransport } from "@/lib/transport"

import type { DictationKeyAction, SyncSectionId } from "./sections"

export interface SyncSectionFailure {
  section: string
  message: string
}

/** Rust `ApplySyncedSettingsResult`. */
export interface ApplySyncedSettingsResult {
  version: number
  applied: string[]
  unsupported: string[]
  failed: SyncSectionFailure[]
}

/** Rust `SyncPushStatus`. */
export type SyncPushStatus =
  | "ok"
  | "partial"
  | "unreachable"
  | "outdated"
  | "unauthorized"
  | "failed"

/** Rust `SyncPushOutcome`. */
export interface SyncPushOutcome {
  status: SyncPushStatus
  applied: string[]
  unsupported: string[]
  failed: SyncSectionFailure[]
  legacy: boolean
  message: string | null
}

/**
 * Write a save made on a remote server to this machine too. `sections` maps
 * a section id to the values as that server stored them (the dictation
 * section may carry a key the user just typed).
 */
export function applySyncedSettingsLocally(
  sections: Partial<Record<SyncSectionId, unknown>>
): Promise<ApplySyncedSettingsResult> {
  return getShellTransport().call("apply_synced_settings", { sections })
}

/**
 * Copy this machine's stored values for `sections` to the saved server
 * `connectionId`. The key, when asked for, is read and sent by the backend;
 * it never passes through the page.
 */
export function pushSyncedSettings(
  connectionId: number,
  sections: readonly SyncSectionId[],
  dictationKey: DictationKeyAction
): Promise<SyncPushOutcome> {
  return getShellTransport().call("push_synced_settings", {
    connectionId,
    sections: [...sections],
    dictationKey,
  })
}
