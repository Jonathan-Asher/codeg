import { describe, expect, it } from "vitest"
import {
  DECAY_RUN,
  GESTURE_GAP_MS,
  createWheelGestureSource,
  type WheelAction,
} from "./wheel-source"

function feedAll(
  source: ReturnType<typeof createWheelGestureSource>,
  deltas: number[],
  start: number,
  dy = 0
): WheelAction[] {
  return deltas.flatMap((dx, i) =>
    source.feed({
      deltaX: dx,
      deltaY: dy,
      deltaMode: 0,
      timeStamp: start + i * 16,
    })
  )
}

const kinds = (actions: WheelAction[]) => actions.map((a) => a.kind)

describe("the swipe read from wheel events", () => {
  it("begins once a stream is clearly sideways, with all of its travel", () => {
    const source = createWheelGestureSource()
    const actions = feedAll(source, [2, 3, 4, 5], 0)
    expect(kinds(actions)).toEqual(["began", "changed"])
    // The first events are not lost: the swipe follows the fingers 1:1.
    expect(actions[0]).toMatchObject({ kind: "began", dx: 9 })
    expect(source.tracking).toBe(true)
  })

  it("leaves an up-and-down stream to the list", () => {
    const source = createWheelGestureSource()
    expect(feedAll(source, [1, 1, 1, 1, 8, 8], 0, 6)).toEqual([])
    expect(source.tracking).toBe(false)
  })

  it("ends after a quiet spell", () => {
    const source = createWheelGestureSource()
    feedAll(source, [10, 10, 10], 0)
    expect(source.idle(32 + GESTURE_GAP_MS - 1)).toEqual([])
    expect(source.idle(32 + GESTURE_GAP_MS)).toEqual([
      { kind: "ended", at: 32, takeBack: 0 },
    ])
    expect(source.busy).toBe(false)
  })

  it("ends a stream that resumes after the gap, then starts a new one", () => {
    const source = createWheelGestureSource()
    feedAll(source, [10, 10], 0)
    const later = feedAll(source, [10, 10], 16 + GESTURE_GAP_MS + 50)
    expect(kinds(later)).toEqual(["ended", "began", "changed"])
  })

  it("takes the momentum after the lift back, and ignores the rest of it", () => {
    const source = createWheelGestureSource()
    // Fingers: uneven deltas. Then momentum: an even decay, frame by frame.
    const fingers = [6, 12, 9, 14, 11, 15]
    const momentum = [14, 13, 12, 11, 10, 9.3, 8.6, 8, 7.4, 6.9, 6.4, 6]
    const actions = feedAll(source, [...fingers, ...momentum], 0)
    const ended = actions.find((a) => a.kind === "ended")
    expect(ended).toBeDefined()
    if (ended?.kind !== "ended") return
    // The run's first event may be the fingers' last; the rest are taken
    // back.
    expect(ended.takeBack).toBe(DECAY_RUN)
    // The momentum after that moves nothing and starts nothing.
    const afterEnd = actions.slice(actions.indexOf(ended) + 1)
    expect(afterEnd).toEqual([])
    // Not even once it slows down to almost nothing and picks up again.
    expect(feedAll(source, [3, 2, 1, 20, 20], 290)).toEqual([])
  })

  it("is a new gesture once the momentum went quiet", () => {
    const source = createWheelGestureSource()
    feedAll(source, [6, 12, 9, 14, 11, 15, 14, 13, 12, 11, 10], 0)
    expect(source.tracking).toBe(false)
    expect(source.idle(160 + GESTURE_GAP_MS)).toEqual([])
    const next = feedAll(source, [10, 10], 160 + GESTURE_GAP_MS + 10)
    expect(kinds(next)).toEqual(["began", "changed"])
  })

  it("tracks a steady wheel without phases to the end", () => {
    const source = createWheelGestureSource()
    // A thumb wheel: even steps, no decay.
    const actions = feedAll(source, [8, 8, 8, 8, 8, 8, 8, 8], 0)
    expect(kinds(actions).filter((k) => k === "ended")).toEqual([])
    expect(source.tracking).toBe(true)
  })

  it("ignores a wheel that scrolls by lines", () => {
    const source = createWheelGestureSource()
    expect(
      source.feed({ deltaX: 3, deltaY: 0, deltaMode: 1, timeStamp: 0 })
    ).toEqual([])
    expect(source.busy).toBe(false)
  })

  it("does not read a slowdown that changes direction as momentum", () => {
    const source = createWheelGestureSource()
    const actions = feedAll(source, [8, 12, 10, 8, -6, -5, -4, -3, -2.5], 0)
    expect(kinds(actions).filter((k) => k === "ended")).toEqual([])
  })
})
