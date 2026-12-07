"use client"

/**
 * "Move to another computer ▸ <server>" in a session's menu: the desktop's
 * saved servers (remote workspaces), each opening the move dialog. Offered
 * in this machine's own window only — the session must be this machine's —
 * and disabled, with the reason as its tooltip, for an agent whose history
 * cannot move or a session that is busy.
 */

import {
  useCallback,
  useState,
  type ComponentType,
  type ReactNode,
} from "react"
import { MonitorUp, Server } from "lucide-react"
import { useTranslations } from "next-intl"

import {
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu"
import { toErrorMessage } from "@/lib/app-error"
import { isRemoteDesktopWindow } from "@/lib/platform"
import { listRemoteWorkspaceConnections } from "@/lib/remote-workspace"
import {
  canOfferMoveToServer,
  moveToServerBlock,
  type MoveToServerBlock,
} from "@/lib/session-transfer"
import { isDesktop } from "@/lib/transport"
import type {
  DbConversationSummary,
  RemoteWorkspaceConnection,
} from "@/lib/types"
import { openMoveToServer } from "@/stores/move-to-server-store"
import {
  useContinueInAgentBlock,
  useContinueInAgentBlockLabel,
} from "./continue-in-agent-menu-item"

/** Whether this window offers the move at all: the desktop's own window. */
export function moveToServerAvailableHere(): boolean {
  return isDesktop() && !isRemoteDesktopWindow()
}

/** The menu item component the session menu brings. */
type MenuItemComponent = ComponentType<{
  disabled?: boolean
  onSelect?: (event: Event) => void
  children?: ReactNode
}>

type Servers =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "ready"; list: RemoteWorkspaceConnection[] }
  | { state: "failed"; message: string }

export function MoveToServerMenuItem({
  conversation,
  item: Item,
}: {
  conversation: DbConversationSummary
  item: MenuItemComponent
}) {
  const t = useTranslations("MoveToServer")
  const busy = useContinueInAgentBlock(conversation.id)
  const busyLabel = useContinueInAgentBlockLabel()
  const [servers, setServers] = useState<Servers>({ state: "idle" })

  const load = useCallback((open: boolean) => {
    if (!open) return
    setServers({ state: "loading" })
    listRemoteWorkspaceConnections()
      .then((list) => setServers({ state: "ready", list }))
      .catch((err: unknown) =>
        setServers({ state: "failed", message: toErrorMessage(err) })
      )
  }, [])

  if (!moveToServerAvailableHere() || !canOfferMoveToServer(conversation)) {
    return null
  }

  const label = (
    <>
      <MonitorUp className="h-4 w-4" />
      {t("menuLabel")}
    </>
  )
  const block: MoveToServerBlock | null = moveToServerBlock(conversation)
  const reason = block
    ? t(block === "unsupported_agent" ? "blockUnsupported" : "blockNoSession")
    : busy && busy !== "no_session"
      ? busyLabel(busy)
      : null
  if (reason) {
    // A disabled item takes no pointer, so its wrapper carries the reason.
    return (
      <div title={reason} data-move-to-server-block={block ?? busy ?? ""}>
        <Item disabled>{label}</Item>
      </div>
    )
  }

  return (
    <ContextMenuSub onOpenChange={load}>
      <ContextMenuSubTrigger data-testid="move-to-server-trigger">
        {label}
      </ContextMenuSubTrigger>
      <ContextMenuSubContent>
        {servers.state === "loading" || servers.state === "idle" ? (
          <Item disabled>{t("loadingServers")}</Item>
        ) : null}
        {servers.state === "failed" ? (
          <div title={servers.message}>
            <Item disabled>{t("loadServersFailed")}</Item>
          </div>
        ) : null}
        {servers.state === "ready" && servers.list.length === 0 ? (
          <Item disabled>{t("noServers")}</Item>
        ) : null}
        {servers.state === "ready"
          ? servers.list.map((server) => (
              <Item
                key={server.id}
                onSelect={() =>
                  openMoveToServer({
                    conversationId: conversation.id,
                    connectionId: server.id,
                    serverName: server.name,
                  })
                }
              >
                <Server className="h-4 w-4" />
                {server.name}
              </Item>
            ))
          : null}
      </ContextMenuSubContent>
    </ContextMenuSub>
  )
}
