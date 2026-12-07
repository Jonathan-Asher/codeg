import { act, cleanup, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  openNotificationTargetFromClick,
  type NotificationTarget,
} from "@/lib/notification-target"
import {
  resetScrollToLatestIntents,
  takeScrollToLatest,
} from "@/lib/scroll-to-latest-intent"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import { resetTabStore, useTabStore } from "@/stores/tab-store"
import { resetSpacesStore, useSpacesStore } from "@/stores/spaces-store"
import { __resetWorkspaceWindowForTests } from "@/lib/workspace-window"
import { noteServerTabSet } from "@/lib/tab-set-cache"
import type { DbConversationSummary, Space } from "@/lib/types"

const h = vi.hoisted(() => ({
  // What a switch answers, and what went over the window bus.
  switchTo: null as null | ((space: unknown) => Promise<unknown>),
  posts: [] as unknown[],
  desktop: true,
  takePending: vi.fn<() => Promise<unknown[]>>(async () => []),
  pendingHandler: null as null | (() => void),
  toastInfo: vi.fn(),
  openConversations: vi.fn(),
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
vi.mock("sonner", () => ({ toast: { info: h.toastInfo } }))
vi.mock("@/lib/transport", () => ({
  isDesktop: () => h.desktop,
  getActiveRemoteConnectionId: () => null,
}))
vi.mock("@/lib/notification", () => ({
  takePendingNotificationOpens: () => h.takePending(),
  onNotificationOpenPending: async (cb: () => void) => {
    h.pendingHandler = cb
    return () => {
      h.pendingHandler = null
    }
  },
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useOptionalWorkbenchRoute: () => ({ openConversations: h.openConversations }),
}))
vi.mock("@/lib/space-switch", () => ({
  switchWindowToSpace: (space: unknown) => h.switchTo!(space),
}))
vi.mock("@/lib/window-bus", () => ({
  windowBusKey: () => "main",
  postWindowMessage: async (message: unknown) => {
    h.posts.push(message)
  },
}))

import { NotificationClickBridge } from "./notification-click-bridge"

const TARGET: NotificationTarget = {
  contextKey: "conv-4-claude_code-17",
  folderId: 4,
  conversationId: 17,
  agentType: "claude_code",
}

function conversation(id: number, folderId: number) {
  return {
    id,
    folder_id: folderId,
    agent_type: "claude_code",
    title: "t",
  } as unknown as DbConversationSummary
}

let openTab: ReturnType<typeof vi.fn>
let switchTab: ReturnType<typeof vi.fn>
let refreshConversations: ReturnType<typeof vi.fn>

function hydrate() {
  act(() => {
    useAppWorkspaceStore.setState({
      foldersHydrated: true,
      conversationsLoading: false,
    })
    useTabStore.setState({ tabsHydrated: true })
  })
}

function space(id: number, over: Partial<Space> = {}): Space {
  return {
    id,
    name: `Space ${id}`,
    color: null,
    icon: null,
    sortOrder: id,
    isDefault: false,
    tabsVersion: 0,
    ...over,
  }
}

// The report: the session is a tab of space 1 (Default), and the window is
// on space 3.
const SPACE_1 = space(1, { name: "One", isDefault: true, sortOrder: 0 })
const SPACE_2 = space(2, { name: "Two" })
const SPACE_3 = space(3, { name: "Three" })

/** This window's copy of a space's tabs: these sessions (claude_code). */
function copyOf(ref: Parameters<typeof noteServerTabSet>[0], ids: number[]) {
  noteServerTabSet(
    ref,
    1,
    ids.map((id, position) => ({
      id: position + 1,
      folder_id: 4,
      conversation_id: id,
      agent_type: "claude_code",
      position,
      is_active: false,
      is_pinned: true,
    }))
  )
}

beforeEach(() => {
  h.posts = []
  h.switchTo = vi.fn(async () => ({ kind: "same" }))
  // A server without spaces unless a test says otherwise.
  resetSpacesStore()
  useSpacesStore.setState({ supported: false, spaces: [] })
  __resetWorkspaceWindowForTests(null, { kind: "default" })
  h.desktop = true
  h.takePending.mockReset()
  h.takePending.mockResolvedValue([])
  h.pendingHandler = null
  h.toastInfo.mockClear()
  h.openConversations.mockClear()
  resetScrollToLatestIntents()
  resetAppWorkspaceStore()
  resetTabStore()
  openTab = vi.fn()
  switchTab = vi.fn()
  refreshConversations = vi.fn(async () => {})
  useAppWorkspaceStore.setState({
    foldersHydrated: false,
    conversationsLoading: true,
    conversations: [conversation(17, 4)],
    refreshConversations,
  } as never)
  useTabStore.setState({
    tabsHydrated: false,
    tabs: [],
    openTab,
    switchTab,
  } as never)
})

afterEach(() => {
  cleanup()
  __resetWorkspaceWindowForTests()
})

describe("NotificationClickBridge", () => {
  // The remote-workspace case end to end on this side: the backend rebuilt
  // the closed `remote-workspace-{id}` window for the click and parked the
  // session for it. The fresh window drains it on mount — before it has
  // loaded anything — and opens the conversation once it has.
  it("opens a session parked for a window that is still loading", async () => {
    h.takePending.mockResolvedValueOnce([TARGET])
    render(<NotificationClickBridge />)
    await waitFor(() => expect(h.takePending).toHaveBeenCalled())
    expect(openTab).not.toHaveBeenCalled()

    hydrate()

    await waitFor(() =>
      expect(openTab).toHaveBeenCalledWith(4, 17, "claude_code", true)
    )
    expect(h.openConversations).toHaveBeenCalled()
    expect(h.toastInfo).not.toHaveBeenCalled()
  })

  // A notification's button could not answer: the backend opened the
  // session instead, with the reason.
  it("says why a session opened instead of taking an answer", async () => {
    hydrate()
    h.takePending.mockResolvedValueOnce([
      { ...TARGET, notice: "already_answered" },
      { ...TARGET, notice: "not_answered" },
    ])
    render(<NotificationClickBridge />)
    await waitFor(() =>
      expect(h.toastInfo).toHaveBeenCalledWith("notification.alreadyAnswered")
    )
    expect(h.toastInfo).toHaveBeenCalledWith("notification.notAnswered")
    await waitFor(() =>
      expect(openTab).toHaveBeenCalledWith(4, 17, "claude_code", true)
    )
  })

  it("takes a click poked at a window that is already running", async () => {
    hydrate()
    useTabStore.setState({
      tabs: [{ id: TARGET.contextKey, conversationId: 17 }],
    } as never)
    render(<NotificationClickBridge />)
    await waitFor(() => expect(h.pendingHandler).not.toBeNull())

    h.takePending.mockResolvedValueOnce([TARGET])
    h.pendingHandler!()

    await waitFor(() =>
      expect(switchTab).toHaveBeenCalledWith("conv-4-claude_code-17")
    )
    expect(openTab).not.toHaveBeenCalled()
  })

  it("tells the user when the session no longer exists", async () => {
    hydrate()
    useAppWorkspaceStore.setState({ conversations: [] })
    h.takePending.mockResolvedValueOnce([TARGET])
    render(<NotificationClickBridge />)

    await waitFor(() =>
      expect(h.toastInfo).toHaveBeenCalledWith("sessionUnavailable")
    )
    // Looked again before giving up: a conversation made elsewhere since the
    // last refresh is not a deleted one.
    expect(refreshConversations).toHaveBeenCalledTimes(1)
    expect(openTab).not.toHaveBeenCalled()
    expect(switchTab).not.toHaveBeenCalled()
  })

  it("finds a conversation the refresh brings in", async () => {
    hydrate()
    useAppWorkspaceStore.setState({ conversations: [] })
    refreshConversations.mockImplementation(async () => {
      useAppWorkspaceStore.setState({ conversations: [conversation(17, 4)] })
    })
    h.takePending.mockResolvedValueOnce([TARGET])
    render(<NotificationClickBridge />)

    await waitFor(() =>
      expect(openTab).toHaveBeenCalledWith(4, 17, "claude_code", true)
    )
    expect(h.toastInfo).not.toHaveBeenCalled()
  })

  // A browser notification, or an in-app toast's title: the click happens in
  // this page and comes through the registered handler.
  it("answers a click raised in this page", async () => {
    h.desktop = false
    hydrate()
    useTabStore.setState({
      tabs: [{ id: TARGET.contextKey, conversationId: 17 }],
    } as never)
    render(<NotificationClickBridge />)

    act(() => openNotificationTargetFromClick(TARGET))

    await waitFor(() =>
      expect(switchTab).toHaveBeenCalledWith("conv-4-claude_code-17")
    )
    // No desktop backend to take parked clicks from.
    expect(h.takePending).not.toHaveBeenCalled()
  })

  // The session's own tab is open, maybe scrolled far up: its transcript is
  // asked for the latest message before the switch makes it the active one,
  // under its virtual runtime id too (a tab that began as a draft).
  it("asks an open tab's transcript for its latest message", async () => {
    h.desktop = false
    hydrate()
    useTabStore.setState({
      tabs: [
        {
          id: TARGET.contextKey,
          conversationId: 17,
          runtimeConversationId: -4,
        },
      ],
    } as never)
    let askedBeforeSwitch = false
    switchTab.mockImplementation(() => {
      askedBeforeSwitch = takeScrollToLatest([-4])
    })
    render(<NotificationClickBridge />)

    act(() => openNotificationTargetFromClick(TARGET))

    await waitFor(() => expect(switchTab).toHaveBeenCalled())
    expect(askedBeforeSwitch).toBe(true)
  })

  it("asks a reopened tab's transcript for its latest message", async () => {
    h.desktop = false
    hydrate()
    let askedBeforeOpen = false
    openTab.mockImplementation(() => {
      askedBeforeOpen = takeScrollToLatest([17])
    })
    render(<NotificationClickBridge />)

    act(() => openNotificationTargetFromClick(TARGET))

    await waitFor(() =>
      expect(openTab).toHaveBeenCalledWith(4, 17, "claude_code", true)
    )
    expect(askedBeforeOpen).toBe(true)
  })

  it("asks nothing of a session that is gone", async () => {
    hydrate()
    useAppWorkspaceStore.setState({ conversations: [] })
    h.takePending.mockResolvedValueOnce([TARGET])
    render(<NotificationClickBridge />)

    await waitFor(() => expect(h.toastInfo).toHaveBeenCalled())
    expect(takeScrollToLatest([17])).toBe(false)
  })

  it("stops answering clicks once unmounted", async () => {
    h.desktop = false
    hydrate()
    const { unmount } = render(<NotificationClickBridge />)
    unmount()

    openNotificationTargetFromClick(TARGET)
    await act(async () => {})
    expect(openTab).not.toHaveBeenCalled()
    expect(switchTab).not.toHaveBeenCalled()
  })
})

describe("NotificationClickBridge: a session in another space", () => {
  beforeEach(() => {
    useSpacesStore.setState({
      supported: true,
      spaces: [SPACE_1, SPACE_2, SPACE_3],
    })
    __resetWorkspaceWindowForTests(null, { kind: "space", spaceId: 3 })
    copyOf({ kind: "default" }, [17])
    copyOf({ kind: "space", spaceId: 2 }, [])
  })

  // The report: a question's notification for a session open in space 1,
  // clicked while the window was on space 3. Its tab is not in the set on
  // screen (the window moved on), so the window goes back to space 1 and
  // brings the tab forward there, at its latest message.
  it("takes the window to the session's space, then brings its tab forward", async () => {
    hydrate()
    let opened = false
    openTab.mockImplementation(() => {
      opened = takeScrollToLatest([17])
    })
    h.switchTo = vi.fn(async () => {
      // What a switch does: the space's tabs, read and hydrated.
      useTabStore.setState({
        rawTabs: [{ id: "t1", conversationId: 17, agentType: "claude_code" }],
      } as never)
      return { kind: "switched" }
    })
    h.takePending.mockResolvedValueOnce([TARGET])
    render(<NotificationClickBridge />)

    await waitFor(() =>
      expect(openTab).toHaveBeenCalledWith(4, 17, "claude_code", true)
    )
    expect(h.switchTo).toHaveBeenCalledWith(SPACE_1)
    expect(switchTab).not.toHaveBeenCalled()
    expect(h.openConversations).toHaveBeenCalled()
    expect(opened).toBe(true)
  })

  it("brings forward the window that shows that space, opening nothing here", async () => {
    hydrate()
    h.switchTo = vi.fn(async () => ({
      kind: "elsewhere",
      owner: "workspace-2",
      focused: true,
    }))
    h.takePending.mockResolvedValueOnce([TARGET])
    render(<NotificationClickBridge />)

    await waitFor(() => expect(h.posts).toHaveLength(1))
    expect(h.posts[0]).toMatchObject({
      type: "focus-conversation",
      to: "workspace-2",
      folderId: 4,
      conversationId: 17,
      agentType: "claude_code",
    })
    expect(openTab).not.toHaveBeenCalled()
    expect(h.openConversations).not.toHaveBeenCalled()
  })

  it("brings forward its tab in the space on screen when that one has it too", async () => {
    hydrate()
    useTabStore.setState({
      tabs: [{ id: TARGET.contextKey, conversationId: 17 }],
    } as never)
    h.takePending.mockResolvedValueOnce([TARGET])
    render(<NotificationClickBridge />)

    await waitFor(() =>
      expect(switchTab).toHaveBeenCalledWith("conv-4-claude_code-17")
    )
    expect(h.switchTo).not.toHaveBeenCalled()
  })

  it("opens it here when no space has it any more (its tab was closed)", async () => {
    hydrate()
    // Its tab in space 1 was closed: the copy moved on without it.
    noteServerTabSet({ kind: "default" }, 2, [])
    h.takePending.mockResolvedValueOnce([TARGET])
    render(<NotificationClickBridge />)

    await waitFor(() =>
      expect(openTab).toHaveBeenCalledWith(4, 17, "claude_code", true)
    )
    expect(h.switchTo).not.toHaveBeenCalled()
  })

  // An in-app toast, the pending list, a critical alert: the click comes
  // through the handler, and goes the same way.
  it("takes a click raised in this page to the session's space too", async () => {
    h.desktop = false
    hydrate()
    h.switchTo = vi.fn(async () => ({ kind: "switched" }))
    render(<NotificationClickBridge />)

    act(() => openNotificationTargetFromClick(TARGET))

    await waitFor(() => expect(h.switchTo).toHaveBeenCalledWith(SPACE_1))
    await waitFor(() =>
      expect(openTab).toHaveBeenCalledWith(4, 17, "claude_code", true)
    )
  })

  // A window rebuilt for the click (a closed remote window) has not read its
  // spaces yet: the click waits for the list instead of opening on screen.
  it("waits for the spaces list in a window still reading it", async () => {
    useSpacesStore.setState({ supported: null, spaces: [] })
    hydrate()
    h.switchTo = vi.fn(async () => ({ kind: "switched" }))
    h.takePending.mockResolvedValueOnce([TARGET])
    render(<NotificationClickBridge />)
    await waitFor(() => expect(h.takePending).toHaveBeenCalled())
    await act(async () => {})
    expect(openTab).not.toHaveBeenCalled()

    act(() => {
      useSpacesStore.setState({
        supported: true,
        spaces: [SPACE_1, SPACE_2, SPACE_3],
      })
    })

    await waitFor(() => expect(h.switchTo).toHaveBeenCalledWith(SPACE_1))
  })
})
