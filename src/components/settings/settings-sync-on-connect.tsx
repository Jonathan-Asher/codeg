"use client"

/**
 * In a remote server's workspace window: when the link to the server comes
 * up (the window opening, or reconnecting after the server was asleep or
 * restarted), copy the synced saves it missed. Event-driven only.
 */

import { useEffect } from "react"

import { retryPendingSyncs } from "@/lib/settings-sync/fan-out"
import { readSyncState } from "@/lib/settings-sync/store"
import {
  getActiveRemoteConnectionId,
  getTransport,
  isDesktop,
} from "@/lib/transport"

export function SettingsSyncOnConnect() {
  useEffect(() => {
    if (!isDesktop()) return
    const id = getActiveRemoteConnectionId()
    if (id === null) return
    const retry = () => {
      if (!readSyncState().pending[String(id)]) return
      void retryPendingSyncs({ only: id })
    }
    retry()
    const unsubscribe = getTransport().onReady?.(retry)
    return () => unsubscribe?.()
  }, [])
  return null
}
