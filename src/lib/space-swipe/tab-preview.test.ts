import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(async () => ({ version: 0, items: [] })),
  saveOpenedTabs: vi.fn(async () => ({ accepted: true, version: 1, tabs: [] })),
  getFolderConversation: vi.fn(),
}))

import { __resetWorkspaceWindowForTests } from "@/lib/workspace-window"
import { resetTabStore, useTabStore, type TabItem } from "@/stores/tab-store"
import {
  __resetTabPreviewForTests,
  cachedTabPreview,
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
      {
        title: "Release notes",
        active: false,
        anchored: false,
        transient: false,
      },
      {
        title: "Billing retries",
        active: true,
        anchored: false,
        transient: false,
      },
    ])
  })
})
