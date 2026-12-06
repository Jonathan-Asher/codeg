import { cleanup, render } from "@testing-library/react"
import { useRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  handler: null as null | ((payload: unknown) => void),
  region: vi.fn(async () => true),
  begin: vi.fn(() => true),
  move: vi.fn(),
  end: vi.fn(),
  cancel: vi.fn(),
  tracking: true,
}))

vi.mock("@/lib/space-swipe/native", () => ({
  nativeSpaceGesturesPossible: () => true,
  subscribeNative: (_event: string, handler: (payload: unknown) => void) => {
    h.handler = handler
    return () => {
      h.handler = null
    }
  },
}))
vi.mock("@/lib/tab-swipe/native", () => ({
  TAB_SWIPE_EVENT: "space-gesture://tab-swipe",
  setNativeTabSwipeRegion: h.region,
}))
vi.mock("@/lib/tab-swipe/controller", async (importOriginal) => ({
  shouldYieldToScroller: (
    await importOriginal<typeof import("@/lib/tab-swipe/controller")>()
  ).shouldYieldToScroller,
  beginTabSwipe: h.begin,
  moveTabSwipe: h.move,
  endTabSwipe: h.end,
  cancelTabSwipe: h.cancel,
  isTabSwipeTracking: () => h.tracking,
}))

import { useTabSwipe } from "./use-tab-swipe"

function Panel() {
  const ref = useRef<HTMLDivElement | null>(null)
  useTabSwipe(ref)
  return (
    <div ref={ref} id="column">
      <div id="strip">tabs</div>
      <div data-conv-group-content="g1" id="host">
        <div id="row" style={{ overflowX: "auto" }}>
          <div data-tab-view-id="conv-1-claude_code-2" id="view">
            <p id="text">hello</p>
            <pre id="wide" style={{ overflowX: "auto" }}>
              <code id="code">wide code</code>
            </pre>
          </div>
        </div>
      </div>
    </div>
  )
}

const began = (dx: number) => ({
  window: "main",
  kind: "began",
  dx,
  x: 10,
  y: 10,
  t: 1,
})

function pointAt(id: string) {
  document.elementFromPoint = vi.fn(() => document.getElementById(id))
}

beforeEach(() => {
  h.begin.mockClear()
  h.move.mockClear()
  h.end.mockClear()
  h.cancel.mockClear()
  h.region.mockClear()
  h.begin.mockImplementation(() => true)
})

afterEach(() => cleanup())

describe("the swipe over a tab's content", () => {
  it("tells the native side where the column is, and forgets it on unmount", () => {
    const { unmount } = render(<Panel />)
    expect(h.region).toHaveBeenCalled()
    unmount()
    expect(h.region).toHaveBeenLastCalledWith(null)
  })

  it("starts on the tab view under the fingers and follows them", () => {
    render(<Panel />)
    pointAt("text")
    h.handler?.(began(-12))
    expect(h.begin).toHaveBeenCalledWith(
      "conv-1-claude_code-2",
      document.getElementById("view"),
      document.getElementById("host"),
      1
    )
    expect(h.move).toHaveBeenCalledWith(-12, 1)
    h.handler?.({ window: "main", kind: "changed", dx: -8, t: 2 })
    expect(h.move).toHaveBeenLastCalledWith(-8, 2)
    h.handler?.({ window: "main", kind: "momentum", dx: -8, t: 3 })
    expect(h.move).toHaveBeenCalledTimes(2)
    h.handler?.({ window: "main", kind: "ended", dx: 0, t: 4 })
    expect(h.end).toHaveBeenCalledWith(4)
  })

  it("is nobody's over the strip, outside any tab view", () => {
    render(<Panel />)
    pointAt("strip")
    h.handler?.(began(-12))
    expect(h.begin).not.toHaveBeenCalled()
    h.handler?.({ window: "main", kind: "ended", dx: 0, t: 4 })
    expect(h.end).not.toHaveBeenCalled()
  })

  it("leaves a wide code block that can still scroll that way to scroll", () => {
    render(<Panel />)
    const wide = document.getElementById("wide")!
    Object.defineProperty(wide, "scrollWidth", { value: 900 })
    Object.defineProperty(wide, "clientWidth", { value: 300 })
    wide.scrollLeft = 200
    pointAt("code")
    h.handler?.(began(-12))
    expect(h.begin).not.toHaveBeenCalled()
    h.handler?.({ window: "main", kind: "changed", dx: -8, t: 2 })
    expect(h.move).not.toHaveBeenCalled()
    // At its start, going back is the tab's again.
    h.handler?.({ window: "main", kind: "ended", dx: 0, t: 4 })
    wide.scrollLeft = 0
    h.handler?.(began(-12))
    expect(h.begin).toHaveBeenCalled()
  })

  it("leaves a tiled group's row to scroll while it can", () => {
    render(<Panel />)
    const row = document.getElementById("row")!
    Object.defineProperty(row, "scrollWidth", { value: 2000 })
    Object.defineProperty(row, "clientWidth", { value: 800 })
    row.scrollLeft = 0
    pointAt("text")
    // Fingers left: the row can still scroll that way.
    h.handler?.(began(12))
    expect(h.begin).not.toHaveBeenCalled()
  })
})
