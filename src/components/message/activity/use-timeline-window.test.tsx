import { useRef } from "react"
import { act, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useTimelineWindow, type WindowRow } from "./use-timeline-window"

const ROW_PX = 50
const GAP_PX = 8 // the hook's default gap: jsdom lays out no margins

function rowsOf(prefix: string, count: number): WindowRow[] {
  return Array.from({ length: count }, (_, i) => ({ key: `${prefix}${i}` }))
}

function List({
  testId,
  scope,
  rows,
  follow = false,
  whole = false,
}: {
  testId: string
  scope: string
  rows: WindowRow[]
  follow?: boolean
  /** Short enough to be drawn whole. */
  whole?: boolean
}) {
  const listRef = useRef<HTMLUListElement>(null)
  const { span } = useTimelineWindow({
    listRef,
    scope,
    rows: whole ? null : rows,
    estimate: () => ROW_PX,
    follow,
  })
  const start = span?.start ?? 0
  const end = span?.end ?? rows.length
  return (
    <ul ref={listRef} data-testid={testId}>
      {span && span.start > 0 ? (
        <li
          data-marker="spacer"
          data-side="before"
          style={{ height: span.before }}
        />
      ) : null}
      {rows.slice(start, end).map((row) => (
        <li key={row.key} data-step-key={row.key}>
          {row.key}
        </li>
      ))}
      {span && span.end < rows.length ? (
        <li
          data-marker="spacer"
          data-side="after"
          style={{ height: span.after }}
        />
      ) : null}
    </ul>
  )
}

