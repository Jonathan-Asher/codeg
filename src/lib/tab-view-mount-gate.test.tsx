import { act, render } from "@testing-library/react"
import { useEffect } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  DEFERRED_VIEW_FIRST_DELAY_MS,
  DEFERRED_VIEW_STEP_MS,
  __resetTabViewMountGateForTests,
  deferHiddenTabViews,
  useTabViewMountFilter,
  useTabViewMountGate,
} from "./tab-view-mount-gate"

const mounts: string[] = []
const unmounts: string[] = []

function View({ id }: { id: string }) {
  useEffect(() => {
    mounts.push(id)
    return () => {
      unmounts.push(id)
    }
  }, [id])
  return <div data-view={id} />
}

function Panel({
  tabs,
  shown,
  ready = true,
  parked = [],
}: {
  tabs: string[]
  shown: string[]
  ready?: boolean
  parked?: string[]
}) {
  const mounted = useTabViewMountFilter(tabs, new Set(shown), ready, parked)
  // As the detail panel does: every view under its tab id, in one stable
  // order, live or parked.
  const all = [...new Set([...tabs, ...parked])].sort()
  return (
    <>
      {all.map((id) => (
        <div key={id}>{mounted.has(id) ? <View id={id} /> : null}</div>
      ))}
    </>
  )
}

const mountedNow = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-view]")].map((el) =>
    el.getAttribute("data-view")
  )

