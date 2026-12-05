"use client"

/**
 * Which machine the Settings window changes, and the "Same on all my servers"
 * switch of one settings group (`lib/settings-sync`).
 *
 * The target: a Settings window opened from a remote server's window is bound
 * to that server (`RemoteConnectionGate` reads `remoteConnectionId` from its
 * address), and every backend-stored setting on it is saved THERE. One opened
 * from this machine's own window saves here.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"

import { useRemoteConnection } from "@/contexts/remote-connection-value"
import { useIsMac } from "@/hooks/use-is-mac"
import { listRemoteWorkspaceConnections } from "@/lib/remote-workspace"
import {
  fanOutSave,
  retryPendingSyncs,
  type DictationKeyChange,
  type SyncServer,
  type SyncServerResult,
} from "@/lib/settings-sync/fan-out"
import {
  SYNC_GROUP_SECTIONS,
  type SyncGroupId,
  type SyncSectionId,
} from "@/lib/settings-sync/sections"
import { setGroupSynced, useSyncState } from "@/lib/settings-sync/store"
import { isDesktop } from "@/lib/transport"

export interface SettingsTarget {
  /** `web`: a browser on a codeg server; no machine to tell apart. */
  kind: "local" | "remote" | "web"
  /** The saved connection the window is bound to; `null` for this machine. */
  connectionId: number | null
  /** "This Mac", or the server's saved name. */
  name: string
  /** How this machine is called ("This Mac" / "This computer"). */
  localName: string
}

export function useSettingsTarget(): SettingsTarget {
  const t = useTranslations("SettingsSync")
  const remote = useRemoteConnection()
  const isMac = useIsMac()
  const localName = isMac ? t("thisMac") : t("thisComputer")
  const connection = remote?.connection ?? null
  return useMemo(() => {
    if (!isDesktop()) {
      return { kind: "web", connectionId: null, name: "", localName }
    }
    if (connection) {
      return {
        kind: "remote",
        connectionId: connection.id,
        name: connection.name,
        localName,
      }
    }
    return { kind: "local", connectionId: null, name: localName, localName }
  }, [connection, localName])
}

let serversPromise: Promise<SyncServer[]> | null = null

/** The saved remote servers, read once per window. */
export function loadSyncServers(): Promise<SyncServer[]> {
  if (!serversPromise) {
    serversPromise = listRemoteWorkspaceConnections()
      .then((list) => list.map((c) => ({ id: c.id, name: c.name })))
      .catch(() => {
        serversPromise = null
        return []
      })
  }
  return serversPromise
}

/** Tests: read the saved servers again. */
export function forgetSyncServers() {
  serversPromise = null
}

/** The saved remote servers; `null` until known, and outside the desktop. */
export function useSyncServers(): SyncServer[] | null {
  const [servers, setServers] = useState<SyncServer[] | null>(null)
  useEffect(() => {
    if (!isDesktop()) return
    let cancelled = false
    void loadSyncServers().then((list) => {
      if (!cancelled) setServers(list)
    })
    return () => {
      cancelled = true
    }
  }, [])
  return servers
}

export interface SettingsSyncSave {
  /** Each section's values as the window's server stored them. */
  values: Partial<Record<SyncSectionId, unknown>>
  /** Defaults to the group's sections that `values` holds. */
  sections?: readonly SyncSectionId[]
  dictationKey?: DictationKeyChange
}

export interface SettingsSyncControl {
  /** Desktop, with at least one other machine to save on. */
  available: boolean
  synced: boolean
  setSynced: (synced: boolean) => void
  target: SettingsTarget
  /** The machines a synced save also reaches. */
  others: string[]
  /** What the last save or copy from this window did, per machine. */
  results: SyncServerResult[] | null
  /** Servers that still miss a save of this group. */
  pendingNames: string[]
  running: boolean
  /** After a successful save on the window's server: carry it to the
   *  others. Does nothing unless the group is synced. */
  afterSave: (save: SettingsSyncSave) => Promise<void>
  /** Copy what the window's server has now to the others. */
  copyNow: (values: Partial<Record<SyncSectionId, unknown>>) => Promise<void>
  /** Try the servers that missed a save again. */
  retry: () => Promise<void>
}

export function useSettingsSync(group: SyncGroupId): SettingsSyncControl {
  const target = useSettingsTarget()
  const servers = useSyncServers()
  const state = useSyncState()
  const synced = state.synced[group] === true
  const [results, setResults] = useState<SyncServerResult[] | null>(null)
  const [running, setRunning] = useState(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const groupSections = SYNC_GROUP_SECTIONS[group]
  const others = useMemo(() => {
    if (!servers) return []
    const names = servers
      .filter((s) => s.id !== target.connectionId)
      .map((s) => s.name)
    return target.kind === "remote" ? [target.localName, ...names] : names
  }, [servers, target])

  const pendingNames = useMemo(() => {
    if (!servers) return []
    return Object.entries(state.pending)
      .filter(([, entry]) =>
        entry.sections.some((s) => groupSections.includes(s))
      )
      .map(([id]) => servers.find((s) => String(s.id) === id)?.name)
      .filter((name): name is string => !!name)
  }, [servers, state.pending, groupSections])

  const run = useCallback(
    async (save: SettingsSyncSave) => {
      if (!servers) return
      const sections =
        save.sections ??
        groupSections.filter((s) => save.values[s] !== undefined)
      if (sections.length === 0) return
      setRunning(true)
      try {
        const next = await fanOutSave({
          sourceId: target.connectionId,
          sections,
          values: save.values,
          dictationKey: save.dictationKey,
          servers,
          localName: target.localName,
        })
        if (mounted.current) setResults(next)
      } finally {
        if (mounted.current) setRunning(false)
      }
    },
    [servers, groupSections, target]
  )

  const afterSave = useCallback(
    async (save: SettingsSyncSave) => {
      if (!synced || target.kind === "web") return
      await run(save)
    },
    [run, synced, target.kind]
  )

  const copyNow = useCallback(
    (values: Partial<Record<SyncSectionId, unknown>>) => run({ values }),
    [run]
  )

  const retry = useCallback(async () => {
    setRunning(true)
    try {
      const next = await retryPendingSyncs()
      if (mounted.current) setResults(next.length > 0 ? next : null)
    } finally {
      if (mounted.current) setRunning(false)
    }
  }, [])

  const setSynced = useCallback(
    (next: boolean) => {
      setGroupSynced(group, next)
      setResults(null)
    },
    [group]
  )

  return {
    available: target.kind !== "web" && others.length > 0,
    synced,
    setSynced,
    target,
    others,
    results,
    pendingNames,
    running,
    afterSave,
    copyNow,
    retry,
  }
}
