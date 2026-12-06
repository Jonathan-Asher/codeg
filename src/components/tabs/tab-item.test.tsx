import { act, cleanup, render } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { TabItem as TabItemData } from "@/contexts/tab-context"
import type { AttentionKind } from "@/lib/types"
import enMessages from "@/i18n/messages/en.json"
import {
  __resetConversationAttentionForTests,
  useConversationAttentionStore,
} from "@/stores/conversation-attention-store"

import { TabItem } from "./tab-item"

const noop = () => {}

function conversationTab(): TabItemData {
  return {
    id: "conv-1",
    kind: "conversation",
    folderId: 1,
    conversationId: 1,
    agentType: "claude_code",
    title: "Refactor the parser",
    isPinned: false,
  }
}

function renderTab() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <div role="tablist">
        <TabItem
          slotKey="tab:conv-1"
          tab={conversationTab()}
          isActive={false}
          isTileMode={false}
          folderName="repo"
          folderBranch="main"
          isSplit={false}
          canSplitMove={false}
          canMoveToGroup={false}
          moveTargets={[]}
          onSwitch={noop}
          onClose={noop}
          onCloseOthers={noop}
          onCloseAll={noop}
          onPin={noop}
          onToggleTile={noop}
          onSplit={noop}
          onMoveToGroup={noop}
          onToggleSplitOrientation={noop}
          onUnsplit={noop}
          onUnsplitAll={noop}
          isCoarsePointer={false}
        />
      </div>
    </NextIntlClientProvider>
  )
}

function waitOn(kind: AttentionKind | null) {
  act(() => {
    useConversationAttentionStore.setState({
      byConversationId: new Map(kind ? [[1, kind]] : []),
    })
  })
}

beforeEach(() => {
  __resetConversationAttentionForTests()
})

afterEach(() => {
  cleanup()
  __resetConversationAttentionForTests()
})

describe("TabItem waiting mark", () => {
  it("says in a tooltip WHICH decision the tab is parked on", () => {
    for (const [kind, label] of [
      ["permission", "Waiting for your permission"],
      ["question", "Waiting for your answer"],
      ["plan_approval", "Waiting for you to approve the plan"],
    ] as const) {
      const view = renderTab()
      waitOn(kind)
      const mark = view.container.querySelector("[data-attention]")
      expect(mark?.getAttribute("data-attention")).toBe(kind)
      expect(mark?.getAttribute("title")).toBe(label)
      // It carries words, so the accessibility tree keeps it.
      expect(mark?.getAttribute("aria-hidden")).toBeNull()
      view.unmount()
      waitOn(null)
    }
  })

  it("leaves an idle tab without a waiting mark", () => {
    const view = renderTab()
    expect(view.container.querySelector("[data-attention]")).toBeNull()
    // The title's own tooltip is still there, and says nothing about waiting.
    expect(
      view.getAllByTitle(/repo · main\s+—\s+Refactor the parser/).length
    ).toBeGreaterThan(0)
    expect(view.queryByTitle("Waiting for your permission")).toBeNull()
    expect(view.queryByTitle("Waiting for your answer")).toBeNull()
    expect(view.queryByTitle("Waiting for you to approve the plan")).toBeNull()
  })
})
