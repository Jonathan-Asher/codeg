"use client"

/**
 * Back and Forward in a conversation tab's menu: the sessions the tab showed
 * before, the way a browser tab goes back (see `lib/tab-history`). Disabled
 * when there is nowhere to go that way.
 */

import { useTranslations } from "next-intl"
import { ContextMenuItem } from "@/components/ui/context-menu"
import { useIsMac } from "@/hooks/use-is-mac"
import { useShortcutSettings } from "@/hooks/use-shortcut-settings"
import { formatShortcutLabel } from "@/lib/keyboard-shortcuts"
import { useTabHistoryVersion } from "@/lib/tab-history"
import { tabHistoryTarget, useTabStore } from "@/stores/tab-store"

export function TabHistoryMenuItems({ tabId }: { tabId: string }) {
  const t = useTranslations("Folder.tabs")
  const isMac = useIsMac()
  const { shortcuts } = useShortcutSettings()
  // Read again when the history changes, and when tabs open or close (a
  // session open in another tab is passed over).
  useTabHistoryVersion((s) => s.version)
  useTabStore((s) => s.rawTabs)
  const back = tabHistoryTarget(tabId, -1)
  const forward = tabHistoryTarget(tabId, 1)
  const item = (
    direction: -1 | 1,
    label: string,
    target: typeof back,
    chord: string
  ) => (
    <ContextMenuItem
      data-tab-history={direction < 0 ? "back" : "forward"}
      disabled={!target}
      title={target?.title}
      onSelect={() =>
        useTabStore.getState().navigateTabHistory(tabId, direction)
      }
    >
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {chord ? (
        <span className="ml-auto pl-4 text-xs text-muted-foreground">
          {formatShortcutLabel(chord, isMac)}
        </span>
      ) : null}
    </ContextMenuItem>
  )
  return (
    <>
      {item(-1, t("historyBack"), back, shortcuts.tab_history_back)}
      {item(1, t("historyForward"), forward, shortcuts.tab_history_forward)}
    </>
  )
}
