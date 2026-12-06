import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  targets: { [-1]: null, 1: null } as Record<number, unknown>,
  navigate: vi.fn(() => true),
  spaceBusy: false,
}))

vi.mock("@/lib/space-swipe/controller", () => ({
  isSpaceTransitionBusy: () => h.spaceBusy,
}))
vi.mock("@/stores/tab-store", () => ({
  tabHistoryTarget: (_tabId: string, direction: number) =>
    h.targets[direction] ?? null,
  useTabStore: {
    getState: () => ({
      rawTabs: [{ id: "tab-2" }],
      navigateTabHistory: h.navigate,
    }),
  },
}))

import {
  __resetTabSwipeForTests,
  beginTabSwipe,
  cancelTabSwipe,
  endTabSwipe,
  isTabSwipeBusy,
  moveTabSwipe,
  shouldYieldToScroller,
  useTabSwipeView,
} from "./controller"
import { COMMIT_FRACTION, RUBBER_BAND_LIMIT } from "@/lib/space-swipe/gesture"

const WIDTH = 800
const previous = {
  folderId: 1,
  conversationId: 1,
  agentType: "claude_code",
  title: "Session 1",
}

function viewAndHost() {
  const host = document.createElement("div")
  const view = document.createElement("div")
  host.appendChild(view)
  document.body.appendChild(host)
  Object.defineProperty(view, "clientWidth", { value: WIDTH })
  return { view, host }
}

/** Slow fingers: `total` px over 30 frames (positive: toward Forward). */
function slowSwipe(total: number) {
  for (let i = 1; i <= 30; i++) moveTabSwipe(total / 30, i * 16)
  return 30 * 16 + 200
}

async function settled() {
  await vi.waitFor(() => expect(isTabSwipeBusy()).toBe(false))
}

beforeEach(() => {
  h.targets = { [-1]: previous, 1: null }
  h.navigate.mockClear()
  h.navigate.mockImplementation(() => true)
  h.spaceBusy = false
  __resetTabSwipeForTests()
})

afterEach(() => {
  __resetTabSwipeForTests()
  document.body.innerHTML = ""
})

