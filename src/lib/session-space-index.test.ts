import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { OpenedTab, Space } from "@/lib/types"

const h = vi.hoisted(() => ({
  handlers: new Map<string, (payload: unknown) => void>(),
  reconnect: null as (() => unknown) | null,
  defaultTabs: { version: 1, items: [] as unknown[] },
  spaceTabs: new Map<number, { version: number; items: unknown[] }>(),
}))

vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(async () => h.defaultTabs),
}))

vi.mock("@/lib/spaces-api", () => ({
  listSpaces: vi.fn(async () => []),
  createSpace: vi.fn(),
  updateSpace: vi.fn(),
  reorderSpaces: vi.fn(),
  deleteSpace: vi.fn(),
  listSpaceTabs: vi.fn(
    async (spaceId: number) =>
      h.spaceTabs.get(spaceId) ?? { version: 0, items: [] }
  ),
}))

vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(async (event: string, handler: (p: unknown) => void) => {
    h.handlers.set(event, handler)
    return () => h.handlers.delete(event)
  }),
  onTransportReconnect: vi.fn((callback: () => unknown) => {
    h.reconnect = callback
    return () => {
      h.reconnect = null
    }
  }),
}))

import {
  __resetSessionSpaceIndexForTests,
  sessionSpaces,
  startSessionSpaceIndex,
  useSessionSpaces,
} from "./session-space-index"
import { resetSpacesStore, useSpacesStore } from "@/stores/spaces-store"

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

function tab(conversationId: number, isActive = false): OpenedTab {
  return {
    id: 0,
    folder_id: 1,
    conversation_id: conversationId,
    agent_type: "claude_code",
    position: 0,
    is_active: isActive,
    is_pinned: false,
    is_anchored: false,
  }
}

const settle = () => act(async () => {})

const where = (conversationId: number) =>
  [...(sessionSpaces().get(conversationId) ?? [])].sort()

beforeEach(() => {
  h.handlers.clear()
  h.reconnect = null
  h.defaultTabs = { version: 1, items: [tab(1), tab(2, true)] }
  h.spaceTabs = new Map([
    [2, { version: 4, items: [tab(3), tab(2)] }],
    [3, { version: 1, items: [tab(5)] }],
  ])
  resetSpacesStore()
  useSpacesStore.setState({
    supported: true,
    spaces: [space(1, { isDefault: true, sortOrder: 0 }), space(2), space(3)],
  })
})

afterEach(() => {
  __resetSessionSpaceIndexForTests()
})

describe("session space index", () => {
  it("reads which spaces hold each session", async () => {
    const stop = startSessionSpaceIndex()
    await settle()

    expect(where(1)).toEqual([1])
    expect(where(2)).toEqual([1, 2])
    expect(where(3)).toEqual([2])
    expect(where(5)).toEqual([3])
    expect(sessionSpaces().has(9)).toBe(false)
    stop()
  })

  it("follows each space's broadcasts, the Default space's too", async () => {
    const stop = startSessionSpaceIndex()
    await settle()

    h.handlers.get("space-tabs://changed")?.({
      spaceId: 3,
      version: 2,
      origin: "phone",
      tabs: [tab(5), tab(6)],
    })
    expect(where(6)).toEqual([3])

    // An older snapshot never wins.
    h.handlers.get("space-tabs://changed")?.({
      spaceId: 3,
      version: 1,
      origin: "phone",
      tabs: [],
    })
    expect(where(6)).toEqual([3])

    // The session closed in the Default space.
    h.handlers.get("tabs://changed")?.({
      version: 2,
      origin: "phone",
      tabs: [tab(2)],
    })
    expect(sessionSpaces().has(1)).toBe(false)
    stop()
  })

  it("re-renders only when the sessions a space holds change", async () => {
    const stop = startSessionSpaceIndex()
    await settle()
    let renders = 0
    const { unmount } = renderHook(() => {
      renders++
      return useSessionSpaces()
    })
    const before = renders

    // Only the tab in front moved.
    act(() =>
      h.handlers.get("space-tabs://changed")?.({
        spaceId: 2,
        version: 5,
        origin: "phone",
        tabs: [tab(3, true), tab(2)],
      })
    )
    expect(renders).toBe(before)

    act(() =>
      h.handlers.get("space-tabs://changed")?.({
        spaceId: 2,
        version: 6,
        origin: "phone",
        tabs: [tab(3)],
      })
    )
    expect(renders).toBe(before + 1)
    unmount()
    stop()
  })

  it("drops a deleted space and reads a new one", async () => {
    const stop = startSessionSpaceIndex()
    await settle()

    h.spaceTabs.set(4, { version: 1, items: [tab(8)] })
    act(() => {
      useSpacesStore.setState({
        spaces: [
          space(1, { isDefault: true, sortOrder: 0 }),
          space(2),
          space(4),
        ],
      })
    })
    await settle()

    expect(sessionSpaces().has(5)).toBe(false)
    expect(where(8)).toEqual([4])
    stop()
  })

  it("reads everything again after a reconnect", async () => {
    const stop = startSessionSpaceIndex()
    await settle()

    h.spaceTabs.set(3, { version: 7, items: [tab(5), tab(11)] })
    h.reconnect?.()
    await settle()

    expect(where(11)).toEqual([3])
    stop()
  })

  it("is shared by its callers and dropped after the last one", async () => {
    const stopA = startSessionSpaceIndex()
    const stopB = startSessionSpaceIndex()
    await settle()
    expect(where(3)).toEqual([2])

    stopA()
    h.handlers.get("space-tabs://changed")?.({
      spaceId: 2,
      version: 9,
      origin: "phone",
      tabs: [tab(3), tab(12)],
    })
    expect(where(12)).toEqual([2])

    stopB()
    expect(sessionSpaces().size).toBe(0)
  })
})
