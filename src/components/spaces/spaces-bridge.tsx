"use client"

/**
 * The workspace window's side of the server's spaces: reads the list and
 * keeps it current (`spaces://changed`, and again after a reconnect), claims
 * the space the window opened on, leaves a space that was deleted, paints the
 * window with the space's color, and answers ⌃1–9, the next / previous
 * space keys (⌘⌥← / ⌘⌥→) and the mouse's back / forward buttons (unless
 * Settings gives them to the tab), the last two with the space transition.
 * Also notes when each space was in front (`space-recency`), so a session
 * that is a tab of two spaces opens in the one he was in last, and says so
 * when a session opened from here lives in a space another browser tab shows
 * (`open-session-in-space`). Renders nothing.
 *
 * Against a server without spaces the list never arrives (`supported` false)
 * and none of the rest happens: the window is what it always was.
 */

import { useEffect, useRef } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { onTransportReconnect, subscribe } from "@/lib/platform"
import { SPACES_CHANGED_EVENT, type SpacesChanged } from "@/lib/spaces-api"
import { spaceOfTabSet, useSpacesStore } from "@/stores/spaces-store"
import { useCurrentTabSet } from "@/hooks/use-current-tab-set"
import {
  claimTabSetOnStartup,
  fillTabSetCopies,
  leaveDeletedSpace,
  switchSpaceAtIndex,
  switchWindowToTabSet,
} from "@/lib/space-switch"
import { pruneCachedSpaces } from "@/lib/tab-set-cache"
import { requestSpaceStep } from "@/lib/space-swipe/controller"
import { useSpaceMouseButtons } from "@/components/spaces/use-space-mouse-buttons"
import {
  setSpaceIndexSwitchHandler,
  setSpaceStepHandler,
} from "@/lib/space-switch-registry"
import { forgetSpaceRecords } from "@/lib/tab-set-backend"
import { cacheSpaceThemes, setWindowSpaceColor } from "@/lib/window-theme"
import { currentServerKey } from "@/lib/workspace-window"
import { useWindowSpaceReport } from "@/hooks/use-window-space-report"
import { useRecordSpaceRecency } from "@/lib/space-recency"
import { setOpenElsewhereNotifier } from "@/lib/open-session-in-space"
import {
  subscribeWindowRegistry,
  windowShowingConversation,
  windowShowingTabSet,
} from "@/lib/window-registry"
import {
  forgetParkedTabSet,
  releaseParkedSessions,
  useParkedTabViews,
} from "@/stores/parked-tab-views-store"

/** How long after the spaces list arrives (or changes) the window reads the
 *  sets it has no copy of: past the burst of reads a window starts with. */
const TAB_SET_FILL_DELAY_MS = 800

