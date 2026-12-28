import { act, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useStickToBottomContext } from "use-stick-to-bottom"

import {
  MessageThread,
  MessageThreadContent,
} from "@/components/ai-elements/message-thread"

/**
 * The bottom lock with the real library under it (and its patch, see
 * patches/README.md): what takes it back once the reader has scrolled up.
 */

const VIEW_PX = 400

type Lock = ReturnType<typeof useStickToBottomContext>
let lock: Lock
let contentHeight: number
let observers: { report: ResizeObserverCallback; on: Set<Element> }[]

const viewport = () => lock.scrollRef.current as HTMLElement
const end = () => Math.max(0, contentHeight - VIEW_PX)
/** How far the view is from the end. */
const gap = () => end() - viewport().scrollTop

/** The viewport's scrolling as a browser does it: kept within the content, a
 *  scroll event in the next frame. jsdom takes any number, and says nothing. */
const makeScroll = (element: HTMLElement) => {
  let top = 0
  Object.defineProperty(element, "scrollTop", {
    get: () => top,
    set: (to: number) => {
      const next = Math.min(end(), Math.max(0, to))
      if (next === top) return
      top = next
      requestAnimationFrame(() => element.dispatchEvent(new Event("scroll")))
    },
  })
}

/** The library answers a scroll a timer later, and scrolls in a frame. */
const settle = () => act(() => new Promise((done) => setTimeout(done, 60)))

const report = (element: Element | null, height: number) =>
  act(() => {
    for (const { report, on } of observers) {
      if (!element || !on.has(element)) continue
      report(
        [{ contentRect: { height } } as ResizeObserverEntry],
        {} as ResizeObserver
      )
    }
  })

/** The transcript grows by this much, or shrinks. */
const grow = async (px: number) => {
  contentHeight += px
  // Kept within it.
  viewport().scrollTop = Math.min(end(), viewport().scrollTop)
  report(lock.contentRef.current, contentHeight)
  await settle()
}

const wheel = async (deltaY: number) => {
  act(() => {
    viewport().dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true }))
    viewport().scrollTop += deltaY
  })
  await settle()
}

function Probe() {
  const context = useStickToBottomContext()
  // Read by the test between renders, never while one runs.
  // eslint-disable-next-line react-hooks/globals
  lock = context
  return null
}

beforeEach(async () => {
  contentHeight = 2000
  observers = []
  vi.stubGlobal(
    "ResizeObserver",
    class {
      on = new Set<Element>()
      constructor(report: ResizeObserverCallback) {
        observers.push({ report, on: this.on })
      }
      observe(element: Element) {
        this.on.add(element)
      }
      unobserve() {}
      disconnect() {
        this.on.clear()
      }
    }
  )
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    () => contentHeight
  )
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
    () => VIEW_PX
  )
  render(
    <MessageThread resize="instant">
      <Probe />
      <MessageThreadContent>transcript</MessageThreadContent>
    </MessageThread>
  )
  makeScroll(viewport())
  report(lock.contentRef.current, contentHeight)
  await settle()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("the bottom lock once the reader has scrolled up", () => {
  it("follows the transcript until then", async () => {
    await grow(200)
    expect(gap()).toBeLessThanOrEqual(1)
  })

  // The report's other half: a little off the bottom, a status line that went
  // took the lock back, and its return scrolled the reader down.
  it("stays off as a line near the bottom comes and goes", async () => {
    await wheel(-50)
    const top = viewport().scrollTop
    for (let i = 0; i < 3; i++) {
      await grow(28)
      await grow(-28)
      expect(viewport().scrollTop).toBe(top)
    }
    await grow(300)
    expect(viewport().scrollTop).toBe(top)
    expect(lock.state.isAtBottom).toBe(false)
  })

  it("stays off as the transcript keeps its place, moving the view down", async () => {
    await wheel(-60)
    // A row measured above the view: taller, and the view moved by as much.
    contentHeight += 40
    viewport().scrollTop += 40
    await settle()
    const top = viewport().scrollTop
    await grow(200)
    expect(viewport().scrollTop).toBe(top)
  })

  it("stays off as a reconnect leaves most of the reply out", async () => {
    await wheel(-900)
    await grow(-880)
    const top = viewport().scrollTop
    await grow(120)
    expect(viewport().scrollTop).toBe(top)
  })

  it("comes back as the reader scrolls down to near the bottom", async () => {
    await wheel(-300)
    await wheel(250)
    await grow(200)
    expect(gap()).toBeLessThanOrEqual(1)
  })

  it("comes back when they scroll down at the very end already", async () => {
    await wheel(-50)
    // The transcript shrinks up to the view: nothing left to scroll down to.
    await grow(-50)
    expect(lock.state.isAtBottom).toBe(false)
    await wheel(10)
    await grow(200)
    expect(gap()).toBeLessThanOrEqual(1)
  })

  it("comes back when the bottom is asked for", async () => {
    await wheel(-900)
    act(() => void lock.scrollToBottom("instant"))
    await settle()
    await grow(-28)
    await grow(200)
    expect(gap()).toBeLessThanOrEqual(1)
  })

  it("comes back once there is nothing to scroll", async () => {
    await wheel(-900)
    // Another conversation's few messages take the transcript's place.
    await grow(300 - contentHeight)
    await grow(900)
    expect(gap()).toBeLessThanOrEqual(1)
  })
})
