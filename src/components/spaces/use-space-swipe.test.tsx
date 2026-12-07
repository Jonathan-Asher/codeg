import { cleanup, render } from "@testing-library/react"
import { useRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  native: false,
  tracking: false,
  begin: vi.fn(() => true),
  move: vi.fn(),
  end: vi.fn(),
  cancel: vi.fn(),
  setRegion: vi.fn(async () => false),
  handler: null as null | ((payload: unknown) => void),
  busy: null as string | null,
  /** The sidebar's box (jsdom lays nothing out). */
  box: { x: 0, width: 320 },
}))

vi.mock("@/lib/space-swipe/controller", () => ({
  beginSwipe: (...args: unknown[]) => {
    const taken = (h.begin as (...a: unknown[]) => boolean)(...args)
    h.tracking = taken
    return taken
  },
  moveSwipe: h.move,
  endSwipe: (...args: unknown[]) => {
    h.tracking = false
    return (h.end as (...a: unknown[]) => unknown)(...args)
  },
  cancelSwipe: h.cancel,
  isSwipeTracking: () => h.tracking,
  schedulePreviewPrefetch: vi.fn(),
  describeSpaceTransition: () => h.busy,
}))
vi.mock("@/lib/space-swipe/native", () => ({
  SPACE_SWIPE_EVENT: "space-gesture://swipe",
  nativeSpaceGesturesPossible: () => h.native,
  setNativeSwipeRegion: h.setRegion,
  lastNativeSwipeRegion: () => ({ x: 0, y: 0, width: 320, height: 868 }),
  subscribeNative: (_event: string, handler: (payload: unknown) => void) => {
    h.handler = handler
    return () => {
      h.handler = null
    }
  },
}))

import { scrollsItself, useSpaceSwipe } from "./use-space-swipe"
import { GESTURE_GAP_MS } from "@/lib/space-swipe/wheel-source"
import { setSwipeTraceSink } from "@/lib/swipe-trace"

function Sidebar({ children }: { children?: React.ReactNode }) {
  const ref = useRef<HTMLElement>(null)
  useSpaceSwipe(ref, true)
  return (
    <aside ref={ref} data-testid="sidebar">
      {children}
    </aside>
  )
}

function wheel(el: Element, deltaX: number, deltaY = 0) {
  el.dispatchEvent(
    new WheelEvent("wheel", {
      deltaX,
      deltaY,
      deltaMode: 0,
      bubbles: true,
      cancelable: true,
    })
  )
}

let traced: string[] = []

beforeEach(() => {
  traced = []
  setSwipeTraceSink((line) => traced.push(line))
  h.busy = null
  h.box = { x: 0, width: 320 }
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const sidebar = this.dataset.testid === "sidebar"
      const width = sidebar ? h.box.width : 0
      const height = sidebar ? 868 : 0
      const x = sidebar ? h.box.x : 0
      return {
        x,
        y: 0,
        left: x,
        top: 0,
        right: x + width,
        bottom: height,
        width,
        height,
        toJSON: () => ({}),
      } as DOMRect
    }
  )
  h.native = false
  h.tracking = false
  h.begin.mockClear()
  h.begin.mockReturnValue(true)
  h.move.mockClear()
  h.end.mockClear()
  h.cancel.mockClear()
  h.setRegion.mockClear()
  h.setRegion.mockResolvedValue(false)
})

afterEach(async () => {
  cleanup()
  setSwipeTraceSink(null)
  vi.restoreAllMocks()
  // Let any stream end before the next test (the wheel driver is per window).
  await new Promise((resolve) => setTimeout(resolve, GESTURE_GAP_MS + 30))
})

