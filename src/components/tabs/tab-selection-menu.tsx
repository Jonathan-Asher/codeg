"use client"

/**
 * The tab menu while several tabs are selected (Shift/⌘-click, see
 * `lib/tab-selection`) and it was opened on one of them: everything in it
 * acts on all of them, as in a browser. Pin or unpin, into a new tab group or
 * one of the strip's, to a new window, another window or another space,
 * archive their sessions, and close them or the others.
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
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useSessionActionHandlers } from "@/hooks/use-session-action-handlers"
import { isConversationArchived } from "@/lib/session-archive"
import { withoutSplitPartners } from "@/lib/split-tabs"
import { manualGroupTintVars } from "@/lib/manual-tab-groups"
import {
  subscribeWindowRegistry,
  windowRegistrySnapshot,
} from "@/lib/window-registry"
import { moveTabsToNewWindow, moveTabsToWindow } from "@/lib/window-moves"
import { currentServerKey } from "@/lib/workspace-window"
import { moveTabsToSpace } from "@/lib/space-switch"
import { spaceOfTabSet, useSpacesStore } from "@/stores/spaces-store"
import { useCurrentTabSet } from "@/hooks/use-current-tab-set"
import type { Space } from "@/lib/spaces-api"
import type { TabGroupOption } from "./tab-item"

/** What the menu does with the selected strip entries (in strip order).
 *  The strip's, shared by every tab on it: stable. */
export interface TabSelectionMenu {
  onClose: (tabIds: readonly string[]) => void
  onCloseOthers: (tabIds: readonly string[]) => void
  onSetAnchored: (tabIds: readonly string[], anchored: boolean) => void
  onNewGroup: (tabIds: readonly string[]) => void
  onAddToGroup: (tabIds: readonly string[], groupId: string) => void
}

const NO_WINDOWS = [] as const

