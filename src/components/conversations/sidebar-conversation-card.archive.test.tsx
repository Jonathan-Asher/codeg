import { type ReactElement } from "react"
import { cleanup, fireEvent, render } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { SidebarConversationCard } from "./sidebar-conversation-card"
import type { DbConversationSummary } from "@/lib/types"
import enMessages from "@/i18n/messages/en.json"

vi.mock("@/components/agent-icon", () => ({ AgentIcon: () => null }))

const NOW = 1_700_000_000_000
const { archive, unarchive } = enMessages.Folder.conversationCard

const onSelect = vi.fn()
const onRename = vi.fn(async () => {})
const onDelete = vi.fn(async () => {})
const onStatusChange = vi.fn(async () => {})
const onTogglePin = vi.fn()
const onToggleArchive = vi.fn()

function conv(
  id: number,
  overrides: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  const at = new Date(NOW - 5 * 60_000).toISOString()
  return {
    id,
    folder_id: 1,
    title: `conv-${id}`,
    title_locked: false,
    agent_type: "codex",
    status: "pending",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: at,
    updated_at: at,
    pinned_at: null,
    archived_at: null,
    ...overrides,
  }
}

const ARCHIVED = { archived_at: new Date(NOW).toISOString() }

function renderCard(c: DbConversationSummary, withArchive = true) {
  const ui: ReactElement = (
    <SidebarConversationCard
      conversation={c}
      isSelected={false}
      timeLabel="5m"
      onSelect={onSelect}
      onRename={onRename}
      onDelete={onDelete}
      onStatusChange={onStatusChange}
      onTogglePin={onTogglePin}
      onToggleArchive={withArchive ? onToggleArchive : undefined}
    />
  )
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  onToggleArchive.mockClear()
  onTogglePin.mockClear()
})
afterEach(cleanup)

describe("SidebarConversationCard — per-session archive", () => {
  it("offers Archive session in the menu and requests archiving", () => {
    const { getByText, queryByText } = renderCard(conv(1))
    fireEvent.contextMenu(getByText("conv-1"))
    expect(queryByText(unarchive)).toBeNull()
    fireEvent.click(getByText(archive))
    expect(onToggleArchive).toHaveBeenCalledWith(1, true)
  })

  it("offers Unarchive session for an archived session", () => {
    const { getByText, queryByText } = renderCard(conv(2, ARCHIVED))
    fireEvent.contextMenu(getByText("conv-2"))
    expect(queryByText(archive)).toBeNull()
    fireEvent.click(getByText(unarchive))
    expect(onToggleArchive).toHaveBeenCalledWith(2, false)
  })

  it("brings an archived row back from its hover action, in place of the pin", () => {
    const { getByLabelText, queryByLabelText } = renderCard(conv(3, ARCHIVED))
    expect(queryByLabelText("Pin")).toBeNull()
    fireEvent.click(getByLabelText(unarchive))
    expect(onToggleArchive).toHaveBeenCalledWith(3, false)
    expect(onTogglePin).not.toHaveBeenCalled()
  })

  it("keeps the pin, and no Unarchive, as the hover action of a live row", () => {
    const { getByLabelText, queryByLabelText } = renderCard(conv(4))
    expect(queryByLabelText(unarchive)).toBeNull()
    expect(getByLabelText("Pin")).toBeTruthy()
  })

  it("offers no archive on a sub-session (it goes with its parent)", () => {
    const { getByText, queryByText } = renderCard(conv(5, { parent_id: 1 }))
    fireEvent.contextMenu(getByText("conv-5"))
    expect(queryByText(archive)).toBeNull()
    expect(queryByText(unarchive)).toBeNull()
  })

  it("leaves the item out when the menu has no archive action", () => {
    const { getByText, queryByText } = renderCard(conv(6), false)
    fireEvent.contextMenu(getByText("conv-6"))
    expect(queryByText(archive)).toBeNull()
  })
})