describe("the sidebar swipe from wheel events", () => {
  it("tracks a sideways stream and ends it when it goes quiet", async () => {
    const { getByTestId } = render(<Sidebar />)
    const aside = getByTestId("sidebar")
    for (let i = 0; i < 5; i++) wheel(aside, 12)
    expect(h.begin).toHaveBeenCalledTimes(1)
    // Everything from the first event on moves the transition.
    const moved = h.move.mock.calls.reduce((sum, [dx]) => sum + Number(dx), 0)
    expect(moved).toBe(60)
    expect(h.end).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(h.end).toHaveBeenCalledTimes(1), {
      timeout: 1000,
    })
  })

  it("leaves an up-and-down stream to the list", async () => {
    const { getByTestId } = render(<Sidebar />)
    const aside = getByTestId("sidebar")
    for (let i = 0; i < 5; i++) wheel(aside, 1, 12)
    expect(h.begin).not.toHaveBeenCalled()
  })

  it("tracks a sideways stream with the composer holding the keyboard", () => {
    const { getByTestId } = render(
      <>
        <Sidebar>
          <div data-testid="row">a session</div>
        </Sidebar>
        <div className="codeg-composer-chrome">
          <div data-testid="editor" contentEditable tabIndex={0} />
        </div>
      </>
    )
    getByTestId("editor").focus()
    for (let i = 0; i < 5; i++) wheel(getByTestId("row"), 12)
    expect(h.begin).toHaveBeenCalledTimes(1)
    expect(traced).toHaveLength(1)
    expect(traced[0]).toContain("sidebar wheel dx=12 decision=track")
    expect(traced[0]).toContain("focus=composer")
  })

  it("leaves a stream over the overflowing space bar to it, in one trace line", () => {
    const { getByTestId } = render(
      <Sidebar>
        <div data-testid="bar" data-space-bar="" style={{ overflowX: "auto" }}>
          <button data-testid="dot" />
        </div>
      </Sidebar>
    )
    const bar = getByTestId("bar")
    Object.defineProperty(bar, "scrollWidth", { value: 400 })
    Object.defineProperty(bar, "clientWidth", { value: 200 })
    for (let i = 0; i < 5; i++) wheel(getByTestId("dot"), 12)
    expect(h.begin).not.toHaveBeenCalled()
    expect(traced).toEqual([
      expect.stringContaining(
        "sidebar wheel dx=12 decision=scroller under=button[data-testid] by=div[data-testid,data-space-bar]"
      ),
    ])
  })
})