export function TabSelectionMenuItems({
  tabIds,
  menu,
  groups,
  onBeforeNewGroup,
}: {
  /** The selected strip entries, in strip order. */
  tabIds: readonly string[]
  menu: TabSelectionMenu
  /** The strip's tab groups, in strip order. */
  groups: readonly TabGroupOption[]
  /** Called before a new group is made (it is named in place, so the menu
   *  must not take the focus back as it closes). */
  onBeforeNewGroup?: () => void
}) {
  const t = useTranslations("Folder.tabs")
  const count = tabIds.length
  // "Unpin" once every one of them is pinned; "Pin" pins the rest.
  const allPinned = useTabStore((s) =>
    tabIds.every(
      (id) => s.rawTabs.find((tab) => tab.id === id)?.isAnchored === true
    )
  )
  // A group they are all in already is no place to add them.
  const fullGroup = useTabStore((s) => {
    const first = s.manualGroups.members[tabIds[0]]
    return first != null &&
      tabIds.every((id) => s.manualGroups.members[id] === first)
      ? first
      : null
  })
  const joinable = groups.filter((group) => group.id !== fullGroup)

  return (
    <>
      <ContextMenuItem
        data-tab-selection-pin
        onSelect={() => menu.onSetAnchored(tabIds, !allPinned)}
      >
        {allPinned
          ? t("unpinSelectedTabs", { count })
          : t("pinSelectedTabs", { count })}
      </ContextMenuItem>
      <ContextMenuItem
        data-tab-selection-new-group
        onSelect={() => {
          onBeforeNewGroup?.()
          menu.onNewGroup(tabIds)
        }}
      >
        {t("addSelectedToNewGroup", { count })}
      </ContextMenuItem>
      {joinable.length > 0 && (
        <ContextMenuSub>
          <ContextMenuSubTrigger data-tab-selection-add-to-group>
            {t("addSelectedToGroup", { count })}
          </ContextMenuSubTrigger>
          <ContextMenuSubContent>
            {joinable.map((group) => (
              <ContextMenuItem
                key={group.id}
                data-tab-selection-group-option={group.id}
                onSelect={() => menu.onAddToGroup(tabIds, group.id)}
              >
                <span
                  aria-hidden
                  className="manual-group-chip size-2.5 shrink-0 rounded-full"
                  style={manualGroupTintVars(group.color)}
                />
                <span className="max-w-48 truncate">
                  {group.name || t("unnamedGroup")}
                </span>
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
      )}
      <ContextMenuSeparator />
      <SelectedTabsWindowItems tabIds={tabIds} />
      <SelectedTabsArchiveItem tabIds={tabIds} />
      <ContextMenuItem
        data-tab-selection-close
        onSelect={() => menu.onClose(tabIds)}
      >
        {t("closeSelectedTabs", { count })}
      </ContextMenuItem>
      <ContextMenuItem
        data-tab-selection-close-others
        onSelect={() => menu.onCloseOthers(tabIds)}
      >
        {t("closeOthers")}
      </ContextMenuItem>
    </>
  )
}

/**
 * "Archive N sessions" for the sessions the selected tabs hold (each split
 * tab with both panes), as the session menu archives one: codeg only, a
 * running one keeps running, and their tabs close. "Unarchive" once every one
 * of them is archived (opened again from search or a link). Drafts, sub-agent
 * threads and sub-sessions are left out — a sub-session goes with its parent.
 * Nothing shows when no tab holds a session.
 */
function SelectedTabsArchiveItem({ tabIds }: { tabIds: readonly string[] }) {
  const t = useTranslations("Folder.tabs")
  // The conversation ids, as one string so the selector stays stable.
  const idsKey = useTabStore((s) => {
    const ids = new Set<number>()
    for (const tabId of tabIds) {
      const partner = s.splitTabs[tabId]?.partner
      for (const id of partner != null ? [tabId, partner] : [tabId]) {
        const tab = s.rawTabs.find((x) => x.id === id)
        if (tab?.conversationId != null && tab.kind !== "subagent") {
          ids.add(tab.conversationId)
        }
      }
    }
    return [...ids].join(",")
  })
  // Top-level sessions only, and whether every one of them is archived, as
  // one string for the same reason.
  const archiveKey = useAppWorkspaceStore((s) => {
    if (idsKey === "") return ""
    const ids: number[] = []
    let allArchived = true
    for (const id of idsKey.split(",").map(Number)) {
      const conversation = s.conversations.find((c) => c.id === id)
      if (!conversation || conversation.parent_id != null) continue
      ids.push(id)
      if (!isConversationArchived(conversation)) allArchived = false
    }
    return ids.length === 0 ? "" : `${allArchived ? "u" : "a"}:${ids.join(",")}`
  })
  const { onToggleArchive } = useSessionActionHandlers()
  if (archiveKey === "") return null
  const unarchive = archiveKey.startsWith("u:")
  const ids = archiveKey.slice(2).split(",").map(Number)
  const count = ids.length
  return (
    <ContextMenuItem
      data-tab-selection-archive={unarchive ? "unarchive" : "archive"}
      onSelect={() => {
        for (const id of ids) void onToggleArchive(id, !unarchive)
      }}
    >
      {unarchive
        ? t("unarchiveSelectedSessions", { count })
        : t("archiveSelectedSessions", { count })}
    </ContextMenuItem>
  )
}

/**
 * "Move Tabs to New Window", "Move Tabs to Window ▸" and "Move Tabs to
 * Space ▸" for the selected tabs (each split tab with both panes). Only
 * sessions move: drafts and sub-agent threads stay, and the counts say how
 * many go. Nothing shows when none can.
 */
function SelectedTabsWindowItems({ tabIds }: { tabIds: readonly string[] }) {
  const t = useTranslations("Folder.tabs")
  const tSpaces = useTranslations("Spaces")
  // The entries that can move (sessions, a split tab's both panes), as one
  // string so the selector stays stable.
  const movableKey = useTabStore((s) =>
    tabIds
      .filter((tabId) => {
        const partner = s.splitTabs[tabId]?.partner
        return (partner != null ? [tabId, partner] : [tabId]).every((id) => {
          const tab = s.rawTabs.find((x) => x.id === id)
          return (
            tab != null && tab.conversationId != null && tab.kind !== "subagent"
          )
        })
      })
      .join("\n")
  )
  const movable = movableKey === "" ? [] : movableKey.split("\n")
  // All of the window's tabs to a new window would leave this one empty.
  const entryCount = useTabStore(
    (s) => withoutSplitPartners(s.rawTabs, s.splitTabs).length
  )
  const takesAll = entryCount <= movable.length
  const windows = useSyncExternalStore(
    subscribeWindowRegistry,
    windowRegistrySnapshot,
    () => NO_WINDOWS
  )
  const serverKey = currentServerKey()
  const others = windows.filter((w) => w.serverKey === serverKey)
  const spacesSupported = useSpacesStore((s) => s.supported === true)
  const spaces = useSpacesStore((s) => s.spaces)
  const tabSet = useCurrentTabSet()
  const shownSpace = spaceOfTabSet(spaces, tabSet)
  const otherSpaces = spacesSupported
    ? spaces.filter((space) => space.id !== shownSpace?.id)
    : []

  const toSpace = useCallback(
    (space: Space) => {
      if (movableKey === "") return
      moveTabsToSpace(movableKey.split("\n"), space)
        .then((outcome) => {
          if (outcome === "moved") {
            toast(tSpaces("movedToSpace", { name: space.name }))
          }
        })
        .catch((err) => {
          console.error("[spaces] moving the tabs failed:", err)
          toast.error(tSpaces("moveFailed"))
        })
    },
    [movableKey, tSpaces]
  )

  const count = movable.length
  if (count === 0) return null
  return (
    <>
      <ContextMenuItem
        data-tab-selection-move-new-window
        disabled={takesAll}
        onSelect={() => moveTabsToNewWindow(movable)}
      >
        {t("moveSelectedToNewWindow", { count })}
      </ContextMenuItem>
      {others.length > 0 && (
        <ContextMenuSub>
          <ContextMenuSubTrigger data-tab-selection-move-to-window>
            {t("moveSelectedToWindow", { count })}
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="max-w-80">
            {others.map((w) => (
              <ContextMenuItem
                key={w.key}
                data-tab-selection-window-target={w.key}
                onSelect={() => moveTabsToWindow(movable, w.key)}
              >
                <span className="truncate">{w.title || w.key}</span>
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
      )}
      {otherSpaces.length > 0 && (
        <ContextMenuSub>
          <ContextMenuSubTrigger data-tab-selection-move-to-space>
            {t("moveSelectedToSpace", { count })}
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="max-w-80">
            {otherSpaces.map((space) => (
              <ContextMenuItem
                key={space.id}
                data-tab-selection-space-target={space.id}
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
