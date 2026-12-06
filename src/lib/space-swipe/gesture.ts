/**
 * The sidebar swipe between spaces, as a gesture that follows the fingers:
 * the travel so far, as a share of the sidebar's width, is the transition's
 * progress (1:1), and the lift decides — on to the next or previous space
 * once the fingers went far enough or flicked, back where it was otherwise.
 * Past the first or the last space there is nowhere to go: the progress then
 * stretches less and less (a rubber band) and always springs back.
 *
 * Travel is in the wheel's convention: positive toward the next space, which
 * is the fingers going left (the content moves with them, like a page). Times
 * are milliseconds on any one clock, the same for every call. Pure: no DOM,
 * no timers; `space-swipe/controller.ts` feeds it.
 */

/** Share of the width past which a lift goes on to the next space. */
export const COMMIT_FRACTION = 0.35
/** A lift at least this fast (px/ms) toward a space goes on to it… */
export const FLICK_VELOCITY = 0.5
/** …once the fingers moved at least this share of the width. */
export const FLICK_MIN_FRACTION = 0.04
/** The samples that make the velocity at the lift: its last this many ms. */
export const VELOCITY_WINDOW_MS = 90
/** Fingers that rested this long before lifting carry no velocity. */
export const REST_BEFORE_LIFT_MS = 60
/** The most a rubber band stretches, as a share of the width. */
export const RUBBER_BAND_LIMIT = 0.16

export type SwipeDirection = 1 | -1

export interface SwipeGestureOptions {
  /** The reference width (the sidebar's), CSS px. */
  width: number
  /** Whether there is a space that way. */
  canGo: (direction: SwipeDirection) => boolean
}

export interface SwipeRelease {
  /** Where the lift goes: a space that way, or back (null). */
  commit: SwipeDirection | null
  /** The progress shown at the lift. */
  progress: number
  /** Toward the next space, px/ms, at the lift. */
  velocity: number
}

/**
 * The rubber band: `fraction` of travel shown as less and less, never past
 * `RUBBER_BAND_LIMIT` (the curve scrolling views use at their ends).
 */
export function rubberBand(fraction: number): number {
  const sign = fraction < 0 ? -1 : 1
  const x = Math.abs(fraction)
  const stretched =
    RUBBER_BAND_LIMIT * (1 - 1 / ((x * 0.55) / RUBBER_BAND_LIMIT + 1))
  return sign * stretched
}

interface Sample {
  at: number
  travel: number
}

export class SwipeGesture {
  private travel = 0
  private samples: Sample[] = []
  private readonly width: number

  constructor(
    private readonly options: SwipeGestureOptions,
    startedAt = 0
  ) {
    this.width = Math.max(1, options.width)
    this.samples.push({ at: startedAt, travel: 0 })
  }

  /** Total travel so far, px. */
  get distance(): number {
    return this.travel
  }

  /** Add `dx` of travel at `at`; returns the progress to show. */
  move(dx: number, at: number): number {
    if (Number.isFinite(dx)) this.travel += dx
    this.samples.push({ at, travel: this.travel })
    // Only the recent past makes the velocity.
    if (this.samples.length > 64)
      this.samples.splice(0, this.samples.length - 64)
    return this.progress()
  }

  /** Forget the last `count` moves (they turned out to be momentum). */
  dropLast(count: number): void {
    if (count <= 0) return
    const keep = Math.max(1, this.samples.length - count)
    this.samples.length = keep
    this.travel = this.samples[keep - 1].travel
  }

  /** The time of the last move kept. */
  get lastAt(): number {
    return this.samples[this.samples.length - 1].at
  }

  /** The progress to show: -1 … 1 toward a space that is there, a rubber
   *  band toward one that is not. */
  progress(): number {
    const raw = this.travel / this.width
    if (raw === 0) return 0
    const direction: SwipeDirection = raw > 0 ? 1 : -1
    if (!this.options.canGo(direction)) return rubberBand(raw)
    return Math.max(-1, Math.min(1, raw))
  }

  /** Velocity at `at`, px/ms toward the next space. */
  velocity(at: number): number {
    const last = this.samples[this.samples.length - 1]
    if (at - last.at > REST_BEFORE_LIFT_MS) return 0
    const recent = this.samples.filter(
      (sample) => sample.at >= last.at - VELOCITY_WINDOW_MS
    )
    if (recent.length < 2) return 0
    const first = recent[0]
    const span = last.at - first.at
    if (span <= 0) return 0
    return (last.travel - first.travel) / span
  }

  /** The fingers lifted at `at`: where to go. */
  release(at: number): SwipeRelease {
    const progress = this.progress()
    const velocity = this.velocity(at)
    const raw = this.travel / this.width
    const direction: SwipeDirection | null =
      raw > 0 ? 1 : raw < 0 ? -1 : velocity > 0 ? 1 : velocity < 0 ? -1 : null
    if (direction == null || !this.options.canGo(direction)) {
      return { commit: null, progress, velocity }
    }
    const toward = velocity * direction
    const far = Math.abs(raw) >= COMMIT_FRACTION
    // Far enough, unless flicked back; or not far but flicked on.
    const commit = far
      ? toward > -FLICK_VELOCITY
      : toward >= FLICK_VELOCITY && Math.abs(raw) >= FLICK_MIN_FRACTION
    return { commit: commit ? direction : null, progress, velocity }
  }
}
