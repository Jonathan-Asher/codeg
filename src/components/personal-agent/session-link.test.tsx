import { renderHook, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

const api = vi.hoisted(() => ({
  personalAgentConversationTarget: vi.fn(),
}))
const nav = vi.hoisted(() => ({
  openConversations: vi.fn(),
  goToSession: vi.fn(),
}))
const toasts = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock("@/lib/api", () => api)
vi.mock("sonner", () => ({ toast: toasts }))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ openConversations: nav.openConversations }),
}))
// Where it opens (its space, or here) has tests of its own
// (`open-session-in-space.test.ts`).
vi.mock("@/lib/open-session-in-space", () => ({
  goToSession: nav.goToSession,
}))

import { useSessionLinkOpener } from "./session-link"

afterEach(() => vi.clearAllMocks())

describe("a session link in a reply", () => {
  it("opens its conversation as a tab, in its project with its agent", async () => {
    api.personalAgentConversationTarget.mockResolvedValue({
      conversation_id: 88,
      folder_id: 3,
      agent_type: "claude_code",
      title: "Refactor parser",
    })
    const { result } = renderHook(() => useSessionLinkOpener())
    result.current(88)
    expect(api.personalAgentConversationTarget).toHaveBeenCalledWith(88)
    await waitFor(() =>
      expect(nav.goToSession).toHaveBeenCalledWith(
        { folderId: 3, conversationId: 88, agentType: "claude_code" },
        {
          pin: false,
          title: "Refactor parser",
          beforeOpen: nav.openConversations,
        }
      )
    )
  })

  it("says why when there is no such conversation", async () => {
    api.personalAgentConversationTarget.mockRejectedValue(
      new Error("no conversation #9")
    )
    const { result } = renderHook(() => useSessionLinkOpener())
    result.current(9)
    await waitFor(() => expect(toasts.error).toHaveBeenCalled())
    expect(nav.goToSession).not.toHaveBeenCalled()
  })
})
