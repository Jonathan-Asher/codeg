/**
 * The hook for dragging a tab OUT of the window (to open it in a window of
 * its own). The strip's drag notices when the pointer leaves the window and
 * hands the drag to whoever registered here; with nothing registered, a drop
 * outside the window just puts the tab back.
 *
 * The strip owns the drag up to that point (lifting, the in-strip drop,
 * other split groups, the split-view drop zone); a handler owns what happens
 * outside: a preview window following the pointer, and the new window on
 * release. See `components/tabs/use-strip-drag` (`isOutsideWindow`, and the
 * `tearOff` calls in its frame and drop code).
 */

export interface TabTearOffRequest {
  /** A tab (with a split tab's second pane), or a tab group's chip with the
   *  group's tabs. */
  kind: "tab" | "group"
  /** Every tab that would leave, in strip order. */
  tabIds: string[]
  /** The strip entry's title, or the group's name. */
  title: string
  /** The split group whose strip the drag started on (null: the unsplit
   *  strip). */
  stripGroupId: string | null
  clientX: number
  clientY: number
  screenX: number
  screenY: number
}

export interface TabTearOffHandler {
  /** Whether these tabs may leave the window; asked each time the pointer
   *  goes out. Omitted = yes. */
  accepts?: (request: TabTearOffRequest) => boolean
  /** Every frame while the pointer is outside the window. */
  move?: (request: TabTearOffRequest) => void
  /** The pointer came back in, or the drag was cancelled, without a drop
   *  outside. */
  cancel?: () => void
  /** Released outside the window. The strip has already put the tab back in
   *  place; the handler moves it. */
  drop: (request: TabTearOffRequest) => void
}

let handler: TabTearOffHandler | null = null

/** Register (or, with null, remove) the tear-off handler. Returns a function
 *  that removes this one. */
export function setTabTearOffHandler(
  next: TabTearOffHandler | null
): () => void {
  handler = next
  return () => {
    if (handler === next) handler = null
  }
}

export function tabTearOffHandler(): TabTearOffHandler | null {
  return handler
}

/** The pointer is past the window's edge (a drag keeps reporting it there
 *  while the button is held). */
export function isOutsideWindow(clientX: number, clientY: number): boolean {
  if (typeof window === "undefined") return false
  return (
    clientX < 0 ||
    clientY < 0 ||
    clientX >= window.innerWidth ||
    clientY >= window.innerHeight
  )
}
