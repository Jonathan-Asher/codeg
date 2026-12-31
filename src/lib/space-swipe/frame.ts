/**
 * One frame of the space transition: where each of its layers is for a
 * progress. Transforms and opacity only, so a frame never lays anything out
 * or paints anything again — the compositor moves layers that are there
 * already.
 *
 * Progress is signed: toward the next space (1) or the previous one (-1).
 * `direction` is the side the transition is about (the sign of the progress,
 * kept while it springs back to 0).
 */

export type SwipeLayerKind =
  /** A frame surface's tint, fading from the space shown to the next one. */
  | "wash"
  /** Under it, the tint of the space a chained transition starts from, which
   *  the window itself is not on (`FrameGeometry.pictured`). */
  | "wash-base"
  /** The tab strip on screen, sliding out. */
  | "strip"
  /** The picture that stands in for it in a chained transition. */
  | "origin"
  /** The picture of the next space's tab strip, sliding in. */
  | "preview"
  /** The ring over the space bar's dots, moving from one to the next. */
  | "indicator"
  /** The name of the space shown, going. */
  | "label-from"
  /** The name of the next space, coming. */
  | "label-to"

export interface FrameGeometry {
  /** The transition starts from a space the window has not switched to: its
   *  strip and its color are pictures, over the window's own. */
  pictured?: boolean
  /** Reduced motion: nothing slides, things fade. */
  reduced: boolean
  /** How far the strip slides for a whole step, px. */
  stripWidth: number
  /** The reference width of the gesture (the sidebar's), px: a rubber band
   *  moves the strip this much times its progress. */
  bandWidth: number
  /** The indicator's center over the dot shown and its neighbours, px (null:
   *  no dot that way, or no space bar). */
  indicator: { from: number; next: number | null; prev: number | null } | null
}

export interface LayerStyle {
  transform: string
  opacity: string
}

/** How far along a motion is at `x` of its time (0 … 1), for what is moved
 *  frame by frame: quick at first, easing into its place. */
export function settleCurve(x: number): number {
  return 1 - (1 - Math.max(0, Math.min(1, x))) ** 3
}

/** How far a name slides as it goes or comes, px. */
export const LABEL_SLIDE_PX = 18

const px = (value: number) =>
  `translate3d(${Math.round(value * 10) / 10}px, 0, 0)`
const op = (value: number) =>
  String(Math.round(Math.max(0, Math.min(1, value)) * 1000) / 1000)

export function layerStyle(
  kind: SwipeLayerKind,
  progress: number,
  direction: 1 | -1,
  hasTarget: boolean,
  g: FrameGeometry
): LayerStyle {
  const amount = Math.min(1, Math.abs(progress))
  switch (kind) {
    case "wash":
      return { transform: "none", opacity: op(hasTarget ? amount : 0) }
    case "wash-base":
      return { transform: "none", opacity: g.pictured ? "1" : "0" }
    case "strip":
    case "origin":
      if ((kind === "strip") === (g.pictured === true)) {
        return { transform: "none", opacity: "0" }
      }
      if (g.reduced) {
        return { transform: "none", opacity: op(hasTarget ? 1 - amount : 1) }
      }
      return {
        transform: px(-progress * (hasTarget ? g.stripWidth : g.bandWidth)),
        opacity: "1",
      }
    case "preview":
      if (!hasTarget) {
        return { transform: px(direction * g.stripWidth), opacity: "0" }
      }
      if (g.reduced) return { transform: "none", opacity: op(amount) }
      return {
        transform: px(direction * g.stripWidth * (1 - amount)),
        opacity: "1",
      }
    case "indicator": {
      const geometry = g.indicator
      if (!geometry) return { transform: "none", opacity: "0" }
      const to = direction > 0 ? geometry.next : geometry.prev
      if (!hasTarget || to == null) {
        // Nudged toward the edge it cannot pass.
        const nudge = g.reduced ? 0 : progress * 40
        return { transform: px(geometry.from + nudge), opacity: "1" }
      }
      const at = g.reduced
        ? amount >= 0.5
          ? to
          : geometry.from
        : geometry.from + (to - geometry.from) * amount
      return { transform: px(at), opacity: "1" }
    }
    case "label-from":
      return {
        transform: g.reduced ? "none" : px(-progress * LABEL_SLIDE_PX),
        opacity: op(hasTarget ? 1 - amount * 1.25 : 1),
      }
    case "label-to":
      if (!hasTarget) return { transform: "none", opacity: "0" }
      return {
        transform: g.reduced
          ? "none"
          : px(direction * LABEL_SLIDE_PX * (1 - amount)),
        opacity: op(amount * 1.25 - 0.25),
      }
  }
}
