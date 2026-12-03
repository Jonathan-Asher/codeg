"use client"

/**
 * The tab menu's window items: "Move Tab to New Window" and "Move Tab to
 * Window ▸ <window>", for a tab or a split tab (both panes go). The windows
 * listed are the other workspace windows of the same server, by title.
 */

import { useCallback, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu"
import { useTabStore } from "@/stores/tab-store"
import { withoutSplitPartners } from "@/lib/split-tabs"
import {
  subscribeWindowRegistry,
  windowRegistrySnapshot,
} from "@/lib/window-registry"
import { moveTabToNewWindow, moveTabToWindow } from "@/lib/window-moves"
import { currentServerKey } from "@/lib/workspace-window"

const NO_WINDOWS = [] as const

export function TabWindowMenuItems({
  tabId,
  isSplit,
}: {
  tabId: string
  isSplit: boolean
}) {
  const t = useTranslations("Folder.tabs")
  // The tab can move: a session (not a draft or a sub-agent's thread).
  const movable = useTabStore((s) => {
    const host = s.splitTabs[tabId] ? tabId : null
    const ids = host ? [host, s.splitTabs[host].partner] : [tabId]
    return ids.every((id) => {
      const tab = s.rawTabs.find((x) => x.id === id)
      return (
        tab != null && tab.conversationId != null && tab.kind !== "subagent"
      )
    })
  })
  // A new window for the window's only tab would leave this one empty.
  const alone = useTabStore(
    (s) => withoutSplitPartners(s.rawTabs, s.splitTabs).length <= 1
  )
  const windows = useSyncExternalStore(
    subscribeWindowRegistry,
    windowRegistrySnapshot,
    () => NO_WINDOWS
  )
  const serverKey = currentServerKey()
  const others = windows.filter((w) => w.serverKey === serverKey)

  const toNewWindow = useCallback(() => {
    moveTabToNewWindow(tabId)
  }, [tabId])

  if (!movable) return null
  return (
    <>
      <ContextMenuItem
        data-tab-move-new-window
        disabled={alone}
        onSelect={toNewWindow}
      >
        {isSplit ? t("moveSplitTabToNewWindow") : t("moveTabToNewWindow")}
      </ContextMenuItem>
      {others.length > 0 && (
        <ContextMenuSub>
          <ContextMenuSubTrigger data-tab-move-to-window>
            {isSplit ? t("moveSplitTabToWindow") : t("moveTabToWindow")}
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="max-w-80">
            {others.map((w) => (
              <ContextMenuItem
                key={w.key}
                data-tab-move-window-target={w.key}
                onSelect={() => moveTabToWindow(tabId, w.key)}
              >
                <span className="truncate">{w.title || w.key}</span>
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
      )}
      <ContextMenuSeparator />
    </>
  )
}
