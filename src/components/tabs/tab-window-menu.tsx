"use client"

/**
 * The tab menu's window items: "Move Tab to New Window", "Move Tab to
 * Window ▸ <window>" and "Move Tab to Space ▸ <space>", for a tab or a split
 * tab (both panes go). The windows listed are the other workspace windows of
 * the same server, by title; the spaces, the server's others, in its order.
 */

import { useCallback, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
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
import { moveTabsToSpace } from "@/lib/space-switch"
import { spaceOfTabSet, useSpacesStore } from "@/stores/spaces-store"
import { useCurrentTabSet } from "@/hooks/use-current-tab-set"
import type { Space } from "@/lib/spaces-api"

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
  const tSpaces = useTranslations("Spaces")
  const spacesSupported = useSpacesStore((s) => s.supported === true)
  const spaces = useSpacesStore((s) => s.spaces)
  const tabSet = useCurrentTabSet()
  const shownSpace = spaceOfTabSet(spaces, tabSet)
  const otherSpaces = spacesSupported
    ? spaces.filter((space) => space.id !== shownSpace?.id)
    : []

  const toNewWindow = useCallback(() => {
    moveTabToNewWindow(tabId)
  }, [tabId])

  const toSpace = useCallback(
    (space: Space) => {
      moveTabsToSpace([tabId], space)
        .then((outcome) => {
          if (outcome === "moved") {
            toast(tSpaces("movedToSpace", { name: space.name }))
          }
        })
        .catch((err) => {
          console.error("[spaces] moving the tab failed:", err)
          toast.error(tSpaces("moveFailed"))
        })
    },
    [tabId, tSpaces]
  )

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
      {otherSpaces.length > 0 && (
        <ContextMenuSub>
          <ContextMenuSubTrigger data-tab-move-to-space>
            {isSplit
              ? tSpaces("moveSplitTabToSpace")
              : tSpaces("moveTabToSpace")}
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="max-w-80">
            {otherSpaces.map((space) => (
              <ContextMenuItem
                key={space.id}
                data-tab-move-space-target={space.id}
                onSelect={() => toSpace(space)}
              >
                {space.icon ? (
                  <span aria-hidden="true" className="w-4 text-center">
                    {space.icon}
                  </span>
                ) : null}
                <span className="truncate">{space.name}</span>
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
      )}
      <ContextMenuSeparator />
    </>
  )
}
