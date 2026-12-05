import { describe, expect, it } from "vitest"
import {
  GESTURE_GAP_MS,
  SWIPE_THRESHOLD_PX,
  createSwipeTracker,
} from "./use-space-swipe"

/** A gesture as the trackpad sends it: `deltas` horizontal steps, a frame
 *  apart, from `start` ms. */
function stream(
  tracker: ReturnType<typeof createSwipeTracker>,
  deltas: number[],
  start: number,
  dy = 0
) {
  return deltas.map((dx, i) =>
    tracker.feed({
      deltaX: dx,
      deltaY: dy,
      deltaMode: 0,
      timeStamp: start + i * 16,
    })
  )
}

describe("the sidebar swipe", () => {
  it("steps once past the threshold: left for the next space, right for the previous", () => {
    const next = createSwipeTracker()
    const steps = stream(next, [20, 20, 20, 20, 20], 0)
    expect(steps.filter(Boolean)).toEqual([1])
    expect(steps.indexOf(1)).toBe(Math.ceil(SWIPE_THRESHOLD_PX / 20) - 1)

    const previous = createSwipeTracker()
    expect(stream(previous, [-30, -30, -30], 0).filter(Boolean)).toEqual([-1])
  })

  it("lets momentum run out without a second step", () => {
    const tracker = createSwipeTracker()
    // The swipe, then its momentum: a long decaying tail with no pause.
    const momentum = Array.from({ length: 60 }, (_, i) => 40 * 0.95 ** i)
    const steps = stream(tracker, [30, 30, 30, ...momentum], 0)
    expect(steps.filter(Boolean)).toEqual([1])
  })

  it("takes the next gesture once the last one has been quiet a while", () => {
    const tracker = createSwipeTracker()
    expect(stream(tracker, [40, 40], 0).filter(Boolean)).toEqual([1])
    const after = 16 + GESTURE_GAP_MS + 1
    expect(stream(tracker, [40, 40], after).filter(Boolean)).toEqual([1])
  })

  it("ignores scrolling the list up and down, and small sideways drift", () => {
    const tracker = createSwipeTracker()
    expect(
      stream(tracker, [10, 10, 10, 10, 10, 10, 10, 10, 10], 0, 40).filter(
        Boolean
      )
    ).toEqual([])
    // A drift that never adds up to a swipe.
    expect(
      stream(tracker, [10, -10, 10, -10, 10, -10], 400).filter(Boolean)
    ).toEqual([])
  })

  it("ignores a wheel that scrolls by lines (a mouse)", () => {
    const tracker = createSwipeTracker()
    const steps = [0, 1, 2, 3].map((i) =>
      tracker.feed({ deltaX: 3, deltaY: 0, deltaMode: 1, timeStamp: i * 16 })
    )
    expect(steps.filter(Boolean)).toEqual([])
  })
})
