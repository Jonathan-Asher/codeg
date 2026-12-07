import { act, cleanup, render } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type {
  DbConversationSummary,
  FolderDetail,
  OpenedTab,
} from "@/lib/types"

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn() }),
}))
vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceView: () => ({
    mode: "conversation",
    conversationMaximized: false,
  }),
  useWorkspaceActions: () => ({ toggleConversationMaximized: vi.fn() }),
}))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: null }),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ openConversations: vi.fn() }),
}))
vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(async () => ({ version: 0, items: [] })),
  saveOpenedTabs: vi.fn(async () => ({ accepted: true, version: 1, tabs: [] })),
  getFolderConversation: vi.fn(),
}))
vi.mock("@/lib/spaces-api", () => ({
  listSpaceTabs: vi.fn(async () => ({ version: 0, items: [] })),
  saveSpaceTabs: vi.fn(async () => ({ accepted: true, version: 1, tabs: [] })),
}))
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(),
  onTransportReconnect: vi.fn(),
}))
vi.mock("@/lib/window-bus", () => ({
  windowBusKey: () => "web-self",
  postWindowMessage: vi.fn(async () => {}),
}))

import { TabBar } from "@/components/tabs/tab-bar"
import { SpaceSwipeStripHost } from "./space-swipe-layers"
import {
  __resetSpaceSwipeForTests,
  useSpaceSwipeView,
} from "@/lib/space-swipe/controller"
import type { PreviewTab } from "@/lib/space-swipe/tab-preview"
import {
  __resetWorkspaceWindowForTests,
  type TabSetRef,
} from "@/lib/workspace-window"
import { noteServerTabSet } from "@/lib/tab-set-cache"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import {
  __resetConversationAttentionForTests,
  useConversationAttentionStore,
} from "@/stores/conversation-attention-store"
import {
  __resetConversationBackgroundForTests,
  useConversationBackgroundStore,
} from "@/stores/conversation-background-store"
import { useFolderTabsStore } from "@/stores/folder-tabs-store"
import { useTabArrangeStore } from "@/stores/tab-arrangement-store"
import { reloadTabSet, resetTabStore, useTabStore } from "@/stores/tab-store"

// A space of three sessions: one working (a turn of its own running, as the
// server's background status says), one waiting on the user (a permission),
// one done (waiting for review).
const WORKING = 9
const WAITING = 10
const DONE = 11

const folder = { id: 1, name: "repo", path: "/repo" } as FolderDetail
const space = (spaceId: number): TabSetRef => ({ kind: "space", spaceId })
const tabId = (conversationId: number) => `conv-1-claude_code-${conversationId}`

function summary(
  id: number,
  title: string,
  status: DbConversationSummary["status"]
): DbConversationSummary {
  return {
    id,
    folder_id: 1,
    title,
    title_locked: false,
    agent_type: "claude_code",
    status,
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 4,
    child_count: 0,
    created_at: "2026-12-01T09:00:00.000Z",
    updated_at: "2026-12-01T09:30:00.000Z",
    pinned_at: null,
  }
}

function opened(conversationId: number, position: number): OpenedTab {
  return {
    id: conversationId,
    folder_id: 1,
    conversation_id: conversationId,
    agent_type: "claude_code",
    position,
    is_active: position === 1,
    is_pinned: true,
  } as OpenedTab
}

function previewTab(
  conversationId: number | null,
  title: string,
  over: Partial<PreviewTab> = {}
): PreviewTab {
  return {
    title,
    active: false,
    anchored: false,
    transient: false,
    conversationId,
    agentType: "claude_code",
    subagent: false,
    status: null,
    ...over,
  }
}

const withIntl = (children: React.ReactNode) => (
  <NextIntlClientProvider locale="en" messages={enMessages}>
    {children}
  </NextIntlClientProvider>
)

/** What a tab's mark shows: the attention kind, or the dot's color and
 *  activity. */
function markOf(el: Element | null): string {
  if (!el) return "absent"
  const attention = el.querySelector("[data-attention]")
  if (attention) return `attention:${attention.getAttribute("data-attention")}`
  const dot = Array.from(el.querySelectorAll("span.rounded-full")).find((s) =>
    /\bbg-(yellow|blue|green|red|gray)-/.test(s.className)
  )
  if (!dot) return "none"
  const color = /\bbg-(yellow|blue|green|red|gray)-/.exec(dot.className)![1]
  const activity = dot.getAttribute("data-activity")
  return activity ? `${color}:${activity}` : color
}

/** A picture tab's title, as its label shows it. */
const titleOf = (el: Element | null) =>
  el?.querySelector(".browser-tab-label")?.textContent ?? null