describe("the tab swipe", () => {
  it("goes back once the fingers went past the commit share, and only then loads the session", async () => {
    const { view, host } = viewAndHost()
    expect(beginTabSwipe("tab-2", view, host, 0)).toBe(true)
    expect(useTabSwipeView.getState().active).toBe(true)
    // Fingers going right: back.
    const at = slowSwipe(-(COMMIT_FRACTION + 0.05) * WIDTH)
    expect(useTabSwipeView.getState().entry).toEqual(previous)
    expect(h.navigate).not.toHaveBeenCalled()
    expect(endTabSwipe(at)?.commit).toBe(-1)
    await settled()
    expect(h.navigate).toHaveBeenCalledWith("tab-2", -1)
    expect(view.style.transform).toBe("")
    expect(useTabSwipeView.getState().active).toBe(false)
  })

  it("springs back when the fingers lift short of it", async () => {
    const { view, host } = viewAndHost()
    beginTabSwipe("tab-2", view, host, 0)
    const at = slowSwipe(-(COMMIT_FRACTION - 0.1) * WIDTH)
    expect(endTabSwipe(at)?.commit).toBeNull()
    await settled()
    expect(h.navigate).not.toHaveBeenCalled()
    expect(view.style.transform).toBe("")
  })

  it("goes back on a flick, however short", async () => {
    const { view, host } = viewAndHost()
    beginTabSwipe("tab-2", view, host, 0)
    // 80 px in 64 ms: 1.25 px/ms.
    for (let i = 1; i <= 4; i++) moveTabSwipe(-20, i * 16)
    expect(endTabSwipe(4 * 16 + 5)?.commit).toBe(-1)
    await settled()
    expect(h.navigate).toHaveBeenCalledWith("tab-2", -1)
  })

  it("only stretches, and springs back, with nothing that way", async () => {
    const { view, host } = viewAndHost()
    beginTabSwipe("tab-2", view, host, 0)
    // Forward: there is no forward page.
    const at = slowSwipe(0.9 * WIDTH)
    await new Promise((resolve) => requestAnimationFrame(resolve))
    const moved = Number(/-?[\d.]+/.exec(view.style.transform)?.[0])
    expect(Math.abs(moved)).toBeLessThan(RUBBER_BAND_LIMIT * WIDTH + 1)
    expect(Math.abs(moved)).toBeGreaterThan(0)
    expect(endTabSwipe(at)?.commit).toBeNull()
    await settled()
    expect(h.navigate).not.toHaveBeenCalled()
  })

  it("springs back when the tab cannot change after all", async () => {
    h.navigate.mockImplementation(() => false)
    const { view, host } = viewAndHost()
    beginTabSwipe("tab-2", view, host, 0)
    endTabSwipe(slowSwipe(-0.6 * WIDTH))
    await settled()
    expect(h.navigate).toHaveBeenCalled()
    expect(view.style.transform).toBe("")
  })

  it("goes back where it was when the system calls the gesture off", async () => {
    const { view, host } = viewAndHost()
    beginTabSwipe("tab-2", view, host, 0)
    slowSwipe(-0.6 * WIDTH)
    cancelTabSwipe()
    await settled()
    expect(h.navigate).not.toHaveBeenCalled()
  })

  it("is one at a time, and never during a space transition", () => {
    const { view, host } = viewAndHost()
    h.spaceBusy = true
    expect(beginTabSwipe("tab-2", view, host, 0)).toBe(false)
    h.spaceBusy = false
    expect(beginTabSwipe("tab-2", view, host, 0)).toBe(true)
    expect(beginTabSwipe("tab-2", view, host, 1)).toBe(false)
  })

  it("only stretches while a message is open in the tab's editor", async () => {
    const { setOpenMessageEdit } = await import("@/lib/open-message-edits")
    setOpenMessageEdit("tab-2", "list", true)
    try {
      const { view, host } = viewAndHost()
      beginTabSwipe("tab-2", view, host, 0)
      expect(endTabSwipe(slowSwipe(-0.6 * WIDTH))?.commit).toBeNull()
      await settled()
      expect(h.navigate).not.toHaveBeenCalled()
    } finally {
      setOpenMessageEdit("tab-2", "list", false)
    }
  })

  it("is nobody's over a tab that is gone", () => {
    const { view, host } = viewAndHost()
    expect(beginTabSwipe("tab-9", view, host, 0)).toBe(false)
  })
})

describe("a scrollable element under the fingers", () => {
  function scroller(scrollLeft: number) {
    const root = document.createElement("div")
    const wide = document.createElement("pre")
    wide.style.overflowX = "auto"
    Object.defineProperty(wide, "scrollWidth", { value: 1000 })
    Object.defineProperty(wide, "clientWidth", { value: 400 })
    wide.scrollLeft = scrollLeft
    const code = document.createElement("code")
    wide.appendChild(code)
    root.appendChild(wide)
    document.body.appendChild(root)
    return { root, wide, code }
  }

  it("scrolls first while it can go that way", () => {
    const { root, code } = scroller(0)
    // Fingers left (forward, content moves left): it can scroll right.
    expect(shouldYieldToScroller(code, root, 10)).toBe(true)
    // Fingers right (back): already at its start, so the tab goes back.
    expect(shouldYieldToScroller(code, root, -10)).toBe(false)
  })

  it("lets the tab go once it is at its end that way", () => {
    const { root, code } = scroller(600)
    expect(shouldYieldToScroller(code, root, 10)).toBe(false)
    expect(shouldYieldToScroller(code, root, -10)).toBe(true)
  })

  it("is not one when it does not scroll sideways", () => {
    const { root, wide, code } = scroller(0)
    wide.style.overflowX = "hidden"
    expect(shouldYieldToScroller(code, root, 10)).toBe(false)
  })
})
