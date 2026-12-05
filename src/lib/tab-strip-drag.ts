/**
 * Where a drag on the conversation tab strip would drop: pure geometry and
 * rules, so the strip's pointer code (`components/tabs/use-strip-drag`) only
 * measures, moves elements and commits.
 *
 * The strip is a row of SLOTS in display order: tabs, group chips (a group's
 * label ahead of its tabs) and anything else in the row (a fork on its way
 * into a tab). A drag lifts one tab, or a chip with its group's shown tabs,
 * and drops it into a GAP between the slots left behind: gap `g` is before
 * the remaining slot `g` (0 = the start, `rest.length` = the end).
 *
 * A gap alone is not the whole answer for a tab: the same gap can mean two
 * things. Right after a group's last tab it is "the group's new last tab" or
 * "the first tab after the group"; right after the last pinned tab it is "the
 * new last pinned tab" or "the first tab of the rest". Such a gap has two
 * ZONES, and which one applies depends on how far the lifted tab has gone
 * past the boundary (see `pickZone`).
 */

export type StripSlotKind = "tab" | "chip" | "other"

export interface StripSlot {
  /** Unique per strip: the value of the slot element's `data-strip-slot`. */
  key: string
  kind: StripSlotKind
  /** A tab's id. */
  tabId?: string
  /** The run (lane) a tab is in, or the one a chip heads. Pinned tabs share
   *  their own lane. */
  runKey?: string
  /** The user's tab group a tab is in, or the one a chip heads. */
  manualGroupId?: string
  /** That group is folded (its chip, and the one tab it still shows). */
  collapsed?: boolean
  /** A pinned tab. Pinned tabs come first, before every other slot. */
  anchored?: boolean
}

/** A slot's box along the strip, in strip content coordinates (px). */
export interface SlotBox {
  left: number
  width: number
}

export interface StripDragRules {
  /**
   * Grouping off and the manual sort: an unpinned tab goes anywhere, into or
   * out of the user's groups. Otherwise it stays in its own run (`runKey`):
   * an automatic group, or under the recent-activity sort its group or the
   * tabs of none.
   */
  free: boolean
  /** Unpinned tabs drag at all (manual or recent-activity sort). Pinned
   *  tabs always do. */
  tabsDrag: boolean
}

/** Where a dropped tab would land. */
export interface TabDropTarget {
  gap: number
  anchored: boolean
  /** The user's group it would be in. Outside the free mode it is the one
   *  it was in. */
  groupId: string | null
}

export interface TabDragPlan {
  target: TabDropTarget
  /** Dropping here changes something. */
  changed: boolean
  /** The lifted tab is pushed past where it may go (it is held at the edge). */
  blocked: boolean
  /** How far the lifted tab may travel, as its left edge (px), so it stays
   *  over places it can go. */
  minLeft: number
  maxLeft: number
}

export interface RunDragPlan {
  gap: number
  changed: boolean
  minLeft: number
  maxLeft: number
}

/** A tab further than this (or its own width) from any place it may go reads
 *  as blocked, so brushing the edge doesn't flicker. */
const BLOCK_SLOP_PX = 24

/**
 * Where each gap sits, with the lifted slots taken out: gap `g` is at the left
 * edge the remaining slot `g` would have (the right edge of the last for the
 * end). Measured from the boxes the slots have now, with the lifted ones still
 * in place: a slot after them moves left by their width.
 */
export function gapPositions(
  boxes: readonly SlotBox[],
  from: number,
  count: number
): number[] {
  const lifted = boxes
    .slice(from, from + count)
    .reduce((sum, box) => sum + box.width, 0)
  const rest = [...boxes.slice(0, from), ...boxes.slice(from + count)]
  const restIndexShift = (i: number) => (i >= from ? lifted : 0)
  const xs: number[] = []
  for (let g = 0; g < rest.length; g++) {
    xs.push(rest[g].left - restIndexShift(g))
  }
  if (rest.length === 0) {
    xs.push(boxes[from]?.left ?? 0)
  } else {
    const last = rest[rest.length - 1]
    xs.push(last.left + last.width - restIndexShift(rest.length - 1))
  }
  return xs
}

