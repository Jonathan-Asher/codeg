/**
 * The `switch_space_N` shortcuts are dispatched by the workspace's key
 * listener (`WorkspaceChromeController`), but what a space is, and whether
 * this window can switch to one, belongs to the Spaces UI. That UI installs a
 * handler here; the listener only asks it.
 */

/** Switch to the space at `index` (0-based, in space-bar order). True when it did. */
export type SpaceIndexSwitchHandler = (index: number) => boolean

/** Switch to the next (1) or previous (-1) space of the bar. True when it did. */
export type SpaceStepHandler = (delta: 1 | -1) => boolean

let handler: SpaceIndexSwitchHandler | null = null
let stepHandler: SpaceStepHandler | null = null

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

/** Install the next / previous space handler, or remove it with `null`. */
export function setSpaceStepHandler(next: SpaceStepHandler | null): void {
  stepHandler = next
}

/** Switch to the next (1) or previous (-1) space. False when Spaces are
 *  unavailable here or there is nowhere to go, so the key goes on. */
export function stepSpace(delta: 1 | -1): boolean {
  if (!stepHandler) return false
  return stepHandler(delta) === true
}