beforeEach(() => {
  vi.useFakeTimers()
  mounts.length = 0
  unmounts.length = 0
  __resetTabViewMountGateForTests()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("views of a tab set the window moved to", () => {
  it("mount everything at once when nothing is held back (startup)", () => {
    const { container } = render(<Panel tabs={["a", "b", "c"]} shown={["b"]} />)
    expect(mountedNow(container)).toEqual(["a", "b", "c"])
  })

  it("mount the shown ones first, the hidden ones a moment later, one at a time", () => {
    act(() => deferHiddenTabViews())
    const { container } = render(
      <Panel tabs={["a", "b", "c", "d"]} shown={["b"]} />
    )
    expect(mountedNow(container)).toEqual(["b"])
    act(() => vi.advanceTimersByTime(DEFERRED_VIEW_FIRST_DELAY_MS - 1))
    expect(mountedNow(container)).toEqual(["b"])
    act(() => vi.advanceTimersByTime(1))
    expect(mountedNow(container)).toEqual(["a", "b"])
    act(() => vi.advanceTimersByTime(DEFERRED_VIEW_STEP_MS))
    expect(mountedNow(container)).toEqual(["a", "b", "c"])
    act(() => vi.advanceTimersByTime(DEFERRED_VIEW_STEP_MS))
    expect(mountedNow(container)).toEqual(["a", "b", "c", "d"])
    act(() => vi.advanceTimersByTime(DEFERRED_VIEW_STEP_MS))
    expect(useTabViewMountGate.getState().deferring).toBe(false)
    expect(unmounts).toEqual([])
  })

  it("mount a held-back tab at once when it is shown, and keep one that is hidden again", () => {
    act(() => deferHiddenTabViews())
    const { container, rerender } = render(
      <Panel tabs={["a", "b", "c"]} shown={["a"]} />
    )
    expect(mountedNow(container)).toEqual(["a"])
    rerender(<Panel tabs={["a", "b", "c"]} shown={["c"]} />)
    expect(mountedNow(container)).toEqual(["a", "c"])
    expect(unmounts).toEqual([])
    act(() => vi.advanceTimersByTime(DEFERRED_VIEW_FIRST_DELAY_MS))
    expect(mountedNow(container)).toEqual(["a", "b", "c"])
  })

  it("keep a view mounted across a switch when its tab is open in both sets", () => {
    const { container, rerender } = render(
      <Panel tabs={["a", "b"]} shown={["a"]} />
    )
    expect(mountedNow(container)).toEqual(["a", "b"])
    // Armed with the arriving tabs, in one batch (as `reloadTabSet` does).
    act(() => {
      deferHiddenTabViews()
      rerender(<Panel tabs={["b", "x", "y"]} shown={["x"]} />)
    })
    expect(mountedNow(container)).toEqual(["b", "x"])
    expect(unmounts).toEqual(["a"])
  })

  it("wait for the set to be in before mounting held-back views", () => {
    act(() => deferHiddenTabViews())
    const { container, rerender } = render(
      <Panel tabs={[]} shown={[]} ready={false} />
    )
    act(() => vi.advanceTimersByTime(1000))
    expect(useTabViewMountGate.getState().deferring).toBe(true)
    rerender(<Panel tabs={["a", "b"]} shown={["a"]} ready />)
    expect(mountedNow(container)).toEqual(["a"])
    act(() => vi.advanceTimersByTime(DEFERRED_VIEW_FIRST_DELAY_MS))
    expect(mountedNow(container)).toEqual(["a", "b"])
  })

  it("are not put off by the panel's own renders, and start over on another switch", () => {
    act(() => deferHiddenTabViews())
    const { container, rerender } = render(
      <Panel tabs={["a", "b", "c"]} shown={["a"]} />
    )
    for (let i = 0; i < 5; i++) {
      act(() => vi.advanceTimersByTime(DEFERRED_VIEW_FIRST_DELAY_MS / 5))
      rerender(<Panel tabs={["a", "b", "c"]} shown={["a"]} />)
    }
    expect(mountedNow(container)).toEqual(["a", "b"])
    // Another switch before the rest mounted: its own wait first.
    act(() => {
      deferHiddenTabViews()
      rerender(<Panel tabs={["p", "q"]} shown={["p"]} />)
    })
    expect(mountedNow(container)).toEqual(["p"])
    act(() => vi.advanceTimersByTime(DEFERRED_VIEW_STEP_MS))
    expect(mountedNow(container)).toEqual(["p"])
    act(() => vi.advanceTimersByTime(DEFERRED_VIEW_FIRST_DELAY_MS))
    expect(mountedNow(container)).toEqual(["p", "q"])
  })
})

describe("views of a set the window left (parked)", () => {
  it("stay mounted while parked, and are there at once when it comes back", () => {
    const { container, rerender } = render(
      <Panel tabs={["a", "b"]} shown={["a"]} />
    )
    expect(mountedNow(container)).toEqual(["a", "b"])
    // To another set: a and b parked, x and y arriving (one step, as
    // `reloadTabSet` takes it).
    act(() => {
      deferHiddenTabViews()
      rerender(<Panel tabs={["x", "y"]} shown={["x"]} parked={["a", "b"]} />)
    })
    expect(mountedNow(container)).toEqual(["a", "b", "x"])
    act(() => vi.advanceTimersByTime(DEFERRED_VIEW_FIRST_DELAY_MS + 100))
    expect(mountedNow(container)).toEqual(["a", "b", "x", "y"])
    // Back: a and b were mounted all along, nothing held back or remounted.
    act(() => {
      deferHiddenTabViews()
      rerender(<Panel tabs={["a", "b"]} shown={["a"]} parked={["x", "y"]} />)
    })
    expect(mountedNow(container)).toEqual(["a", "b", "x", "y"])
    expect(unmounts).toEqual([])
    expect(mounts.filter((id) => id === "a" || id === "b")).toEqual(["a", "b"])
  })

  it("never mount for the first time while parked", () => {
    act(() => deferHiddenTabViews())
    const { container, rerender } = render(
      <Panel tabs={["a", "b"]} shown={["a"]} />
    )
    expect(mountedNow(container)).toEqual(["a"])
    // Left before b's view came: b stays unmounted while parked.
    act(() => {
      deferHiddenTabViews()
      rerender(<Panel tabs={["x"]} shown={["x"]} parked={["a", "b"]} />)
    })
    act(() => vi.advanceTimersByTime(DEFERRED_VIEW_FIRST_DELAY_MS * 4))
    expect(mountedNow(container)).toEqual(["a", "x"])
  })

  it("go when they are no longer parked (evicted)", () => {
    const { container, rerender } = render(<Panel tabs={["a"]} shown={["a"]} />)
    rerender(<Panel tabs={["x"]} shown={["x"]} parked={["a"]} />)
    expect(mountedNow(container)).toEqual(["a", "x"])
    rerender(<Panel tabs={["x"]} shown={["x"]} />)
    expect(mountedNow(container)).toEqual(["x"])
    expect(unmounts).toEqual(["a"])
  })
})
