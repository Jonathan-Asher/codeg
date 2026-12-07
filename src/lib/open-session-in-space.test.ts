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
  // This window's copies of the spaces' tabs, by server key and set key.
  copies: new Map<
    string,
    {
      version: number
      items: Array<{ conversation_id: number | null; agent_type: string }>
    }
  >(),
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

vi.mock("@/lib/tab-set-cache", async () => {
  const ww = await import("@/lib/workspace-window")
  return {
    cachedTabSet: (ref: import("@/lib/workspace-window").TabSetRef) =>
      h.copies.get(`${ww.currentServerKey()}|${ww.tabSetKey(ref)}`) ?? null,
  }
})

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
    openTab: (() => {}) as (...args: unknown[]) => void,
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
import { noteSpaceShown, spaceRecencyKey } from "@/lib/space-recency"
import {
  cachedSessionSpaces,
  decideSessionSpace,
  goToSession,
  openSessionInItsSpace,
  setOpenElsewhereNotifier,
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
  recency?: Record<string, number>
}): SessionSpaceDecision {
  return decideSessionSpace({
    supported: input.supported === undefined ? true : input.supported,
    inCurrentSet: input.inCurrentSet ?? false,
    spaceIds: input.spaceIds,
    spaces: input.spaces ?? BAR,
    current: input.current ?? { kind: "default" },
    recency: input.recency,
  })
}

/** A copy of a space's tabs, holding these sessions (claude_code). */
function copy(version: number, conversationIds: number[]) {
  return {
    version,
    items: conversationIds.map((id) => ({
      conversation_id: id,
      agent_type: "claude_code",
    })),
  }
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

  // A session that is a tab of two spaces: the one he was in last.
  it("goes to the space of the two he was in last", () => {
    expect(
      decide({
        spaceIds: [7, 3],
        current: { kind: "space", spaceId: 9 },
        recency: { s7: 100, s3: 200, default: 300 },
      })
    ).toEqual({ kind: "space", space: HOME })
    expect(
      decide({
        spaceIds: [1, 3],
        current: { kind: "space", spaceId: 7 },
        recency: { s3: 200, default: 300 },
      })
    ).toEqual({ kind: "space", space: DEFAULT })
  })

  it("lets the bar's order decide between spaces never recorded", () => {
    expect(
      decide({ spaceIds: [3, 7], recency: { s99: 500 } }) // only a gone one
    ).toEqual({ kind: "space", space: WORK })
    // A recorded one beats one never recorded, wherever it is in the bar.
    expect(decide({ spaceIds: [3, 7], recency: { s3: 1 } })).toEqual({
      kind: "space",
      space: HOME,
    })
  })

  it("never goes to a deleted space, however recent", () => {
    expect(
      decide({ spaceIds: [42], recency: { s42: 9_999 } }) // gone from the bar
    ).toEqual({ kind: "here" })
  })
})

describe("cachedSessionSpaces", () => {
  beforeEach(() => {
    h.copies.clear()
    resetSpacesStore()
    useSpacesStore.setState({ supported: true, spaces: BAR })
    __resetWorkspaceWindowForTests(null, { kind: "default" })
  })

  afterEach(() => {
    __resetWorkspaceWindowForTests()
  })

  it("reads which spaces hold it from this window's copies", () => {
    h.copies.set("local|s7", copy(0, [40]))
    h.copies.set("local|s3", copy(0, [41]))
    expect(cachedSessionSpaces(TARGET)).toEqual([7])
  })

  it("needs no copy of the set on screen", () => {
    __resetWorkspaceWindowForTests(null, { kind: "space", spaceId: 7 })
    h.copies.set("local|default", copy(0, [40]))
    h.copies.set("local|s3", copy(0, [40]))
    expect(cachedSessionSpaces(TARGET)).toEqual([1, 3])
  })

  it("says nothing while a copy is missing", () => {
    h.copies.set("local|s7", copy(0, [40]))
    expect(cachedSessionSpaces(TARGET)).toBeNull()
  })

  it("says nothing when a copy is behind the list", () => {
    useSpacesStore.setState({
      spaces: [DEFAULT, { ...WORK, tabsVersion: 5 }, HOME],
    })
    h.copies.set("local|s7", copy(4, []))
    h.copies.set("local|s3", copy(0, []))
    expect(cachedSessionSpaces(TARGET)).toBeNull()
  })

  it("tells sessions of another agent apart", () => {
    h.copies.set("local|s7", {
      version: 0,
      items: [{ conversation_id: 40, agent_type: "codex" }],
    })
    h.copies.set("local|s3", copy(0, []))
    expect(cachedSessionSpaces(TARGET)).toEqual([])
  })
})

