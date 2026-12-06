/**
 * Where the two pages of a tab swipe are at a given progress: the session the
 * tab shows (`current`) and the one it is heading to (`revealed`, a
 * placeholder with its title until the swipe lands).
 *
 * The two sit side by side and follow the fingers 1:1, like pages: going back
 * (progress below 0, fingers moving right) the current page slides right and
 * the previous one comes in from the left; going forward the other way. With
 * nothing that way the current page only stretches (the gesture's rubber
 * band) and nothing comes in. With Reduce Motion nothing moves: the two cross-
 * fade. Pure.
 */

export interface TabSwipeLayerStyle {
  transform: string
  opacity: string
}

export interface TabSwipeFrame {
  current: TabSwipeLayerStyle
  revealed: TabSwipeLayerStyle
}

function px(value: number): string {
  // No "-0px".
  const rounded = Math.round(value * 100) / 100
  return `translate3d(${rounded === 0 ? 0 : rounded}px, 0, 0)`
}

/**
 * `progress`: -1 (back, landed) … 0 (at rest) … 1 (forward, landed).
 * `hasTarget`: there is a page that way. `width`: the tab view's, CSS px.
 * `side`: the side the incoming page waits on at progress 0 (-1 left, the
 * previous page; 1 right), so springing back slides it out where it came
 * from.
 */
export function tabSwipeFrame(
  progress: number,
  hasTarget: boolean,
  width: number,
  reduced: boolean,
  side: -1 | 1 = 1
): TabSwipeFrame {
  const p = Number.isFinite(progress) ? Math.max(-1, Math.min(1, progress)) : 0
  const shown = hasTarget ? Math.abs(p) : 0
  if (reduced) {
    return {
      current: {
        transform: "none",
        opacity: String(1 - shown),
      },
      revealed: { transform: "none", opacity: String(shown) },
    }
  }
  const direction = p < 0 ? -1 : p > 0 ? 1 : side
  const offset = -p * width
  return {
    current: { transform: offset === 0 ? "none" : px(offset), opacity: "1" },
    revealed: {
      transform: px(offset + direction * width),
      opacity: hasTarget ? "1" : "0",
    },
  }
}
