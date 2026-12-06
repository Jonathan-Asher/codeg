import { act, cleanup, render } from "@testing-library/react"
import { useRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { OverlayHostHiddenProvider } from "@/components/ui/overlay-host-hidden"

import { FIND_REPAINT_MIN_MS, useFindHighlights } from "./find-in-chat"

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

beforeEach(() => {
  registry = new Map()
  vi.stubGlobal("CSS", { highlights: registry })
  vi.stubGlobal("Highlight", FakeHighlight)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function Transcript({
  text,
  enabled = true,
  matchKeys = KEYS,
}: {
  text: string
  enabled?: boolean
  matchKeys?: Set<string>
}) {
  const ref = useRef<HTMLDivElement>(null)
  useFindHighlights(ref, {
    enabled,
    query: enabled ? "word" : "",
    matchKeys,
    activeKey: "row-1",
    activeOccInRow: 1,
  })
  return (
    <div ref={ref}>
      <div data-find-key="row-1">{text}</div>
    </div>
  )
}

const KEYS = new Set(["row-1"])

describe("useFindHighlights", () => {
  it("paints the matches of a transcript on screen", () => {
    render(<Transcript text="a word and another word" />)
    expect(registry.get("find-match")?.size).toBe(2)
    expect(registry.get("find-match-active")?.size).toBe(1)
  })

  // The engine re-resolves every registered range on each frame it draws, in
  // any tab: a find left open in a background tab must hold none.
  it("holds no ranges while its tab is hidden, and paints again when it shows", () => {
    const view = (hidden: boolean) => (
      <OverlayHostHiddenProvider hidden={hidden}>
        <Transcript text="a word and another word" />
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
    const view = (keys: Set<string>) => (
      <>
        <Transcript text="a word and another word" />
        <OverlayHostHiddenProvider hidden>
          <Transcript text="streaming" enabled={false} matchKeys={keys} />
        </OverlayHostHiddenProvider>
      </>
    )
    const { rerender } = render(view(new Set()))
    expect(registry.get("find-match")?.size).toBe(2)
    rerender(view(new Set()))
    rerender(view(new Set()))
    expect(registry.get("find-match")?.size).toBe(2)
    expect(registry.get("find-match-active")?.size).toBe(1)
  })

  it("re-walks a changing transcript at most every FIND_REPAINT_MIN_MS", async () => {
    vi.useFakeTimers()
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.push(cb)
      return frames.length
    })
    vi.stubGlobal("cancelAnimationFrame", () => {})
    const runFrames = () => {
      for (const cb of frames.splice(0)) cb(performance.now())
    }
    const { container } = render(<Transcript text="one word" />)
    const row = container.querySelector("[data-find-key]")!
    const set = vi.spyOn(registry, "set")

    // A burst of changes right after the first paint: one walk, after the gap.
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        row.textContent = `${"word ".repeat(i + 2)}`
        await Promise.resolve()
      })
      runFrames()
    }
    expect(set).not.toHaveBeenCalled()
    await act(async () => {
      vi.advanceTimersByTime(FIND_REPAINT_MIN_MS)
    })
    runFrames()
    expect(registry.get("find-match")?.size).toBe(6)
    const walks = set.mock.calls.filter(([name]) => name === "find-match")
    expect(walks).toHaveLength(1)
  })
})