describe("openSessionInItsSpace", () => {
  let open: Mock<() => void>

  beforeEach(() => {
    h.epoch = 0
    h.posts = []
    h.copies.clear()
    localStorage.clear()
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
    window.history.replaceState(null, "", "/")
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

describe("openSessionInItsSpace: every space's tabs at hand", () => {
  let open: Mock<() => void>

  beforeEach(() => {
    h.epoch = 0
    h.posts = []
    h.copies.clear()
    localStorage.clear()
    h.find = vi.fn<(...args: unknown[]) => unknown>(async () => [])
    h.switchTo = vi.fn<(...args: unknown[]) => unknown>(async () => ({
      kind: "switched",
    }))
    open = vi.fn<() => void>()
    resetSpacesStore()
    useSpacesStore.setState({ supported: true, spaces: BAR })
    useTabStore.setState({ rawTabs: [], tabsHydrated: true })
    // On Home, as in the report: the session is a tab of Work.
    __resetWorkspaceWindowForTests(null, { kind: "space", spaceId: 3 })
  })

  afterEach(() => {
    __resetWorkspaceWindowForTests()
    window.history.replaceState(null, "", "/")
  })

  it("opens at once, without asking, when no space has it", () => {
    h.copies.set("local|default", copy(0, [11]))
    h.copies.set("local|s7", copy(0, [12]))
    void openSessionInItsSpace(TARGET, open)
    // Before anything was awaited: a sidebar click is not held up.
    expect(open).toHaveBeenCalledTimes(1)
    expect(h.find).not.toHaveBeenCalled()
    expect(h.switchTo).not.toHaveBeenCalled()
  })

  it("goes to the space that has it, without asking the server", async () => {
    h.copies.set("local|default", copy(0, []))
    h.copies.set("local|s7", copy(0, [40]))
    await expect(openSessionInItsSpace(TARGET, open)).resolves.toBe("switched")
    expect(h.find).not.toHaveBeenCalled()
    expect(h.switchTo).toHaveBeenCalledWith(WORK)
    expect(open).toHaveBeenCalledTimes(1)
  })

  it("asks the server while a copy is missing", async () => {
    h.copies.set("local|s7", copy(0, [40]))
    h.find.mockResolvedValueOnce([7])
    await expect(openSessionInItsSpace(TARGET, open)).resolves.toBe("switched")
    expect(h.find).toHaveBeenCalledWith(40, "claude_code")
    expect(h.switchTo).toHaveBeenCalledWith(WORK)
  })

  it("goes to the space of two he was in last", async () => {
    h.copies.set("local|default", copy(0, [40]))
    h.copies.set("local|s7", copy(0, [40]))
    noteSpaceShown({ kind: "default" }, 1_000)
    noteSpaceShown({ kind: "space", spaceId: 7 }, 2_000)
    await openSessionInItsSpace(TARGET, open)
    expect(h.switchTo).toHaveBeenCalledWith(WORK)

    h.switchTo.mockClear()
    noteSpaceShown({ kind: "default" }, 3_000)
    await openSessionInItsSpace(TARGET, open)
    expect(h.switchTo).toHaveBeenCalledWith(DEFAULT)
  })

  it("opens here when its tab was closed meanwhile", async () => {
    // Work had it; the copy now says it does not.
    h.copies.set("local|default", copy(0, []))
    h.copies.set("local|s7", copy(1, []))
    await expect(openSessionInItsSpace(TARGET, open)).resolves.toBe("here")
    expect(open).toHaveBeenCalledTimes(1)
    expect(h.switchTo).not.toHaveBeenCalled()
  })

  it("opens here when the space that had it was deleted", async () => {
    // Work is gone from the list; its copy (pruned or not) counts for nothing.
    useSpacesStore.setState({ spaces: [DEFAULT, HOME] })
    h.copies.set("local|default", copy(0, []))
    h.copies.set("local|s7", copy(0, [40]))
    noteSpaceShown({ kind: "space", spaceId: 7 }, 9_000)
    await expect(openSessionInItsSpace(TARGET, open)).resolves.toBe("here")
    expect(open).toHaveBeenCalledTimes(1)
    expect(h.switchTo).not.toHaveBeenCalled()
  })

  it("opens here, in this space, when asked to (⌥)", async () => {
    h.copies.set("local|default", copy(0, []))
    h.copies.set("local|s7", copy(0, [40]))
    const done = openSessionInItsSpace(TARGET, open, { here: true })
    expect(open).toHaveBeenCalledTimes(1)
    await expect(done).resolves.toBe("here")
    expect(h.find).not.toHaveBeenCalled()
    expect(h.switchTo).not.toHaveBeenCalled()
  })

  // A remote server's window: its own copies and its own record of the
  // spaces he was in, never the local server's (ids are per server).
  it("reads a remote window's own server, not the local one", async () => {
    window.history.replaceState(null, "", "/?remoteConnectionId=5")
    h.copies.set("local|default", copy(0, [40]))
    h.copies.set("local|s7", copy(0, []))
    h.copies.set("remote-5|default", copy(0, [40]))
    h.copies.set("remote-5|s7", copy(0, [40]))
    // Locally he was in Default last; on the remote server, in Work.
    localStorage.setItem(
      spaceRecencyKey("local"),
      JSON.stringify({ default: 9_000 })
    )
    localStorage.setItem(
      spaceRecencyKey("remote-5"),
      JSON.stringify({ default: 1_000, s7: 2_000 })
    )
    await openSessionInItsSpace(TARGET, open)
    expect(h.switchTo).toHaveBeenCalledWith(WORK)
  })

  it("says where it is through the workspace's notice by default", async () => {
    h.copies.set("local|default", copy(0, []))
    h.copies.set("local|s7", copy(0, [40]))
    h.switchTo.mockResolvedValueOnce({
      kind: "elsewhere",
      owner: "web-abc",
      focused: false,
    })
    const notice = vi.fn()
    const off = setOpenElsewhereNotifier(notice)
    try {
      await expect(openSessionInItsSpace(TARGET, open)).resolves.toBe(
        "elsewhere"
      )
    } finally {
      off()
    }
    expect(notice).toHaveBeenCalledWith(WORK)
    expect(open).not.toHaveBeenCalled()
  })
})

describe("goToSession", () => {
  let openTab: Mock<(...args: unknown[]) => void>

  beforeEach(() => {
    h.epoch = 0
    h.posts = []
    h.copies.clear()
    localStorage.clear()
    h.find = vi.fn<(...args: unknown[]) => unknown>(async () => [])
    h.switchTo = vi.fn<(...args: unknown[]) => unknown>(async () => ({
      kind: "switched",
    }))
    openTab = vi.fn()
    resetSpacesStore()
    useSpacesStore.setState({ supported: true, spaces: BAR })
    useTabStore.setState({ rawTabs: [], tabsHydrated: true, openTab })
    __resetWorkspaceWindowForTests(null, { kind: "space", spaceId: 3 })
    h.copies.set("local|default", copy(0, []))
    h.copies.set("local|s7", copy(0, [40]))
  })

  afterEach(() => {
    __resetWorkspaceWindowForTests()
  })

  it("opens a kept tab in the session's space, the route left first", async () => {
    const order: string[] = []
    openTab.mockImplementation(() => order.push("tab"))
    await expect(
      goToSession(TARGET, { beforeOpen: () => order.push("route") })
    ).resolves.toBe("switched")
    expect(h.switchTo).toHaveBeenCalledWith(WORK)
    expect(openTab).toHaveBeenCalledWith(2, 40, "claude_code", true)
    expect(order).toEqual(["route", "tab"])
  })

  it("opens a preview with its title when asked", async () => {
    h.copies.set("local|s7", copy(0, []))
    await goToSession(TARGET, { pin: false, title: "Parser" })
    expect(openTab).toHaveBeenCalledWith(2, 40, "claude_code", false, "Parser")
  })

  it("opens here, in this window, on ⌥", async () => {
    await expect(goToSession(TARGET, { here: true })).resolves.toBe("here")
    expect(h.switchTo).not.toHaveBeenCalled()
    expect(openTab).toHaveBeenCalledWith(
      2,
      40,
      "claude_code",
      true,
      undefined,
      {
        here: true,
      }
    )
  })

  it("opens nothing here when another window shows its space", async () => {
    h.switchTo.mockResolvedValueOnce({
      kind: "elsewhere",
      owner: "workspace-9",
      focused: true,
    })
    const beforeOpen = vi.fn()
    await expect(goToSession(TARGET, { beforeOpen })).resolves.toBe("elsewhere")
    expect(openTab).not.toHaveBeenCalled()
    expect(beforeOpen).not.toHaveBeenCalled()
    expect(h.posts).toEqual([
      expect.objectContaining({
        type: "focus-conversation",
        to: "workspace-9",
        conversationId: 40,
      }),
    ])
  })
})
