import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  candidates: { 1: [] as unknown[], [-1]: [] as unknown[] } as Record<
    number,
    unknown[]
  >,
  wrapCandidates: { 1: [] as unknown[], [-1]: [] as unknown[] } as Record<
    number,
    unknown[]
  >,
  /** The spaces as a row to walk along, in place of the fixed answers. */
  row: null as
    | null
    | ((
        delta: number,
        wrap: boolean,
        from?: { spaceId?: number }
      ) => unknown[]),
  rememberShownTabs: vi.fn(),
  switchToFirstAvailable: vi.fn(),
  setWindowSpaceColor: vi.fn(),
  prefetchTabSetSwitch: vi.fn(),
}))

vi.mock("@/lib/space-switch", () => ({
  spaceStepCandidates: (
    delta: number,
    { wrap, from }: { wrap: boolean; from?: { spaceId?: number } }
  ) =>
    h.row
      ? h.row(delta, wrap, from)
      : (wrap ? h.wrapCandidates : h.candidates)[delta],
  switchToFirstAvailable: h.switchToFirstAvailable,
  prefetchTabSetSwitch: h.prefetchTabSetSwitch,
}))
vi.mock("@/lib/tab-set-cache", () => ({
  fetchTabSet: vi.fn(async () => {}),
}))
vi.mock("@/lib/window-theme", () => ({
  readGlobalThemeColor: () => null,
  setWindowSpaceColor: h.setWindowSpaceColor,
}))
vi.mock("@/lib/space-swipe/tab-preview", () => ({
  cachedTabPreview: () => [
    { title: "Next tab", active: true, anchored: false, transient: false },
  ],
  loadTabPreview: vi.fn(async () => null),
  rememberShownTabs: h.rememberShownTabs,
}))
vi.mock("@/stores/tab-store", async () => {
  const { create } = await import("zustand")
  return {
    useTabStore: create(() => ({ tabsHydrated: true })),
  }
})
vi.mock("@/lib/spaces-api", () => ({
  listSpaces: vi.fn(),
  createSpace: vi.fn(),
  updateSpace: vi.fn(),
  reorderSpaces: vi.fn(),
  deleteSpace: vi.fn(),
}))

import {
  SPACE_WASHING_ATTRIBUTE,
  __resetSpaceSwipeForTests,
  beginSwipe,
  endSwipe,
  isSpaceTransitionBusy,
  isSpaceTransitionLanding,
  moveSwipe,
  registerSwipeLayer,
  requestSpaceStep,
  useSpaceSwipeView,
} from "./controller"
import { COMMIT_FRACTION } from "./gesture"
import { resetSpacesStore, useSpacesStore } from "@/stores/spaces-store"
import {
  __resetWorkspaceWindowForTests,
  currentTabSet,
} from "@/lib/workspace-window"
import type { Space } from "@/lib/spaces-api"

const WIDTH = 250
const next = { kind: "space", spaceId: 2 }
const prev = { kind: "default" }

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

/** Slow fingers: `total` px over 30 frames, then a rest before the lift. */
function slowSwipe(total: number) {
  for (let i = 1; i <= 30; i++) moveSwipe(total / 30, i * 16)
  return 30 * 16 + 200
}

async function settled() {
  await vi.waitFor(() => expect(isSpaceTransitionBusy()).toBe(false), {
    timeout: 2000,
  })
}

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
    setTimeout(() => cb(performance.now()), 0)
  )
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id))
  __resetSpaceSwipeForTests()
  h.row = null
  h.rememberShownTabs.mockClear()
  h.prefetchTabSetSwitch.mockClear()
  resetSpacesStore()
  __resetWorkspaceWindowForTests(null, { kind: "space", spaceId: 1 })
  useSpacesStore
    .getState()
    .applyList([
      space(9, { isDefault: true, sortOrder: 0 }),
      space(1, { sortOrder: 1 }),
      space(2, { sortOrder: 2 }),
    ])
  h.candidates[1] = [next]
  h.candidates[-1] = [prev]
  h.wrapCandidates[1] = [next]
  h.wrapCandidates[-1] = [prev]
  h.switchToFirstAvailable.mockReset()
  h.switchToFirstAvailable.mockResolvedValue({ kind: "switched" })
  h.setWindowSpaceColor.mockClear()
})

afterEach(() => {
  __resetSpaceSwipeForTests()
  __resetWorkspaceWindowForTests()
  vi.unstubAllGlobals()
})

