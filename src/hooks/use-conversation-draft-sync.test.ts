import { act, renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const api = vi.hoisted(() => ({
  getConversationDraft: vi.fn(),
  setConversationDraft: vi.fn(),
}))
const platform = vi.hoisted(() => ({
  handlers: new Map<string, (payload: unknown) => void>(),
  reconnect: [] as (() => unknown)[],
}))
vi.mock("@/lib/api", () => api)
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(async (event: string, handler: (p: unknown) => void) => {
    platform.handlers.set(event, handler)
    return () => platform.handlers.delete(event)
  }),
  onTransportReconnect: vi.fn((callback: () => unknown) => {
    platform.reconnect.push(callback)
    return () => {
      platform.reconnect = platform.reconnect.filter((c) => c !== callback)
    }
  }),
}))
vi.mock("@/lib/transport", () => ({
  isDesktop: () => false,
  getShellTransport: () => ({ call: vi.fn() }),
}))

import {
  conversationIdFromDraftKey,
  useConversationDraftSync,
} from "./use-conversation-draft-sync"
import { CONVERSATION_DRAFT_CHANGED_EVENT } from "@/lib/types"

function draft(text: string, rev: number, extra: Record<string, unknown> = {}) {
  return {
    conversationId: 7,
    text,
    doc: null,
    rev,
    updatedAt: "2026-11-29T10:00:00Z",
    clientId: "phone.1",
    deviceId: "phone",
    deviceName: "iPhone",
    deviceKind: "ios",
    ...extra,
  }
}

beforeEach(() => {
  api.getConversationDraft.mockReset()
  api.setConversationDraft.mockReset()
  platform.handlers.clear()
  platform.reconnect = []
  localStorage.clear()
})

describe("conversationIdFromDraftKey", () => {
  it("names the conversation of a saved session's draft only", () => {
    expect(conversationIdFromDraftKey("conv:42")).toBe(42)
    expect(conversationIdFromDraftKey("draft:tab-1")).toBeNull()
    expect(conversationIdFromDraftKey("canvas-draft:x")).toBeNull()
    expect(conversationIdFromDraftKey("conv:0")).toBeNull()
    expect(conversationIdFromDraftKey("conv:12x")).toBeNull()
    expect(conversationIdFromDraftKey(null)).toBeNull()
  })
})

describe("useConversationDraftSync", () => {
  function mount(enabled = true) {
    const composer = { text: "" }
    const applyRemote = vi.fn((d: { text: string }) => {
      composer.text = d.text
    })
    const hook = renderHook(
      (props: { enabled: boolean; paused: boolean }) =>
        useConversationDraftSync({
          conversationId: 7,
          enabled: props.enabled,
          ready: true,
          paused: props.paused,
          readLocal: () => ({ text: composer.text, doc: null }),
          applyRemote,
        }),
      { initialProps: { enabled, paused: false } }
    )
    return { composer, applyRemote, hook }
  }

  it("reads the server's draft, then follows the event", async () => {
    api.getConversationDraft.mockResolvedValue(draft("from the phone", 1))
    const { composer, applyRemote } = mount()
    await waitFor(() => expect(composer.text).toBe("from the phone"))
    expect(api.getConversationDraft).toHaveBeenCalledWith(7)
    await waitFor(() =>
      expect(platform.handlers.has(CONVERSATION_DRAFT_CHANGED_EVENT)).toBe(true)
    )
    act(() => {
      platform.handlers.get(CONVERSATION_DRAFT_CHANGED_EVENT)!(
        draft("from the phone, more", 2)
      )
    })
    expect(applyRemote).toHaveBeenCalledTimes(2)
    expect(composer.text).toBe("from the phone, more")
    // Payloads that are not drafts are dropped.
    act(() => {
      platform.handlers.get(CONVERSATION_DRAFT_CHANGED_EVENT)!({ junk: true })
    })
    expect(applyRemote).toHaveBeenCalledTimes(2)
  })

  it("shows the question and answers it", async () => {
    api.getConversationDraft.mockResolvedValue(null)
    api.setConversationDraft.mockResolvedValue({
      status: "saved",
      draft: draft("mine", 1, { clientId: "x" }),
    })
    const { composer, hook } = mount()
    await waitFor(() => expect(api.getConversationDraft).toHaveBeenCalled())
    await waitFor(() =>
      expect(platform.handlers.has(CONVERSATION_DRAFT_CHANGED_EVENT)).toBe(true)
    )
    composer.text = "mine"
    act(() => hook.result.current.localChanged())
    act(() => {
      platform.handlers.get(CONVERSATION_DRAFT_CHANGED_EVENT)!(
        draft("theirs", 1)
      )
    })
    expect(hook.result.current.notice).toMatchObject({
      deviceName: "iPhone",
      cleared: false,
    })
    act(() => hook.result.current.takeRemote())
    expect(composer.text).toBe("theirs")
    expect(hook.result.current.notice).toBeNull()
  })

  it("clears everywhere on a send", async () => {
    api.getConversationDraft.mockResolvedValue(draft("go", 3))
    api.setConversationDraft.mockResolvedValue({
      status: "saved",
      draft: draft("", 4),
    })
    const { composer, hook } = mount()
    await waitFor(() => expect(composer.text).toBe("go"))
    composer.text = ""
    act(() => hook.result.current.sent())
    await waitFor(() =>
      expect(api.setConversationDraft).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: 7,
          text: "",
          force: true,
          deviceKind: "web",
        })
      )
    )
  })

  it("does nothing with the setting off", async () => {
    api.getConversationDraft.mockResolvedValue(draft("from the phone", 1))
    const { composer, hook } = mount(false)
    act(() => hook.result.current.sent())
    await new Promise((r) => setTimeout(r, 30))
    expect(api.getConversationDraft).not.toHaveBeenCalled()
    expect(api.setConversationDraft).not.toHaveBeenCalled()
    expect(platform.handlers.size).toBe(0)
    expect(composer.text).toBe("")
  })

  it("reads again after a reconnect", async () => {
    api.getConversationDraft.mockResolvedValue(null)
    const { composer } = mount()
    await waitFor(() => expect(platform.reconnect).toHaveLength(1))
    await waitFor(() => expect(api.getConversationDraft).toHaveBeenCalled())
    api.getConversationDraft.mockResolvedValue(draft("while away", 1))
    await act(async () => {
      await platform.reconnect[0]()
    })
    expect(composer.text).toBe("while away")
  })
})
