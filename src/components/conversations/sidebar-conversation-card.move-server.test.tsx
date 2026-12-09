import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// A desktop window of this machine: the only place the move is offered.
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  isDesktop: () => true,
}))
vi.mock("@/lib/remote-workspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/remote-workspace")>()),
  listRemoteWorkspaceConnections: vi.fn(),
}))
vi.mock("@/components/agent-icon", () => ({ AgentIcon: () => null }))

import { resetCapabilitiesCacheForTests } from "@/lib/agent-capabilities"
import { listRemoteWorkspaceConnections } from "@/lib/remote-workspace"
import type {
  DbConversationSummary,
  FolderDetail,
  RemoteWorkspaceConnection,
} from "@/lib/types"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import { useMoveToServerStore } from "@/stores/move-to-server-store"
import { resetTabStore } from "@/stores/tab-store"
import enMessages from "@/i18n/messages/en.json"
import { SidebarConversationCard } from "./sidebar-conversation-card"

const AT = new Date(1_700_000_000_000).toISOString()
const noop = vi.fn()
const asyncNoop = vi.fn(async () => {})

function conv(
  overrides: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  return {
    id: 7,
    folder_id: 1,
    title: "Topic",
    title_locked: false,
    agent_type: "claude_code",
    status: "pending",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: "session-S1",
    message_count: 0,
    child_count: 0,
    created_at: AT,
    updated_at: AT,
    pinned_at: null,
    ...overrides,
  }
}

const BOX: RemoteWorkspaceConnection = {
  id: 3,
  name: "Box",
  base_url: "http://box:3080",
  token: "t",
  headers: [],
  sort_order: 0,
  created_at: AT,
  updated_at: AT,
}

function renderCard(c: DbConversationSummary) {
  useAppWorkspaceStore.setState({ conversations: [c] })
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SidebarConversationCard
        conversation={c}
        isSelected={false}
        timeLabel=""
        onSelect={noop}
        onDoubleClick={noop}
        onRename={asyncNoop}
        onDelete={asyncNoop}
        onStatusChange={asyncNoop}
      />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  localStorage.clear()
  resetCapabilitiesCacheForTests()
  resetTabStore()
  resetAppWorkspaceStore()
  useMoveToServerStore.setState({ request: null })
  const app = { id: 1, name: "app", path: "/work/app" } as FolderDetail
  useAppWorkspaceStore.setState({ folders: [app], allFolders: [app] })
  vi.mocked(listRemoteWorkspaceConnections).mockReset().mockResolvedValue([BOX])
})

afterEach(cleanup)

describe("SidebarConversationCard Move to another computer", () => {
  it("lists the saved servers and opens the move for the one picked", async () => {
    const view = renderCard(conv())
    fireEvent.contextMenu(view.getByText("Topic"))
    const trigger = screen.getByTestId("move-to-server-trigger")
    expect(trigger.textContent).toContain("Move to another computer")
    fireEvent.keyDown(trigger, { key: "ArrowRight" })
    fireEvent.click(await screen.findByText("Box"))
    expect(listRemoteWorkspaceConnections).toHaveBeenCalled()
    expect(useMoveToServerStore.getState().request).toEqual({
      conversationId: 7,
      connectionId: 3,
      serverName: "Box",
    })
  })

  it("is disabled, with the reason, for an agent whose history cannot move", () => {
    const view = renderCard(conv({ agent_type: "gemini" }))
    fireEvent.contextMenu(view.getByText("Topic"))
    const blocked = document.querySelector(
      '[data-move-to-server-block="unsupported_agent"]'
    )
    expect(blocked?.getAttribute("title")).toBe(
      "Only Claude Code, Codex and Pi sessions can move to another computer."
    )
    expect(screen.queryByTestId("move-to-server-trigger")).toBeNull()
  })

  it.each([
    ["a chat", conv({ kind: "chat" })],
    ["a sub-session", conv({ kind: "delegate", parent_id: 3 })],
  ])("is not offered for %s", (_, c) => {
    const view = renderCard(c)
    fireEvent.contextMenu(view.getByText("Topic"))
    expect(view.queryByText("Move to another computer")).toBeNull()
  })
})