describe("the space transition", () => {
  it("switches once the fingers lift past the threshold, after the animation", async () => {
    expect(beginSwipe(0, WIDTH)).toBe(true)
    expect(useSpaceSwipeView.getState()).toMatchObject({
      active: true,
      from: { key: "1", name: "Space 1" },
      to: { key: "2", name: "Space 2" },
    })
    const at = slowSwipe(WIDTH * (COMMIT_FRACTION + 0.05))
    // Nothing switches while the fingers are down.
    expect(h.switchToFirstAvailable).not.toHaveBeenCalled()
    const release = endSwipe(at)
    expect(release?.commit).toBe(1)
    await settled()
    expect(h.switchToFirstAvailable).toHaveBeenCalledTimes(1)
    expect(h.switchToFirstAvailable).toHaveBeenCalledWith([next])
    expect(useSpaceSwipeView.getState().active).toBe(false)
  })

  it("springs back short of the threshold and switches nothing", async () => {
    beginSwipe(0, WIDTH)
    const at = slowSwipe(WIDTH * 0.2)
    expect(endSwipe(at)?.commit).toBeNull()
    await settled()
    expect(h.switchToFirstAvailable).not.toHaveBeenCalled()
    expect(useSpaceSwipeView.getState()).toMatchObject({
      active: false,
      labels: false,
    })
  })

  it("goes to the previous space the other way", async () => {
    beginSwipe(0, WIDTH)
    const at = slowSwipe(-WIDTH * 0.5)
    expect(endSwipe(at)?.commit).toBe(-1)
    await settled()
    expect(h.switchToFirstAvailable).toHaveBeenCalledWith([prev])
  })

  it("never switches at the last space: the swipe only stretches", async () => {
    h.candidates[1] = []
    beginSwipe(0, WIDTH)
    const at = slowSwipe(WIDTH * 2)
    expect(endSwipe(at)?.commit).toBeNull()
    await settled()
    expect(h.switchToFirstAvailable).not.toHaveBeenCalled()
  })

  it("takes no moves after the lift, and no second gesture during one", async () => {
    beginSwipe(0, WIDTH)
    expect(beginSwipe(10, WIDTH)).toBe(false)
    const at = slowSwipe(WIDTH * 0.6)
    endSwipe(at)
    // Momentum after the lift.
    moveSwipe(500, at + 20)
    expect(endSwipe(at + 30)).toBeNull()
    await settled()
    expect(h.switchToFirstAvailable).toHaveBeenCalledTimes(1)
  })

  it("slides back when the space cannot be shown here", async () => {
    h.switchToFirstAvailable.mockResolvedValue({
      kind: "elsewhere",
      owner: "workspace-2",
      focused: false,
    })
    beginSwipe(0, WIDTH)
    endSwipe(slowSwipe(WIDTH * 0.6))
    await settled()
    expect(h.setWindowSpaceColor).not.toHaveBeenCalled()
    expect(useSpaceSwipeView.getState().active).toBe(false)
  })

  it("tints the window as it lands", async () => {
    useSpacesStore
      .getState()
      .applyList([
        space(9, { isDefault: true, sortOrder: 0 }),
        space(1, { sortOrder: 1 }),
        space(2, { sortOrder: 2, color: "#3b82f6" }),
      ])
    h.switchToFirstAvailable.mockImplementation(async () => {
      __resetWorkspaceWindowForTests(null, { kind: "space", spaceId: 2 })
      return { kind: "switched" }
    })
    beginSwipe(0, WIDTH)
    endSwipe(slowSwipe(WIDTH * 0.6))
    await settled()
    expect(h.setWindowSpaceColor).toHaveBeenCalledWith("#3b82f6")
  })
})

