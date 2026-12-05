"use client"

/**
 * Tells the desktop app which space this workspace window shows, and that
 * space's color, whenever either changes (`set_workspace_window_space`). The
 * app keeps the space with the window, so the window comes back on it when it
 * is built again (a relaunch, a primary window reopened), and puts a dot of
 * the color on the window's entry in the Window menu (macOS).
 *
 * An untitled ("loose") set is no space: nothing is remembered for it and it
 * has no dot. Until the server's list is in (an offline remote server), the
 * window still reports the space its URL names, without a color, so a
 * restore that cannot reach the server keeps what it remembered.
 */

import { useEffect } from "react"
import { useCurrentTabSet } from "@/hooks/use-current-tab-set"
import { spaceOfTabSet, useSpacesStore } from "@/stores/spaces-store"
import { spaceSwatchHex } from "@/lib/space-colors"
import { getShellTransport, isDesktop } from "@/lib/transport"
import type { Space } from "@/lib/spaces-api"
import type { TabSetRef } from "@/lib/workspace-window"

export interface WindowSpaceReport {
  /** `default`, `s{id}`, or null for a loose set (as the claims name it). */
  spaceKey: string | null
  /** The space's dot color, `#rrggbb`, or null for none. */
  color: string | null
}

/** What a window showing `tabSet` reports, given the server's list. */
export function windowSpaceReport(
  tabSet: TabSetRef,
  supported: boolean | null,
  spaces: readonly Space[]
): WindowSpaceReport {
  if (tabSet.kind === "loose") return { spaceKey: null, color: null }
  const shown = supported === true ? spaceOfTabSet(spaces, tabSet) : null
  const spaceKey =
    tabSet.kind === "default" || shown?.isDefault === true
      ? "default"
      : `s${tabSet.spaceId}`
  return { spaceKey, color: shown ? spaceSwatchHex(shown.color) : null }
}

export function useWindowSpaceReport(): void {
  const tabSet = useCurrentTabSet()
  const supported = useSpacesStore((s) => s.supported)
  const spaces = useSpacesStore((s) => s.spaces)
  const { spaceKey, color } = windowSpaceReport(tabSet, supported, spaces)

  useEffect(() => {
    if (!isDesktop()) return
    getShellTransport()
      .call("set_workspace_window_space", { spaceKey, color })
      .catch((err: unknown) => {
        console.warn("[spaces] telling the app the window's space failed:", err)
      })
  }, [spaceKey, color])
}
