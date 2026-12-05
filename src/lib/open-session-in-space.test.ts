import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest"

const h = vi.hoisted(() => ({
  epoch: 0,
  find: null as unknown as Mock<(...args: unknown[]) => unknown>,
  switchTo: null as unknown as Mock<(...args: unknown[]) => unknown>,
  posts: [] as unknown[],
}))

vi.mock("@/lib/spaces-api", () => ({
  findConversationSpaces: (...args: unknown[]) => h.find(...args),
  listSpaces: vi.fn(async () => []),
  createSpace: vi.fn(),
  updateSpace: vi.fn(),
  reorderSpaces: vi.fn(),
  deleteSpace: vi.fn(),
}))

vi.mock("@/lib/space-switch", () => ({
  switchWindowToSpace: (...args: unknown[]) => h.switchTo(...args),
}))

vi.mock("@/lib/window-bus", () => ({
  windowBusKey: () => "main",
  postWindowMessage: vi.fn(async (message: unknown) => {
    h.posts.push(message)
  }),
}))

vi.mock("@/stores/tab-store", async () => {
  const { create } = await import("zustand")
  const useTabStore = create(() => ({
    rawTabs: [] as Array<{ conversationId: number | null; agentType: string }>,
    tabsHydrated: true,
  }))
  return { useTabStore, currentTabSetEpoch: () => h.epoch }
})

import type { Space } from "@/lib/spaces-api"
import type { AgentType } from "@/lib/types"
import { useTabStore } from "@/stores/tab-store"
import { resetSpacesStore, useSpacesStore } from "@/stores/spaces-store"
import {
  __resetWorkspaceWindowForTests,
  type TabSetRef,
} from "@/lib/workspace-window"
import {
  decideSessionSpace,
  openSessionInItsSpace,
  type SessionSpaceDecision,
} from "./open-session-in-space"

