import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { resetClosedTabStackForTests } from "@/lib/closed-tab-stack"
import {
  buildNewConversationDraftStorageKey,
  clearMessageInputDraftV2,
  saveMessageInputDraftV2,
  setLiveComposerContent,
} from "@/lib/message-input-draft"
import { __resetWorkspaceWindowForTests } from "@/lib/workspace-window"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import { resetTabStore, useTabStore, type TabItem } from "@/stores/tab-store"
import type { FolderDetail } from "@/lib/types"

import {
  askToCloseWindow,
  currentEmptyWindowClose,
  emptyWindowClose,
} from "./empty-window-close"

const dialog = vi.hoisted(() => ({
  ask: vi.fn<(message: string, options?: unknown) => Promise<boolean>>(),
}))

vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: dialog.ask }))
vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(),
  saveOpenedTabs: vi.fn(),
  getFolderConversation: vi.fn(),
}))
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(),
  onTransportReconnect: vi.fn(),
}))

const folder = { id: 1, name: "repo", path: "/repo" } as unknown as FolderDetail

function session(id: string, conversationId: number): TabItem {
  return {
    id,
    kind: "conversation",
    folderId: 1,
    conversationId,
    agentType: "claude_code",
    title: id,
    isPinned: true,
  }
}

function newTab(id: string): TabItem {
  return {
    id,
    kind: "conversation",
    folderId: 1,
    conversationId: null,
    agentType: "claude_code",
    title: "New tab",
    isPinned: false,
  }
}

function subagentTab(id: string): TabItem {
  return {
    ...newTab(id),
    kind: "subagent",
    subagent: { parentConversationId: 7, toolCallId: "call-1" },
  }
}

function setTabs(rawTabs: TabItem[], activeTabId: string | null) {
  useTabStore.setState({ rawTabs, activeTabId })
}

const blank = () => true
const written = () => false

beforeEach(() => {
  resetTabStore()
  resetAppWorkspaceStore()
  resetClosedTabStackForTests()
  __resetWorkspaceWindowForTests(null)
  useAppWorkspaceStore.setState({ folders: [folder], allFolders: [folder] })
  dialog.ask.mockReset()
})

afterEach(() => {
  __resetWorkspaceWindowForTests()
  clearMessageInputDraftV2(buildNewConversationDraftStorageKey("draft-1"))
  setLiveComposerContent(
    buildNewConversationDraftStorageKey("draft-1"),
    "composer",
    false
  )
})

describe("emptyWindowClose", () => {
  it("closes a window holding one New tab, or nothing", () => {
    expect(emptyWindowClose([newTab("d")], 0, blank, true)).toBe("close")
    expect(emptyWindowClose([newTab("d")], 0, blank, false)).toBe("close")
    expect(emptyWindowClose([], 0, blank, false)).toBe("close")
  })

  it("leaves a window with a session, a sub-agent's thread or a second tab", () => {
    expect(emptyWindowClose([session("s", 7)], 0, blank, true)).toBeNull()
    expect(emptyWindowClose([subagentTab("a")], 0, blank, true)).toBeNull()
    expect(
      emptyWindowClose([newTab("d"), session("s", 7)], 0, blank, true)
    ).toBeNull()
    // Two New tabs (two groups, or two folders): more than one tab.
    expect(
      emptyWindowClose([newTab("d"), newTab("e")], 0, blank, true)
    ).toBeNull()
  })

  it("leaves a window with a file or browser tab open", () => {
    expect(emptyWindowClose([newTab("d")], 1, blank, true)).toBeNull()
    expect(emptyWindowClose([], 2, blank, true)).toBeNull()
  })

  // A primary window keeps its tabs while closed: the draft and its text are
  // there when it is opened again. An extra window's go with it.
  it("asks before an extra window takes unsent text with it", () => {
    expect(emptyWindowClose([newTab("d")], 0, written, true)).toBe("close")
    expect(emptyWindowClose([newTab("d")], 0, written, false)).toBe("ask")
  })
})

describe("currentEmptyWindowClose", () => {
  it("reads every tab of the window, in every folder", () => {
    setTabs([newTab("draft-1")], "draft-1")
    expect(currentEmptyWindowClose(0)).toBe("close")

    // Another folder's session, out of the strip while tabs follow the
    // folder, is still in this window.
    setTabs([newTab("draft-1"), { ...session("s", 7), folderId: 2 }], "draft-1")
    expect(currentEmptyWindowClose(0)).toBeNull()
  })

  it("closes the last session first, and the window on the next ⌘W", () => {
    setTabs([session("conv-1", 7)], "conv-1")
    expect(currentEmptyWindowClose(0)).toBeNull()

    // What ⌘W does then: the tab closes, and the window shows a New tab.
    useTabStore.getState().closeTab("conv-1")
    const { rawTabs, activeTabId } = useTabStore.getState()
    expect(rawTabs).toHaveLength(1)
    expect(rawTabs[0].conversationId).toBeNull()
    expect(activeTabId).toBe(rawTabs[0].id)
    expect(currentEmptyWindowClose(0)).toBe("close")
  })

  it("asks in an extra window whose New tab has saved text", () => {
    __resetWorkspaceWindowForTests(42)
    setTabs([newTab("draft-1")], "draft-1")
    expect(currentEmptyWindowClose(0)).toBe("close")

    saveMessageInputDraftV2(buildNewConversationDraftStorageKey("draft-1"), {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "hi" }] }],
    })
    expect(currentEmptyWindowClose(0)).toBe("ask")

    // The same text in a primary window: it comes back with the window.
    __resetWorkspaceWindowForTests(null)
    expect(currentEmptyWindowClose(0)).toBe("close")
  })

  it("asks in an extra window while text is still being typed", () => {
    __resetWorkspaceWindowForTests(42)
    setTabs([newTab("draft-1")], "draft-1")
    setLiveComposerContent(
      buildNewConversationDraftStorageKey("draft-1"),
      "composer",
      true
    )
    expect(currentEmptyWindowClose(0)).toBe("ask")
  })
})

describe("askToCloseWindow", () => {
  const prompt = {
    title: "Close this window?",
    message: "Unsent text",
    confirm: "Close Window",
    cancel: "Cancel",
  }

  it("asks with a warning sheet and the given labels", async () => {
    dialog.ask.mockResolvedValue(true)
    await expect(askToCloseWindow(prompt)).resolves.toBe(true)
    expect(dialog.ask).toHaveBeenCalledWith("Unsent text", {
      title: "Close this window?",
      kind: "warning",
      okLabel: "Close Window",
      cancelLabel: "Cancel",
    })
  })

  it("keeps the window when the answer is no, or no sheet can be shown", async () => {
    dialog.ask.mockResolvedValue(false)
    await expect(askToCloseWindow(prompt)).resolves.toBe(false)
    dialog.ask.mockRejectedValue(new Error("no dialog"))
    vi.spyOn(console, "warn").mockImplementation(() => {})
    await expect(askToCloseWindow(prompt)).resolves.toBe(false)
  })
})
