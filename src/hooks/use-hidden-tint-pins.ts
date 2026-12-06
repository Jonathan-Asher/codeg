"use client"

import { useState } from "react"
import { tintPinStyle } from "@/lib/window-theme"

type TintPin = Readonly<Record<string, string>>

const NO_PINS: ReadonlyMap<string, TintPin> = new Map()

/**
 * What each hidden tab view keeps of the window's tint (`tintPinStyle`), by
 * tab id: taken in the render that hid it, kept for as long as it stays
 * hidden, and let go in the render that shows it again (it then takes the
 * window's tint as it is). Empty where there is nothing to keep.
 *
 * Kept as state derived during render (React renders again at once, before
 * committing), so the render that hides a view already has its pin.
 */
export function useHiddenTintPins(
  hiddenTabIds: readonly string[]
): ReadonlyMap<string, TintPin> {
  const [pins, setPins] = useState<ReadonlyMap<string, TintPin>>(NO_PINS)
  const next = new Map<string, TintPin>()
  let changed = false
  for (const id of hiddenTabIds) {
    const pin = pins.get(id) ?? tintPinStyle()
    if (!pin) continue
    next.set(id, pin)
    if (pins.get(id) !== pin) changed = true
  }
  if (changed || next.size !== pins.size) {
    setPins(next.size === 0 ? NO_PINS : next)
    return next
  }
  return pins
}
