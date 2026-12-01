import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode, Ref } from "react"

import enMessages from "@/i18n/messages/en.json"
import type { TabItemInternal } from "@/stores/tab-store"
import type { FolderDetail } from "@/lib/types"

// The strip's reorder list is motion's; a plain element records the strip's
// reorder handler so a reorder can be fed in directly, as motion would.
const h = vi.hoisted(() => ({
  onReorder: null as ((next: unknown[]) => void) | null,
  openConversations: vi.fn(),
}))

vi.mock("motion/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("motion/react")>()
  const { useEffect } = await import("react")
  const KEEP = (key: string) =>
    key === "className" ||
    key === "role" ||
    key === "title" ||
    key === "onClick" ||
    key === "onPointerDownCapture" ||
    key.startsWith("data-") ||
    key.startsWith("aria-")
  const plain = (record: boolean) => {
    function PlainReorder({
      children,
      ref,
      ...rest
    }: Record<string, unknown> & {
      children?: ReactNode
      ref?: Ref<HTMLDivElement>
    }) {
      const onReorder = rest.onReorder as (next: unknown[]) => void
      useEffect(() => {
        if (record) h.onReorder = onReorder
      })
      return (
        <div
          ref={ref}
          {...Object.fromEntries(
            Object.entries(rest).filter(([key]) => KEEP(key))
          )}
        >
          {children}
        </div>
      )
    }
    return PlainReorder
  }
  return { ...actual, Reorder: { Group: plain(true), Item: plain(false) } }
})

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
  useWorkbenchRoute: () => ({ openConversations: h.openConversations }),
}))

import { TabBar } from "./tab-bar"
import { resetTabStore, useTabStore } from "@/stores/tab-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabArrangeStore } from "@/stores/tab-arrangement-store"
import {
  __resetConversationAttentionForTests,
  useConversationAttentionStore,
} from "@/stores/conversation-attention-store"
import { useQuickSwitchMode } from "@/lib/quick-switch-mode"
import { SearchDialogProvider } from "@/contexts/search-dialog-context"

function tab(conversationId: number, title: string): TabItemInternal {
  return {
    id: `t${conversationId}`,
    kind: "conversation",
    folderId: 1,
    conversationId,
    agentType: "claude_code",
    title,
    isPinned: true,
    status: "completed",
  }
}

const folder = {
  id: 1,
  name: "repo",
  alias: null,
  color: "inherit",
  kind: "regular",
  path: "/tmp/repo",
} as unknown as FolderDetail

function seed(activeTabId = "t1") {
  useTabStore.setState({
    rawTabs: [tab(1, "Alpha"), tab(2, "Bravo"), tab(3, "Charlie")],
    tabs: [tab(1, "Alpha"), tab(2, "Bravo"), tab(3, "Charlie")],
    activeTabId,
    tabsHydrated: true,
    splitTabs: { t1: { partner: "t2", ratio: 0.5, orientation: "row" } },
  })
}

function renderBar() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SearchDialogProvider>
        <TabBar />
      </SearchDialogProvider>
    </NextIntlClientProvider>
  )
}

const entries = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("[data-tab-id]")).map((el) =>
    el.getAttribute("data-tab-id")
  )
const item = (container: HTMLElement, id: string) =>
  container.querySelector(`[data-tab-id="${id}"]`)!

beforeEach(() => {
  resetTabStore()
  window.localStorage.clear()
  h.onReorder = null
  useAppWorkspaceStore.setState({
    allFolders: [folder],
    folders: [folder],
    branches: new Map(),
    conversations: [],
  })
  useTabArrangeStore.setState({
    groupBy: "none",
    sort: "manual",
    groupOrder: { folder: [], status: [] },
    collapsedRuns: new Set(),
    hydrated: true,
  })
  seed()
})

afterEach(() => {
  cleanup()
  __resetConversationAttentionForTests()
  useQuickSwitchMode.setState({ replace: false, splitTabId: null })
})