function rect(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    right: 600,
    bottom: top + height,
    width: 600,
    height,
    toJSON: () => ({}),
  } as DOMRect
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("useTimelineWindow", () => {
  it("follows the scroll of a plain overflowing box it sits in", async () => {
    // The sub-agent drawer: a transcript outside the virtual list, scrolling
    // in a box of its own whose scrolling never reaches the page.
    const rows = rowsOf("drawer-", 300)
    let scrollTop = 0
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.dataset.testid === "port") return rect(0, 500)
        if (this.dataset.testid === "list") {
          return rect(-scrollTop, 300 * ROW_PX)
        }
        return rect(0, 0)
      }
    )
    const view = render(
      <div data-testid="port" style={{ overflowY: "auto" }}>
        <List testId="list" scope="item" rows={rows} />
      </div>
    )
    const port = view.getByTestId("port")
    // Placed once it has mounted, at the top.
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)))
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)))
    expect(view.getByText("drawer-0")).toBeTruthy()
    expect(view.queryByText("drawer-200")).toBeNull()

    scrollTop = 200 * (ROW_PX + GAP_PX)
    port.scrollTop = scrollTop
    act(() => {
      port.dispatchEvent(new Event("scroll"))
    })
    await waitFor(() => expect(view.getByText("drawer-200")).toBeTruthy())
    expect(view.queryByText("drawer-0")).toBeNull()
  })

  it("unobserves rows removed by scrolling without waiting for a resize delivery", async () => {
    const observed = new Set<Element>()
    const observe = vi.fn((element: Element) => observed.add(element))
    const unobserve = vi.fn((element: Element) => observed.delete(element))
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = observe
        unobserve = unobserve
        disconnect() {}
      }
    )
    const rows = rowsOf("retire-", 300)
    let scrollTop = 0
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.dataset.testid === "port") return rect(0, 500)
        if (this.dataset.testid === "list") {
          return rect(-scrollTop, 300 * (ROW_PX + GAP_PX))
        }
        return rect(0, ROW_PX)
      }
    )
    const view = render(
      <div data-testid="port" style={{ overflowY: "auto" }}>
        <List testId="list" scope="item" rows={rows} />
      </div>
    )
    const port = view.getByTestId("port")
    const list = view.getByTestId("list")
    const retired = view.getByText("retire-0")
    const currentRows = () => new Set(list.querySelectorAll("[data-step-key]"))
    const observedRows = () =>
      new Set([...observed].filter((el) => el.matches("[data-step-key]")))

    expect(observed.has(retired)).toBe(true)
    scrollTop = 200 * (ROW_PX + GAP_PX)
    port.scrollTop = scrollTop
    act(() => port.dispatchEvent(new Event("scroll")))
    await waitFor(() => expect(view.getByText("retire-200")).toBeTruthy())

    expect(retired.isConnected).toBe(false)
    expect(unobserve).toHaveBeenCalledWith(retired)
    expect(observedRows()).toEqual(currentRows())

    observe.mockClear()
    view.rerender(
      <div data-testid="port" style={{ overflowY: "auto" }}>
        <List testId="list" scope="item" rows={rows} />
      </div>
    )
    expect(observe).not.toHaveBeenCalled()
  })

  it("keeps a group's height apart from its first member's, which shares its key", () => {
    const callbacks: ResizeObserverCallback[] = []
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          callbacks.push(callback)
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
    // A timeline whose first row is a tall group, keyed by its first member.
    const timelineRows = [{ key: "shared" }, ...rowsOf("timeline-", 149)]
    const timeline = render(
      <List testId="timeline" scope="item" rows={timelineRows} />
    )
    const timelineList = timeline.getByTestId("timeline")
    const measure = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this === timelineList) return rect(0, 10_000)
        if (this.dataset.stepKey === "shared") return rect(0, 2000)
        if (this.dataset.stepKey !== undefined) return rect(0, ROW_PX)
        return rect(0, 0)
      })
    act(() => {
      for (const callback of callbacks) {
        callback([], {} as ResizeObserver)
      }
    })
    measure.mockRestore()
    timeline.unmount()

    // The group's members, live: drawn at their end, the first a spacer away
    // at a member's height — not the whole group's.
    const memberRows = [{ key: "shared" }, ...rowsOf("member-", 149)]
    const members = render(
      <List testId="members" scope="member" rows={memberRows} follow />
    )
    const before = members.container.querySelector<HTMLElement>(
      'li[data-side="before"]'
    )
    // Live, a list mounts on its last rows: the 110 before stand at their
    // estimate, the shared first one included.
    const above = memberRows.length - 40
    expect(Number.parseFloat(before!.style.height)).toBe(
      above * ROW_PX + (above - 1) * GAP_PX
    )
  })

  describe("keeps what is read where it is", () => {
    const PORT_PX = 500
    const TALL_PX = 90
    /** What the rows really come out at; `ROW_PX` is the estimate. */
    let heights: (key: string) => number
    /** What has been drawn above the list, in the page. */
    let above: number
    let frames: FrameRequestCallback[]
    let reports: { report: ResizeObserverCallback; on: Set<Element> }[]
    let views: ReturnType<typeof render>[]

    const port = () => screen.getByTestId("port")
    const list = () => screen.getByTestId("list")
    const heightOf = (child: Element) => {
      const { stepKey } = (child as HTMLElement).dataset
      return stepKey === undefined
        ? Number.parseFloat((child as HTMLElement).style.height)
        : heights(stepKey)
    }
    /** Lays the list out as the page would: its children one under another. */
    const place = (element: Element): DOMRect => {
      const top = above - port().scrollTop
      let y = top
      for (const child of list().children) {
        if (child !== list().firstElementChild) y += GAP_PX
        if (child === element) return rect(y, heightOf(child))
        y += heightOf(child)
      }
      return rect(top, y - top)
    }

    beforeEach(() => {
      heights = () => ROW_PX
      above = 0
      frames = []
      reports = []
      views = []
      vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) =>
        frames.push(run)
      )
      vi.stubGlobal("cancelAnimationFrame", (id: number) => {
        frames[id - 1] = () => {}
      })
      vi.stubGlobal(
        "ResizeObserver",
        class {
          on = new Set<Element>()
          constructor(report: ResizeObserverCallback) {
            reports.push({ report, on: this.on })
          }
          observe(element: Element) {
            this.on.add(element)
          }
          unobserve(element: Element) {
            this.on.delete(element)
          }
          disconnect() {
            this.on.clear()
          }
        }
      )
      vi.spyOn(
        HTMLElement.prototype,
        "getBoundingClientRect"
      ).mockImplementation(function (this: HTMLElement) {
        if (this.dataset.testid === "port") return rect(0, PORT_PX)
        if (this.dataset.threadRow !== undefined) return place(list())
        if (this === list() || this.parentElement === list()) return place(this)
        return rect(0, 0)
      })
      HTMLElement.prototype.scrollBy = function (
        this: HTMLElement,
        by?: ScrollToOptions | number
      ) {
        this.scrollTop += (by as ScrollToOptions).top ?? 0
      } as HTMLElement["scrollBy"]
    })
    afterEach(() => {
      for (const view of views) view.unmount()
      Reflect.deleteProperty(HTMLElement.prototype, "scrollBy")
    })

    const show = (props: { rows: WindowRow[]; whole?: boolean }) => (
      <div data-testid="port" style={{ overflowY: "auto" }}>
        <div data-thread-row="">
          <List testId="list" scope="item" {...props} />
        </div>
      </div>
    )
    const draw = (props: { rows: WindowRow[]; whole?: boolean }) => {
      const view = render(show(props))
      views.push(view)
      Object.defineProperty(port(), "clientHeight", { value: PORT_PX })
      Object.defineProperty(port(), "scrollHeight", {
        configurable: true,
        get: () => above + place(list()).height + 2_000,
      })
      return view
    }
    /** Runs the frames asked for, and the scroll each one's changes make,
     *  until nothing moves. No observer reports unless a test says so. */
    const settle = () => {
      let at = NaN
      for (let turn = 0; turn < 20; turn++) {
        if (port().scrollTop !== at) {
          at = port().scrollTop
          port().dispatchEvent(new Event("scroll"))
        }
        const due = frames
        if (due.length === 0) return
        frames = []
        act(() => due.forEach((run) => run(0)))
      }
    }
    const scrollTo = (top: number) => {
      port().scrollTop = top
      settle()
    }
    /** The rows' observer reporting what it watches of `keys`. */
    const resized = (...keys: string[]) =>
      act(() => {
        for (const { report, on } of [...reports]) {
          const entries = [...on].filter((element) =>
            keys.includes((element as HTMLElement).dataset.stepKey ?? "")
          )
          if (entries.length === 0) continue
          report(
            entries.map((target) => ({ target }) as ResizeObserverEntry),
            {} as ResizeObserver
          )
        }
      })
    const onScreen = (key: string) => place(screen.getByText(key)).top
    /** The first row whose top is in view. */
    const reading = () => {
      const row = [...list().children].find(
        (child) =>
          (child as HTMLElement).dataset.stepKey !== undefined &&
          place(child).top >= 0
      )
      return (row as HTMLElement).dataset.stepKey!
    }

    // The reported wall: the correction for a taller row dropped the row it
    // was for before any observer had reported it, so it was never measured,
    // and every scroll up ran into it again.
    it("goes on up past rows taller than thought, each step as asked", () => {
      heights = () => TALL_PX
      draw({ rows: rowsOf("wall-", 300) })
      scrollTo(150 * (ROW_PX + GAP_PX))
      for (let step = 0; step < 120; step++) {
        const key = reading()
        const was = onScreen(key)
        scrollTo(port().scrollTop - 24)
        expect(onScreen(key) - was).toBe(24)
      }
    })

    it("holds in place without scrolling, which would read as a turn", () => {
      heights = () => TALL_PX
      draw({ rows: rowsOf("quiet-", 300) })
      scrollTo(150 * (ROW_PX + GAP_PX))
      const scrollBy = vi.spyOn(port(), "scrollBy")
      for (let step = 1; step <= 40; step++) {
        const asked = port().scrollTop - 24
        scrollTo(asked)
        expect(port().scrollTop).toBe(asked)
      }
      expect(scrollBy).not.toHaveBeenCalled()
    })

    it("leaves a scroll made while a stretch is being drawn alone", () => {
      heights = () => TALL_PX
      draw({ rows: rowsOf("between-", 300) })
      scrollTo(150 * (ROW_PX + GAP_PX))
      const key = reading()
      const was = onScreen(key)
      port().scrollTop -= 60
      port().dispatchEvent(new Event("scroll"))
      const due = frames
      frames = []
      act(() => {
        // The frame places the window; the reader scrolls on before it is
        // drawn.
        due.forEach((run) => run(0))
        port().scrollTop -= 45
      })
      expect(onScreen(key) - was).toBe(105)
    })

    it("comes out at the top of the list where the rows were taller", () => {
      heights = () => TALL_PX
      draw({ rows: rowsOf("top-", 200) })
      scrollTo(60 * (ROW_PX + GAP_PX))
      for (let step = 0; step < 400 && port().scrollTop > 0; step++) {
        const key = reading()
        const was = onScreen(key)
        const up = Math.min(24, port().scrollTop)
        scrollTo(port().scrollTop - up)
        expect(onScreen(key) - was).toBe(up)
      }
      expect(onScreen("top-0")).toBe(0)
    })

    it("stands still as a row above the view grows down across its top", () => {
      let grown = 28
      heights = (key) => (key === "grow-95" ? grown : ROW_PX)
      draw({ rows: rowsOf("grow-", 150) })
      scrollTo(100 * (ROW_PX + GAP_PX))
      const key = reading()
      const was = onScreen(key)
      const at = port().scrollTop
      grown = 428
      resized("grow-95")
      expect(onScreen(key)).toBe(was)
      grown = 28
      resized("grow-95")
      expect(onScreen(key)).toBe(was)
      expect(port().scrollTop).toBe(at)
    })

    it("scrolls for it where no row above is left out", () => {
      let grown = 28
      heights = (key) => (key === "first-2" ? grown : ROW_PX)
      draw({ rows: rowsOf("first-", 150) })
      scrollTo(5 * (ROW_PX + GAP_PX))
      const key = reading()
      const was = onScreen(key)
      const at = port().scrollTop
      grown = 128
      resized("first-2")
      expect(onScreen(key)).toBe(was)
      expect(port().scrollTop).toBe(at + 100)
    })

    it("does not move for a row across the view's top that one above pulled up", () => {
      // Row 95 wholly above the view, row 99 across its top.
      let up = 250
      let across = 100
      heights = (key) =>
        key === "mix-95" ? up : key === "mix-99" ? across : ROW_PX
      draw({ rows: rowsOf("mix-", 150) })
      scrollTo(100 * (ROW_PX + GAP_PX))
      port().scrollTop += onScreen("mix-99") + 20
      settle()
      expect(onScreen("mix-99")).toBe(-20)
      // One batch: the one above shrinks by 200, the one across grows by it.
      up = 50
      across = 300
      resized("mix-95", "mix-99")
      expect(onScreen("mix-99")).toBe(-20)
    })

    it("stands still for a reply that ends in view too, once", () => {
      let grown = 28
      heights = (key) => (key === "end-140" ? grown : ROW_PX)
      draw({ rows: rowsOf("end-", 150) })
      // The list's last rows in view, and what follows the reply.
      scrollTo(145 * (ROW_PX + GAP_PX))
      const key = reading()
      const was = onScreen(key)
      grown = 128
      resized("end-140")
      expect(onScreen(key)).toBe(was)
      // Scrolling down, the virtual list has moved the view for it already.
      grown = 228
      port().scrollTop += 100
      resized("end-140")
      expect(onScreen(key)).toBe(was)
    })

    it("stands still as a reconnect leaves out steps above, or brings them back", () => {
      const rows = rowsOf("steps-", 400)
      const view = draw({ rows })
      scrollTo(300 * (ROW_PX + GAP_PX))
      const key = reading()
      const was = onScreen(key)
      view.rerender(show({ rows: rows.slice(200) }))
      settle()
      expect(onScreen(key)).toBe(was)
      view.rerender(show({ rows }))
      settle()
      expect(onScreen(key)).toBe(was)
      // So few left that they are all drawn.
      view.rerender(show({ rows: rows.slice(250, 340), whole: true }))
      settle()
      expect(onScreen(key)).toBe(was)
    })

    it("mounts again at the height it had, whatever it has learned since", () => {
      heights = () => TALL_PX
      const rows = rowsOf("again-", 300)
      const first = draw({ rows })
      // Seen from its top, then left: the virtual list keeps this height.
      settle()
      const height = place(list()).height
      first.unmount()
      // Mounted above the view, on the way up to its end.
      above = -height
      draw({ rows })
      expect(place(list()).height).toBe(height)
      above = 0
    })
  })
})
