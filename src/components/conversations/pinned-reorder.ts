/**
 * Where a row dragged within the sidebar's "Pinned" section lands: the section
 * reorders by dragging a row up or down in it (`use-sidebar-row-drag`).
 */

/** Rows opt in with this attribute; its value is the conversation id. */
export const PINNED_ROW_ATTR = "data-pinned-row-id"

/**
 * The pinned order after dropping `draggedId` at `dropIndex` — an insertion
 * index into the CURRENT order (0 = before the first row, `ids.length` = after
 * the last). Null when the drop changes nothing.
 */
export function reorderedPinIds(
  ids: readonly number[],
  draggedId: number,
  dropIndex: number
): number[] | null {
  const from = ids.indexOf(draggedId)
  if (from === -1) return null
  const next = ids.filter((id) => id !== draggedId)
  // Taking the dragged row out shifts every slot below it up by one.
  const to = Math.max(
    0,
    Math.min(dropIndex > from ? dropIndex - 1 : dropIndex, next.length)
  )
  next.splice(to, 0, draggedId)
  return next.every((id, i) => id === ids[i]) ? null : next
}

/** A pinned row as laid out on screen: its id and vertical midpoint. */
export interface PinnedRowBox {
  id: number
  midY: number
}

/**
 * Insertion index into `ids` (the section's full order) for a pointer at
 * `clientY`, given the pinned rows that are currently mounted. The sidebar list
 * is virtualized, so rows scrolled far out of view may be missing; counting on
 * from the first mounted row's own position keeps the index true to the full
 * order. Null when no pinned row is mounted.
 */
export function pinInsertionIndex(
  ids: readonly number[],
  rows: readonly PinnedRowBox[],
  clientY: number
): number | null {
  let first = Infinity
  let above = 0
  for (const row of rows) {
    const index = ids.indexOf(row.id)
    if (index === -1) continue
    first = Math.min(first, index)
    if (row.midY < clientY) above += 1
  }
  return first === Infinity ? null : first + above
}

/** {@link pinInsertionIndex} against the pinned rows currently in the DOM. */
export function pinDropIndexAt(
  ids: readonly number[],
  clientY: number
): number | null {
  const rows = Array.from(
    document.querySelectorAll<HTMLElement>(`[${PINNED_ROW_ATTR}]`),
    (row) => {
      const box = row.getBoundingClientRect()
      return {
        id: Number(row.getAttribute(PINNED_ROW_ATTR)),
        midY: box.top + box.height / 2,
      }
    }
  )
  return pinInsertionIndex(ids, rows, clientY)
}
