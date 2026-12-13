import type { ReactNode } from "react"
import { act, renderHook } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { DbConversationSummary } from "@/lib/types"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"

const h = vi.hoisted(() => ({
  archive: vi.fn((conversationId: number, archived: boolean) => {
    void conversationId
    void archived
    return Promise.resolve()
  }),
  pin: vi.fn((conversationId: number, pinned: boolean) => {
    void conversationId
    void pinned
    return Promise.resolve()
  }),
  closeConversationTab: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  updateConversationArchived: h.archive,
  updateConversationPinned: h.pin,
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({
    closeConversationTab: h.closeConversationTab,
    openNewConversationTab: vi.fn(),
  }),
}))
vi.mock("@/components/conversations/conversation-manage-host", () => ({
  openConversationManager: vi.fn(),
}))
vi.mock("sonner", () => ({ toast: { error: h.toastError, success: vi.fn() } }))

import { useSessionActionHandlers } from "./use-session-action-handlers"

const PINNED_AT = "2026-12-01T10:00:00.000Z"

function session(
  overrides: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  return {
    id: 7,
    folder_id: 3,
    title: "s",
    title_locked: false,
    agent_type: "codex",
    status: "in_progress",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: "2026-12-01T09:00:00.000Z",
    updated_at: "2026-12-01T09:30:00.000Z",
    pinned_at: PINNED_AT,
    pin_order: 0,
    archived_at: null,
    ...overrides,
  }
}

function wrapper({ children }: { children: ReactNode }) {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {children}
    </NextIntlClientProvider>
  )
}

const row = () =>
  useAppWorkspaceStore.getState().conversations.find((c) => c.id === 7)!

describe("useSessionActionHandlers: archive", () => {
  beforeEach(() => {
    h.archive.mockReset()
    h.archive.mockImplementation(() => Promise.resolve())
    h.pin.mockClear()
    h.closeConversationTab.mockClear()
    h.toastError.mockClear()
    resetAppWorkspaceStore()
    useAppWorkspaceStore.setState({ conversations: [session()] })
  })

  it("archives at once: unpinned, tab closed, activity untouched", async () => {
    const { result } = renderHook(() => useSessionActionHandlers(), {
      wrapper,
    })
    await act(() => result.current.onToggleArchive(7, true))

    expect(h.archive).toHaveBeenCalledWith(7, true)
    expect(row().archived_at).toEqual(expect.any(String))
    expect(row().pinned_at).toBeNull()
    expect(row().pin_order).toBeNull()
    expect(row().updated_at).toBe("2026-12-01T09:30:00.000Z")
    expect(h.closeConversationTab).toHaveBeenCalledWith(3, 7, "codex")
  })

  it("puts the row back and says so when the server refuses", async () => {
    h.archive.mockImplementation(() => Promise.reject(new Error("boom")))
    const { result } = renderHook(() => useSessionActionHandlers(), {
      wrapper,
    })
    await act(() => result.current.onToggleArchive(7, true))

    expect(row().archived_at).toBeNull()
    expect(row().pinned_at).toBe(PINNED_AT)
    expect(row().pin_order).toBe(0)
    expect(h.toastError).toHaveBeenCalledTimes(1)
    expect(String(h.toastError.mock.calls[0][0])).toContain("boom")
  })

  it("unarchives without reopening or closing anything", async () => {
    useAppWorkspaceStore.setState({
      conversations: [
        session({ archived_at: PINNED_AT, pinned_at: null, pin_order: null }),
      ],
    })
    const { result } = renderHook(() => useSessionActionHandlers(), {
      wrapper,
    })
    await act(() => result.current.onToggleArchive(7, false))

    expect(h.archive).toHaveBeenCalledWith(7, false)
    expect(row().archived_at).toBeNull()
    expect(row().pinned_at).toBeNull()
    expect(h.closeConversationTab).not.toHaveBeenCalled()
  })

  it("takes an archived session out of the archive when it is pinned", async () => {
    useAppWorkspaceStore.setState({
      conversations: [
        session({ archived_at: PINNED_AT, pinned_at: null, pin_order: null }),
      ],
    })
    const { result } = renderHook(() => useSessionActionHandlers(), {
      wrapper,
    })
    await act(() => result.current.onTogglePin(7, true))

    expect(h.pin).toHaveBeenCalledWith(7, true)
    expect(row().pinned_at).toEqual(expect.any(String))
    expect(row().archived_at).toBeNull()
  })
})
