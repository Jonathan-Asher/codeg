import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(async () => ({ version: 0, items: [] })),
  saveOpenedTabs: vi.fn(async () => ({ accepted: true, version: 1, tabs: [] })),
  getFolderConversation: vi.fn(),
}))

import { __resetWorkspaceWindowForTests } from "@/lib/workspace-window"
import { noteServerTabSet } from "@/lib/tab-set-cache"
import type { DbConversationSummary, OpenedTab } from "@/lib/types"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import { resetTabStore, useTabStore, type TabItem } from "@/stores/tab-store"
import {
  TAB_PREVIEW_STORAGE_KEY,
  __resetTabPreviewForTests,
  cachedTabPreview,
  loadTabPreview,
  rememberShownTabs,
} from "./tab-preview"

function row(conversationId: number, title: string): TabItem {
  return {
    id: `conv-1-claude_code-${conversationId}`,
    kind: "conversation",
    folderId: 1,
    conversationId,
    agentType: "claude_code",
    title,
    isPinned: true,
  }
}

beforeEach(() => {
  localStorage.clear()
  __resetWorkspaceWindowForTests(null, { kind: "space", spaceId: 3 })
  resetTabStore()
  resetAppWorkspaceStore()
  __resetTabPreviewForTests()
})

afterEach(() => {
  __resetWorkspaceWindowForTests()
})

describe("the picture of the strip a window leaves", () => {
  it("has the titles the strip shows, not a restored tab's placeholder", () => {
    // A restored row keeps its placeholder title; the strip shows the
    // derived one.
    useTabStore.setState({
      rawTabs: [row(5, "Loading..."), row(6, "Loading...")],
      tabs: [row(5, "Release notes"), row(6, "Billing retries")],
      activeTabId: "conv-1-claude_code-6",
      tabsHydrated: true,
    })
    rememberShownTabs()
    expect(cachedTabPreview({ kind: "space", spaceId: 3 })).toEqual([
      expect.objectContaining({
        title: "Release notes",
        active: false,
        anchored: false,
        transient: false,
      }),
      expect.objectContaining({
        title: "Billing retries",
        active: true,
        anchored: false,
        transient: false,
      }),
    ])
  })

  // The picture draws each tab's status mark as it is when it shows, so it
  // keeps which session each tab shows.
  it("names each tab's session, agent and status", () => {
    const working = { ...row(5, "Release notes"), status: "in_progress" }
    const draft: TabItem = {
      id: "new-1",
      kind: "conversation",
      folderId: 1,
      conversationId: null,
      agentType: "codex",
      title: "New conversation",
      isPinned: true,
    }
    useTabStore.setState({
      rawTabs: [working, draft] as TabItem[],
      tabs: [working, draft] as TabItem[],
      activeTabId: working.id,
      tabsHydrated: true,
    })
    rememberShownTabs()
    expect(cachedTabPreview({ kind: "space", spaceId: 3 })).toEqual([
      expect.objectContaining({
        conversationId: 5,
        agentType: "claude_code",
        subagent: false,
        status: "in_progress",
      }),
      expect.objectContaining({
        conversationId: null,
        agentType: "codex",
        subagent: false,
        status: null,
      }),
    ])
    // Kept on this device as they were.
    __resetTabPreviewForTests()
    expect(cachedTabPreview({ kind: "space", spaceId: 3 })?.[0]).toMatchObject({
      conversationId: 5,
      status: "in_progress",
    })
  })

  it("drops a picture kept before the tabs named their sessions", () => {
    localStorage.setItem(
      "codeg-space-tab-preview:v1",
      JSON.stringify({
        "local:s3": [
          { title: "Old", active: true, anchored: false, transient: false },
        ],
      })
    )
    localStorage.setItem(
      TAB_PREVIEW_STORAGE_KEY,
      JSON.stringify({
        "local:s3": [
          { title: "Old", active: true, anchored: false, transient: false },
        ],
      })
    )
    expect(cachedTabPreview({ kind: "space", spaceId: 3 })).toBeNull()
    expect(localStorage.getItem("codeg-space-tab-preview:v1")).toBeNull()
  })
})

describe("the picture of a set this device has not shown", () => {
  it("comes from the server's list, each tab with its session's status", async () => {
    useAppWorkspaceStore.setState({
      conversations: [
        {
          id: 9,
          folder_id: 1,
          title: "Billing retries",
          agent_type: "claude_code",
          status: "pending_review",
        } as DbConversationSummary,
      ],
    })
    noteServerTabSet({ kind: "space", spaceId: 4 }, 2, [
      {
        id: 9,
        folder_id: 1,
        conversation_id: 9,
        agent_type: "claude_code",
        position: 0,
        is_active: true,
        is_pinned: true,
      } as OpenedTab,
    ])
    expect(await loadTabPreview({ kind: "space", spaceId: 4 })).toEqual([
      {
        title: "Billing retries",
        active: true,
        anchored: false,
        transient: false,
        conversationId: 9,
        agentType: "claude_code",
        subagent: false,
        status: "pending_review",
      },
    ])
  })
})
