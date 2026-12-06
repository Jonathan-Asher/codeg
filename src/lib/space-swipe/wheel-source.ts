/**
 * The sidebar swipe read from plain wheel events, where nothing better is
 * there: the web build, the other platforms, and a mouse's sideways wheel.
 * A wheel event says nothing of the gesture it belongs to, so its phases are
 * guessed:
 *
 * - it begins with the first events after a quiet spell, once they have gone
 *   far enough to tell sideways (ours) from up and down (the list's);
 * - it ends after `GESTURE_GAP_MS` without events (`idle`), or as soon as the
 *   events start to die away evenly, frame after frame: that is the momentum
 *   after the lift, not the fingers. Those events are taken back and every
 *   later one is ignored until the stream goes quiet, so momentum never
 *   moves anything — let alone switches twice.
 *
 * The phases come out as the native ones do (`began`, `changed`, `ended`),
 * for the same controller. Pure: the caller runs the timer that calls
 * `idle`.
 */

/** Quiet time that ends a gesture (events come every frame while it runs). */
export const GESTURE_GAP_MS = 100
/** Travel, px, before a stream is read as sideways or not. */
export const DECIDE_DISTANCE_PX = 6
/** Sideways: horizontal travel at least this many times the vertical. */
export const HORIZONTAL_RATIO = 1.2
/** Events in a row that die away evenly before they count as momentum. */
export const DECAY_RUN = 5
/** Each one at least this share of the one before, and less than it. */
export const DECAY_MIN_RATIO = 0.6
/** Deltas this small are noise, never the start of momentum. */
export const DECAY_MIN_DELTA = 2

export type WheelAction =
  | { kind: "began"; dx: number; at: number }
  | { kind: "changed"; dx: number; at: number }
  /** `takeBack`: how many of the last moves were momentum after all. */
  | { kind: "ended"; at: number; takeBack: number }

export interface WheelSample {
  deltaX: number
  deltaY: number
  deltaMode: number
  timeStamp: number
}

type State =
  | { kind: "idle" }
  | { kind: "deciding"; dx: number; dy: number; at: number }
  | { kind: "tracking" }
  /** Momentum, or a stream that is not ours: ignored until it is quiet. */
  | { kind: "draining" }

export interface WheelGestureSource {
  feed: (event: WheelSample) => WheelAction[]
  /** The time is `now` (same clock as the events): end a stream that went
   *  quiet. */
  idle: (now: number) => WheelAction[]
  /** Whether a stream is under way (the caller keeps its timer running). */
  readonly busy: boolean
  /** Whether the stream under way is a gesture being tracked. */
  readonly tracking: boolean
}

export function createWheelGestureSource(): WheelGestureSource {
  let state: State = { kind: "idle" }
  let lastAt = -Infinity
  // The tracked deltas' run of even decay, newest last.
  let run: number[] = []
  let runSign = 0
  let runStartAt = 0

  const endStream = (at: number, takeBack = 0): WheelAction[] => {
    const was = state.kind
    state = { kind: "idle" }
    run = []
    return was === "tracking" ? [{ kind: "ended", at, takeBack }] : []
  }

  const decide = (at: number): WheelAction[] => {
    if (state.kind !== "deciding") return []
    const { dx, dy } = state
    if (Math.abs(dx) + Math.abs(dy) < DECIDE_DISTANCE_PX) return []
    if (Math.abs(dx) >= Math.abs(dy) * HORIZONTAL_RATIO) {
      state = { kind: "tracking" }
      run = [Math.abs(dx)]
      runSign = Math.sign(dx)
      runStartAt = at
      return [{ kind: "began", dx, at }]
    }
    state = { kind: "draining" }
    return []
  }

  return {
    get busy() {
      return state.kind !== "idle"
    },
    get tracking() {
      return state.kind === "tracking"
    },
    feed(event) {
      const actions: WheelAction[] = []
      const at = event.timeStamp
      if (at - lastAt > GESTURE_GAP_MS && state.kind !== "idle") {
        actions.push(...endStream(lastAt))
      }
      lastAt = at
      // Lines or pages: a wheel that scrolls by notches, not a swipe.
      if (event.deltaMode !== 0) return actions
      const dx = event.deltaX
      const dy = event.deltaY
      switch (state.kind) {
        case "idle":
          if (dx === 0 && dy === 0) return actions
          state = { kind: "deciding", dx, dy, at }
          actions.push(...decide(at))
          return actions
        case "deciding":
          state = { kind: "deciding", dx: state.dx + dx, dy: state.dy + dy, at }
          actions.push(...decide(at))
          return actions
        case "draining":
          return actions
        case "tracking": {
          const size = Math.abs(dx)
          const previous = run[run.length - 1] ?? 0
          const dying =
            Math.sign(dx) === runSign &&
            previous >= DECAY_MIN_DELTA &&
            size < previous &&
            size >= previous * DECAY_MIN_RATIO
          if (dying) {
            run.push(size)
          } else {
            run = [size]
            runSign = Math.sign(dx)
            runStartAt = at
          }
          actions.push({ kind: "changed", dx, at })
          // The run's first event can be the fingers' last; the rest are
          // momentum, taken back.
          if (run.length > DECAY_RUN) {
            const takeBack = run.length - 1
            const endAt = runStartAt
            actions.push(...endStream(endAt, takeBack))
            state = { kind: "draining" }
          }
          return actions
        }
      }
    },
    idle(now) {
      if (state.kind === "idle" || now - lastAt < GESTURE_GAP_MS) return []
      return endStream(lastAt)
    },
  }
}
