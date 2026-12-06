"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { getProviderUsage } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import type { ProviderUsageReport } from "@/lib/types"

export interface ProviderUsageState {
  report: ProviderUsageReport | null
  /** True until the first fetch settles. */
  loading: boolean
  /** A forced reload is in flight. */
  refreshing: boolean
  error: string | null
  /** Fetch again; `force` asks Grok past the backend's two-minute answer. */
  load: (force: boolean) => Promise<void>
}

/**
 * The providers the Subscription usage page asks rather than hears from:
 * Grok's own billing reading, and the agents codeg ran lately that report
 * no limits. Fetched when the page opens and on Refresh only — asking starts
 * Grok for a moment, so nothing polls it. A Grok answer also reaches the
 * plan-usage report as a pushed snapshot, which is what the cards draw.
 */
export function useProviderUsage(): ProviderUsageState {
  const [report, setReport] = useState<ProviderUsageReport | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requestRef = useRef(0)

  const load = useCallback(async (force: boolean) => {
    const id = ++requestRef.current
    if (force) setRefreshing(true)
    try {
      const next = await getProviderUsage(force)
      if (id !== requestRef.current) return
      setReport(next)
      setError(null)
    } catch (e) {
      if (id !== requestRef.current) return
      setError(toErrorMessage(e))
    } finally {
      if (id === requestRef.current) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on mount
    void load(false)
  }, [load])

  return { report, loading, refreshing, error, load }
}
