"use client"

import {
  createContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react"
import { flushSync } from "react-dom"

/**
 * Draws a long list of steps a stretch at a time: the rows near the view, and
 * in place of the rest a spacer as tall as they are, so the list keeps its
 * height and the rail runs on through it. A reply of hundreds or thousands of
 * steps then costs what a screenful of them does — to draw, to restyle while it
 * streams, and for the reply's motion to measure — and all of it is a scroll
 * away, where it used to sit behind a "show more" fold.
 *
 * The transcript's virtual list draws the reply as one of its rows; this goes
 * on inside that row, against the same scroll port.
 *
 * Heights: a row's is measured in the commit that draws it, again as it
 * changes (a `ResizeObserver`), and kept by its key, so a stretch scrolled away
 * and back, or a reply the transcript drew again, comes back at the height it
 * had; a row never drawn stands in at an estimate.
 *
 * Where those disagree the spacer above gives way, not the view: it takes up
 * what a stretch drawn above the view came out taller or shorter than
 * estimated, and what a drawn row up there grows or shrinks by, so the steps in
 * view stay where they are in the list and nothing scrolls. Scrolling to make
 * up for it instead reads as the reader turning around — to this hook, which
 * dropped the stretch it had just drawn, to virtua and to the bottom lock. Only
 * where the spacer has no room left, near the list's own top, is the view
 * moved.
 */

/** Past this many rows a list is drawn a stretch at a time: an agent loop of
 *  hundreds or thousands of calls costs what a screenful of its rows does. */
export const WINDOWED_ROWS = 100

/** A row of a windowed list: the timeline's items, a group's members. */
export interface WindowRow {
  key: string
}

/**
 * A step a timeline was asked to draw (its failure link) that sits in a group's
 * members: the timeline draws the group, and the group's own windowed members
 * draw the step — told so now if they are drawn, or as they mount. One per
 * reply's timeline, handed down by `TimelineRevealContext`.
 */
export class RevealRequests {
  /** The step asked for and not drawn yet. */
  private wanted: string | null = null
  /** Members lists drawn now, to be told of a request. */
  private readonly listeners = new Set<() => void>()

  /** Ask for the step `key` to be drawn by whichever members list holds it;
   *  null withdraws the last ask. */
  ask(key: string | null) {
    this.wanted = key
    if (key === null) return
    for (const listener of [...this.listeners]) listener()
  }

  /** The step asked for, when `holds` has it: the ask is answered. */
  take(holds: (key: string) => boolean): string | null {
    const wanted = this.wanted
    if (wanted === null || !holds(wanted)) return null
    this.wanted = null
    return wanted
  }

  listen(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}

export const TimelineRevealContext = createContext<RevealRequests | null>(null)

/** What a windowed list draws: rows `[start, end)`, and the spacers that stand
 *  for the rows before and after them (px, each spacer's own height). */
export interface TimelineWindow {
  start: number
  end: number
  before: number
  after: number
}

/** What a list's rows are laid out with, read off the list once it is drawn. */
export interface ListMetrics {
  /** The root font size: rows are sized in rem. */
  rem: number
  /** The margin between two rows. */
  gap: number
  /** The list's own padding above its first row. */
  padTop: number
  /** The width a row's content wraps in. */
  width: number
}

/** The view, extended this far (of its height) both ways, is drawn. */
const OVERSCAN_VIEWPORTS = 0.75
/** …and never less than this (px). */
const MIN_OVERSCAN_PX = 320
/** Rows drawn before the first measure places the list. */
const INITIAL_ROWS = 40
/** Rows drawn either side of one revealed (`reveal`) until the view settles. */
const REVEAL_ROWS = 15

const DEFAULT_METRICS: ListMetrics = { rem: 16, gap: 8, padTop: 0, width: 640 }

/** Measured row heights (px) by `<scope>\u0000<row key>` — kept across the
 *  list mounting again (the transcript recycling the reply, a fold and
 *  unfold), so the spacers stand for a stretch at the height it was drawn at.
 *  Scoped by the kind of list: a group shares its first member's key, and a
 *  timeline row holding a whole group is not as tall as that member's row. */
const measuredHeights = new Map<string, number>()
const MEASURED_HEIGHTS_MAX = 20_000

function rememberHeight(key: string, height: number) {
  measuredHeights.delete(key)
  measuredHeights.set(key, height)
  if (measuredHeights.size > MEASURED_HEIGHTS_MAX) {
    measuredHeights.delete(measuredHeights.keys().next().value!)
  }
}

/** How tall a list last was, and with how many rows, by its first row (keyed
 *  as `measuredHeights`). Drawn again it comes back at that height, whatever
 *  has been learned of its rows since: the transcript's virtual list placed
 *  the ones around it by it, and scrolls to make up for any other. */
const listHeights = new Map<string, { rows: number; height: number }>()
const LIST_HEIGHTS_MAX = 500

function rememberListHeight(key: string, rows: number, height: number) {
  listHeights.delete(key)
  listHeights.set(key, { rows, height })
  if (listHeights.size > LIST_HEIGHTS_MAX) {
    listHeights.delete(listHeights.keys().next().value!)
  }
}

/**
 * Moves the view by `px`. As a move, not to a position: a trackpad's momentum
 * scrolls WebKit's view off the main thread, and a position worked out from
 * the last one known here takes back what it has scrolled since.
 */
function moveView(port: HTMLElement, px: number) {
  port.scrollBy({ top: px, behavior: "instant" })
}

function sameMetrics(a: ListMetrics, b: ListMetrics) {
  return (
    Math.abs(a.rem - b.rem) < 0.01 &&
    Math.abs(a.gap - b.gap) < 0.01 &&
    Math.abs(a.padTop - b.padTop) < 0.01 &&
    Math.abs(a.width - b.width) < 1
  )
}

/** Where each list scrolls, found once per list element (its ancestors do not
 *  change while it is mounted; React never moves it to another parent). */
const scrollPorts = new WeakMap<Element, HTMLElement | null>()

/**
 * The scroll port the list scrolls in: the transcript's; else the nearest
 * ancestor that scrolls on its own — a transcript drawn outside the virtual
 * list, as the sub-agent drawer draws one, scrolls in a plain overflowing box
 * whose scrolling the page never hears of; else the page.
 */
function scrollPortOf(list: Element): HTMLElement | null {
  let port = scrollPorts.get(list)
  if (port !== undefined) return port
  port = list.closest<HTMLElement>(".chat-scroll-port")
  if (!port) {
    for (let node = list.parentElement; node; node = node.parentElement) {
      if (node === document.body || node === document.documentElement) break
      const overflowY = getComputedStyle(node).overflowY
      if (
        overflowY === "auto" ||
        overflowY === "scroll" ||
        overflowY === "overlay"
      ) {
        port = node
        break
      }
    }
  }
  port ??= null
  // Detached, it has no ancestors to go by yet: ask again once it has.
  if (list.isConnected) scrollPorts.set(list, port)
  return port
}

/**
 * Whether the hook keeps the view still in `port` itself (see the observer and
 * the anchor below): where the browser does not — the transcript's port turns
 * its anchoring off (`overflow-anchor: none`), WebKit has none. Where it does,
 * moving the view here too would move it twice.
 */
function holdsViewIn(port: HTMLElement): boolean {
  let holds = selfAnchored.get(port)
  if (holds === undefined) {
    holds = getComputedStyle(port).overflowAnchor !== "auto"
    selfAnchored.set(port, holds)
  }
  return holds
}
const selfAnchored = new WeakMap<HTMLElement, boolean>()

function viewOf(port: HTMLElement | null) {
  if (port) {
    const rect = port.getBoundingClientRect()
    return { top: rect.top, bottom: rect.bottom, height: rect.height }
  }
  return {
    top: 0,
    bottom: globalThis.innerHeight,
    height: globalThis.innerHeight,
  }
}

/** Whether the element drawn as `stepKey` belongs to the row `key`: a row is
 *  one `li` (a step's, a group's) or several (a step listing background tasks,
 *  each keyed `<step>:<task>`). */
function belongsTo(key: string, stepKey: string): boolean {
  return stepKey === key || stepKey.startsWith(`${key}:`)
}

/** The drawn elements of each row of `rows[start, end)`, by row key. */
function rowElements<T extends WindowRow>(
  list: HTMLElement,
  rows: readonly T[],
  start: number,
  end: number
): Map<string, HTMLElement[]> {
  const out = new Map<string, HTMLElement[]>()
  let index = start
  for (const child of list.children) {
    if (!(child instanceof HTMLElement)) continue
    const stepKey = child.dataset.stepKey
    if (stepKey === undefined) continue
    while (index < end && !belongsTo(rows[index]!.key, stepKey)) index += 1
    if (index >= end) break
    const key = rows[index]!.key
    const elements = out.get(key)
    if (elements) elements.push(child)
    else out.set(key, [child])
  }
  return out
}

/** A step in view, by the key it is drawn with, and where its top stands in
 *  the list: px from the list's own, which scrolling leaves as it is. */
interface StepInView {
  key: string
  at: number
}

/** What was in view at the last look (`look`), to keep it there. */
interface View {
  steps: StepInView[]
  /** Where the first of them was on screen. */
  top: number
  /** What stood above the first of them (`standingAbove`). */
  above: string
  /** The spacer has given way for it: once is enough. */
  held: boolean
}

/** What the list draws above its child `until`: its steps by key, a spacer by
 *  its height. Read off the attributes, so asking costs no layout. */
function standingAbove(list: HTMLElement, until: Element | null): string {
  const above: string[] = []
  for (const child of list.children) {
    if (child === until) break
    if (!(child instanceof HTMLElement)) continue
    above.push(child.dataset.stepKey ?? child.style.height)
  }
  return above.join("\n")
}

/** The list's own child drawn as the step `key`. */
function drawnStep(list: HTMLElement, key: string): HTMLElement | null {
  for (const child of list.children) {
    if (child instanceof HTMLElement && child.dataset.stepKey === key) {
      return child
    }
  }
  return null
}

/** A row's height as drawn: its first element's top to its last's bottom. */
function extentOf(elements: HTMLElement[]): number {
  const first = elements[0]!.getBoundingClientRect()
  if (elements.length === 1) return first.height
  return (
    elements[elements.length - 1]!.getBoundingClientRect().bottom - first.top
  )
}

type RowObservation = {
  observer: ResizeObserver
  sizes: Map<Element, number | undefined>
}

function isDrawnRow(element: Element, list: HTMLElement | null) {
  return (
    element instanceof HTMLElement &&
    element.isConnected &&
    element.parentElement === list &&
    element.dataset.stepKey !== undefined
  )
}

function observeRows(
  list: HTMLElement | null,
  observation: RowObservation | null
) {
  if (!observation) return
  const { observer, sizes } = observation
  // Removed rows may never deliver another resize observation.
  for (const element of sizes.keys()) {
    if (!isDrawnRow(element, list)) {
      observer.unobserve(element)
      sizes.delete(element)
    }
  }
  if (!list) return
  for (const child of list.children) {
    if (isDrawnRow(child, list) && !sizes.has(child)) {
      // From its height now, not at the observer's first report: it can have
      // settled at another by then. (0: not laid out, no height to go by.)
      sizes.set(child, child.getBoundingClientRect().height || undefined)
      observer.observe(child)
    }
  }
}

/** On a list drawn a stretch at a time, for a list nested in one of its rows
 *  to find it (`heldAbove`). */
const WINDOWED = "data-windowed"
/** On a row of the transcript's virtual list (`VirtualizedMessageThread`). */
const THREAD_ROW = "data-thread-row"

/**
 * Whether the list sits in a row entirely above the view, of an outer windowed
 * list or of the transcript's: that list keeps the view still for it, by
 * however much the row changed, and doing it here too would do it twice.
 */
function heldAbove(list: Element, view: { top: number }): boolean {
  for (let node = list.parentElement; node; node = node.parentElement) {
    const threadRow = node.hasAttribute(THREAD_ROW)
    if (
      (threadRow || node.parentElement?.hasAttribute(WINDOWED)) &&
      node.getBoundingClientRect().bottom <= view.top
    ) {
      return true
    }
    if (threadRow) return false
  }
  return false
}

/**
 * Where a list's first row would stand (px from the list's top, past its
 * padding) were every row above the ones drawn drawn too: 0, but for what the
 * spacer above has given way by.
 */
function headOf<T extends WindowRow>({
  rows,
  start,
  before,
  heightOf,
  metrics,
}: {
  rows: readonly T[] | null
  start: number
  before: number
  heightOf: (row: T) => number
  metrics: ListMetrics
}): number {
  if (!rows || start === 0) return 0
  let head = before + metrics.gap
  for (let i = 0; i < start; i++) head -= heightOf(rows[i]!) + metrics.gap
  return head
}

/** Where a list's window was put (`useTimelineWindow`). */
interface Range {
  start: number
  end: number
  /** The rows there were then: a range reaching their end takes the rows that
   *  join after them. */
  total: number
  /** The spacer above (px): a figure of its own, not the sum of the rows it
   *  stands for, whose heights are partly guesses (see the top of the file). */
  before: number
  /** The keys of the rows drawn, to go on from the same ones once rows above
   *  them have come or gone. */
  keys: readonly string[]
}

/** The range with its spacer above shorter by `px`. */
function giveWay(range: Range, px: number): Range {
  return { ...range, before: Math.max(0, range.before - px) }
}

/** How far the rows a range drew have moved in the list since it was placed:
 *  a reattach can leave older steps out, or bring them back. */
function shiftOf(rows: readonly WindowRow[], range: Range): number {
  if (rows[range.start]?.key === range.keys[0]) return 0
  const indexes = new Map(rows.map((row, index) => [row.key, index]))
  for (let i = 0; i < range.keys.length; i++) {
    const index = indexes.get(range.keys[i]!)
    if (index !== undefined) return index - (range.start + i)
  }
  return 0
}

export function useTimelineWindow<T extends WindowRow>({
  listRef,
  scope,
  rows,
  estimate,
  follow,
}: {
  listRef: RefObject<HTMLElement | null>
  /** The kind of list (a timeline's rows, a group's members): the heights it
   *  measures are kept apart from another kind's, whose keys may be the same.
   *  Must be stable. */
  scope: string
  /** The list's rows, or null while it is drawn whole. */
  rows: readonly T[] | null
  /** A row's height (px) before it has been drawn. Must be stable. */
  estimate: (row: T, metrics: ListMetrics) => number
  /** The list is live: rows join at its end, and a view resting there keeps
   *  drawing them as they join. */
  follow: boolean
}): {
  span: TimelineWindow | null
  /** Draw the row at `index` and — unless `scroll` is false, for a row that
   *  something inside it scrolls to — scroll it into the middle of the view. */
  reveal: (index: number, scroll?: boolean) => void
} {
  const [range, setRange] = useState<Range | null>(null)
  const [metrics, setMetrics] = useState<ListMetrics>(DEFAULT_METRICS)
  // Drawn whole again, the list forgets where its window was.
  if (rows === null && range !== null) setRange(null)

  const count = rows?.length ?? 0
  let start = 0
  let end = count
  if (rows) {
    if (!range) {
      if (follow) start = Math.max(0, count - INITIAL_ROWS)
      else end = Math.min(count, INITIAL_ROWS)
    } else {
      const shift = shiftOf(rows, range)
      end =
        range.end >= range.total ? count : Math.min(range.end + shift, count)
      start = Math.min(Math.max(0, range.start + shift), Math.max(0, end - 1))
    }
  }

  const heightOf = useCallback(
    (row: T) =>
      measuredHeights.get(`${scope}\u0000${row.key}`) ?? estimate(row, metrics),
    [scope, estimate, metrics]
  )

  // Whether there is a spacer above that can give way (`Range.before`).
  const gives = range !== null && range.start > 0 && start > 0

  let span: TimelineWindow | null = null
  if (rows) {
    let before = 0
    if (gives) {
      before = range.before
    } else {
      for (let i = 0; i < start; i++) before += heightOf(rows[i]!)
      if (start > 0) before += (start - 1) * metrics.gap
    }
    let after = 0
    for (let i = end; i < count; i++) after += heightOf(rows[i]!)
    if (end < count) after += (count - end - 1) * metrics.gap
    span = { start, end, before, after }
  }

  const before = span?.before ?? 0
  const placed = range !== null

  // The latest of what the listeners below read, mirrored after each commit:
  // they run on scroll and resize, outside render.
  const now = { rows, start, end, before, placed, gives, heightOf, metrics }
  const latest = useRef(now)
  useLayoutEffect(() => {
    latest.current = now
  })

  // The height of each row a commit draws, taken in that commit. Left to the
  // observer, a row drawn and dropped again before its first report — virtua
  // commits what is pending from an observer of its own, ahead of this one —
  // was never measured: it stood in at its estimate again, however often.
  const measured = useRef(new WeakSet<Element>())
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list || !rows) return
    const drawn = [...list.children].filter((child) => isDrawnRow(child, list))
    if (drawn.every((child) => measured.current.has(child))) return
    // Not laid out (a tab kept alive out of sight): no heights to take.
    if (list.getBoundingClientRect().height === 0) return
    for (const child of drawn) measured.current.add(child)
    for (const [key, elements] of rowElements(list, rows, start, end)) {
      const height = extentOf(elements)
      if (height > 0) rememberHeight(`${scope}\u0000${key}`, height)
    }
  })

  /** What is in view, and where it stands in the list. */
  const inView = useRef<View | null>(null)
  /** A row `reveal` asked for, to scroll into view once it is drawn. */
  const revealing = useRef<string | null>(null)
  /** Placed for the first time since it mounted, and not drawn there yet. */
  const mounting = useRef(false)
  /** Each drawn row's height as last seen, and the observer that reports it. */
  const observer = useRef<RowObservation | null>(null)

  const look = useCallback(() => {
    inView.current = null
    const list = listRef.current
    if (!list) return
    const listRect = list.getBoundingClientRect()
    if (listRect.height === 0) return
    const { rows } = latest.current
    if (rows && rows.length > 0 && !mounting.current) {
      const key = `${scope}\u0000${rows[0]!.key}`
      rememberListHeight(key, rows.length, listRect.height)
    }
    const view = viewOf(scrollPortOf(list))
    const steps: StepInView[] = []
    let first: Element | null = null
    let top = 0
    for (const child of list.children) {
      if (!isDrawnRow(child, list)) continue
      const rect = child.getBoundingClientRect()
      if (rect.top >= view.bottom) break
      if (rect.bottom <= view.top) continue
      if (!first) {
        first = child
        top = rect.top
      }
      steps.push({
        key: (child as HTMLElement).dataset.stepKey!,
        at: rect.top - listRect.top,
      })
    }
    if (!first) return
    const above = standingAbove(list, first)
    inView.current = { steps, top, above, held: false }
  }, [listRef, scope])

  const update = useCallback(() => {
    const list = listRef.current
    const { rows, start, end, placed, heightOf, metrics } = latest.current
    if (!list || !rows || rows.length === 0) return
    const listRect = list.getBoundingClientRect()
    // Not laid out (a tab kept alive out of sight): nothing to place it by.
    if (listRect.height === 0) return
    const view = viewOf(scrollPortOf(list))
    const listTop = listRect.top + metrics.padTop
    const overscan = Math.max(MIN_OVERSCAN_PX, view.height * OVERSCAN_VIEWPORTS)
    const from = view.top - listTop - overscan
    const to = view.bottom - listTop + overscan
    const total = rows.length
    // Rows are counted from the ones drawn, where they stand, up and down. The
    // first of the list then stands at its top only as far as the heights of
    // the rows above are known.
    const head = headOf(latest.current)
    let first = -1
    let firstTop = 0
    let last = total
    let offset = head
    for (let i = 0; i < total; i++) {
      const height = heightOf(rows[i]!)
      if (first < 0 && (offset + height >= from || i === total - 1)) {
        first = i
        firstTop = offset
      }
      if (offset > to) {
        last = i
        break
      }
      offset += height + metrics.gap
    }
    if (last <= first) last = first + 1
    if (!placed) mounting.current = true
    look()
    if (placed && first === start && last === end) return
    let spacer = first > 0 ? firstTop - metrics.gap : 0
    // No room left for the rows above: they are put where their heights say,
    // and the view goes with them (below).
    if (spacer < 0) spacer = firstTop - head - metrics.gap
    setRange({
      start: first,
      end: last,
      total,
      before: spacer,
      keys: rows.slice(first, last).map((row) => row.key),
    })
  }, [listRef, look])

  // Once drawn: the row `reveal` asked for brought into view, or — when what
  // stands above the steps in view is not what it was — those steps kept where
  // they stood in the list.
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) {
      inView.current = null
      revealing.current = null
      return
    }
    const target = revealing.current
    if (target !== null && rows) {
      revealing.current = null
      inView.current = null
      rowElements(list, rows, start, end)
        .get(target)?.[0]
        ?.scrollIntoView({ block: "center" })
      return
    }
    if (mounting.current && placed && rows && rows.length > 0) {
      mounting.current = false
      const last = listHeights.get(`${scope}\u0000${rows[0]!.key}`)
      const height = list.getBoundingClientRect().height
      const short = last?.rows === rows.length ? last.height - height : 0
      if (gives && Math.abs(short) >= 0.5 && before + short >= 0) {
        inView.current = null
        setRange((range) => range && giveWay(range, -short))
        return
      }
    }
    const was = inView.current
    if (!was) return
    const first = drawnStep(list, was.steps[0]!.key)
    if (first && standingAbove(list, first) === was.above) return
    for (const { key, at } of was.steps) {
      const step = drawnStep(list, key)
      if (!step) continue
      const listRect = list.getBoundingClientRect()
      const port = scrollPortOf(list)
      if (listRect.height === 0 || !port || !holdsViewIn(port)) break
      const moved = step.getBoundingClientRect().top - listRect.top - at
      if (Math.abs(moved) < 0.5 || was.held) break
      // Taken in here, whatever part of it was a row growing.
      const sizes = observer.current?.sizes
      for (const element of sizes?.keys() ?? []) {
        if (isDrawnRow(element, list)) {
          sizes!.set(element, element.getBoundingClientRect().height)
        }
      }
      if (gives && before - moved >= 0) {
        was.held = true
        setRange((range) => range && giveWay(range, moved))
        return
      }
      moveView(port, moved)
      break
    }
    // Drawn whole from now on, the list has no window to keep in place.
    if (rows) look()
    else inView.current = null
  }, [listRef, scope, rows, start, end, before, placed, gives, look])

  // What the list is laid out with, once it is drawn and as it changes.
  const measureList = useCallback(() => {
    const list = listRef.current
    if (!list) return
    const rem =
      Number.parseFloat(getComputedStyle(document.documentElement).fontSize) ||
      DEFAULT_METRICS.rem
    const padTop = Number.parseFloat(getComputedStyle(list).paddingTop) || 0
    let gap = latest.current.metrics.gap
    for (const child of list.children) {
      if (!(child instanceof HTMLElement) || !child.previousElementSibling) {
        continue
      }
      const margin = Number.parseFloat(getComputedStyle(child).marginTop)
      if (Number.isFinite(margin) && margin > 0) {
        gap = margin
        break
      }
    }
    const width = list.clientWidth || DEFAULT_METRICS.width
    const next = { rem, gap, padTop, width }
    setMetrics((current) => (sameMetrics(current, next) ? current : next))
  }, [listRef])

  const windowed = rows !== null
  // Placed against the view before it is first painted: a list that mounts
  // with its end in view (the transcript jumping to its bottom) must not show
  // a frame of spacer there.
  useLayoutEffect(() => {
    if (!windowed) return
    // Measuring is what this is for: the list's layout, read once it is laid
    // out, before it is painted.
    measureList()
    update()
  }, [windowed, measureList, update])

  // A change of rows (one joining, a stretch drawn) is placed against the view
  // a frame later, once laid out.
  useEffect(() => {
    if (!windowed) return
    const frame = requestAnimationFrame(update)
    return () => cancelAnimationFrame(frame)
  }, [windowed, rows, start, end, update])

  // Scrolling and resizing move the view over the list.
  useEffect(() => {
    const list = listRef.current
    if (!windowed || !list) return
    const port = scrollPortOf(list)
    let frame: number | null = null
    const schedule = () => {
      if (frame !== null) return
      frame = requestAnimationFrame(() => {
        frame = null
        update()
      })
    }
    const scroller: HTMLElement | Window = port ?? globalThis.window
    scroller.addEventListener("scroll", schedule, { passive: true })
    const resize =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            measureList()
            schedule()
          })
    resize?.observe(list)
    if (port) resize?.observe(port)
    else globalThis.addEventListener("resize", schedule)
    return () => {
      scroller.removeEventListener("scroll", schedule)
      globalThis.removeEventListener("resize", schedule)
      resize?.disconnect()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [windowed, listRef, update, measureList])

  // Each drawn row's height, kept by its key; what a drawn row above the view
  // grows or shrinks by, the spacer gives or takes. Set up as the list is laid
  // out, so the rows it mounts with are observed without waiting for a commit.
  useLayoutEffect(() => {
    if (!windowed || typeof ResizeObserver === "undefined") return
    const sizes: RowObservation["sizes"] = new Map()
    const ro = new ResizeObserver((entries) => {
      const list = listRef.current
      const { rows, start, end, before, gives } = latest.current
      if (!list || !rows) return
      // Out of sight (a tab kept alive hidden): nothing is laid out, and
      // nothing is to be measured or moved. Shown again, its rows report
      // their sizes afresh rather than as having changed.
      if (list.getBoundingClientRect().height === 0) {
        for (const element of sizes.keys()) sizes.set(element, undefined)
        return
      }
      const port = scrollPortOf(list)
      const view = viewOf(port)
      const atBottom =
        !port || port.scrollHeight - port.scrollTop - port.clientHeight < 2
      const moves = !atBottom && !heldAbove(list, view)
      const changed: { rect: DOMRect; was: number | undefined }[] = []
      for (const entry of entries) {
        const element = entry.target
        if (!sizes.has(element)) continue
        // Gone with a stretch scrolled away: nothing of the view moved.
        if (!isDrawnRow(element, list)) {
          ro.unobserve(element)
          sizes.delete(element)
          continue
        }
        const rect = element.getBoundingClientRect()
        changed.push({ rect, was: sizes.get(element) })
        sizes.set(element, rect.height)
      }
      // Each row placed where it was before the batch — its top less what the
      // rows above it in the batch grew by — and made up for if its bottom was
      // above the view then: a row that grows down across the view's top
      // pushes what was in view down all the same, and one that a shrinking
      // row above has pulled up was not above the view for that.
      changed.sort((a, b) => a.rect.top - b.rect.top)
      let moved = 0
      let shift = 0
      for (const { rect, was } of changed) {
        if (was === undefined) continue
        const grew = rect.height - was
        if (moves && rect.top - shift + was <= view.top) moved += grew
        shift += grew
      }
      for (const [key, elements] of rowElements(list, rows, start, end)) {
        rememberHeight(`${scope}\u0000${key}`, extentOf(elements))
      }
      // virtua has moved the view for the reply already, if it ends in view
      // and the view scrolls down: what is in view is then where it was.
      const seen = inView.current
      const step = seen && drawnStep(list, seen.steps[0]!.key)
      const off = step ? step.getBoundingClientRect().top - seen.top : moved
      if (
        port &&
        Math.abs(moved) >= 0.5 &&
        Math.abs(off) >= Math.abs(moved) / 2 &&
        holdsViewIn(port)
      ) {
        if (gives && before - moved >= 0) {
          // At once, before the frame is painted.
          flushSync(() => setRange((range) => range && giveWay(range, moved)))
        } else {
          moveView(port, moved)
        }
      }
      look()
    })
    observer.current = { observer: ro, sizes }
    observeRows(listRef.current, observer.current)
    return () => {
      ro.disconnect()
      sizes.clear()
      observer.current = null
    }
  }, [windowed, listRef, scope, look])
  // Observe what each commit drew.
  useLayoutEffect(() => {
    observeRows(listRef.current, observer.current)
  })

  const reveal = useCallback((index: number, scroll = true) => {
    const { rows, heightOf, metrics } = latest.current
    if (!rows || index < 0 || index >= rows.length) return
    revealing.current = scroll ? rows[index]!.key : null
    inView.current = null
    const start = Math.max(0, index - REVEAL_ROWS)
    const end = Math.min(rows.length, index + REVEAL_ROWS + 1)
    let before = headOf(latest.current) - metrics.gap
    for (let i = 0; i < start; i++) before += heightOf(rows[i]!) + metrics.gap
    setRange({
      start,
      end,
      total: rows.length,
      before: start > 0 ? Math.max(0, before) : 0,
      keys: rows.slice(start, end).map((row) => row.key),
    })
  }, [])

  return { span, reveal }
}
