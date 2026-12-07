/**
 * The switcher's list with nothing typed against a server with spaces: the
 * sessions this device brought to the front, in every space, the latest
 * first; a row in another space marked with it; picking one going there
 * (the real `open-session-in-space`, with the switch itself stood in for).
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { SearchCommandDialog } from "./search-command-dialog"
import enMessages from "@/i18n/messages/en.json"
import type { Space } from "@/lib/spaces-api"
import type { DbConversationSummary } from "@/lib/types"
import {
  __resetFocusHistoryForTests,
  focusHistoryKey,
} from "@/lib/session-focus-history"
import { __resetWorkspaceWindowForTests } from "@/lib/workspace-window"
import { resetSpacesStore, useSpacesStore } from "@/stores/spaces-store"

const h = vi.hoisted(() => ({
  openTab: vi.fn(),
  findConversationSpaces: vi.fn(),
  switchWindowToSpace: vi.fn(),
  startIndex: vi.fn(() => () => {}),
  sessionSpaces: new Map<number, number[]>(),
  conversations: [] as unknown[],
  tabs: [] as Array<{
    id: string
    kind: "conversation"
    folderId: number
    conversationId: number | null
    agentType: string
    title: string
    isPinned: boolean
  }>,
  activeTabId: null as string | null,
}))

// The pick goes through the real `open-session-in-space`; the open rule
// itself stands in as a kept tab.
vi.mock("@/hooks/use-open-session", async () => {
  const { openSessionInItsSpace } = await import("@/lib/open-session-in-space")
  return {
    useGoToSession:
      () =>
      (
        target: { id: number; folderId: number; agentType: string },
        options: { here?: boolean }
      ) =>
        openSessionInItsSpace(
          {
            folderId: target.folderId,
            conversationId: target.id,
            agentType: target.agentType as never,
          },
          () => h.openTab(target.folderId, target.id, target.agentType, true),
          { here: options.here === true }
        ),
  }
})

vi.mock("@/components/agent-icon", () => ({ AgentIcon: () => null }))

vi.mock("@/stores/conversation-runtime-store", () => ({
  prefetchConversationDetail: vi.fn(),
  useConversationRuntimeStore: {
    getState: () => ({ byConversationId: new Map() }),
    subscribe: () => () => {},
  },
}))

vi.mock("@/lib/session-preconnect", () => ({
  preconnectConversation: vi.fn(),
  cancelConversationPreconnect: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  listAllConversations: vi.fn(async () => []),
  searchMessages: vi.fn(async () => []),
}))

vi.mock("@/lib/spaces-api", () => ({
  findConversationSpaces: (...args: unknown[]) =>
    h.findConversationSpaces(...args),
  listSpaces: vi.fn(async () => []),
  createSpace: vi.fn(),
  updateSpace: vi.fn(),
  reorderSpaces: vi.fn(),
  deleteSpace: vi.fn(),
}))

vi.mock("@/lib/space-switch", () => ({
  switchWindowToSpace: (...args: unknown[]) => h.switchWindowToSpace(...args),
}))

vi.mock("@/lib/window-bus", () => ({
  windowBusKey: () => "main",
  postWindowMessage: vi.fn(async () => {}),
}))

vi.mock("@/lib/session-space-index", () => ({
  startSessionSpaceIndex: () => h.startIndex(),
  useSessionSpaces: () => h.sessionSpaces,
}))

// What `open-session-in-space` reads of the window's tabs.
vi.mock("@/stores/tab-store", () => ({
  useTabStore: {
    getState: () => ({
      rawTabs: h.tabs,
      tabsHydrated: true,
    }),
    subscribe: () => () => {},
  },
  currentTabSetEpoch: () => 0,
}))

// What the switcher reads of them.
vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({ openTab: h.openTab }),
  useTabStore: Object.assign(
    (selector: (s: unknown) => unknown) =>
      selector({ tabs: h.tabs, activeTabId: h.activeTabId, splitTabs: {} }),
    {
      getState: () => ({
        tabs: h.tabs,
        activeTabId: h.activeTabId,
        splitTabs: {},
      }),
    }
  ),
}))

vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ openConversations: vi.fn() }),
}))

vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceActions: () => ({ openFilePreview: vi.fn() }),
}))

vi.mock("@/contexts/aux-panel-context", () => ({
  useAuxPanelActions: () => ({ revealInFileTree: vi.fn() }),
}))

vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({
    activeFolder: { id: 3, name: "codeg", path: "/work/codeg" },
    activeFolderId: 3,
  }),
}))

vi.mock("@/stores/app-workspace-store", () => ({
  useAppWorkspaceStore: (selector: (s: unknown) => unknown) =>
    selector({
      conversations: h.conversations,
      allFolders: [{ id: 3, name: "codeg", path: "/work/codeg" }],
      folderGroups: [],
    }),
}))

vi.mock("@/hooks/use-file-tree", () => ({
  useFileTree: () => ({ allFiles: [], loading: false, reset: vi.fn() }),
}))

function conv(id: number, title: string, updatedAt: string) {
  return {
    id,
    folder_id: 3,
    title,
    title_locked: false,
    agent_type: "claude_code",
    status: "completed",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 1,
    child_count: 0,
    created_at: updatedAt,
    updated_at: updatedAt,
    pinned_at: null,
    parent_id: null,
  } satisfies DbConversationSummary
}

function tabOf(id: number, title: string) {
  return {
    id: `tab-${id}`,
    kind: "conversation" as const,
    folderId: 3,
    conversationId: id,
    agentType: "claude_code",
    title,
    isPinned: false,
  }
}

function space(id: number, name: string, over: Partial<Space> = {}): Space {
  return {
    id,
    name,
    color: null,
    icon: null,
    sortOrder: id,
    isDefault: false,
    tabsVersion: 0,
    ...over,
  }
}

const SPACES = [
  space(1, "Main", { isDefault: true, sortOrder: 0 }),
  space(2, "Client", { color: "#3b82f6" }),
  space(3, "Ops", { icon: "🛠" }),
]

const T = (min: number) => Date.parse("2026-12-06T10:00:00Z") + min * 60_000

function renderDialog(onOpenChange = vi.fn()) {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SearchCommandDialog open onOpenChange={onOpenChange} />
    </NextIntlClientProvider>
  )
  return { user: userEvent.setup(), onOpenChange }
}

/** Each listed row's title, top to bottom, and the space it is marked with. */
function rows() {
  return screen.queryAllByRole("option").map((option) => ({
    title: option.querySelector("span.flex-1")?.textContent ?? "",
    space:
      option.querySelector("[data-space-badge]")?.textContent?.trim() ?? null,
  }))
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  __resetFocusHistoryForTests()
  __resetWorkspaceWindowForTests(null, { kind: "default" })
  resetSpacesStore()
  useSpacesStore.setState({ supported: true, spaces: SPACES })
  h.switchWindowToSpace.mockResolvedValue({ kind: "switched" })
  h.findConversationSpaces.mockResolvedValue([])
  h.conversations = [
    conv(1, "Here, in front", "2026-12-06T09:00:00Z"),
    conv(2, "Here, behind", "2026-12-06T09:00:00Z"),
    conv(7, "Space two tab", "2026-12-06T08:00:00Z"),
    conv(9, "Closed since", "2026-12-06T08:00:00Z"),
    conv(10, "Ops tab", "2026-12-06T08:00:00Z"),
    // The freshest activity, never brought to the front on this device.
    conv(11, "Busy elsewhere", "2026-12-06T11:00:00Z"),
  ]
  // This window shows the Default space: 1 in front, 2 behind it.
  h.tabs = [tabOf(1, "Here, in front"), tabOf(2, "Here, behind")]
  h.activeTabId = "tab-1"
  h.sessionSpaces = new Map([
    [1, [1]],
    [2, [1, 2]],
    [7, [2]],
    [10, [3]],
  ])
  // Space 1, then 7 in space 2, then 10 in space 3, then 9 (closed since),
  // then back to 1 in space 1.
  localStorage.setItem(
    focusHistoryKey(),
    JSON.stringify([
      { id: 1, at: T(50) },
      { id: 9, at: T(40) },
      { id: 10, at: T(30) },
      { id: 7, at: T(20) },
      { id: 2, at: T(10) },
    ])
  )
})

