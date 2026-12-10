import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { useRef, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { OverlayHostHiddenProvider } from "@/components/ui/overlay-host-hidden"
import { FIND_REVEAL_EVENT } from "@/hooks/use-collapsible-overflow"

import {
  FIND_REPAINT_MIN_MS,
  FIND_ROW_FALLBACK_MS,
  FIND_SETTLE_MS,
  findTextId,
  useFindHighlights,
  type FindHighlightTarget,
  type FindRowPart,
  type FindScroll,
} from "./find-in-chat"

// jsdom has no CSS Custom Highlight API: a registry and a Highlight that
// remember what they were given.
class FakeHighlight {
  ranges: Range[]
  constructor(...ranges: Range[]) {
    this.ranges = ranges
  }
  get size() {
    return this.ranges.length
  }
}

let registry: Map<string, FakeHighlight>
// Frames run by hand, and the clock the jump reads.
let frames: FrameRequestCallback[]
let now: number

beforeEach(() => {
  registry = new Map()
  frames = []
  now = 1_000
  vi.stubGlobal("CSS", { highlights: registry })
  vi.stubGlobal("Highlight", FakeHighlight)
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.push(cb)
    return frames.length
  })
  vi.stubGlobal("cancelAnimationFrame", () => {})
  vi.spyOn(performance, "now").mockImplementation(() => now)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** Fake timeouts only: frames and the clock stay the ones stubbed above. */
function useFakeTimeouts() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
}

function runFrames() {
  for (const cb of frames.splice(0)) cb(now)
}

/** Wait out the repaint gap, then draw the frame it asked for. */
async function repaint() {
  now += FIND_REPAINT_MIN_MS
  await act(async () => {
    vi.advanceTimersByTime(FIND_REPAINT_MIN_MS)
  })
  runFrames()
}

const activeText = () =>
  registry.get("find-match-active")?.ranges[0]?.toString() ?? null

/** Where in its block's text a range starts. */
function offsetIn(range: Range): { block: string | null; at: number } {
  const block =
    range.startContainer.parentElement!.closest<HTMLElement>("[data-find-text]")
  const before = document.createRange()
  before.setStart(block!, 0)
  before.setEnd(range.startContainer, range.startOffset)
  return {
    block: block?.dataset.findText ?? null,
    at: before.toString().length,
  }
}