interface Candidate {
  gap: number
  anchored: boolean
  groupId: string | null
}

function sameTarget(a: Candidate, b: Candidate): boolean {
  return a.gap === b.gap && a.anchored === b.anchored && a.groupId === b.groupId
}

/**
 * Plan a lifted TAB at slot `from` whose left edge is now at `left`.
 */
export function planTabDrag(
  slots: readonly StripSlot[],
  boxes: readonly SlotBox[],
  from: number,
  left: number,
  rules: StripDragRules
): TabDragPlan {
  const dragged = slots[from]
  const width = boxes[from]?.width ?? 0
  const rest = [...slots.slice(0, from), ...slots.slice(from + 1)]
  const xs = gapPositions(boxes, from, 1)
  const original: Candidate = {
    gap: from,
    anchored: dragged.anchored === true,
    groupId: dragged.manualGroupId ?? null,
  }
  const pinned = rest.filter((slot) => slot.anchored === true).length
  const hasPinnedSection = pinned > 0 || original.anchored
  const canLeaveLane = rules.free

  // Every place the tab may go, gap by gap; a gap with two zones lists the
  // left one (A) first.
  const byGap = new Map<number, Candidate[]>()
  const add = (c: Candidate) => {
    const list = byGap.get(c.gap)
    if (list) {
      if (!list.some((known) => sameTarget(known, c))) list.push(c)
    } else {
      byGap.set(c.gap, [c])
    }
  }

  // Pinned: between the pinned tabs, and the boundary's left zone.
  if (hasPinnedSection) {
    for (let g = 0; g <= pinned; g++) {
      add({ gap: g, anchored: true, groupId: null })
    }
  }

  const unpinnedMayMove = original.anchored || rules.tabsDrag
  if (unpinnedMayMove) {
    if (canLeaveLane) {
      for (let g = pinned; g <= rest.length; g++) {
        for (const groupId of groupsAtGap(rest, g)) {
          add({ gap: g, anchored: false, groupId })
        }
      }
    } else if (original.anchored) {
      // Unpinned outside the free mode, the tab goes where the view puts
      // it: shown as the first tab of the rest.
      add({ gap: pinned, anchored: false, groupId: null })
    } else {
      // Its own run only.
      const lane = dragged.runKey
      let first = -1
      let last = -1
      rest.forEach((slot, i) => {
        if (slot.kind === "tab" && slot.runKey === lane) {
          if (first < 0) first = i
          last = i
        }
      })
      if (first < 0) {
        add({ gap: from, anchored: false, groupId: original.groupId })
      } else {
        for (let g = first; g <= last + 1; g++) {
          add({ gap: g, anchored: false, groupId: original.groupId })
        }
      }
    }
  }
  if (byGap.size === 0) add(original)

  // Nearest gap to the tab's left edge, then the zone within it.
  let bestGap = -1
  let bestDistance = Infinity
  let minLeft = Infinity
  let maxLeft = -Infinity
  for (const gap of byGap.keys()) {
    const x = xs[gap]
    minLeft = Math.min(minLeft, x)
    maxLeft = Math.max(maxLeft, x)
    const d = Math.abs(left - x)
    if (d < bestDistance) {
      bestDistance = d
      bestGap = gap
    }
  }
  const options = byGap.get(bestGap)!
  const target =
    options.length === 1
      ? options[0]
      : pickZone(options, xs[bestGap], left, width, original, {
          prev: bestGap > 0 ? xs[bestGap] - xs[bestGap - 1] : width,
          next: bestGap < xs.length - 1 ? xs[bestGap + 1] - xs[bestGap] : width,
        })
  // Over places it can't go (another run): further from the nearest place
  // it can than a tab's width.
  const blocked =
    !canLeaveLane && bestDistance > Math.max(width, BLOCK_SLOP_PX * 2)
  return {
    target,
    changed: !sameTarget(target, original),
    blocked,
    minLeft,
    maxLeft,
  }
}

