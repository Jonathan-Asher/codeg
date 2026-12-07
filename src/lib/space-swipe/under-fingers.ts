/**
 * Whose a sideways two-finger swipe is, by what is under the fingers where it
 * starts: something that scrolls sideways itself and still can that way
 * keeps it (the space bar with many spaces, a wide code block, a tiled
 * group's row); a text field — the composer above all — keeps it from the
 * tab swipe. Everything else is the swipe's, whatever holds the keyboard.
 */

/** The composer's box: any of them (a conversation's, an assistant's, a
 *  task's), its buttons and margins included. */
export const COMPOSER_SELECTOR = ".codeg-composer-chrome"

/** Input types nothing is typed into (a reply's task-list checkbox). */
const UNTYPED_INPUTS = [
  "checkbox",
  "radio",
  "button",
  "submit",
  "reset",
  "range",
  "color",
  "file",
  "image",
  "hidden",
]

/** Every field text is typed into. */
export const TEXT_FIELD_SELECTOR = [
  "textarea",
  `input${UNTYPED_INPUTS.map((type) => `:not([type="${type}"])`).join("")}`,
  '[contenteditable]:not([contenteditable="false"])',
].join(", ")

function elementOf(target: EventTarget | null): Element | null {
  return target instanceof Element ? target : null
}

/**
 * The element from `target` up to `root` (both included) that would scroll
 * sideways by `dx` itself: its content overflows it sideways, it scrolls that
 * way (`overflow-x: auto | scroll`), and it has room left in that direction
 * (`dx > 0`: toward its end). Null when there is none, or when `target` is
 * not inside `root`.
 */
export function sidewaysScrollerAt(
  target: EventTarget | null,
  root: Element,
  dx: number
): HTMLElement | null {
  let el = elementOf(target)
  if (!el || !root.contains(el)) return null
  while (el) {
    if (el instanceof HTMLElement && el.scrollWidth > el.clientWidth + 1) {
      const overflow = getComputedStyle(el).overflowX
      if (overflow === "auto" || overflow === "scroll") {
        const max = el.scrollWidth - el.clientWidth
        if (dx > 0 ? el.scrollLeft < max - 1 : el.scrollLeft > 1) return el
      }
    }
    if (el === root) break
    el = el.parentElement
  }
  return null
}

/** The composer's box or the text field `target` is in, up to `root`; null
 *  when it is in neither. */
export function editableAt(
  target: EventTarget | null,
  root: Element
): Element | null {
  const el = elementOf(target)
  if (!el || !root.contains(el)) return null
  const field = el.closest(COMPOSER_SELECTOR) ?? el.closest(TEXT_FIELD_SELECTOR)
  return field && root.contains(field) ? field : null
}