/** A tab of the set on screen, as much of one as the helper reads. */
function tabOn(conversationId: number) {
  return { conversationId, agentType: "claude_code" } as never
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

// The bar: Default (id 1), then Work (id 7), then Home (id 3).
const DEFAULT = space(1, { name: "Default", isDefault: true, sortOrder: 0 })
const WORK = space(7, { name: "Work", sortOrder: 1 })
const HOME = space(3, { name: "Home", sortOrder: 2 })
const BAR = [DEFAULT, WORK, HOME]

const TARGET = {
  folderId: 2,
  conversationId: 40,
  agentType: "claude_code" as AgentType,
}

function decide(input: {
  supported?: boolean | null
  inCurrentSet?: boolean
  spaceIds: number[] | null
  current?: TabSetRef
  spaces?: Space[]
}): SessionSpaceDecision {
  return decideSessionSpace({
    supported: input.supported === undefined ? true : input.supported,
    inCurrentSet: input.inCurrentSet ?? false,
    spaceIds: input.spaceIds,
    spaces: input.spaces ?? BAR,
    current: input.current ?? { kind: "default" },
  })
}

describe("decideSessionSpace", () => {
  it.each([
    ["the server has no spaces", { supported: false, spaceIds: [7] }],
    ["the list is not in yet", { supported: null, spaceIds: [7] }],
    ["the session is a tab here", { inCurrentSet: true, spaceIds: [7] }],
    ["the lookup failed", { spaceIds: null }],
    ["no space holds it", { spaceIds: [] }],
    ["only spaces this window does not know hold it", { spaceIds: [99] }],
    [
      "the space on screen holds it (a named one)",
      { spaceIds: [1, 7], current: { kind: "space", spaceId: 7 } as TabSetRef },
    ],
    [
      "the space on screen holds it (Default)",
      { spaceIds: [7, 1], current: { kind: "default" } as TabSetRef },
    ],
  ])("opens here when %s", (_why, input) => {
    expect(decide(input)).toEqual({ kind: "here" })
  })

  it("goes to the first space of the bar that holds it", () => {
    // The server's order does not matter: the bar as this window has it does.
    expect(decide({ spaceIds: [3, 7], current: { kind: "default" } })).toEqual({
      kind: "space",
      space: WORK,
    })
    expect(
      decide({ spaceIds: [3, 1], current: { kind: "space", spaceId: 7 } })
    ).toEqual({ kind: "space", space: DEFAULT })
  })

  it("leaves an untitled window for the session's space", () => {
    expect(
      decide({ spaceIds: [3], current: { kind: "loose", windowId: 5 } })
    ).toEqual({ kind: "space", space: HOME })
  })

  it("passes over a space it does not know for one it does", () => {
    expect(decide({ spaceIds: [99, 3] })).toEqual({
      kind: "space",
      space: HOME,
    })
  })
})

describe("openSessionInItsSpace", () => {
  let open: Mock<() => void>

  beforeEach(() => {
    h.epoch = 0
    h.posts = []
    h.find = vi.fn<(...args: unknown[]) => unknown>(async () => [])
    h.switchTo = vi.fn<(...args: unknown[]) => unknown>(async () => ({
      kind: "switched",
    }))
    open = vi.fn<() => void>()
    resetSpacesStore()
    useSpacesStore.setState({ supported: true, spaces: BAR })
    useTabStore.setState({ rawTabs: [], tabsHydrated: true })
    __resetWorkspaceWindowForTests(null, { kind: "default" })
  })

  afterEach(() => {
    vi.useRealTimers()
    __resetWorkspaceWindowForTests()
  })

  it("opens at once, without asking, on a server without spaces", async () => {
    useSpacesStore.setState({ supported: false, spaces: [] })
    const done = openSessionInItsSpace(TARGET, open)
    expect(open).toHaveBeenCalledTimes(1)
    await expect(done).resolves.toBe("here")
    expect(h.find).not.toHaveBeenCalled()
  })

  it("opens at once a session that is a tab of the set on screen", async () => {
    useTabStore.setState({
      rawTabs: [tabOn(40)],
    })
    const done = openSessionInItsSpace(TARGET, open)
    expect(open).toHaveBeenCalledTimes(1)
    await expect(done).resolves.toBe("here")
    expect(h.find).not.toHaveBeenCalled()
    expect(h.switchTo).not.toHaveBeenCalled()
  })

  it("opens here when the lookup fails", async () => {
    h.find.mockRejectedValueOnce(new Error("offline"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    await expect(openSessionInItsSpace(TARGET, open)).resolves.toBe("here")
    expect(open).toHaveBeenCalledTimes(1)
    expect(h.switchTo).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("opens here when no space holds it", async () => {
    await expect(openSessionInItsSpace(TARGET, open)).resolves.toBe("here")
    expect(h.find).toHaveBeenCalledWith(40, "claude_code")
    expect(open).toHaveBeenCalledTimes(1)
  })

  it("switches to its space and opens it once that space's tabs are in", async () => {
    h.find.mockResolvedValueOnce([3])
    h.switchTo.mockImplementationOnce(async () => {
      // What the switch does: a new set, not hydrated yet.
      h.epoch += 1
      useTabStore.setState({ rawTabs: [], tabsHydrated: false })
      return { kind: "switched" }
    })
    await expect(openSessionInItsSpace(TARGET, open)).resolves.toBe("switched")
    expect(h.switchTo).toHaveBeenCalledWith(HOME)
    expect(open).not.toHaveBeenCalled()
    useTabStore.setState({
      rawTabs: [tabOn(40)],
      tabsHydrated: true,
    })
    expect(open).toHaveBeenCalledTimes(1)
    useTabStore.setState({ tabsHydrated: false })
    useTabStore.setState({ tabsHydrated: true })
    expect(open).toHaveBeenCalledTimes(1)
  })

  it("does not open it in a set the window moved on to before it arrived", async () => {
    h.find.mockResolvedValueOnce([7])
    h.switchTo.mockImplementationOnce(async () => {
      h.epoch += 1
      useTabStore.setState({ tabsHydrated: false })
      return { kind: "switched" }
    })
    await openSessionInItsSpace(TARGET, open)
    // Another switch first.
    h.epoch += 1
    useTabStore.setState({ tabsHydrated: true })
    expect(open).not.toHaveBeenCalled()
  })

  it("asks the window that shows the space to bring it forward (desktop)", async () => {
    h.find.mockResolvedValueOnce([7])
    h.switchTo.mockResolvedValueOnce({
      kind: "elsewhere",
      owner: "workspace-9",
      focused: true,
    })
    const onElsewhere = vi.fn()
    await expect(
      openSessionInItsSpace(TARGET, open, { onElsewhere })
    ).resolves.toBe("elsewhere")
    expect(open).not.toHaveBeenCalled()
    expect(onElsewhere).not.toHaveBeenCalled()
    expect(h.posts).toEqual([
      {
        type: "focus-conversation",
        from: "main",
        to: "workspace-9",
        folderId: 2,
        conversationId: 40,
        agentType: "claude_code",
      },
    ])
  })

  it("says where it is when that window cannot be brought forward (browser)", async () => {
    h.find.mockResolvedValueOnce([7])
    h.switchTo.mockResolvedValueOnce({
      kind: "elsewhere",
      owner: "web-abc",
      focused: false,
    })
    const onElsewhere = vi.fn()
    await openSessionInItsSpace(TARGET, open, { onElsewhere })
    expect(open).not.toHaveBeenCalled()
    expect(onElsewhere).toHaveBeenCalledWith(WORK)
    expect(h.posts).toHaveLength(1)
  })

  it("opens here when the switch had nothing to do", async () => {
    h.find.mockResolvedValueOnce([7])
    h.switchTo.mockResolvedValueOnce({ kind: "same" })
    await expect(openSessionInItsSpace(TARGET, open)).resolves.toBe("here")
    expect(open).toHaveBeenCalledTimes(1)
  })

  it("does not wait for the list unless asked", async () => {
    useSpacesStore.setState({ supported: null, spaces: [] })
    const done = openSessionInItsSpace(TARGET, open)
    expect(open).toHaveBeenCalledTimes(1)
    await expect(done).resolves.toBe("here")
    expect(h.find).not.toHaveBeenCalled()
  })

  it("a link waits for the list, then goes to the session's space", async () => {
    useSpacesStore.setState({ supported: null, spaces: [] })
    h.find.mockResolvedValueOnce([7])
    const done = openSessionInItsSpace(TARGET, open, { waitForSpacesMs: 4000 })
    await Promise.resolve()
    expect(h.find).not.toHaveBeenCalled()
    useSpacesStore.setState({ supported: true, spaces: BAR })
    await expect(done).resolves.toBe("switched")
    expect(h.switchTo).toHaveBeenCalledWith(WORK)
  })

  it("a link that waited in vain opens here", async () => {
    vi.useFakeTimers()
    useSpacesStore.setState({ supported: null, spaces: [] })
    const done = openSessionInItsSpace(TARGET, open, { waitForSpacesMs: 4000 })
    await vi.advanceTimersByTimeAsync(4000)
    await expect(done).resolves.toBe("here")
    expect(open).toHaveBeenCalledTimes(1)
    expect(h.find).not.toHaveBeenCalled()
  })
})