export function SpacesBridge() {
  const t = useTranslations("Spaces")
  const supported = useSpacesStore((s) => s.supported)
  const spaces = useSpacesStore((s) => s.spaces)
  const tabSet = useCurrentTabSet()
  useWindowSpaceReport()

  // ── The list ─────────────────────────────────────────────────────────────
  useEffect(() => {
    let disposed = false
    let off: (() => void) | null = null
    void useSpacesStore.getState().load()
    void subscribe<SpacesChanged>(SPACES_CHANGED_EVENT, (payload) => {
      if (Array.isArray(payload?.spaces)) {
        useSpacesStore.getState().applyList(payload.spaces)
      }
    })
      .then((dispose) => {
        if (disposed) dispose()
        else off = dispose
      })
      .catch(() => {})
    const offReconnect = onTransportReconnect(
      () => useSpacesStore.getState().load(),
      { key: "spaces" }
    )
    return () => {
      disposed = true
      off?.()
      offReconnect?.()
    }
  }, [])

  // ── The space this window opened on is its own (desktop) ─────────────────
  useEffect(() => {
    void claimTabSetOnStartup()
  }, [])

  // ── A space gone from the list: this device's records of it go, and a
  //    window showing it moves on ───────────────────────────────────────────
  const knownIds = useRef<Set<number> | null>(null)
  useEffect(() => {
    if (supported !== true) return
    const ids = new Set(spaces.map((s) => s.id))
    const previous = knownIds.current
    knownIds.current = ids
    if (previous) {
      for (const id of previous) {
        if (!ids.has(id)) forgetSpaceRecords(currentServerKey(), id)
      }
    }
    pruneCachedSpaces(ids)
  }, [supported, spaces])

  // ── Every space's tabs at hand, so a switch shows them at once ───────────
  //    (`tab-set-cache.ts`): read in a quiet moment once the list is in, and
  //    again for a set the list shows the copy is behind on.
  useEffect(() => {
    if (supported !== true) return
    const timer = setTimeout(
      () => void fillTabSetCopies(),
      TAB_SET_FILL_DELAY_MS
    )
    return () => clearTimeout(timer)
  }, [supported, spaces])
  useEffect(() => {
    if (supported !== true || tabSet.kind !== "space") return
    const shown = spaces.find((s) => s.id === tabSet.spaceId)
    if (!shown) {
      void leaveDeletedSpace(tabSet.spaceId)
      return
    }
    // Named by its id (a link, a restore) but it is the Default space: show
    // it the way the Default space is shown.
    if (shown.isDefault) void switchWindowToTabSet({ kind: "default" })
  }, [supported, spaces, tabSet])

  // ── Views kept of the spaces left (parked-tab-views-store.ts) go once
  //    another window shows their space or their session: its view is the
  //    one, and two would both hold the session ────────────────────────────
  useEffect(() => {
    const release = () => {
      const serverKey = currentServerKey()
      for (const set of useParkedTabViews.getState().sets) {
        if (windowShowingTabSet(serverKey, set.key)) forgetParkedTabSet(set.key)
      }
      releaseParkedSessions(
        (tab) =>
          tab.conversationId != null &&
          windowShowingConversation(
            serverKey,
            tab.conversationId,
            tab.agentType
          ) != null
      )
    }
    release()
    const offRegistry = subscribeWindowRegistry(release)
    const offParked = useParkedTabViews.subscribe(release)
    return () => {
      offRegistry()
      offParked()
    }
  }, [])

  // ── The window's color ───────────────────────────────────────────────────
  const shown = supported === true ? spaceOfTabSet(spaces, tabSet) : null
  const color = shown?.color ?? null
  useEffect(() => {
    setWindowSpaceColor(color)
  }, [color])
  useEffect(() => () => setWindowSpaceColor(null), [])
  useEffect(() => {
    if (supported == null) return
    const colors: Record<string, string> = {}
    for (const space of spaces) {
      if (!space.color) continue
      colors[space.isDefault ? "default" : `s${space.id}`] = space.color
    }
    cacheSpaceThemes(currentServerKey(), colors)
  }, [supported, spaces])

  // ── ⌃1–9 ─────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (supported !== true) return
    setSpaceIndexSwitchHandler((index) =>
      switchSpaceAtIndex(index, (space) =>
        toast(t("openElsewhere", { name: space.name }))
      )
    )
    return () => setSpaceIndexSwitchHandler(null)
  }, [supported, t])

  // ── ⌘⌥← / ⌘⌥→ ─────────────────────────────────────────────────────────────
  useEffect(() => {
    if (supported !== true) return
    setSpaceStepHandler((delta) => requestSpaceStep(delta, { wrap: true }))
    return () => setSpaceStepHandler(null)
  }, [supported])

  // ── The mouse's back / forward buttons ───────────────────────────────────
  useSpaceMouseButtons(supported === true)

  // ── Going to a session in its space ──────────────────────────────────────
  useRecordSpaceRecency(supported === true)
  useEffect(
    () =>
      setOpenElsewhereNotifier((space) =>
        toast(t("openElsewhere", { name: space.name }))
      ),
    [t]
  )

  return null
}
