import { act, fireEvent } from "@testing-library/react"

/**
 * Test helpers for the tab strip's drag (`use-strip-drag`) in jsdom, which
 * lays nothing out: every slot is given a box in a row (tabs 100px, pinned
 * tabs 60px, group chips 40px), then a drag is played as pointer events.
 */

export const STUB_SIZES = { tab: 100, pinned: 60, chip: 40 }

// jsdom has no PointerEvent: Testing Library would fire plain events with no
// pointer id or position. A MouseEvent with the pointer fields stands in.
if (typeof window !== "undefined" && !("PointerEvent" in window)) {
  class PointerEventStandIn extends MouseEvent {
    pointerId: number
    pointerType: string
    constructor(
      type: string,
      init: MouseEventInit & { pointerId?: number; pointerType?: string } = {}
    ) {
      super(type, init)
      this.pointerId = init.pointerId ?? 0
      this.pointerType = init.pointerType ?? "mouse"
    }
  }
  ;(window as unknown as { PointerEvent: unknown }).PointerEvent =
    PointerEventStandIn
}

function rect(left: number, width: number): DOMRect {
  return {
    left,
    right: left + width,
    width,
    top: 0,
    bottom: 40,
    height: 40,
    x: left,
    y: 0,
    toJSON() {},
  } as DOMRect
}

function stripOf(container: HTMLElement): HTMLElement {
  const strip = container.querySelector<HTMLElement>('[role="tablist"]')
  if (!strip) throw new Error("no strip")
  return strip
}

/** Give every slot of the strip a box, in order; returns them by slot key. */
export function layoutStrip(
  container: HTMLElement
): Map<string, { left: number; width: number }> {
  const strip = stripOf(container)
  strip.getBoundingClientRect = () => rect(0, 4000)
  const boxes = new Map<string, { left: number; width: number }>()
  let x = 0
  for (const el of strip.querySelectorAll<HTMLElement>("[data-strip-slot]")) {
    const key = el.getAttribute("data-strip-slot") ?? ""
    const width = key.startsWith("run:")
      ? STUB_SIZES.chip
      : el.getAttribute("data-anchored") === "true"
        ? STUB_SIZES.pinned
        : STUB_SIZES.tab
    const left = x
    el.getBoundingClientRect = () => rect(left, width)
    boxes.set(key, { left, width })
    x += width
  }
  return boxes
}

/** Press slot `key`, move it by `dx` (and `dy`), release. */
export function dragSlotBy(
  container: HTMLElement,
  key: string,
  dx: number,
  dy = 0
) {
  const boxes = layoutStrip(container)
  const box = boxes.get(key)
  if (!box) throw new Error(`no slot ${key}`)
  const el = stripOf(container).querySelector(`[data-strip-slot="${key}"]`)!
  const x0 = box.left + box.width / 2
  const y0 = 20
  const at = (x: number, y: number) => ({
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    buttons: 1,
    clientX: x,
    clientY: y,
  })
  act(() => {
    fireEvent.pointerDown(el, at(x0, y0))
  })
  act(() => {
    fireEvent.pointerMove(window, at(x0 + (dx < 0 ? -6 : 6), y0))
  })
  act(() => {
    fireEvent.pointerMove(window, at(x0 + dx, y0 + dy))
  })
  act(() => {
    fireEvent.pointerUp(window, at(x0 + dx, y0 + dy))
    // The click a browser makes of a press and release on the strip.
    fireEvent.click(stripOf(container))
  })
}

/**
 * Drag slot `key` so that its left edge lands on the gap before slot
 * `beforeKey` (null: the end of the strip), `nudge` px further right (a
 * negative nudge to the left: into the left zone of a gap that has two).
 */
export function dragSlotTo(
  container: HTMLElement,
  key: string,
  beforeKey: string | null,
  nudge = 0
) {
  const boxes = layoutStrip(container)
  const from = boxes.get(key)
  if (!from) throw new Error(`no slot ${key}`)
  const keys = [...boxes.keys()]
  let x: number
  if (beforeKey == null) {
    const last = boxes.get(keys[keys.length - 1])!
    x = last.left + last.width - from.width
  } else {
    const target = boxes.get(beforeKey)
    if (!target) throw new Error(`no slot ${beforeKey}`)
    // Past the lifted slot, every slot moves left by its width.
    x = target.left > from.left ? target.left - from.width : target.left
  }
  dragSlotBy(container, key, x - from.left + nudge)
}