describe("swipes in quick succession", () => {
  const ids = [1, 2, 3, 4, 5, 6]
  const ref = (spaceId: number) => ({ kind: "space", spaceId }) as const

  /** Six spaces in a row, the window on the first; a switch moves it. */
  beforeEach(() => {
    useSpacesStore
      .getState()
      .applyList(ids.map((id) => space(id, { color: `#0000${id}0` })))
    h.row = (delta, wrap, from) => {
      const at = ids.indexOf(from?.spaceId ?? shown())
      const out: unknown[] = []
      for (let i = at + delta; wrap || ids[i] != null; i += delta) {
        const id = ids[((i % ids.length) + ids.length) % ids.length]
        if (id === ids[at]) break
        out.push(ref(id))
      }
      return out
    }
    h.switchToFirstAvailable.mockImplementation(async ([to]) => {
      if (to.spaceId === shown()) return { kind: "same" }
      __resetWorkspaceWindowForTests(null, to)
      return { kind: "switched" }
    })
  })

  const shown = () => {
    const set = currentTabSet()
    return set.kind === "space" ? set.spaceId : -1
  }
  const visited = () =>
    h.switchToFirstAvailable.mock.calls.map(([[to]]) => to.spaceId)
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

  /** A flick: 90 px in 48 ms. */
  function flick(direction: 1 | -1 = 1) {
    const at = performance.now()
    const taken = beginSwipe(at, WIDTH)
    for (let i = 1; i <= 3; i++) moveSwipe(direction * 30, at + i * 16)
    endSwipe(at + 50)
    return taken
  }

  it("go one space each, and only the last one is switched to", async () => {
    // (Without an engine's animations here, a pause would end the first.)
    for (let i = 0; i < 4; i++) expect(flick()).toBe(true)
    // What is left of the third is still on its way out, then the fourth.
    expect(useSpaceSwipeView.getState()).toMatchObject({
      from: { key: "4" },
      to: { key: "3" },
      pictured: true,
    })
    await vi.waitFor(() =>
      expect(useSpaceSwipeView.getState().to).toMatchObject({ key: "5" })
    )
    await settled()
    expect(visited()).toEqual([5])
    expect(shown()).toBe(5)
    expect(useSpaceSwipeView.getState()).toMatchObject({
      active: false,
      pictured: false,
      origin: null,
    })
  })

  it("read ahead only where they come to rest", async () => {
    flick()
    h.prefetchTabSetSwitch.mockClear()
    flick()
    flick()
    await settled()
    expect(h.prefetchTabSetSwitch.mock.calls).toEqual([[ref(4)]])
  })

  it("go on while the switch of the one before is still under way", async () => {
    let arrive: (() => void) | undefined
    h.switchToFirstAvailable.mockImplementationOnce(async ([to]) => {
      await new Promise<void>((resolve) => (arrive = resolve))
      __resetWorkspaceWindowForTests(null, to)
      return { kind: "switched" }
    })
    flick()
    await vi.waitFor(() => expect(arrive).toBeDefined())
    expect(flick()).toBe(true)
    // It arrives under the pictures, and changes nothing on screen.
    arrive?.()
    await pause(20)
    expect(useSpaceSwipeView.getState()).toMatchObject({
      active: true,
      from: { key: "2" },
      to: { key: "3" },
    })
    await settled()
    expect(visited()).toEqual([2, 3])
    await vi.waitFor(() => expect(isSpaceTransitionLanding()).toBe(false))
  })

  it("stay on a space passed when the last one springs back to it", async () => {
    flick()
    const at = performance.now()
    beginSwipe(at, WIDTH)
    moveSwipe(20, at + 100)
    expect(endSwipe(at + 400)?.commit).toBeNull()
    await settled()
    expect(shown()).toBe(2)
  })

  it("can turn round, back to the space the window never left", async () => {
    flick()
    flick(-1)
    await settled()
    expect(shown()).toBe(1)
    expect(useSpaceSwipeView.getState().active).toBe(false)
  })

  it("stop at the last space", async () => {
    for (let i = 0; i < 8; i++) flick()
    await settled()
    expect(shown()).toBe(6)
  })

  it("set out from where the one before is on screen", async () => {
    // An engine that plays animations, halfway through this one.
    const surface = document.createElement("div")
    const base = document.createElement("div")
    const wash = document.createElement("div")
    surface.append(base, wash)
    const cancel = vi.fn()
    Object.assign(wash, {
      animate: () => ({
        finished: new Promise(() => {}),
        effect: { getComputedTiming: () => ({ progress: 0.5 }) },
        cancel,
      }),
    })
    const off = [
      registerSwipeLayer("wash-base", base, "sidebar"),
      registerSwipeLayer("wash", wash, "sidebar"),
    ]
    beginSwipe(0, WIDTH)
    // Let go of at 0.6 of the way: halfway through the rest is 0.8.
    endSwipe(slowSwipe(WIDTH * 0.6))
    expect(wash.style.opacity).toBe("1")
    expect(beginSwipe(performance.now(), WIDTH)).toBe(true)
    expect(cancel).toHaveBeenCalled()
    // The second space's color under it, the first one's over it, going.
    expect(base.style.opacity).toBe("1")
    expect(Number(wash.style.opacity)).toBeCloseTo(0.2, 1)
    expect(h.rememberShownTabs).toHaveBeenCalledTimes(1)
    // Fingers at rest: what was left goes away on its own.
    await vi.waitFor(() => expect(Number(wash.style.opacity)).toBe(0))
    for (const undo of off) undo()
  })
})

