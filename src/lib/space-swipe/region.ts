/**
 * Keeps the native side told where a swipe surface is on screen: the sidebar
 * for the space swipe, the conversation column for the tab swipe
 * (`space_gestures.rs` reads a gesture as one of them only when it starts
 * inside the box it was given).
 *
 * Its size alone is not enough. A ResizeObserver hears a box change size,
 * never move, and the sidebar slides open held at its full width
 * (`slideHoldStyle` in `app/workspace/panel-slide.ts`): the only reports it
 * got were taken as the slide began, with the sidebar still off the window's
 * left edge, so the native side went on reading the swipe over a strip a few
 * dozen pixels wide at the window's edge — anywhere else over the sidebar it
 * did nothing.
 *
 * So the box is read again after anything that may have moved it — its
 * size, the window's, a transition or animation of a box around it ending,
 * the pointer coming over it (before any fingers can land there), the window
 * coming back — and then frame by frame until it holds still. It is sent only
 * when it changed; an empty box is no region (null).
 */

import type { CssRect } from "@/lib/space-swipe/native"

/** Frames a box must keep still before it is read as settled. */
export const SETTLED_FRAMES = 3
/** The most frames one round of reading lasts (a slide is ~15). */
export const MAX_SETTLE_FRAMES = 90

/** The box `el` takes on screen, CSS px from the page's top left; null when
 *  it takes none. */
export function regionOf(el: Element): CssRect | null {
  const r = el.getBoundingClientRect()
  if (!(r.width > 0 && r.height > 0)) return null
  return { x: r.left, y: r.top, width: r.width, height: r.height }
}

/** Whether two regions are the same box, to half a pixel. */
export function sameRegion(a: CssRect | null, b: CssRect | null): boolean {
  if (a == null || b == null) return a === b
  return (
    Math.abs(a.x - b.x) < 0.5 &&
    Math.abs(a.y - b.y) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5
  )
}

/**
 * Send `el`'s region now, and again whenever it changes, until the returned
 * stop. `send` is called with the first reading at once (synchronously), then
 * only with a box different from the last one sent.
 */
export function watchRegion(
  el: HTMLElement,
  send: (region: CssRect | null) => void
): () => void {
  let stopped = false
  let last: CssRect | null = null
  let frame: number | null = null
  let still = 0
  let left = 0

  const read = (): boolean => {
    const region = regionOf(el)
    if (sameRegion(region, last)) return false
    last = region
    send(region)
    return true
  }

  const tick = () => {
    frame = null
    if (stopped) return
    if (read()) still = 0
    else still++
    left--
    if (still < SETTLED_FRAMES && left > 0) {
      frame = requestAnimationFrame(tick)
    }
  }

  /** Read the box each frame until it has held still a few. */
  const settle = () => {
    if (stopped) return
    still = 0
    left = MAX_SETTLE_FRAMES
    if (frame == null) frame = requestAnimationFrame(tick)
  }

  // A transition or an animation that moved a box around this one ended (a
  // side panel's slide): wherever it left it, read it.
  const onMoved = (event: Event) => {
    const target = event.target
    if (target instanceof Node && target.contains(el)) settle()
  }

  last = regionOf(el)
  send(last)

  const observer =
    typeof ResizeObserver === "function" ? new ResizeObserver(settle) : null
  observer?.observe(el)
  window.addEventListener("resize", settle)
  window.addEventListener("focus", settle)
  window.addEventListener("transitionend", onMoved, true)
  window.addEventListener("animationend", onMoved, true)
  el.addEventListener("pointerenter", settle)
  // It may be mid-move already (mounted in a slide).
  settle()

  return () => {
    stopped = true
    if (frame != null) cancelAnimationFrame(frame)
    frame = null
    observer?.disconnect()
    window.removeEventListener("resize", settle)
    window.removeEventListener("focus", settle)
    window.removeEventListener("transitionend", onMoved, true)
    window.removeEventListener("animationend", onMoved, true)
    el.removeEventListener("pointerenter", settle)
  }
}
