/**
 * What a space's tab strip looked like, for the swipe to slide in while the
 * real switch is still to come: each tab's title, whether it is the active
 * one, pinned, or a preview. Kept per server and tab set on this device,
 * from the strip as it was when the window last left that set; a set this
 * device has not shown yet is read from the server's list of its tabs, with
 * the titles the sidebar knows.
 *
 * A lightweight picture, never the content: the switch itself
 * (`switchWindowToTabSet`) still loads the set for real.
 */

import { useTabStore } from "@/stores/tab-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { loadTabSet } from "@/lib/tab-set-backend"
import { cachedTabSet, fetchTabSet } from "@/lib/tab-set-cache"
import {
  currentServerKey,
  currentTabSet,
  tabSetKey,
  type TabSetRef,
} from "@/lib/workspace-window"

export interface PreviewTab {
  title: string
  active: boolean
  /** Pinned to the start of the strip (compact). */
  anchored: boolean
  /** A preview tab (italic title). */
  transient: boolean
}

/** The most tabs a picture keeps: the strip shows no more at once. */
export const MAX_PREVIEW_TABS = 16

export const TAB_PREVIEW_STORAGE_KEY = "codeg-space-tab-preview:v1"

const memory = new Map<string, PreviewTab[]>()
let loadedFromStorage = false

function keyOf(ref: TabSetRef, serverKey = currentServerKey()): string {
  return `${serverKey}:${tabSetKey(ref)}`
}

function isPreviewTab(value: unknown): value is PreviewTab {
  if (!value || typeof value !== "object") return false
  const tab = value as Record<string, unknown>
  return (
    typeof tab.title === "string" &&
    typeof tab.active === "boolean" &&
    typeof tab.anchored === "boolean" &&
    typeof tab.transient === "boolean"
  )
}

function loadStorage() {
  if (loadedFromStorage) return
  loadedFromStorage = true
  try {
    const raw = localStorage.getItem(TAB_PREVIEW_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, unknown>
    for (const [key, value] of Object.entries(parsed ?? {})) {
      if (Array.isArray(value) && value.every(isPreviewTab)) {
        if (!memory.has(key)) memory.set(key, value.slice(0, MAX_PREVIEW_TABS))
      }
    }
  } catch {
    /* no pictures yet: the server's lists stand in */
  }
}

function saveStorage() {
  try {
    const blob: Record<string, PreviewTab[]> = {}
    for (const [key, tabs] of memory) blob[key] = tabs
    localStorage.setItem(TAB_PREVIEW_STORAGE_KEY, JSON.stringify(blob))
  } catch {
    /* kept in memory for this window */
  }
}

/** The picture of `ref`, if this device has one. */
export function cachedTabPreview(ref: TabSetRef): PreviewTab[] | null {
  loadStorage()
  return memory.get(keyOf(ref)) ?? null
}

function remember(ref: TabSetRef, tabs: PreviewTab[]) {
  loadStorage()
  memory.set(keyOf(ref), tabs.slice(0, MAX_PREVIEW_TABS))
  saveStorage()
}

/** Keep the picture of the set on screen (the window is about to leave it). */
export function rememberShownTabs(): void {
  // The derived rows (`tabs`): the raw ones keep the placeholder title a
  // restored tab starts with ("Loading…") until the conversation list names it.
  const { tabs: shown, activeTabId, tabsHydrated } = useTabStore.getState()
  if (!tabsHydrated) return
  const tabs = shown.map((tab) => ({
    title: tab.title,
    active: tab.id === activeTabId,
    anchored: tab.isAnchored === true,
    transient: !tab.isPinned && tab.kind === "conversation",
  }))
  // Pinned tabs lead the strip whatever the order.
  tabs.sort((a, b) => Number(b.anchored) - Number(a.anchored))
  remember(currentTabSet(), tabs)
}

/** The picture of `ref` from the server's list of its tabs (titles as the
 *  sidebar knows them), kept for next time. Null when it cannot be read. */
export async function loadTabPreview(
  ref: TabSetRef
): Promise<PreviewTab[] | null> {
  try {
    // A server's set through the window's copy of it (one read serves the
    // picture and the switch).
    let snapshot = cachedTabSet(ref)
    if (!snapshot && ref.kind !== "loose") {
      await fetchTabSet(ref)
      snapshot = cachedTabSet(ref)
    }
    if (!snapshot) snapshot = await loadTabSet(ref)
    const titles = new Map<number, string>()
    for (const summary of useAppWorkspaceStore.getState().conversations) {
      if (summary.title) titles.set(summary.id, summary.title)
    }
    const items = [...snapshot.items].sort((a, b) => a.position - b.position)
    const tabs: PreviewTab[] = items.map((item) => ({
      title:
        item.conversation_id != null
          ? (titles.get(item.conversation_id) ?? "")
          : "",
      active: item.is_active,
      anchored: item.is_anchored === true,
      transient: !item.is_pinned,
    }))
    tabs.sort((a, b) => Number(b.anchored) - Number(a.anchored))
    // A picture of this device's own beats the server's titles.
    if (!cachedTabPreview(ref)) remember(ref, tabs)
    return cachedTabPreview(ref)
  } catch {
    return null
  }
}

/** Test-only. */
export function __resetTabPreviewForTests(): void {
  memory.clear()
  loadedFromStorage = false
}
