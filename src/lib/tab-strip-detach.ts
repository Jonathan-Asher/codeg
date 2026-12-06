/**
 * When a tab dragged on the conversation strip leaves it, and when it comes
 * back (`components/tabs/use-strip-drag`).
 *
 * Along the strip a lifted tab slides along X only. Pulled clearly away from
 * it (up or down by about a tab's height, past either end, or out of the
 * window) it detaches: a card of the tab follows the pointer instead, and
 * the strip closes up behind it. It comes back only once the pointer is
 * close to the strip again, between its ends, so a hand that wobbles near the
 * threshold doesn't flicker between the two.
 *
 * Pure geometry, measured once when the drag starts: nothing here reads the
 * page.
 */

/** A lifted tab leaves the strip once the pointer is this many tab heights
 *  above or below it… */
export const DETACH_TAB_HEIGHTS = 1
/** …and comes back once it is within this many of it again. */
export const REATTACH_TAB_HEIGHTS = 0.5
/** Further than this past either end of the strip, the tab is off it (a
 *  split group beside it has its own strip at the same height). */
export const OFF_STRIP_END_PX = 28

/** The strip as measured when the drag started, in client coordinates. */
export interface StripBand {
  left: number
  right: number
  top: number
  bottom: number
  /** The lifted tab's height. */
  tabHeight: number
}

/** How far `y` is above or below the strip (0 within it). */
export function distanceFromBand(band: StripBand, y: number): number {
  if (y < band.top) return band.top - y
  if (y > band.bottom) return y - band.bottom
  return 0
}

/**
 * Whether the lifted tab is off the strip with the pointer at `(x, y)`,
 * given whether it was a frame ago. Leaving takes the pointer a tab's height
 * above or below the strip (or past either end); coming back takes it to
 * within half a tab's height of it, between its ends.
 */
export function isDetachedAt(
  wasDetached: boolean,
  band: StripBand,
  x: number,
  y: number
): boolean {
  const away = distanceFromBand(band, y)
  if (!wasDetached) {
    return (
      away > band.tabHeight * DETACH_TAB_HEIGHTS ||
      x < band.left - OFF_STRIP_END_PX ||
      x > band.right + OFF_STRIP_END_PX
    )
  }
  return !(
    away <= band.tabHeight * REATTACH_TAB_HEIGHTS &&
    x >= band.left &&
    x <= band.right
  )
}

/**
 * How far each slot moves for the strip to close up behind the slots that
 * left it (`hidden`): every other slot moves left by the widths of the
 * hidden ones before it. Hidden slots get 0 (they are not shown).
 */
export function collapseShifts(
  widths: readonly number[],
  hidden: ReadonlySet<number>
): number[] {
  const shifts = new Array<number>(widths.length).fill(0)
  let gone = 0
  for (let i = 0; i < widths.length; i++) {
    if (hidden.has(i)) {
      gone += widths[i]
      continue
    }
    shifts[i] = gone === 0 ? 0 : -gone
  }
  return shifts
}

/** The user asked the system for less motion. */
export function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    )
  } catch {
    return false
  }
}
