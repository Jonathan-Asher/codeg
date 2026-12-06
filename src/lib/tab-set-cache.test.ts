import { beforeEach, describe, expect, it, vi } from "vitest"

import * as backend from "@/lib/tab-set-backend"
import {
  __resetWorkspaceWindowForTests,
  type TabSetRef,
} from "@/lib/workspace-window"
import {
  cachedTabSet,
  clearTabSetCache,
  fetchTabSet,
  fetchTabSets,
  forgetCachedTabSet,
  noteServerTabSet,
  pruneCachedSpaces,
  rememberLeftTabSet,
} from "./tab-set-cache"
import type { OpenedTab } from "@/lib/types"

const remote = vi.hoisted(() => ({ id: null as number | null }))

vi.mock("@/lib/tab-set-backend", () => ({
  loadTabSet: vi.fn(),
}))

vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  getActiveRemoteConnectionId: () => remote.id,
}))

const load = vi.mocked(backend.loadTabSet)
const space = (spaceId: number): TabSetRef => ({ kind: "space", spaceId })
const tab = (conversationId: number) =>
  ({
    id: conversationId,
    folder_id: 1,
    conversation_id: conversationId,
    agent_type: "claude_code",
    position: 0,
    is_active: false,
    is_pinned: true,
  }) as OpenedTab
const convs = (ref: TabSetRef) =>
  cachedTabSet(ref)?.items.map((t) => t.conversation_id)

beforeEach(() => {
  remote.id = null
  __resetWorkspaceWindowForTests(null)
  clearTabSetCache()
  load.mockReset()
  load.mockResolvedValue({ version: 1, items: [] })
})

describe("the window's copy of a tab set", () => {
  it("takes a server snapshot only when it is newer", () => {
    noteServerTabSet(space(2), 3, [tab(1)])
    noteServerTabSet(space(2), 3, [tab(2)])
    noteServerTabSet(space(2), 2, [tab(3)])
    expect(convs(space(2))).toEqual([1])
    noteServerTabSet(space(2), 4, [tab(4)])
    expect(convs(space(2))).toEqual([4])
  })

  it("keeps what the window left, unless the server is already past it", () => {
    noteServerTabSet(space(2), 3, [tab(1)])
    rememberLeftTabSet(space(2), {
      version: 3,
      items: [tab(1), tab(5)],
      serverKeys: ["claude_code:1"],
    })
    expect(convs(space(2))).toEqual([1, 5])
    expect(cachedTabSet(space(2))?.serverKeys).toEqual(["claude_code:1"])
    // An equal read of the server does not undo the window's change...
    noteServerTabSet(space(2), 3, [tab(1)])
    expect(convs(space(2))).toEqual([1, 5])
    // ...a newer one replaces it.
    noteServerTabSet(space(2), 4, [tab(1), tab(5)])
    expect(cachedTabSet(space(2))).toEqual({
      version: 4,
      items: [tab(1), tab(5)],
    })
    rememberLeftTabSet(space(2), { version: 3, items: [tab(9)] })
    expect(convs(space(2))).toEqual([1, 5])
  })

  it("never holds a loose set (the device record is the set)", () => {
    const loose: TabSetRef = { kind: "loose", windowId: 4 }
    noteServerTabSet(loose, 1, [tab(1)])
    rememberLeftTabSet(loose, { version: 1, items: [tab(1)] })
    expect(cachedTabSet(loose)).toBeNull()
  })

  it("is per server", () => {
    noteServerTabSet(space(2), 1, [tab(1)])
    remote.id = 7
    expect(cachedTabSet(space(2))).toBeNull()
    remote.id = null
    expect(convs(space(2))).toEqual([1])
  })

  it("is dropped with its space", () => {
    noteServerTabSet(space(2), 1, [tab(1)])
    noteServerTabSet(space(3), 1, [tab(2)])
    noteServerTabSet({ kind: "default" }, 1, [tab(3)])
    forgetCachedTabSet(space(2))
    expect(cachedTabSet(space(2))).toBeNull()
    noteServerTabSet(space(2), 1, [tab(1)])
    pruneCachedSpaces([1, 2])
    expect(cachedTabSet(space(2))).not.toBeNull()
    expect(cachedTabSet(space(3))).toBeNull()
    expect(cachedTabSet({ kind: "default" })).not.toBeNull()
  })
})

describe("reading sets into the copy", () => {
  it("reads a set once, and again only when asked to refresh", async () => {
    load.mockResolvedValue({ version: 2, items: [tab(1)] })
    await Promise.all([fetchTabSet(space(2)), fetchTabSet(space(2))])
    await fetchTabSet(space(2))
    expect(load).toHaveBeenCalledTimes(1)
    expect(convs(space(2))).toEqual([1])
    load.mockResolvedValue({ version: 3, items: [tab(4)] })
    await fetchTabSet(space(2), { refresh: true })
    expect(load).toHaveBeenCalledTimes(2)
    expect(convs(space(2))).toEqual([4])
  })

  it("reads several one after another and survives a failure", async () => {
    let running = 0
    let most = 0
    load.mockImplementation(async (ref?: TabSetRef) => {
      running += 1
      most = Math.max(most, running)
      await Promise.resolve()
      running -= 1
      if (ref?.kind === "space" && ref.spaceId === 3) throw new Error("down")
      return {
        version: 1,
        items: [tab(ref?.kind === "space" ? ref.spaceId : 0)],
      }
    })
    await fetchTabSets([space(2), space(3), space(4)])
    expect(most).toBe(1)
    expect(convs(space(2))).toEqual([2])
    expect(cachedTabSet(space(3))).toBeNull()
    expect(convs(space(4))).toEqual([4])
  })

  it("drops a read answered after the copies were cleared", async () => {
    let answer: (v: { version: number; items: OpenedTab[] }) => void = () => {}
    load.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve
        })
    )
    const reading = fetchTabSet(space(2))
    clearTabSetCache()
    answer({ version: 9, items: [tab(1)] })
    await reading
    expect(cachedTabSet(space(2))).toBeNull()
  })

  it("never reads a loose set", async () => {
    await fetchTabSet({ kind: "loose", windowId: 1 })
    expect(load).not.toHaveBeenCalled()
  })
})