/**
 * The user's group a tab dropped in gap `g` of `rest` would be in (one entry),
 * or the two a boundary gap offers (left zone first). A folded group takes no
 * tab: its gaps are closed, and its end offers only the outside.
 *
 * - right after a chip: that group's first tab;
 * - between two tabs of a group: that group;
 * - right after a group's last tab: that group's new last tab, or out of it;
 * - anywhere else (before a chip, between tabs of no group): no group.
 */
function groupsAtGap(rest: readonly StripSlot[], g: number): (string | null)[] {
  const prev = g > 0 ? rest[g - 1] : undefined
  const next = rest[g]
  const prevGroup = prev?.anchored ? undefined : prev?.manualGroupId
  const nextGroup = next?.kind === "chip" ? undefined : next?.manualGroupId
  if (prevGroup == null) return [null]
  const folded = prev?.collapsed === true
  if (prev?.kind === "chip") {
    // After a chip: inside its group. A folded group's chip followed by its
    // one shown tab is a closed gap; with nothing after it of its own, the
    // gap is past the group.
    if (folded) return nextGroup === prevGroup ? [] : [null]
    return [prevGroup]
  }
  if (nextGroup === prevGroup) return folded ? [] : [prevGroup]
  return folded ? [null] : [prevGroup, null]
}

/**
 * Of a boundary gap's two zones at `x`, the one the lifted tab (left edge
 * `left`, width `width`) is in: the left zone while its left edge is left of
 * the boundary.
 *
 * On its own original gap the tab keeps where it was until it has gone a
 * little way past the boundary (a quarter of the slot beside it, at most
 * half its own width), so picking it up never changes its group or pin by
 * itself — and short of the half slot at which it would trade places with
 * that neighbour, so either zone can still be had: a wide tab next to narrow
 * pinned ones can be pinned last.
 */
function pickZone(
  options: readonly Candidate[],
  x: number,
  left: number,
  width: number,
  original: Candidate,
  neighbours: { prev: number; next: number }
): Candidate {
  const [a, b] = options
  let threshold = x
  if (a.gap === original.gap) {
    if (sameTarget(a, original)) {
      threshold = x + Math.min(width / 2, neighbours.next / 4)
    } else if (sameTarget(b, original)) {
      threshold = x - Math.min(width / 2, neighbours.prev / 4)
    }
  }
  return left < threshold ? a : b
}

/**
 * Plan a lifted CHIP with its group's shown tabs (`count` slots from `from`)
 * whose left edge is now at `left`. A group lands between groups and tabs of
 * none, never inside another group nor among the pinned tabs.
 *
 * - `manual` (the user's groups): with `free`, between any two of those;
 *   sorted, only among the other groups (the tabs of none follow them);
 * - `auto` (by folder or status): between two runs.
 */
export function planRunDrag(
  slots: readonly StripSlot[],
  boxes: readonly SlotBox[],
  from: number,
  count: number,
  left: number,
  kind: "manual" | "auto",
  free: boolean
): RunDragPlan {
  const rest = [...slots.slice(0, from), ...slots.slice(from + count)]
  const xs = gapPositions(boxes, from, count)
  const pinned = rest.filter((slot) => slot.anchored === true).length
  const blockOf = (slot: StripSlot | undefined) =>
    slot == null
      ? null
      : kind === "manual"
        ? (slot.manualGroupId ?? null)
        : (slot.runKey ?? null)
  // Sorted, the user's groups come first: none may go past the tabs of none.
  let end = rest.length
  if (kind === "manual" && !free) {
    const firstLoose = rest.findIndex(
      (slot, i) => i >= pinned && slot.kind === "tab" && !slot.manualGroupId
    )
    if (firstLoose >= 0) end = firstLoose
  }
  const gaps: number[] = []
  for (let g = pinned; g <= end; g++) {
    const prev = blockOf(rest[g - 1])
    const next = blockOf(rest[g])
    const inside =
      g > pinned &&
      g < rest.length &&
      prev != null &&
      prev === next &&
      rest[g].kind !== "chip"
    if (kind === "auto" && g > pinned && g < rest.length) {
      // Between runs only: the next slot starts one (its chip).
      if (rest[g].kind !== "chip") continue
    }
    if (!inside) gaps.push(g)
  }
  if (gaps.length === 0) gaps.push(from)
  let best = gaps[0]
  for (const g of gaps) {
    if (Math.abs(left - xs[g]) < Math.abs(left - xs[best])) best = g
  }
  return {
    gap: best,
    changed: best !== from,
    minLeft: Math.min(...gaps.map((g) => xs[g])),
    maxLeft: Math.max(...gaps.map((g) => xs[g])),
  }
}

