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
  switchToFirstAvailable: vi.fn(),
  setWindowSpaceColor: vi.fn(),
  rememberShownTabs: vi.fn(),
  prefetchTabSetSwitch: vi.fn(),
}))

vi.mock("@/lib/space-switch", () => ({
  spaceStepCandidates: (delta: number, { wrap }: { wrap: boolean }) =>
    (wrap ? h.wrapCandidates : h.candidates)[delta],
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
  moveSwipe,
  registerSwipeLayer,
  requestSpaceStep,
  useSpaceSwipeView,
} from "./controller"
import { COMMIT_FRACTION } from "./gesture"
import { resetSpacesStore, useSpacesStore } from "@/stores/spaces-store"
import { __resetWorkspaceWindowForTests } from "@/lib/workspace-window"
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
  h.rememberShownTabs.mockClear()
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
    // The strip it left is remembered for the next swipe back.
    expect(h.rememberShownTabs).toHaveBeenCalled()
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

  it("takes no new gesture while one is settling, and no late moves", async () => {
    beginSwipe(0, WIDTH)
    const at = slowSwipe(WIDTH * 0.6)
    endSwipe(at)
    // Momentum after the lift, or a new stream during the switch.
    expect(beginSwipe(at + 10, WIDTH)).toBe(false)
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

  it("queues a step asked for during a transition", async () => {
    requestSpaceStep(1, { wrap: false })
    expect(requestSpaceStep(-1, { wrap: false })).toBe(true)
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
