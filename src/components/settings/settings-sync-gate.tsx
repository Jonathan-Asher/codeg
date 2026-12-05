"use client"

/**
 * When Settings opens, copy the synced saves a server missed (the
 * "not yet copied" list of `lib/settings-sync`) — once, no timers.
 *
 * Settings bound to a server that missed one waits for that copy before its
 * pages load (a few seconds at most), so they show what the copy wrote
 * rather than the server's older values. Every other server is tried in the
 * background.
 */

import { useEffect, useState, type ReactNode } from "react"
import { Loader2 } from "lucide-react"
import { useTranslations } from "next-intl"

import { useSettingsTarget } from "@/hooks/use-settings-sync"
import { retryPendingSyncs } from "@/lib/settings-sync/fan-out"
import { readSyncState } from "@/lib/settings-sync/store"

/** The longest Settings waits for its own server's copy. */
export const OWN_RETRY_WAIT_MS = 5_000

export function SettingsSyncGate({ children }: { children: ReactNode }) {
  const t = useTranslations("SettingsSync")
  const target = useSettingsTarget()
  const ownId = target.connectionId
  const [ready, setReady] = useState(
    () =>
      target.kind !== "remote" ||
      ownId === null ||
      !readSyncState().pending[String(ownId)]
  )

  useEffect(() => {
    if (target.kind === "web") return
    void retryPendingSyncs(ownId === null ? {} : { exclude: ownId })
    if (ownId === null || !readSyncState().pending[String(ownId)]) return
    let done = false
    const finish = () => {
      if (done) return
      done = true
      setReady(true)
    }
    const timer = window.setTimeout(finish, OWN_RETRY_WAIT_MS)
    void retryPendingSyncs({ only: ownId }).finally(finish)
    return () => {
      done = true
      window.clearTimeout(timer)
    }
  }, [ownId, target.kind])

  if (!ready) {
    return (
      <div className="flex h-screen items-center justify-center bg-background text-sm text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />
        {t("copyingPending", { machine: target.name })}
      </div>
    )
  }
  return children
}
