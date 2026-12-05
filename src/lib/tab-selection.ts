/**
 * Several tabs selected on the conversation tab strip, as in a browser:
 * Shift+click takes the range from the tab in front to the clicked one,
 * ⌘/Ctrl+click adds or removes one tab, and a plain click goes back to the
 * tab in front alone.
 *
 * The selection is a list of strip ENTRIES (a split tab is one entry, its
 * first pane's id), all on one strip. Its ANCHOR is the strip's tab in
 * front: the end every range starts from, and always part of a selection
 * (selecting never switches the tab in front). A selection of one tab is no
 * selection: the empty list.
 *
 * Ranges run over the strip as SHOWN (`order`: its tab entries in display
 * order), so pinned tabs, the user's groups, a folded group (only the tab it
 * still shows) and the current sort all count as they are on screen.
 */

/** The selection as it is kept: no duplicates, the anchor in it, and empty
 *  rather than one tab alone. */
export function normalizeSelection(
  ids: readonly string[],
  anchor: string | null
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (id: string) => {
    if (seen.has(id)) return
    seen.add(id)
    out.push(id)
  }
  if (anchor != null && ids.length > 0) add(anchor)
  for (const id of ids) add(id)
  return out.length >= 2 ? out : []
}

/** The entries from `anchor` to `target` along `order`, both included (in
 *  strip order); empty when either is not on the strip. */
export function selectionRange(
  order: readonly string[],
  anchor: string | null,
  target: string
): string[] {
  if (anchor == null) return []
  const a = order.indexOf(anchor)
  const b = order.indexOf(target)
  if (a < 0 || b < 0) return []
  return order.slice(Math.min(a, b), Math.max(a, b) + 1)
}

/** Shift+click: the range from the anchor to `target`, in place of the
 *  selection; with ⌘/Ctrl held too (`extend`), added to it. */
export function selectRangeTo(
  selection: readonly string[],
  order: readonly string[],
  anchor: string | null,
  target: string,
  extend = false
): string[] {
  const range = selectionRange(order, anchor, target)
  return normalizeSelection(extend ? [...selection, ...range] : range, anchor)
}

/** ⌘/Ctrl+click: `target` in or out of the selection. The anchor stays in
 *  it: toggling the tab in front changes nothing. */
export function toggleSelected(
  selection: readonly string[],
  anchor: string | null,
  target: string
): string[] {
  if (target === anchor) return [...selection]
  if (selection.includes(target)) {
    return normalizeSelection(
      selection.filter((id) => id !== target),
      anchor
    )
  }
  return normalizeSelection([...selection, target], anchor)
}

/** The selected entries of the strip, in its order (entries not shown on it
 *  left out). */
export function selectionInOrder(
  order: readonly string[],
  selection: readonly string[]
): string[] {
  if (selection.length === 0) return []
  const selected = new Set(selection)
  return order.filter((id) => selected.has(id))
}

/** Two selections hold the same entries in the same order. */
export function sameSelection(
  a: readonly string[],
  b: readonly string[]
): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i])
}
