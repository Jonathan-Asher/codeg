"use client"

import { createContext, useContext } from "react"
import type { ScrollToIndexOpts } from "virtua"

export interface MessageScrollContextValue {
  scrollToIndex: (index: number, opts?: ScrollToIndexOpts) => void
  /** Scrolls the transcript up to `element` when its top is above the view,
   *  letting go of the stream it was following; leaves it alone otherwise. */
  revealFromAbove: (element: Element) => void
  /**
   * Scrolls the transcript so a part of it (a client rect) sits mid-view —
   * with `ifHidden`, only when some of it is out of view (`topRoom` px at the
   * top count as out of view: something floats over them). Lets go of the
   * stream it was following when it moves up. Returns how far it scrolled
   * (px, down positive).
   */
  centerRect: (
    rect: DOMRectReadOnly,
    opts?: { ifHidden?: boolean; topRoom?: number }
  ) => number
  /** Scrolls the transcript by `px` (down positive), letting go of the
   *  stream it was following when it moves up. */
  scrollBy: (px: number) => void
}

const MessageScrollContext = createContext<MessageScrollContextValue | null>(
  null
)

export const MessageScrollProvider = MessageScrollContext.Provider

export function useMessageScroll(): MessageScrollContextValue | null {
  return useContext(MessageScrollContext)
}