afterEach(() => {
  resetSpacesStore()
  __resetWorkspaceWindowForTests()
  localStorage.clear()
  __resetFocusHistoryForTests()
})

describe("SearchCommandDialog recent sessions across spaces", () => {
  it("lists what this device brought to the front, the latest first, in any space", async () => {
    renderDialog()

    await waitFor(() => expect(rows().length).toBeGreaterThan(0))
    expect(rows().map((r) => r.title)).toEqual([
      "Closed since",
      "Ops tab",
      "Space two tab",
      "Here, behind",
      "Busy elsewhere",
    ])
    // The session in front stays out.
    expect(screen.queryByText("Here, in front")).toBeNull()
  })

  it("marks a row in another space with it, not one here or closed", async () => {
    renderDialog()

    await waitFor(() => expect(rows().length).toBeGreaterThan(0))
    expect(rows()).toEqual([
      { title: "Closed since", space: null },
      { title: "Ops tab", space: "🛠Ops" },
      { title: "Space two tab", space: "Client" },
      // A tab of this space (and of another): it opens here.
      { title: "Here, behind", space: null },
      { title: "Busy elsewhere", space: null },
    ])
    const dot = document.querySelector<HTMLElement>(
      '[data-space-badge="2"] > span[aria-hidden="true"]'
    )
    expect(dot?.style.backgroundColor).not.toBe("")
  })

  it("keeps the spaces' sets while the server has more than one space", async () => {
    renderDialog()
    await waitFor(() => expect(h.startIndex).toHaveBeenCalledTimes(1))
  })

  it("goes to the row's space when it is picked", async () => {
    // Space 2's tab brought to the front last: it is the first row.
    localStorage.setItem(
      focusHistoryKey(),
      JSON.stringify([
        { id: 1, at: T(50) },
        { id: 7, at: T(45) },
      ])
    )
    __resetFocusHistoryForTests()
    h.findConversationSpaces.mockResolvedValue([2])
    const { user, onOpenChange } = renderDialog()
    await waitFor(() => expect(rows()[0]?.title).toBe("Space two tab"))

    await user.keyboard("{Enter}")

    await waitFor(() =>
      expect(h.switchWindowToSpace).toHaveBeenCalledWith(SPACES[1])
    )
    expect(h.findConversationSpaces).toHaveBeenCalledWith(7, "claude_code")
    // Opened there once its tabs are in.
    await waitFor(() =>
      expect(h.openTab).toHaveBeenCalledWith(3, 7, "claude_code", true)
    )
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