describe("the sidebar swipe from the native side", () => {
  beforeEach(() => {
    h.native = true
    h.setRegion.mockResolvedValue(true)
    document.elementFromPoint = vi.fn(() => document.body)
  })

  it("tells the native side where the sidebar is", async () => {
    render(<Sidebar />)
    await vi.waitFor(() =>
      expect(h.setRegion).toHaveBeenCalledWith(
        expect.objectContaining({ x: 0, y: 0, width: 320 })
      )
    )
    cleanup()
    // Gone: it has no sidebar any more.
    expect(h.setRegion).toHaveBeenLastCalledWith(null)
  })

  it("keeps telling it as the sidebar slides into place at its full width", async () => {
    // Mounted as the slide begins: off the window's left edge, full width.
    h.box = { x: -320, width: 320 }
    const { getByTestId } = render(<Sidebar />)
    expect(h.setRegion).toHaveBeenCalledWith(
      expect.objectContaining({ x: -320, width: 320 })
    )
    // The panel uncovers it; nothing about its size changes.
    h.box = { x: -120, width: 320 }
    await new Promise((r) => requestAnimationFrame(() => r(null)))
    h.box = { x: 0, width: 320 }
    await vi.waitFor(() =>
      expect(h.setRegion).toHaveBeenLastCalledWith(
        expect.objectContaining({ x: 0, width: 320 })
      )
    )
    // And again whenever the pointer comes over it.
    h.box = { x: 4, width: 320 }
    getByTestId("sidebar").dispatchEvent(new Event("pointerenter"))
    await vi.waitFor(() =>
      expect(h.setRegion).toHaveBeenLastCalledWith(
        expect.objectContaining({ x: 4 })
      )
    )
  })

  it("begins over the sidebar whatever holds the keyboard", async () => {
    const { getByTestId } = render(
      <>
        <Sidebar>
          <div data-testid="row" />
        </Sidebar>
        <div className="codeg-composer-chrome">
          <div data-testid="editor" contentEditable tabIndex={0} />
        </div>
        <textarea data-testid="field" />
      </>
    )
    await vi.waitFor(() => expect(h.setRegion).toHaveBeenCalled())
    document.elementFromPoint = vi.fn(() => getByTestId("row"))
    for (const id of ["editor", "field"]) {
      getByTestId(id).focus()
      h.handler?.({ window: "main", kind: "began", dx: 9, x: 5, y: 5, t: 1 })
      h.handler?.({ window: "main", kind: "ended", dx: 0, t: 2 })
    }
    expect(h.begin).toHaveBeenCalledTimes(2)
    expect(traced).toEqual([
      expect.stringContaining("focus=composer"),
      expect.stringContaining("focus=editable"),
    ])
    expect(traced[0]).toContain(
      "sidebar native at=5,5 dx=9 decision=track under=div[data-testid] region=0,0 320x868"
    )
  })

  it("says a gesture met a transition still under way", async () => {
    render(<Sidebar />)
    await vi.waitFor(() => expect(h.setRegion).toHaveBeenCalled())
    h.busy = "landing 5321ms"
    h.begin.mockReturnValue(false)
    h.handler?.({ window: "main", kind: "began", dx: 9, x: 5, y: 5, t: 1 })
    expect(traced).toEqual([
      expect.stringContaining("decision=busy under=body busy=landing 5321ms"),
    ])
  })

  it("follows the real phases and never the momentum", async () => {
    const { getByTestId } = render(<Sidebar />)
    await vi.waitFor(() => expect(h.setRegion).toHaveBeenCalled())
    const send = (payload: object) =>
      h.handler?.({ window: "main", x: 10, y: 10, ...payload })
    send({ kind: "began", dx: 9, t: 1000 })
    send({ kind: "changed", dx: 20, t: 1016 })
    send({ kind: "ended", dx: 0, t: 1030 })
    send({ kind: "momentum", dx: 30, t: 1040 })
    expect(h.begin).toHaveBeenCalledWith(1000, expect.any(Number))
    expect(h.move.mock.calls).toEqual([
      [9, 1000],
      [20, 1016],
    ])
    expect(h.end).toHaveBeenCalledWith(1030)
    // The page's own wheel events are not read twice meanwhile.
    for (let i = 0; i < 5; i++) wheel(getByTestId("sidebar"), 12)
    expect(h.begin).toHaveBeenCalledTimes(1)
  })

  it("leaves a gesture over something that scrolls sideways itself", async () => {
    const { getByTestId } = render(
      <Sidebar>
        <div data-testid="bar" style={{ overflowX: "auto" }} />
      </Sidebar>
    )
    await vi.waitFor(() => expect(h.setRegion).toHaveBeenCalled())
    const bar = getByTestId("bar")
    Object.defineProperty(bar, "scrollWidth", { value: 400 })
    Object.defineProperty(bar, "clientWidth", { value: 200 })
    document.elementFromPoint = vi.fn(() => bar)
    h.handler?.({ window: "main", kind: "began", dx: 9, x: 5, y: 5, t: 1 })
    h.handler?.({ window: "main", kind: "changed", dx: 9, t: 2 })
    h.handler?.({ window: "main", kind: "ended", dx: 0, t: 3 })
    expect(h.begin).not.toHaveBeenCalled()
    expect(h.end).not.toHaveBeenCalled()
    expect(traced).toEqual([
      expect.stringContaining("decision=scroller under=div[data-testid] by="),
    ])
  })

  it("tracks a mouse's sideways wheel as wheel steps", async () => {
    render(<Sidebar />)
    await vi.waitFor(() => expect(h.setRegion).toHaveBeenCalled())
    for (let i = 0; i < 3; i++) {
      h.handler?.({ window: "main", kind: "wheel", dx: 8, t: 5000 + i * 16 })
    }
    expect(h.begin).toHaveBeenCalledWith(5000, expect.any(Number))
    await vi.waitFor(() => expect(h.end).toHaveBeenCalledTimes(1), {
      timeout: 1000,
    })
  })
})

describe("what scrolls sideways itself", () => {
  it("is an overflowing scroller that can still go that way", () => {
    const root = document.createElement("aside")
    const scroller = document.createElement("div")
    scroller.style.overflowX = "auto"
    root.appendChild(scroller)
    document.body.appendChild(root)
    Object.defineProperty(scroller, "scrollWidth", { value: 300 })
    Object.defineProperty(scroller, "clientWidth", { value: 100 })
    expect(scrollsItself(scroller, root, 10)).toBe(true)
    // At its start it cannot go back.
    expect(scrollsItself(scroller, root, -10)).toBe(false)
    root.remove()
  })
})
