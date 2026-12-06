/**
 * The hook for dragging a tab OUT of the window (to open it in a window of
 * its own). The strip's drag notices when the pointer leaves the window and
 * hands the drag to whoever registered here; with nothing registered, a drop
 * outside the window just puts the tab back.
 *
 * The strip owns the drag up to that point (lifting, the in-strip drop,
 * other split groups, the split-view drop zone); a handler owns what happens
 * outside: a preview window following the pointer, and the new window on
 * release. See `components/tabs/use-strip-drag` (`isOutsideViewport`, and the
 * `tearOff` calls in its frame and drop code).
 *
 * Nothing here may cost a round trip while the pointer moves: the strip reads
 * "outside" from the pointer against the viewport it measured when the drag
 * started, asks `accepts` once each time the pointer goes past the edge, and
 * calls `move` and `preview` (when a handler has them) once a frame. Whatever
 * has to ask the app (where the cursor is, which window is under it) belongs
 * in `drop`.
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

/** What a release outside the window would do, as far as the page can tell
 *  without asking the app: shown on the dragged tab's card. */
export type TabTearOffPreview =
  /** Nothing of ours is under the pointer: a new window opens there. */
  | { kind: "new-window" }
  /** Another window of this server is: it takes the tabs. */
  | { kind: "window"; name: string }
  /** A window of another server is: the tabs stay where they are. */
  | { kind: "other-server"; name: string }
  /** The tabs leave this window, but where to cannot be told yet (a window
   *  whose place on screen is not known). */
  | { kind: "out" }

export interface TabTearOffHandler {
  /** Whether these tabs may leave the window; asked once each time the
   *  pointer goes past the window's edge (not every frame). Omitted = yes. */
  accepts?: (request: TabTearOffRequest) => boolean
  /** Every frame while the pointer is outside the window. Must not wait on
   *  the app: it runs inside the strip's animation frame. */
  move?: (request: TabTearOffRequest) => void
  /** What a release here would do, for the dragged tab's card. Every frame
   *  while the pointer is outside the window (and the tabs may leave), so,
   *  like `move`, it must not wait on the app. */
  preview?: (request: TabTearOffRequest) => TabTearOffPreview | null
  /** The pointer came back in, or the drag was cancelled, without a drop
   *  outside. */
  cancel?: () => void
  /** Released outside the window. The strip has already put the tab back in
   *  place; the handler moves it. It may say, later, whether the tabs were
   *  handed to a window (true: they leave this one once it has them) or stay
   *  (false), so the strip keeps their slots empty until then. */
  drop: (request: TabTearOffRequest) => void | Promise<boolean>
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

/** Pixels a release must be past the viewport's edge to count as outside:
 *  a release on the edge itself is a drag that overshot (the strip puts the
 *  tab back). */
export const TEAR_OFF_MARGIN_PX = 8

/**
 * Whether `(x, y)` is more than `margin` px past the edge of a viewport of
 * `width` × `height` (the live window's when omitted). The strip passes the
 * size it measured when the drag started.
 */
export function isOutsideViewport(
  x: number,
  y: number,
  width: number = typeof window !== "undefined" ? window.innerWidth : 0,
  height: number = typeof window !== "undefined" ? window.innerHeight : 0,
  margin: number = TEAR_OFF_MARGIN_PX
): boolean {
  return x < -margin || y < -margin || x > width + margin || y > height + margin
}

/** The pointer is past the window's edge at all (a drag keeps reporting it
 *  there while the button is held). */
export function isOutsideWindow(
  clientX: number,
  clientY: number,
  width: number = typeof window !== "undefined" ? window.innerWidth : 0,
  height: number = typeof window !== "undefined" ? window.innerHeight : 0
): boolean {
  if (typeof window === "undefined") return false
  return clientX < 0 || clientY < 0 || clientX >= width || clientY >= height
}
