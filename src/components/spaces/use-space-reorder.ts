"use client"

/**
 * Dragging a space's dot along the space bar puts the space elsewhere in the
 * order. The dot follows the pointer and its neighbours make room as it
 * passes them (transforms only, as the tab strip does); on release the new
 * order is saved (`reorder_spaces`, which every window hears), so ⌃1–9 and
 * the next / previous space follow it.
 *
 * A press that moves less than `DRAG_THRESHOLD_PX` stays a click (it shows
 * the space), and a drag never ends in one. The window's untitled set has no
 * place in the order and does not drag; "+" is no space.
 */

import { useEffect, useRef } from "react"

/** Pointer travel, px, before a press on a dot becomes a drag. */
export const DRAG_THRESHOLD_PX = 4

/**
 * Where a dot dragged from `from` by `dx` lands among `centers` (the dots'
 * centers, in order): the number of other dots whose center it has passed.
 */
export function reorderIndex(
  from: number,
  dx: number,
  centers: readonly number[]
): number {
  const at = centers[from] + dx
  let index = 0
  for (let i = 0; i < centers.length; i++) {
    if (i === from) continue
    if (at > centers[i]) index++
  }
  return index
}

/** `list` with the item at `from` moved to `to`. */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list]
  const [item] = next.splice(from, 1)
  next.splice(to, 0, item)
  return next
}

/** How far each dot shifts to make room for a dot dragged from `from` to
 *  `to` (`slot`: the distance between neighbours). */
export function neighbourShift(
  index: number,
  from: number,
  to: number,
  slot: number
): number {
  if (index === from) return 0
  if (from < to && index > from && index <= to) return -slot
  if (from > to && index >= to && index < from) return slot
  return 0
}

interface Drag {
  pointerId: number
  dot: HTMLElement
  from: number
  startX: number
  dots: HTMLElement[]
  centers: number[]
  slot: number
  dragging: boolean
  to: number
}

const SPACE_DOT_SELECTOR = "[data-space-dot]:not([data-space-dot='loose'])"

/**
 * Listen on the space bar `bar` (null while it is not on screen); `ids` are
 * the spaces in the bar's order and `onReorder` gets their new order.
 */
export function useSpaceReorder(
  bar: HTMLElement | null,
  ids: readonly number[],
  onReorder: (orderedIds: number[]) => void
): void {
  // Read at the drag's end: the order saved re-renders the bar, and the
  // listeners (with the drag's state) must outlive that.
  const latest = useRef({ ids, onReorder })
  useEffect(() => {
    latest.current = { ids, onReorder }
  }, [ids, onReorder])
  useEffect(() => {
    if (!bar) return
    let drag: Drag | null = null
    let swallowClick = false

    const reset = (d: Drag) => {
      for (const dot of d.dots) {
        dot.style.transform = ""
        dot.style.transition = ""
        dot.style.zIndex = ""
        dot.removeAttribute("data-space-dragging")
      }
    }

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || event.ctrlKey) return
      const dot = (event.target as Element | null)?.closest<HTMLElement>(
        SPACE_DOT_SELECTOR
      )
      if (!dot || !bar.contains(dot)) return
      const dots = Array.from(
        bar.querySelectorAll<HTMLElement>(SPACE_DOT_SELECTOR)
      )
      const from = dots.indexOf(dot)
      if (
        from < 0 ||
        dots.length < 2 ||
        dots.length !== latest.current.ids.length
      ) {
        return
      }
      const centers = dots.map((el) => {
        const rect = el.getBoundingClientRect()
        return rect.left + rect.width / 2
      })
      const slot =
        dots.length > 1
          ? (centers[centers.length - 1] - centers[0]) / (dots.length - 1)
          : 0
      drag = {
        pointerId: event.pointerId,
        dot,
        from,
        startX: event.clientX,
        dots,
        centers,
        slot,
        dragging: false,
        to: from,
      }
    }

    const onPointerMove = (event: PointerEvent) => {
      const d = drag
      if (!d || event.pointerId !== d.pointerId) return
      const dx = event.clientX - d.startX
      if (!d.dragging) {
        if (Math.abs(dx) < DRAG_THRESHOLD_PX) return
        d.dragging = true
        try {
          d.dot.setPointerCapture?.(event.pointerId)
        } catch {
          /* the drag still follows the moves the bar hears */
        }
        d.dot.setAttribute("data-space-dragging", "")
        d.dot.style.transition = "none"
        d.dot.style.zIndex = "1"
        for (const other of d.dots) {
          if (other !== d.dot) other.style.transition = "transform 150ms ease"
        }
      }
      event.preventDefault()
      const min = d.centers[0] - d.centers[d.from]
      const max = d.centers[d.centers.length - 1] - d.centers[d.from]
      const clamped = Math.max(min, Math.min(max, dx))
      d.dot.style.transform = `translate3d(${clamped}px, 0, 0) scale(1.15)`
      d.to = reorderIndex(d.from, clamped, d.centers)
      d.dots.forEach((other, index) => {
        if (other === d.dot) return
        const shift = neighbourShift(index, d.from, d.to, d.slot)
        other.style.transform = shift ? `translate3d(${shift}px, 0, 0)` : ""
      })
    }

    const end = (commit: boolean) => {
      const d = drag
      drag = null
      if (!d) return
      if (!d.dragging) return
      // The click that follows the release is the drag's, not a switch.
      swallowClick = true
      setTimeout(() => {
        swallowClick = false
      }, 0)
      if (commit && d.to !== d.from) {
        // The new order shows at once (the store is optimistic): the dots
        // drop their offsets in the same frame.
        latest.current.onReorder(moveItem(latest.current.ids, d.from, d.to))
      }
      reset(d)
    }

    const onPointerUp = (event: PointerEvent) => {
      if (drag && event.pointerId === drag.pointerId) end(true)
    }
    const onPointerCancel = (event: PointerEvent) => {
      if (drag && event.pointerId === drag.pointerId) end(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && drag?.dragging) {
        event.preventDefault()
        end(false)
      }
    }
    const onClick = (event: MouseEvent) => {
      if (!swallowClick) return
      swallowClick = false
      event.preventDefault()
      event.stopPropagation()
    }

    bar.addEventListener("pointerdown", onPointerDown)
    window.addEventListener("pointermove", onPointerMove)
    window.addEventListener("pointerup", onPointerUp)
    window.addEventListener("pointercancel", onPointerCancel)
    window.addEventListener("keydown", onKeyDown, true)
    bar.addEventListener("click", onClick, true)
    return () => {
      if (drag) reset(drag)
      drag = null
      bar.removeEventListener("pointerdown", onPointerDown)
      window.removeEventListener("pointermove", onPointerMove)
      window.removeEventListener("pointerup", onPointerUp)
      window.removeEventListener("pointercancel", onPointerCancel)
      window.removeEventListener("keydown", onKeyDown, true)
      bar.removeEventListener("click", onClick, true)
    }
  }, [bar])
}
