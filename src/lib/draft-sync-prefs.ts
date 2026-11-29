// Whether this client takes part in draft sync: sends what is typed in a
// conversation's composer to its server and applies what the other clients of
// that server typed (see `lib/draft-sync.ts`).
//
// On by default. Per client, like the other look-and-feel preferences: the
// server keeps one draft per conversation for everyone, and a client with this
// off neither sends nor applies drafts — its composer is its own again.
//
// Persisted in localStorage, same shape as `edit-message-prefs`: the Settings
// window writes it, and every open composer follows the change at once (a
// custom event for this window, the native `storage` event for the others).

import { useEffect, useState } from "react"

const DRAFT_SYNC_KEY = "settings:draft-sync:enabled"
const DRAFT_SYNC_EVENT = "codeg:draft-sync-enabled-changed"

export function loadDraftSyncEnabled(): boolean {
  if (typeof window === "undefined") return true
  try {
    // Default ON: only an explicit "false" turns it off.
    return localStorage.getItem(DRAFT_SYNC_KEY) !== "false"
  } catch {
    return true
  }
}

export function saveDraftSyncEnabled(value: boolean): void {
  if (typeof window === "undefined") return
  try {
    localStorage.setItem(DRAFT_SYNC_KEY, String(value))
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new CustomEvent(DRAFT_SYNC_EVENT, { detail: value }))
}

/** Reactive read of the preference, plus the setter that persists it. */
export function useDraftSyncEnabled(): [boolean, (value: boolean) => void] {
  const [enabled, setEnabled] = useState<boolean>(loadDraftSyncEnabled)
  useEffect(() => {
    const sync = () => setEnabled(loadDraftSyncEnabled())
    window.addEventListener(DRAFT_SYNC_EVENT, sync)
    window.addEventListener("storage", sync)
    return () => {
      window.removeEventListener(DRAFT_SYNC_EVENT, sync)
      window.removeEventListener("storage", sync)
    }
  }, [])
  return [enabled, saveDraftSyncEnabled]
}