beforeEach(() => {
  localStorage.clear()
  __resetWorkspaceWindowForTests(null, space(3))
  resetTabStore()
  resetAppWorkspaceStore()
  __resetConversationAttentionForTests()
  __resetConversationBackgroundForTests()
  __resetSpaceSwipeForTests()
  useFolderTabsStore.setState({ enabled: false, scope: "global" })
  useTabArrangeStore.setState({
    groupBy: "none",
    sort: "manual",
    groupOrder: { folder: [], status: [] },
    collapsedRuns: new Set(),
    hydrated: true,
  })
  useAppWorkspaceStore.setState({
    folders: [folder],
    allFolders: [folder],
    branches: new Map(),
    conversationsLoading: false,
    conversations: [
      summary(WORKING, "Billing retries", "in_progress"),
      summary(WAITING, "Release notes", "in_progress"),
      summary(DONE, "Cache warmup", "pending_review"),
    ],
  })
  useConversationAttentionStore.getState().applySnapshot([
    {
      conversation_id: WAITING,
      root_conversation_id: WAITING,
      kind: "permission",
    },
  ])
  useConversationBackgroundStore.getState().applySnapshot([
    {
      conversation_id: WORKING,
      background: { task_count: 0, out_of_turn: true, held_open: false },
    },
  ])
})

afterEach(() => {
  cleanup()
  __resetWorkspaceWindowForTests()
})

describe("a tab's status mark when its space comes on screen", () => {
  it("is on the strip in the frame of a switch, from what the window knows", () => {
    // The window has a copy of the arriving space's tabs (it showed it
    // before, or read it ahead): the switch puts them on screen at once.
    noteServerTabSet(space(4), 3, [
      opened(WORKING, 0),
      opened(WAITING, 1),
      opened(DONE, 2),
    ])
    useTabStore.setState({ tabsHydrated: true })
    const { container } = render(withIntl(<TabBar />))
    act(() => {
      expect(reloadTabSet(space(4))).toBe(true)
    })
    // The first render of the arriving strip, before any timer, effect
    // chain or server answer: every mark is already the session's.
    const slot = (id: number) =>
      container.querySelector(`[data-strip-slot][data-tab-id="${tabId(id)}"]`)
    expect(markOf(slot(WORKING))).toBe("yellow:working")
    expect(markOf(slot(WAITING))).toBe("attention:permission")
    expect(markOf(slot(DONE))).toBe("blue")
  })

  it("is in the picture a swipe or a step slides in, from its first frame", () => {
    useSpaceSwipeView.setState({
      active: true,
      preview: [
        previewTab(WORKING, "Billing retries"),
        previewTab(WAITING, "Release notes", { active: true }),
        previewTab(DONE, "Cache warmup"),
      ],
    })
    const { container } = render(
      withIntl(
        <SpaceSwipeStripHost>
          <div />
        </SpaceSwipeStripHost>
      )
    )
    const tabs = Array.from(
      container.querySelectorAll("[data-space-swipe-preview-tab]")
    )
    expect(tabs.map(markOf)).toEqual([
      "yellow:working",
      "attention:permission",
      "blue",
    ])
    // Drawn as the strip draws a tab: the active one carries its close
    // button's place, the others none.
    expect(tabs[1].getAttribute("data-active")).toBe("true")
    expect(tabs.map(titleOf)).toEqual([
      "Billing retries",
      "Release notes",
      "Cache warmup",
    ])
  })

  it("in the picture, follows the session while the picture shows", () => {
    useSpaceSwipeView.setState({
      active: true,
      preview: [previewTab(WAITING, "Release notes")],
    })
    const { container } = render(
      withIntl(
        <SpaceSwipeStripHost>
          <div />
        </SpaceSwipeStripHost>
      )
    )
    const tab = () => container.querySelector("[data-space-swipe-preview-tab]")
    expect(markOf(tab())).toBe("attention:permission")
    // Answered elsewhere meanwhile, and renamed: the picture says so.
    act(() => {
      useConversationAttentionStore.getState().applySnapshot([])
      useAppWorkspaceStore.setState({
        conversations: [
          summary(WORKING, "Billing retries", "in_progress"),
          summary(WAITING, "Release notes v2", "completed"),
          summary(DONE, "Cache warmup", "pending_review"),
        ],
      })
    })
    expect(markOf(tab())).toBe("green")
    expect(titleOf(tab())).toBe("Release notes v2")
  })

  it("in the picture, keeps what it kept for a session the list does not hold", () => {
    useSpaceSwipeView.setState({
      active: true,
      preview: [
        previewTab(77, "A sub-agent", {
          status: "in_progress",
          subagent: true,
        }),
        previewTab(null, "New conversation"),
      ],
    })
    const { container } = render(
      withIntl(
        <SpaceSwipeStripHost>
          <div />
        </SpaceSwipeStripHost>
      )
    )
    const tabs = Array.from(
      container.querySelectorAll("[data-space-swipe-preview-tab]")
    )
    expect(tabs.map(markOf)).toEqual(["yellow", "gray"])
    expect(tabs.map(titleOf)).toEqual(["A sub-agent", "New conversation"])
  })
})