function Transcript({
  children,
  ...target
}: Partial<FindHighlightTarget> & { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useFindHighlights(ref, {
    enabled: true,
    query: "word",
    rows: new Map(),
    active: null,
    ...target,
  })
  return <div ref={ref}>{children}</div>
}

/** A row whose one text part is `text`, matched `count` times. */
function oneBlock(text: string, count: number) {
  const rows = new Map<string, FindRowPart[]>([
    ["row-1", [{ part: 0, id: findTextId(text), count }]],
  ])
  const row = (
    <div data-find-key="row-1">
      <div data-find-text={findTextId(text)}>{text}</div>
    </div>
  )
  return { rows, row }
}

describe("useFindHighlights", () => {
  it("paints the matches of a transcript on screen", () => {
    const { rows, row } = oneBlock("a word and another word", 2)
    render(
      <Transcript rows={rows} active={{ key: "row-1", part: 0, occ: 1 }}>
        {row}
      </Transcript>
    )
    expect(registry.get("find-match")?.size).toBe(2)
    expect(registry.get("find-match-active")?.size).toBe(1)
  })

  // The engine re-resolves every registered range on each frame it draws, in
  // any tab: a find left open in a background tab must hold none.
  it("holds no ranges while its tab is hidden, and paints again when it shows", () => {
    const { rows, row } = oneBlock("a word and another word", 2)
    const view = (hidden: boolean) => (
      <OverlayHostHiddenProvider hidden={hidden}>
        <Transcript rows={rows} active={{ key: "row-1", part: 0, occ: 1 }}>
          {row}
        </Transcript>
      </OverlayHostHiddenProvider>
    )
    const { rerender } = render(view(true))
    expect(registry.has("find-match")).toBe(false)
    rerender(view(false))
    expect(registry.get("find-match")?.size).toBe(2)
    rerender(view(true))
    expect(registry.has("find-match")).toBe(false)
  })

  // The registry is the page's: a transcript whose find is closed — a
  // background tab re-rendering as it streams — must leave the matches of the
  // find open in front alone.
  it("leaves another transcript's matches alone", () => {
    const { rows, row } = oneBlock("a word and another word", 2)
    const view = (keys: Map<string, FindRowPart[]>) => (
      <>
        <Transcript rows={rows} active={{ key: "row-1", part: 0, occ: 1 }}>
          {row}
        </Transcript>
        <OverlayHostHiddenProvider hidden>
          <Transcript enabled={false} query="" rows={keys}>
            <div data-find-key="row-1">streaming</div>
          </Transcript>
        </OverlayHostHiddenProvider>
      </>
    )
    const { rerender } = render(view(new Map()))
    expect(registry.get("find-match")?.size).toBe(2)
    rerender(view(new Map()))
    rerender(view(new Map()))
    expect(registry.get("find-match")?.size).toBe(2)
    expect(registry.get("find-match-active")?.size).toBe(1)
  })

  it("re-walks a changing transcript at most every FIND_REPAINT_MIN_MS", async () => {
    useFakeTimeouts()
    const { rows, row } = oneBlock("one word", 100)
    const { container } = render(
      <Transcript rows={rows} active={{ key: "row-1", part: 0, occ: 1 }}>
        {row}
      </Transcript>
    )
    const block = container.querySelector("[data-find-text]")!
    const set = vi.spyOn(registry, "set")

    // A burst of changes right after the first paint: one walk, after the gap.
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        block.textContent = `${"word ".repeat(i + 2)}`
        await Promise.resolve()
      })
      runFrames()
    }
    expect(set).not.toHaveBeenCalled()
    await repaint()
    expect(registry.get("find-match")?.size).toBe(6)
    const walks = set.mock.calls.filter(([name]) => name === "find-match")
    expect(walks).toHaveLength(1)
  })
})

describe("useFindHighlights: the matches the bar counts", () => {
  // A reply as a turn draws it: tool cards and captions around its text
  // parts. Only the text parts are counted, so only they are painted.
  const first = "a word here"
  const second = "word one, then word two"
  const rows = new Map<string, FindRowPart[]>([
    [
      "row-1",
      [
        { part: 1, id: findTextId(first), count: 1 },
        { part: 3, id: findTextId(second), count: 2 },
      ],
    ],
  ])
  const reply = (
    <div data-find-key="row-1">
      <div className="tool-card">grep word src/</div>
      <div data-find-text={findTextId(first)}>{first}</div>
      <figure>
        <figcaption>word cloud</figcaption>
      </figure>
      <div data-find-text={findTextId(second)}>
        <p>
          <strong>word</strong> one, then word two
        </p>
      </div>
    </div>
  )

  it("paints the text parts' matches and nothing else in the row", () => {
    render(
      <Transcript rows={rows} active={{ key: "row-1", part: 1, occ: 1 }}>
        {reply}
      </Transcript>
    )
    const painted = registry.get("find-match")!.ranges
    expect(painted).toHaveLength(3)
    expect(painted.map(offsetIn)).toEqual([
      { block: findTextId(first), at: 2 },
      { block: findTextId(second), at: 0 },
      { block: findTextId(second), at: 15 },
    ])
  })

  it("makes the bar's occurrence of the bar's part the active one", () => {
    render(
      <Transcript rows={rows} active={{ key: "row-1", part: 3, occ: 2 }}>
        {reply}
      </Transcript>
    )
    const active = registry.get("find-match-active")!.ranges[0]!
    expect(offsetIn(active)).toEqual({ block: findTextId(second), at: 15 })
  })

  it("paints no more in a part than its text counted", () => {
    // The rendered block reads the word once more than the part's text (a
    // preview row under it, say): the bar does not count it.
    const text = "word"
    const counted = new Map<string, FindRowPart[]>([
      ["row-1", [{ part: 0, id: findTextId(text), count: 1 }]],
    ])
    render(
      <Transcript rows={counted} active={{ key: "row-1", part: 0, occ: 1 }}>
        <div data-find-key="row-1">
          <div data-find-text={findTextId(text)}>
            {text} <span>Preview word.html</span>
          </div>
        </div>
      </Transcript>
    )
    expect(registry.get("find-match")?.size).toBe(1)
  })

  it("gives two parts with the same text their blocks in order", () => {
    const text = "the same word"
    const twins = new Map<string, FindRowPart[]>([
      [
        "row-1",
        [
          { part: 0, id: findTextId(text), count: 1 },
          { part: 2, id: findTextId(text), count: 1 },
        ],
      ],
    ])
    const { container } = render(
      <Transcript rows={twins} active={{ key: "row-1", part: 2, occ: 1 }}>
        <div data-find-key="row-1">
          <div data-find-text={findTextId(text)} id="first">
            {text}
          </div>
          <div data-find-text={findTextId(text)} id="second">
            {text}
          </div>
        </div>
      </Transcript>
    )
    const active = registry.get("find-match-active")!.ranges[0]!
    expect(active.startContainer.parentElement).toBe(
      container.querySelector("#second")
    )
  })
})

