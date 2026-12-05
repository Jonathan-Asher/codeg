/**
 * The `switch_space_N` shortcuts are dispatched by the workspace's key
 * listener (`WorkspaceChromeController`), but what a space is, and whether
 * this window can switch to one, belongs to the Spaces UI. That UI installs a
 * handler here; the listener only asks it.
 */

/** Switch to the space at `index` (0-based, in space-bar order). True when it did. */
export type SpaceIndexSwitchHandler = (index: number) => boolean

let handler: SpaceIndexSwitchHandler | null = null

/** Install the handler, or remove it with `null`. The last install wins. */
export function setSpaceIndexSwitchHandler(
  next: SpaceIndexSwitchHandler | null
): void {
  handler = next
}

/**
 * Switch to the space at `index`. False when no handler is installed (Spaces
 * are unavailable here) or it did not switch, so the caller leaves the key
 * press to whoever else wants it.
 */
export function switchSpaceByIndex(index: number): boolean {
  if (!handler) return false
  return handler(index) === true
}