/**
 * How far each slot left in place shifts while the lifted ones (`count` from
 * `from`, `liftedWidth` wide) would drop into `gap`: the slots between the
 * old and the new place make room, by the lifted width. By slot index (the
 * lifted ones get 0).
 */
export function slotShifts(
  slotCount: number,
  from: number,
  count: number,
  gap: number,
  liftedWidth: number
): number[] {
  const shifts = new Array<number>(slotCount).fill(0)
  for (let i = 0; i < slotCount; i++) {
    if (i >= from && i < from + count) continue
    // Its index among the remaining slots.
    const r = i < from ? i : i - count
    if (gap <= r && r < from) shifts[i] = liftedWidth
    else if (from <= r && r < gap) shifts[i] = -liftedWidth
  }
  return shifts
}

/** What a gap is before, as a place in the full tab order: a tab, the first
 *  tab of a run (a chip), or the end. Slots that are no tab nor chip are
 *  passed over. */
export type GapAnchor =
  | { before: "tab"; tabId: string }
  | { before: "run"; runKey: string }
  | { before: "end" }

export function gapAnchor(rest: readonly StripSlot[], gap: number): GapAnchor {
  for (let i = gap; i < rest.length; i++) {
    const slot = rest[i]
    if (slot.kind === "tab" && slot.tabId) {
      return { before: "tab", tabId: slot.tabId }
    }
    if (slot.kind === "chip" && slot.runKey) {
      return { before: "run", runKey: slot.runKey }
    }
  }
  return { before: "end" }
}

/**
 * `ordered` (every tab in display order, folded groups' tabs included) with
 * `movedIds` taken out and put back, in their order there, at `anchor`: where
 * the anchor is in `ordered`, after the tabs that stay ahead of it. So the
 * anchor may itself be a moved tab (selected tabs dragged together, one of
 * them next to the gap), or a run whose first tab moves. `runFirst` names a
 * run's first tab (in `ordered`). The same array when nothing moves.
 */
export function orderAfterDrop<T extends { id: string }>(
  ordered: readonly T[],
  movedIds: readonly string[],
  anchor: GapAnchor,
  runFirst: (runKey: string) => string | undefined
): readonly T[] {
  const moving = new Set(movedIds)
  const moved = ordered.filter((tab) => moving.has(tab.id))
  const rest = ordered.filter((tab) => !moving.has(tab.id))
  let pos = ordered.length
  if (anchor.before === "tab") {
    const i = ordered.findIndex((tab) => tab.id === anchor.tabId)
    if (i >= 0) pos = i
  } else if (anchor.before === "run") {
    const first = runFirst(anchor.runKey)
    const i = ordered.findIndex((tab) => tab.id === first)
    if (i >= 0) pos = i
  }
  let at = 0
  for (let i = 0; i < pos; i++) {
    if (!moving.has(ordered[i].id)) at++
  }
  const next = [...rest.slice(0, at), ...moved, ...rest.slice(at)]
  return next.every((tab, i) => tab === ordered[i]) ? ordered : next
}

/** The tab ids of lane `runKey` among `rest` with the lifted tab put in at
 *  `gap`: the lane's new order, for a drag that stays in its lane. */
export function laneOrderAfterDrop(
  rest: readonly StripSlot[],
  gap: number,
  movedTabId: string,
  isInLane: (slot: StripSlot) => boolean
): string[] {
  const out: string[] = []
  rest.forEach((slot, i) => {
    if (i === gap) out.push(movedTabId)
    if (slot.kind === "tab" && slot.tabId && isInLane(slot)) {
      out.push(slot.tabId)
    }
  })
  if (gap >= rest.length) out.push(movedTabId)
  return out
}
