"use client"

import { useEffect } from "react"

import { useAssistantsBadge } from "@/components/layout/sidebar"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { usePrimaryAgent } from "@/contexts/personal-agent-context"
import { useRemoteConnection } from "@/contexts/remote-connection-context"
import { useTabStore } from "@/contexts/tab-context"
import { useCurrentTabSet } from "@/hooks/use-current-tab-set"
import { isDesktop } from "@/lib/platform"
import { workspaceWindowTitle } from "@/lib/workspace-window-title"
import { spaceOfTabSet, useSpacesStore } from "@/stores/spaces-store"

/** The page's title: the space, the tab in front, the folder and the server
 *  (`workspaceWindowTitle`), and on the web — no dock to badge — how many
 *  assistants have something unread, "(2) …" (10.10). */
export function WorkspaceDocumentTitle() {
  const { activeFolder } = useActiveFolder()
  const tabTitle = useTabStore(
    (s) => s.tabs.find((tab) => tab.id === s.activeTabId)?.title ?? null
  )
  const serverName = useRemoteConnection()?.connection?.name ?? null
  // The space leads once the server has more than the Default one: every
  // window then says which space it shows.
  const tabSet = useCurrentTabSet()
  const spaceName = useSpacesStore((s) =>
    s.supported === true && s.spaces.length > 1
      ? (spaceOfTabSet(s.spaces, tabSet)?.name ?? null)
      : null
  )
  const { snapshot, needsOwner } = usePrimaryAgent()
  const { unreadBots } = useAssistantsBadge(
    snapshot?.agent?.id ?? null,
    snapshot?.status.unseen ?? 0,
    needsOwner
  )
  const count = isDesktop() ? 0 : unreadBots

  useEffect(() => {
    const base = workspaceWindowTitle({
      spaceName,
      tabTitle,
      folderName: activeFolder?.name,
      serverName,
    })
    document.title = count > 0 ? `(${count}) ${base}` : base
  }, [activeFolder, tabTitle, serverName, spaceName, count])

  return null
}