describe("useFindHighlights: bringing the active match into view", () => {
  function scrollMock() {
    return {
      toRow: vi.fn<FindScroll["toRow"]>(),
      center: vi.fn<FindScroll["center"]>(),
      by: vi.fn<FindScroll["by"]>(),
    }
  }

  // jsdom lays nothing out: each range is placed by hand.
  let rangeTop: number
  beforeEach(() => {
    rangeTop = 900
    Range.prototype.getBoundingClientRect = function () {
      return {
        top: rangeTop,
        bottom: rangeTop + 20,
        left: 0,
        right: 40,
        height: 20,
        width: 40,
        x: 0,
        y: rangeTop,
      } as DOMRect
    }
  })
  afterEach(() => {
    delete (Range.prototype as { getBoundingClientRect?: unknown })
      .getBoundingClientRect
  })

  const text = "first word, second word"
  const rows = new Map<string, FindRowPart[]>([
    ["row-1", [{ part: 0, id: findTextId(text), count: 2 }]],
  ])
  const view = (
    scroll: FindScroll,
    occ: number,
    token: string,
    body: string = text
  ) => (
    <Transcript
      rows={rows}
      active={{ key: "row-1", part: 0, occ }}
      revealToken={token}
      scroll={scroll}
    >
      <div data-find-key="row-1">
        <div data-find-text={findTextId(text)}>{body}</div>
      </div>
    </Transcript>
  )

  it("brings the match into view once per jump, not when the reply changes", async () => {
    useFakeTimeouts()
    const scroll = scrollMock()
    const { container, rerender } = render(view(scroll, 1, "jump-1"))
    expect(scroll.center).toHaveBeenCalledTimes(1)
    expect(scroll.center.mock.calls[0]![0].top).toBe(900)
    expect(scroll.toRow).not.toHaveBeenCalled()

    // The reply goes on streaming: painted again, left where it is.
    const block = container.querySelector("[data-find-text]")!
    await act(async () => {
      block.textContent = `${text} and a third word`
      await Promise.resolve()
    })
    await repaint()
    now += FIND_SETTLE_MS
    runFrames()
    expect(registry.get("find-match")?.size).toBe(2)
    expect(scroll.center).toHaveBeenCalledTimes(1)

    // Next: the second occurrence, in the same reply.
    rerender(view(scroll, 2, "jump-2"))
    expect(scroll.center).toHaveBeenCalledTimes(2)
    expect(activeText()).toBe("word")
  })

  it("jumps to the row while the list has not drawn it, then to the match", async () => {
    useFakeTimeouts()
    const scroll = scrollMock()
    const empty = (
      <Transcript
        rows={rows}
        active={{ key: "row-1", part: 0, occ: 2 }}
        revealToken="jump-1"
        scroll={scroll}
      >
        <div data-find-key="row-0">older</div>
      </Transcript>
    )
    const { rerender } = render(empty)
    expect(scroll.toRow).toHaveBeenCalledTimes(1)
    expect(scroll.center).not.toHaveBeenCalled()
    runFrames()
    expect(scroll.toRow).toHaveBeenCalledTimes(1)

    // The list draws the row: the walk finds the match, the next frame
    // brings it into view.
    rerender(view(scroll, 2, "jump-1"))
    await repaint()
    runFrames()
    expect(scroll.center).toHaveBeenCalledTimes(1)
    expect(activeText()).toBe("word")
  })

  it("shows the row meanwhile when its part is not drawn", () => {
    const scroll = scrollMock()
    render(
      <Transcript
        rows={rows}
        active={{ key: "row-1", part: 0, occ: 1 }}
        revealToken="jump-1"
        scroll={scroll}
      >
        {/* The part sits in a fold that has not opened yet. */}
        <div data-find-key="row-1">Activity · 12 steps</div>
      </Transcript>
    )
    runFrames()
    expect(scroll.toRow).not.toHaveBeenCalled()
    now += FIND_ROW_FALLBACK_MS
    runFrames()
    expect(scroll.toRow).toHaveBeenCalledTimes(1)
    runFrames()
    expect(scroll.toRow).toHaveBeenCalledTimes(1)
    expect(scroll.center).not.toHaveBeenCalled()
  })

  it("holds the match where it put it while the layout settles, until the reader scrolls", () => {
    const scroll = scrollMock()
    const { container } = render(view(scroll, 1, "jump-1"))
    expect(scroll.center).toHaveBeenCalledTimes(1)
    // A frame after the move: that is where the match is held.
    rangeTop = 400
    runFrames()
    expect(scroll.by).not.toHaveBeenCalled()
    // An image above it loads: the match moves down, the view follows.
    rangeTop = 640
    runFrames()
    expect(scroll.by).toHaveBeenCalledWith(240)
    // The reader scrolls: left alone from then on.
    rangeTop = 400
    runFrames()
    fireEvent.wheel(container.firstElementChild!)
    rangeTop = 900
    runFrames()
    expect(scroll.by).toHaveBeenCalledTimes(1)
  })

  it("stops holding it once the layout had its time to settle", () => {
    const scroll = scrollMock()
    render(view(scroll, 1, "jump-1"))
    rangeTop = 400
    runFrames()
    now += FIND_SETTLE_MS
    rangeTop = 700
    runFrames()
    expect(scroll.by).not.toHaveBeenCalled()
    expect(frames).toHaveLength(0)
  })

  it("opens the clamp a match is cut off by", () => {
    const scroll = scrollMock()
    const opened = vi.fn()
    const { container } = render(
      <Transcript
        rows={rows}
        active={{ key: "row-1", part: 0, occ: 2 }}
        revealToken="jump-1"
        scroll={scroll}
      >
        <div data-find-key="row-1">
          <div data-find-clamp="" ref={(el) => clampRef(el, opened)}>
            <div data-find-text={findTextId(text)}>{text}</div>
          </div>
        </div>
      </Transcript>
    )
    expect(container.querySelector("[data-find-clamp]")).not.toBeNull()
    expect(opened).toHaveBeenCalledTimes(1)
    expect(scroll.center).toHaveBeenCalledTimes(1)
  })

  it("brings it into view again when find opens anew", () => {
    const scroll = scrollMock()
    const { rerender } = render(view(scroll, 1, "jump-1"))
    expect(scroll.center).toHaveBeenCalledTimes(1)
    rerender(
      <Transcript enabled={false} rows={rows}>
        <div data-find-key="row-1" />
      </Transcript>
    )
    rerender(view(scroll, 1, "jump-1"))
    expect(scroll.center).toHaveBeenCalledTimes(2)
  })
})

/** A clamp 240px tall at the top of the view: the match (at 900) is cut off. */
function clampRef(el: HTMLDivElement | null, opened: () => void) {
  if (!el) return
  el.getBoundingClientRect = () =>
    ({ top: 0, bottom: 240, left: 0, right: 600, height: 240 }) as DOMRect
  el.addEventListener(FIND_REVEAL_EVENT, opened)
}