describe("a split tab on the strip", () => {
  it("is one entry with both titles and the split mark", () => {
    const { container } = renderBar()
    expect(entries(container)).toEqual(["t1", "t3"])
    const pair = item(container, "t1")
    expect(pair).toHaveAttribute("data-split-tab", "t2")
    expect(
      pair.querySelector('[data-split-pane-title="first"]')
    ).toHaveTextContent("Alpha")
    expect(
      pair.querySelector('[data-split-pane-title="second"]')
    ).toHaveTextContent("Bravo")
    expect(pair.querySelector("[data-split-tab-icon]")).toHaveAttribute(
      "aria-label",
      "Split tab"
    )
    // Wider than a plain tab.
    expect(pair.className).toContain("basis-72")
    expect(item(container, "t3").className).toContain("basis-48")
  })

  it("is the tab in front whichever pane has the focus, and says which", () => {
    seed("t2")
    const { container } = renderBar()
    expect(item(container, "t1").querySelector('[role="tab"]')).toHaveAttribute(
      "aria-selected",
      "true"
    )
    // The pane without the focus is dimmed.
    expect(
      item(container, "t1").querySelector('[data-split-pane-title="first"]')
        ?.className
    ).toContain("text-muted-foreground")
  })

  it("shows what the second pane waits for", () => {
    const { container } = renderBar()
    act(() => {
      useConversationAttentionStore.setState({
        byConversationId: new Map([[2, "permission"]]),
      })
    })
    const segment = item(container, "t1").querySelector(
      "[data-split-pane-segment]"
    )!
    expect(
      segment.querySelector('[data-testid="tab-attention-badge"]')
    ).toHaveAttribute("data-attention", "permission")
  })

  it("focuses the pane whose half is clicked", () => {
    const { container } = renderBar()
    fireEvent.click(
      item(container, "t1").querySelector("[data-split-pane-segment]")!
    )
    expect(useTabStore.getState().activeTabId).toBe("t2")
    fireEvent.click(
      item(container, "t1").querySelector('[data-split-pane-title="first"]')!
    )
    expect(useTabStore.getState().activeTabId).toBe("t1")
  })

  it("drags as one: the second pane is written back right after the first", () => {
    const reorderTabs = vi.fn()
    useTabStore.setState({ reorderTabs })
    renderBar()
    const { tabs } = useTabStore.getState()
    act(() => h.onReorder!([tabs[2], tabs[0]]))
    expect(reorderTabs).toHaveBeenCalledTimes(1)
    expect(
      (reorderTabs.mock.calls[0][0] as { id: string }[]).map((t) => t.id)
    ).toEqual(["t3", "t1", "t2"])
  })

  it("closes both panes from its close button", () => {
    const { container } = renderBar()
    fireEvent.click(
      item(container, "t1").querySelector(
        '[aria-label="Close conversation tab"]'
      )!
    )
    expect(useTabStore.getState().rawTabs.map((t) => t.id)).toEqual(["t3"])
  })

  it("offers Split with… on a plain tab, and Unsplit Tab on a split one", async () => {
    const { container } = renderBar()
    fireEvent.contextMenu(item(container, "t3").querySelector('[role="tab"]')!)
    const splitWith = await screen.findByText("Split with…")
    fireEvent.click(splitWith)
    expect(useQuickSwitchMode.getState().splitTabId).toBe("t3")
    cleanup()

    const again = renderBar()
    fireEvent.contextMenu(
      item(again.container, "t1").querySelector('[role="tab"]')!
    )
    expect(await screen.findByText("Change Second Pane…")).toBeTruthy()
    expect(screen.getByText("Stack Panes")).toBeTruthy()
    fireEvent.click(screen.getByText("Unsplit Tab"))
    expect(useTabStore.getState().splitTabs).toEqual({})
  })
})
