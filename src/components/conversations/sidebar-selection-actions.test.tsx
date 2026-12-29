import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  ATTACH_SESSIONS_TO_SESSION_EVENT,
  type AttachSessionsToSessionDetail,
} from "@/lib/session-attachment-events"
import type { DbConversationSummary } from "@/lib/types"
import {
  clearSidebarSelection,
  setSidebarSelection,
  useSidebarSelectionStore,
} from "@/stores/sidebar-selection-store"
import { useTabStore, type TabItem } from "@/stores/tab-store"
import { SidebarConversationCard } from "./sidebar-conversation-card"
import { SidebarSelectionBar } from "./sidebar-selection-actions"

const probe = vi.hoisted(() => ({ renders: [] as number[] }))
vi.mock("./sidebar-conversation-hover-details", () => ({
  SidebarConversationHoverDetails: () => null,
}))
vi.mock("@/hooks/use-conversation-tags", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-conversation-tags")>()),
  useResolvedTags: (ids: number[]) => {
    // Each row's own tag list names it: once per render of its card.
    probe.renders.push(ids[0])
    return []
  },
}))

const session = (id: number): DbConversationSummary => ({
  id,
  folder_id: 1,
  title: `Session ${id}`,
  title_locked: false,
  agent_type: "codex",
  status: "pending_review",
  kind: "regular",
  model: null,
  git_branch: null,
  external_id: null,
  message_count: 0,
  child_count: 0,
  created_at: new Date(0).toISOString(),
  updated_at: new Date(0).toISOString(),
  pinned_at: null,
  tag_ids: [id],
})
const SESSIONS = [1, 2, 3, 4].map(session)
const noop = vi.fn()
const later = vi.fn(async () => {})

const select = (...ids: number[]) =>
  act(() =>
    setSidebarSelection({
      sessions: SESSIONS.filter((s) => ids.includes(s.id)),
      anchor: null,
    })
  )
const selected = () =>
  useSidebarSelectionStore.getState().sessions.map((s) => s.id)
const openChat = (open = true) =>
  act(() =>
    useTabStore.setState({
      tabs: open ? [{ id: "tab-1", kind: "conversation" } as TabItem] : [],
      activeTabId: open ? "tab-1" : null,
    })
  )

describe("the sessions selected in the sidebar", () => {
  let accepts: boolean
  const added: AttachSessionsToSessionDetail[] = []
  const onAdd = (event: Event) => {
    const { detail } = event as CustomEvent<AttachSessionsToSessionDetail>
    added.push(detail)
    detail.accepted = accepts
  }

  beforeEach(() => {
    accepts = true
    added.length = 0
    window.addEventListener(ATTACH_SESSIONS_TO_SESSION_EVENT, onAdd)
    openChat()
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        {SESSIONS.map((s) => (
          <SidebarConversationCard
            key={s.id}
            conversation={s}
            isSelected={s.id === 4}
            onSelect={noop}
            onRename={later}
            onDelete={later}
            onStatusChange={later}
          />
        ))}
        <SidebarSelectionBar />
      </NextIntlClientProvider>
    )
  })

  afterEach(() => {
    window.removeEventListener(ATTACH_SESSIONS_TO_SESSION_EVENT, onAdd)
    cleanup()
    clearSidebarSelection()
    openChat(false)
  })

  const row = (id: number) =>
    document.querySelector(`[data-conv-key="codex:${id}"]`)!
  const bar = () => screen.queryByTestId("sidebar-selection-bar")

  it("are marked on their rows, for assistive tech too", () => {
    select(1, 3)
    expect(
      SESSIONS.map((s) => row(s.id).getAttribute("aria-selected"))
    ).toEqual(["true", null, "true", null])
    expect(
      screen.getByRole("button", { name: /Session 1\s*Selected/ })
    ).toBeTruthy()
    // Not the same thing as the open session's row.
    expect(row(4).textContent).not.toContain("Selected")
  })

  it("render only the rows whose mark changes", () => {
    select(1)
    probe.renders = []
    select(1, 3)
    expect(probe.renders).toEqual([3])
    probe.renders = []
    act(clearSidebarSelection)
    expect(probe.renders.sort()).toEqual([1, 3])
  })

  it("show their count from two on, and go with its clear button", () => {
    select(1)
    expect(bar()).toBeNull()
    select(1, 2, 3)
    expect(bar()?.textContent).toContain("3 selected")
    fireEvent.click(screen.getByLabelText("Clear selection"))
    expect(selected()).toEqual([])
    expect(bar()).toBeNull()
  })

  it("are added to the chat in front from the bar, and let go", () => {
    select(3, 1)
    fireEvent.click(screen.getByText("Add to chat"))
    expect(
      added.map((d) => [d.tabId, d.conversations.map((c) => c.id)])
    ).toEqual([["tab-1", [1, 3]]])
    expect(added[0].point).toBeUndefined()
    expect(selected()).toEqual([])
  })

  it("stay when the chat has no composer to take them", () => {
    const error = vi.spyOn(toast, "error").mockImplementation(() => "")
    accepts = false
    select(1, 2)
    fireEvent.click(screen.getByText("Add to chat"))
    expect(error).toHaveBeenCalledTimes(1)
    expect(selected()).toEqual([1, 2])
    error.mockRestore()
  })

  it("can't be added with no chat open", () => {
    openChat(false)
    select(1, 2)
    expect(
      (screen.getByText("Add to chat") as HTMLButtonElement).disabled
    ).toBe(true)
    fireEvent.contextMenu(row(1))
    expect(
      screen
        .getByText("Add 2 sessions to chat")
        .closest('[role="menuitem"]')
        ?.getAttribute("aria-disabled")
    ).toBe("true")
  })

  it("have a menu of their own, without the session menu's actions", () => {
    select(1, 2)
    fireEvent.contextMenu(row(2))
    expect(
      screen.getAllByRole("menuitem").map((item) => item.textContent)
    ).toEqual(["Add 2 sessions to chat", "Clear selection"])
    fireEvent.click(screen.getByText("Add 2 sessions to chat"))
    expect(added[0].conversations.map((c) => c.id)).toEqual([1, 2])
    expect(selected()).toEqual([])
  })

  it.each([
    ["a row outside the selection", [1, 2], 3],
    ["the only selected row", [1], 1],
  ])("leave %s its own menu", (_name, ids, id) => {
    select(...ids)
    fireEvent.contextMenu(row(id))
    expect(screen.getByText("Rename")).toBeTruthy()
    expect(screen.queryByText("Clear selection")).toBeNull()
    expect(selected()).toEqual(ids)
  })
})