describe("the sidebar's rows under the wash", () => {
  function sidebarWithWash() {
    const surface = document.createElement("div")
    const wash = document.createElement("div")
    surface.appendChild(wash)
    document.body.appendChild(surface)
    const off = registerSwipeLayer("wash", wash, "sidebar")
    return { surface, cleanup: () => (off(), surface.remove()) }
  }

  it("let it through while a transition shows it, and wear the tint after", async () => {
    const { surface, cleanup } = sidebarWithWash()
    let washingAtLanding: boolean | null = null
    h.setWindowSpaceColor.mockImplementation(() => {
      washingAtLanding = surface.hasAttribute(SPACE_WASHING_ATTRIBUTE)
    })
    beginSwipe(0, WIDTH)
    // From the start: the rows' own frame color would hide the wash.
    expect(surface.hasAttribute(SPACE_WASHING_ATTRIBUTE)).toBe(true)
    endSwipe(slowSwipe(WIDTH * 0.6))
    await settled()
    // Until the window's own tint is on: then gone in the same step.
    expect(washingAtLanding).toBe(true)
    expect(surface.hasAttribute(SPACE_WASHING_ATTRIBUTE)).toBe(false)
    h.setWindowSpaceColor.mockReset()
    cleanup()
  })

  it("take their color back when the transition springs back", async () => {
    const { surface, cleanup } = sidebarWithWash()
    beginSwipe(0, WIDTH)
    endSwipe(slowSwipe(WIDTH * 0.1))
    await settled()
    expect(surface.hasAttribute(SPACE_WASHING_ATTRIBUTE)).toBe(false)
    cleanup()
  })

  it("a wash that mounts mid-transition (the sticky folder header's) joins in", async () => {
    beginSwipe(0, WIDTH)
    const { surface, cleanup } = sidebarWithWash()
    expect(surface.hasAttribute(SPACE_WASHING_ATTRIBUTE)).toBe(true)
    endSwipe(slowSwipe(WIDTH * 0.6))
    await settled()
    expect(surface.hasAttribute(SPACE_WASHING_ATTRIBUTE)).toBe(false)
    cleanup()
  })
})

describe("a step with the transition (keys, mouse buttons)", () => {
  it("plays the transition and switches", async () => {
    expect(requestSpaceStep(1, { wrap: false })).toBe(true)
    expect(useSpaceSwipeView.getState().to).toMatchObject({ key: "2" })
    await settled()
    expect(h.switchToFirstAvailable).toHaveBeenCalledWith([next])
  })

  it("says so when there is nowhere to go, so the key goes on", () => {
    h.candidates[-1] = []
    expect(requestSpaceStep(-1, { wrap: false })).toBe(false)
    expect(isSpaceTransitionBusy()).toBe(false)
  })

  it("asked for during a transition, goes on from it at once", async () => {
    // The first one's switch takes its time.
    let arrive: (() => void) | undefined
    h.switchToFirstAvailable.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (arrive = resolve))
      return { kind: "switched" }
    })
    requestSpaceStep(1, { wrap: false })
    await new Promise((r) => setTimeout(r, 100))
    expect(requestSpaceStep(-1, { wrap: false })).toBe(true)
    expect(useSpaceSwipeView.getState()).toMatchObject({
      from: { key: "2" },
      to: { key: "9" },
    })
    arrive?.()
    await settled()
    expect(h.switchToFirstAvailable.mock.calls).toEqual([[[next]], [[prev]]])
  })

  it("takes a held key's repeats one at a time", async () => {
    for (let i = 0; i < 5; i++) {
      expect(requestSpaceStep(1, { wrap: false })).toBe(true)
    }
    expect(useSpaceSwipeView.getState().from).toMatchObject({ key: "1" })
    await settled()
    expect(h.switchToFirstAvailable).toHaveBeenCalledTimes(1)
  })

  it("asked for while the fingers are down, waits for them", async () => {
    beginSwipe(0, WIDTH)
    expect(requestSpaceStep(-1, { wrap: false })).toBe(true)
    endSwipe(slowSwipe(WIDTH * 0.6))
    await vi.waitFor(
      () => expect(h.switchToFirstAvailable).toHaveBeenCalledTimes(2),
      { timeout: 3000 }
    )
    expect(h.switchToFirstAvailable.mock.calls.map((c) => c[0])).toEqual([
      [next],
      [prev],
    ])
    await settled()
  })

  it("is unavailable against a server without spaces", () => {
    resetSpacesStore()
    expect(requestSpaceStep(1, { wrap: true })).toBe(false)
    expect(beginSwipe(0, WIDTH)).toBe(false)
  })
})
