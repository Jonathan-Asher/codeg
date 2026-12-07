"use client"

import { useEffect, useSyncExternalStore } from "react"
import { getAntigravityQuota } from "@/lib/api"
import { ANTIGRAVITY_ASK_INTERVAL_SECONDS } from "@/lib/antigravity-quota"
import type { AntigravityQuotaRead } from "@/lib/types"

/**
 * Antigravity's last quota answer for the composer of an Antigravity
 * session. Shared by every open session; fetched when such a session mounts
 * and the answer held here is older than the backend's ten minutes (or there
 * is none) — never on a timer. The backend decides whether that fetch runs
 * the CLI: within its ten minutes it answers from its cache.
 */

let current: AntigravityQuotaRead | null = null
let inflight: Promise<void> | null = null
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function snapshot(): AntigravityQuotaRead | null {
  return current
}

function stale(nowSeconds: number): boolean {
  return (
    current == null ||
    nowSeconds - current.checked_at >= ANTIGRAVITY_ASK_INTERVAL_SECONDS
  )
}

function refresh(): void {
  if (inflight) return
  inflight = getAntigravityQuota(true)
    .then((read) => {
      if (read) {
        current = read
        for (const listener of listeners) listener()
      }
    })
    .catch(() => {
      // An older server without the route, or a transport hiccup: keep
      // whatever is held and say nothing.
    })
    .finally(() => {
      inflight = null
    })
}

export function useAntigravityQuota(
  enabled: boolean
): AntigravityQuotaRead | null {
  const read = useSyncExternalStore(subscribe, snapshot, snapshot)
  useEffect(() => {
    if (enabled && stale(Math.floor(Date.now() / 1000))) refresh()
  }, [enabled])
  return enabled ? read : null
}

export function resetAntigravityQuotaForTests(): void {
  current = null
  inflight = null
}
