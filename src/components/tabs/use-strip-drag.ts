"use client"

import { useEffect, useRef, useState, type RefObject } from "react"
import type { PointerEvent as ReactPointerEvent } from "react"
import { flushSync } from "react-dom"
import {
  planRunDrag,
  planTabDrag,
  slotShifts,
  type RunDragPlan,
  type SlotBox,
  type StripDragRules,
  type StripSlot,
  type TabDragPlan,
} from "@/lib/tab-strip-drag"
import {
  isOutsideViewport,
  isOutsideWindow,
  tabTearOffHandler,
  type TabTearOffPreview,
  type TabTearOffRequest,
} from "@/lib/tab-tear-off"
import {
  collapseShifts,
  isDetachedAt,
  prefersReducedMotion,
  type StripBand,
} from "@/lib/tab-strip-detach"
import {
  startTabDragTrace,
  type TabDragEnd,
  type TabDragResult,
  type TabDragTrace,
} from "@/lib/tab-drag-trace"
import { tabDropBadge, type TabDropBadgeContent } from "./tab-drop-badge"
import { tabDetachGhost, type TabDetachGhostContent } from "./tab-detach-ghost"

/**
 * Dragging on the conversation tab strip: a tab, or a group's chip with the
 * group's tabs.
 *
 * Built for smoothness in WebKit: the pointer only records where it is, and
 * one animation frame at a time moves the lifted slots and the neighbours
 * making room, by transforms written straight to their elements. Nothing is
 * measured during the drag (every slot's box is read once, when it starts),
 * no state is written and nothing re-renders until the drop, which is one
 * store write; the slots then glide from where they were to where the new
 * order puts them (FLIP).
 *
 * Where a drop lands is the planner's (`lib/tab-strip-drag`); what it means is
 * the strip's (`onDrop`). Outside the strip the drag is the strip's
 * `external` targets (another split group's strip, a view to split); outside
 * the WINDOW it is the tear-off handler's (`lib/tab-tear-off`), when one is
 * registered.
 *
 * Pulled clearly off the strip (about a tab's height above or below it, past
 * either end, out of the window: `lib/tab-strip-detach`), the lifted slots
 * leave it, the way a browser detaches a tab: a card of them follows the
 * pointer anywhere in the window (`tab-detach-ghost`, from `ghostOf`) while
 * they wait unseen and the strip closes up behind them; back near the strip,
 * they return to it and reorder again. The card says what a release outside
 * the window would do (the tear-off handler's `preview`). A drop that takes
 * them elsewhere leaves their slots empty until they are gone.
 *
 * A tab lifted with others selected (`alongWith`) takes them along: they stay
 * in place, dimmed, while it moves, and the drop (or the tear-off) gets them
 * all. The lifted tab alone is planned; the strip puts the rest beside it.
 *
 * In the desktop app a frame never waits on the app: "outside the window" is
 * read from the pointer against the viewport measured at the start, the
 * tear-off handler is asked once each time the pointer goes past the edge,
 * and the app itself is asked only on the drop. A drag also always ends —
 * on the release, and when the release cannot have been seen: the window
 * losing focus or being hidden, the strip losing the pointer, a move with the
 * button already up, a new press. Every drag writes one summary line to the
 * app's log (`lib/tab-drag-trace`).
 */

export type StripLift =
  | { kind: "tab" }
  | { kind: "run"; runKind: "manual" | "auto"; count: number }

export interface StripDragModel {
  slots: readonly StripSlot[]
  rules: StripDragRules
  /** What a press on slot `index` lifts; null: it doesn't drag. */
  liftAt: (index: number) => StripLift | null
  /** The other slots a TAB lifted at `index` takes along (the tabs selected
   *  with it), by index; null or empty: it goes alone. */
  alongWith?: (index: number) => readonly number[] | null
}

export type StripDrop =
  | {
      kind: "tab"
      slot: StripSlot
      rest: StripSlot[]
      plan: TabDragPlan
      /** The selected tabs dragged with it, in strip order (still among
       *  `rest`); empty for a tab on its own. */
      along: StripSlot[]
    }
  | {
      kind: "run"
      slot: StripSlot
      runKind: "manual" | "auto"
      count: number
      rest: StripSlot[]
      plan: RunDragPlan
    }

/** What a drag lifted: a tab (with the tabs selected along with it), or a
 *  group's chip with the group's tabs. */
export interface StripLifted {
  kind: "tab" | "run"
  slot: StripSlot
  /** The slots lifted (a run's chip and tabs). */
  count: number
  along: readonly StripSlot[]
}

/** Something outside the strip a lifted tab can be dropped on. */
export interface StripExternalTargets<T> {
  /** What is under the pointer, or null. Called once a frame while the
   *  pointer is off the strip (inside the window), before the frame writes
   *  anything, so a hit test reads the layout the last frame left. */
  resolve: (slot: StripSlot, clientX: number, clientY: number) => T | null
  /** Every frame off the strip (inside the window), with what `resolve`
   *  found; once with null when the pointer leaves that area. It must not
   *  write a store every frame: only when the target changes. */
  move: (
    slot: StripSlot,
    clientX: number,
    clientY: number,
    target: T | null
  ) => void
  drop: (slot: StripSlot, clientX: number, clientY: number, target: T) => void
  /** The drag ended (dropped anywhere, or cancelled). */
  end: () => void
}

export interface StripDragOptions<T> {
  stripRef: RefObject<HTMLDivElement | null>
  /** Read when a drag starts: the strip as rendered. */
  getModel: () => StripDragModel
  isCoarsePointer: boolean
  /** A drop that changes something; it must write the store at once (it runs
   *  inside `flushSync`, so the slots can glide to their new places). */
  onDrop: (drop: StripDrop) => void
  /** A press on a slot that doesn't drag was pulled sideways (once per
   *  press): say why. */
  onBlockedPress?: (slot: StripSlot) => void
  /** What the drop would do, for the badge beside the lifted tab. */
  describe?: (drop: StripDrop) => TabDropBadgeContent | null
  external?: StripExternalTargets<T>
  /** The card the lifted slots show once they leave the strip, asked once
   *  each time they do. Null (or omitted): they stay on the strip, faded,
   *  while the pointer is off it. */
  ghostOf?: (lifted: StripLifted) => TabDetachGhostContent | null
  /** What a drop outside the window would hand the tear-off handler. */
  tearOffRequest?: (
    drop: StripLifted,
    point: {
      clientX: number
      clientY: number
      screenX: number
      screenY: number
    }
  ) => TabTearOffRequest | null
}

/** A mouse press must travel this far before it lifts anything. */
const MOUSE_SLOP_PX = 4
/** A press on a tab that doesn't drag must travel this far sideways before
 *  the strip says why. */
const BLOCKED_SLOP_PX = 12
/** A touch lifts after a still press this long… */
const LONG_PRESS_MS = 400
/** …moving less than this meanwhile (more is a scroll). */
const TOUCH_SLOP_PX = 10
/** How far past where it may go a lifted slot still follows the pointer. */
const EDGE_GIVE_PX = 16
/** Near the strip's ends a drag scrolls it, up to this fast (px a frame). */
const AUTOSCROLL_EDGE_PX = 36
const AUTOSCROLL_MAX_PX = 18
const SHIFT_TRANSITION = "transform 160ms cubic-bezier(0.2, 0, 0, 1)"
const SETTLE_TRANSITION = "transform 180ms cubic-bezier(0.2, 0, 0, 1)"
const FADE_IN_TRANSITION = "opacity 140ms ease-out"
const SETTLE_MS = 200
/** A tab's height when the strip could not be measured. */
const FALLBACK_TAB_PX = 32
/** Slots a drop handed to another window stay empty at most this long; the
 *  window normally takes them well before. */
const HANDOFF_HOLD_MS = 4000

interface Press {
  pointerId: number
  pointerType: string
  slotKey: string
  startX: number
  startY: number
  x: number
  y: number
  screenX: number
  screenY: number
  longPress: ReturnType<typeof setTimeout> | null
  touchGuard: (() => void) | null
  drag: Drag | null
}

interface Drag {
  model: StripDragModel
  from: number
  count: number
  lift: StripLift
  /** The slots taken along (see `StripDragModel.alongWith`). */
  along: number[]
  els: HTMLElement[]
  boxes: SlotBox[]
  liftedLeft: number
  liftedWidth: number
  stripLeft: number
  stripRight: number
  stripTop: number
  stripBottom: number
  /** Where the strip's visible row ends (its pinned buttons start). */
  visibleRight: number
  /** The window's viewport when the drag started: "outside the window" is
   *  read against it, so a frame reads nothing from the window. */
  viewWidth: number
  viewHeight: number
  /** The strip and the lifted tab's height, for leaving it and coming back
   *  (`lib/tab-strip-detach`). */
  band: StripBand
  /** Where the pointer holds the lifted slot, from its top left corner: the
   *  card is held at the same spot. */
  grab: { x: number; y: number }
  /** How the other slots close up while the lifted ones are off the strip. */
  collapse: number[]
  /** The slots that leave the strip with it (lifted and taken along). */
  leaving: number[]
  /** The system asks for less motion: neighbours jump instead of gliding. */
  reducedMotion: boolean
  /** The strip's tail (the new-tab button), which follows the strip closing
   *  up when the strip doesn't scroll (it is pinned to the edge when it
   *  does), by `tailCollapse`; `tailShift` is where it is now. */
  tail: HTMLElement | null
  tailCollapse: number
  tailShift: number
  startContentX: number
  shifts: number[]
  translate: number
  /** Off the strip (see `lib/tab-strip-detach`). */
  offStrip: boolean
  /** Off the strip with its card out: the lifted slots wait unseen. */
  ghost: boolean
  outside: boolean
  /** Over the window, off the strip: the external targets are live. */
  overExternal: boolean
  tearOff: boolean
  /** What the tear-off handler said about this excursion past the window's
   *  edge (null: not asked yet, or back inside). */
  canLeave: boolean | null
  /** What it was asked with (once per excursion). */
  tearOffBase: TabTearOffRequest | null
  external: unknown | null
  lastDrop: StripDrop | null
  blocked: boolean
  raf: number | null
  trace: TabDragTrace
}

/** Slots a drop took elsewhere, waiting to be gone (see `handOff`). */
interface HandOff {
  leaving: HTMLElement[]
  /** The rest of the strip (its tail too), kept closed up meanwhile. */
  others: HTMLElement[]
  reducedMotion: boolean
  timer: ReturnType<typeof setTimeout> | null
  observer: MutationObserver | null
}

const now = () =>
  typeof performance !== "undefined" ? performance.now() : Date.now()

function isEditable(target: EventTarget | null): boolean {
  const el = target as Element | null
  return !!el?.closest?.(
    "input, textarea, select, [contenteditable=''], [contenteditable='true'], [data-no-strip-drag]"
  )
}

function preventSelect(event: Event) {
  event.preventDefault()
}

/** Swallow the click a drag's release would otherwise make on the strip (a
 *  touch's synthetic one included): it comes in the same task as the
 *  release, so the next one off the strip, or later, is left alone. */
function suppressNextClick(strip: HTMLElement | null) {
  const swallow = (event: MouseEvent) => {
    window.removeEventListener("click", swallow, true)
    if (!strip || !(event.target instanceof Node)) return
    if (!strip.contains(event.target)) return
    event.stopPropagation()
    event.preventDefault()
  }
  window.addEventListener("click", swallow, true)
  window.setTimeout(() => window.removeEventListener("click", swallow, true), 0)
}

/**
 * One strip's drag, outside React: a press, then (past the slop, or after a
 * long touch) a drag, driven by window listeners while it lasts.
 */
class StripDragController<T> {
  private press: Press | null = null
  private settleTimer: ReturnType<typeof setTimeout> | null = null
  /** Slots waiting to drop what the drag set inline (`settleLater`). */
  private readonly settling = new Set<HTMLElement>()
  /** Slots a drop took elsewhere, kept unseen until they are gone. */
  private handOffState: HandOff | null = null

  constructor(private readonly optionsRef: RefObject<StripDragOptions<T>>) {}

  private get opts(): StripDragOptions<T> {
    return this.optionsRef.current
  }

  // ── Frame ────────────────────────────────────────────────────────────────
  private plan(drag: Drag, left: number): StripDrop {
    const { slots, rules } = drag.model
    const slot = slots[drag.from]
    const rest = [
      ...slots.slice(0, drag.from),
      ...slots.slice(drag.from + drag.count),
    ]
    if (drag.lift.kind === "tab") {
      return {
        kind: "tab",
        slot,
        rest,
        plan: planTabDrag(slots, drag.boxes, drag.from, left, rules),
        along: drag.along.map((i) => slots[i]),
      }
    }
    return {
      kind: "run",
      slot,
      runKind: drag.lift.runKind,
      count: drag.count,
      rest,
      plan: planRunDrag(
        slots,
        drag.boxes,
        drag.from,
        drag.count,
        left,
        drag.lift.runKind,
        rules.free
      ),
    }
  }

  private frame = () => {
    const press = this.press
    const drag = press?.drag
    const strip = this.opts.stripRef.current
    if (!press || !drag || !strip) return
    drag.raf = null
    const began = now()
    try {
      this.draw(press, drag, strip)
    } finally {
      drag.trace.work(now() - began)
    }
  }

  private lifted(drag: Drag): StripLifted {
    return {
      kind: drag.lift.kind === "tab" ? "tab" : "run",
      slot: drag.model.slots[drag.from],
      count: drag.count,
      along: drag.along.map((i) => drag.model.slots[i]),
    }
  }

  /** What a drop outside the window would hand the tear-off handler, at the
   *  pointer's current position. */
  private tearOffRequest(press: Press, drag: Drag): TabTearOffRequest | null {
    const build = this.opts.tearOffRequest
    if (!build) return null
    return build(this.lifted(drag), {
      clientX: press.x,
      clientY: press.y,
      screenX: press.screenX,
      screenY: press.screenY,
    })
  }

  private draw(press: Press, drag: Drag, strip: HTMLDivElement) {
    const opts = this.opts
    const { x, y } = press
    const outside = isOutsideWindow(x, y, drag.viewWidth, drag.viewHeight)
    // Off the strip: pulled clearly above or below it, past either end (a
    // split group beside it has its own strip at the same height), or out of
    // the window; back on it only once near it again (`lib/tab-strip-detach`).
    const offStrip = outside || isDetachedAt(drag.offStrip, drag.band, x, y)
    if (offStrip !== drag.offStrip) this.setOffStrip(drag, offStrip)
    const ghost = drag.ghost

    // Off the strip, over the window: what is under the pointer (another
    // split group, a view to split). Hit-tested before this frame writes
    // anything, so it reads the layout the last frame left instead of forcing
    // a style pass over what was just moved. A tab with others selected
    // stays on its strip (or leaves the window with them).
    const slot = drag.model.slots[drag.from]
    const external = opts.external
    const overExternal =
      offStrip &&
      !outside &&
      drag.lift.kind === "tab" &&
      drag.along.length === 0 &&
      external != null
    const target = overExternal ? external.resolve(slot, x, y) : null

    // Near an end of a strip that scrolls, scroll it.
    let scroll = strip.scrollLeft
    let scrolling = false
    if (!offStrip && strip.scrollWidth > strip.clientWidth + 1) {
      const lo = drag.stripLeft + AUTOSCROLL_EDGE_PX
      const hi = drag.visibleRight - AUTOSCROLL_EDGE_PX
      const v =
        x < lo
          ? -Math.min(AUTOSCROLL_MAX_PX, (lo - x) / 2 + 2)
          : x > hi
            ? Math.min(AUTOSCROLL_MAX_PX, (x - hi) / 2 + 2)
            : 0
      if (v !== 0) {
        strip.scrollLeft = scroll + v
        scrolling = strip.scrollLeft !== scroll
        scroll = strip.scrollLeft
      }
    }

    const contentX = x - drag.stripLeft + scroll
    const wanted = drag.liftedLeft + (contentX - drag.startContentX)
    const n = drag.boxes.length
    const stripStart = drag.boxes[0]?.left ?? 0
    const stripEnd =
      n > 0 ? drag.boxes[n - 1].left + drag.boxes[n - 1].width : stripStart
    let drop: StripDrop | null = null
    let shownLeft: number
    if (offStrip) {
      shownLeft = Math.min(
        Math.max(wanted, stripStart),
        stripEnd - drag.liftedWidth
      )
    } else {
      drop = this.plan(drag, wanted)
      shownLeft = Math.min(
        Math.max(wanted, drop.plan.minLeft - EDGE_GIVE_PX),
        drop.plan.maxLeft + EDGE_GIVE_PX
      )
    }
    drag.lastDrop = drop

    // The lifted slots follow the pointer along the strip; off it their card
    // does, and they wait unseen in their own place.
    const translate = ghost
      ? 0
      : Math.round((shownLeft - drag.liftedLeft) * 2) / 2
    if (translate !== drag.translate) {
      drag.translate = translate
      for (let i = drag.from; i < drag.from + drag.count; i++) {
        drag.els[i].style.transform =
          translate === 0 ? "" : `translate3d(${translate}px, 0, 0)`
      }
    }
    // The rest make room where it would land, or close up behind the card.
    const shifts = ghost
      ? drag.collapse
      : drop && drop.plan.changed
        ? slotShifts(
            n,
            drag.from,
            drag.count,
            drop.kind === "tab" ? drop.plan.target.gap : drop.plan.gap,
            drag.liftedWidth
          )
        : null
    for (let i = 0; i < n; i++) {
      if (i >= drag.from && i < drag.from + drag.count) continue
      const shift = shifts ? shifts[i] : 0
      if (shift === drag.shifts[i]) continue
      drag.shifts[i] = shift
      drag.els[i].style.transform =
        shift === 0 ? "" : `translate3d(${shift}px, 0, 0)`
    }
    const tailShift = ghost ? drag.tailCollapse : 0
    if (drag.tail && tailShift !== drag.tailShift) {
      drag.tailShift = tailShift
      drag.tail.style.transform =
        tailShift === 0 ? "" : `translate3d(${tailShift}px, 0, 0)`
    }
    const blocked = drop?.kind === "tab" && drop.plan.blocked
    if (blocked !== drag.blocked) {
      drag.blocked = blocked
      const el = drag.els[drag.from]
      if (blocked) el.setAttribute("data-drag-blocked", "true")
      else el.removeAttribute("data-drag-blocked")
    }
    const liftedOpacity = ghost ? "0" : offStrip ? "0.55" : ""
    for (let i = drag.from; i < drag.from + drag.count; i++) {
      if (drag.els[i].style.opacity !== liftedOpacity) {
        drag.els[i].style.opacity = liftedOpacity
      }
    }
    // The tabs taken along leave with it (dimmed where they wait otherwise).
    const alongOpacity = ghost ? "0" : ""
    for (const i of drag.along) {
      if (drag.els[i].style.opacity !== alongOpacity) {
        drag.els[i].style.opacity = alongOpacity
      }
    }

    // What the drop would do, beside the lifted tab (and, with others
    // selected, how many go).
    const badge =
      drop && (drop.plan.changed || drag.along.length > 0) && opts.describe
        ? opts.describe(drop)
        : null
    tabDropBadge.set(badge)
    if (badge) {
      tabDropBadge.move(
        drag.stripLeft - scroll + shownLeft + 6,
        drag.stripBottom + 4
      )
    }

    // Off the strip, over the window: the other targets.
    if (overExternal) {
      drag.external = target
      external.move(slot, x, y, target)
    } else if (drag.overExternal) {
      drag.external = null
      external?.move(slot, x, y, null)
    }
    drag.overExternal = overExternal

    // Out of the window: the tear-off handler, once past the edge's margin.
    // It is asked whether the tabs may leave once per trip out there, follows
    // the pointer only if it wants to (`move`), and says what a release would
    // do for the card (`preview`).
    const handler = tabTearOffHandler()
    let tearOff = false
    let preview: TabTearOffPreview | null = null
    if (
      outside &&
      handler &&
      opts.tearOffRequest &&
      isOutsideViewport(x, y, drag.viewWidth, drag.viewHeight)
    ) {
      if (drag.canLeave == null) {
        drag.tearOffBase = this.tearOffRequest(press, drag)
        drag.canLeave =
          drag.tearOffBase != null &&
          (handler.accepts?.(drag.tearOffBase) ?? true)
      }
      tearOff = drag.canLeave
      const base = drag.tearOffBase
      if (tearOff && base && (handler.move || (ghost && handler.preview))) {
        const request: TabTearOffRequest = {
          ...base,
          clientX: x,
          clientY: y,
          screenX: press.screenX,
          screenY: press.screenY,
        }
        handler.move?.(request)
        if (ghost) preview = handler.preview?.(request) ?? null
      }
    } else {
      drag.canLeave = null
      drag.tearOffBase = null
    }
    if (!tearOff && drag.tearOff) handler?.cancel?.()
    drag.tearOff = tearOff
    drag.outside = outside

    // The card: where the pointer is (inside the window), what a release
    // out of it would do.
    if (ghost) {
      tabDetachGhost.move(x, y, drag.viewWidth, drag.viewHeight)
      tabDetachGhost.badge(preview)
    }

    if (scrolling) drag.raf = requestAnimationFrame(this.frame)
  }

  /** The lifted slots leave the strip (their card takes over, the strip
   *  closes up), or come back to it. */
  private setOffStrip(drag: Drag, offStrip: boolean) {
    drag.offStrip = offStrip
    if (!offStrip) {
      if (drag.ghost) tabDetachGhost.hide()
      drag.ghost = false
      return
    }
    drag.trace.detach()
    let content: TabDetachGhostContent | null = null
    try {
      content = this.opts.ghostOf?.(this.lifted(drag)) ?? null
    } catch (err) {
      console.error("[tab-strip] the dragged tab's card failed:", err)
    }
    // No card: they stay on the strip, faded, while the pointer is off it.
    if (!content) return
    drag.ghost = true
    tabDetachGhost.show(content, drag.grab)
  }

  private schedule() {
    const drag = this.press?.drag
    if (!drag || drag.raf != null) return
    drag.raf = requestAnimationFrame(this.frame)
  }

  // ── End ──────────────────────────────────────────────────────────────────
  private clearInline(els: Iterable<HTMLElement>) {
    for (const el of els) {
      el.style.transition = ""
      el.style.zIndex = ""
      el.style.willChange = ""
      el.style.opacity = ""
      el.removeAttribute("data-strip-lifted")
      el.removeAttribute("data-drag-blocked")
      el.removeAttribute("data-strip-along")
    }
  }

  /** Once they have glided home, the slots drop what the drag set inline. */
  private settleLater(els: Iterable<HTMLElement>) {
    for (const el of els) this.settling.add(el)
    if (this.settleTimer) clearTimeout(this.settleTimer)
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null
      const done = [...this.settling]
      this.settling.clear()
      this.clearInline(done)
    }, SETTLE_MS)
  }

  /** Everything back to where it rests (a slot coming back from off the
   *  strip fading in). */
  private putBack(drag: Drag) {
    for (const el of drag.els) {
      el.style.transition = drag.reducedMotion
        ? "none"
        : el.style.opacity === "0"
          ? `${SETTLE_TRANSITION}, ${FADE_IN_TRANSITION}`
          : SETTLE_TRANSITION
      el.style.transform = ""
      el.style.opacity = ""
    }
    const tail = this.resetTail(drag)
    this.settleLater(tail ? [...drag.els, tail] : drag.els)
  }

  /** The strip's tail (the new-tab button) back to where it rests. */
  private resetTail(drag: Drag): HTMLElement | null {
    const tail = drag.tail
    if (!tail) return null
    if (drag.tailShift !== 0) {
      drag.tailShift = 0
      tail.style.transition = drag.reducedMotion ? "none" : SETTLE_TRANSITION
      tail.style.transform = ""
    }
    return tail
  }

  /**
   * A drop took the slots that left the strip elsewhere (another split
   * group, another window): they stay unseen and the strip stays closed up
   * behind them until they are gone from it, the way a torn-off tab's place
   * is gone at once. When they go, the rest drop their offsets in the same
   * frame the layout catches up, so nothing moves on screen. If they stay
   * instead (the handler says so; nothing took them within
   * `HANDOFF_HOLD_MS`, or a settle's time when there is nothing to wait
   * on), they come back as from any other drop.
   */
  private handOff(drag: Drag, outcome: void | Promise<boolean>) {
    this.endHandOff("cancel")
    const strip = this.opts.stripRef.current
    const leaving = drag.ghost ? drag.leaving.map((i) => drag.els[i]) : []
    if (leaving.length === 0 || !strip) {
      this.putBack(drag)
      return
    }
    const left = new Set(leaving)
    const others = drag.els.filter((el) => !left.has(el))
    if (drag.tail) others.push(drag.tail)
    // Unseen and no longer lifted, in their own place.
    for (const el of leaving) {
      el.style.transition = "none"
      el.style.transform = ""
      el.style.zIndex = ""
      el.style.willChange = ""
      el.removeAttribute("data-strip-lifted")
      el.removeAttribute("data-drag-blocked")
      el.removeAttribute("data-strip-along")
    }
    const state: HandOff = {
      leaving,
      others,
      reducedMotion: drag.reducedMotion,
      timer: null,
      observer: null,
    }
    this.handOffState = state
    if (typeof MutationObserver !== "undefined") {
      state.observer = new MutationObserver(() => {
        if (leaving.every((el) => !el.isConnected)) {
          this.endHandOff("gone", state)
        }
      })
      state.observer.observe(strip, { childList: true })
    }
    state.timer = setTimeout(
      () => this.endHandOff("stayed", state),
      outcome ? HANDOFF_HOLD_MS : SETTLE_MS
    )
    if (outcome) {
      outcome.then(
        (moved) => {
          if (!moved) this.endHandOff("stayed", state)
        },
        () => this.endHandOff("stayed", state)
      )
    }
  }

  private endHandOff(
    how: "gone" | "stayed" | "cancel",
    which: HandOff | null = this.handOffState
  ) {
    const state = this.handOffState
    if (!state || state !== which) return
    this.handOffState = null
    state.observer?.disconnect()
    if (state.timer) clearTimeout(state.timer)
    if (how === "cancel") return
    if (how === "gone") {
      // The layout has closed up by itself: the offsets go at once.
      for (const el of state.others) {
        el.style.transition = "none"
        el.style.transform = ""
      }
      this.settleLater(state.others)
      return
    }
    // They stayed: back to where they rest, fading in.
    for (const el of state.others) {
      el.style.transition = state.reducedMotion ? "none" : SETTLE_TRANSITION
      el.style.transform = ""
    }
    for (const el of state.leaving) {
      el.style.transition = state.reducedMotion ? "none" : FADE_IN_TRANSITION
      el.style.opacity = ""
    }
    this.settleLater([...state.others, ...state.leaving])
  }

  /** Commit, then let every slot glide from where it is shown to where the
   *  new order puts it. A commit that throws still leaves the strip at
   *  rest. */
  private commitWithGlide(drag: Drag, commit: () => void) {
    const strip = this.opts.stripRef.current
    if (!strip) {
      this.putBack(drag)
      commit()
      return
    }
    const before = new Map<string, number>()
    for (const el of strip.querySelectorAll<HTMLElement>("[data-strip-slot]")) {
      before.set(el.dataset.stripSlot ?? "", el.getBoundingClientRect().left)
    }
    try {
      flushSync(commit)
    } catch (err) {
      this.putBack(drag)
      throw err
    }
    const els = Array.from(
      strip.querySelectorAll<HTMLElement>("[data-strip-slot]")
    )
    for (const el of els) {
      el.style.transition = "none"
      el.style.transform = ""
      el.style.opacity = ""
    }
    const moved: HTMLElement[] = []
    for (const el of els) {
      const was = before.get(el.dataset.stripSlot ?? "")
      if (was == null) continue
      const dx = was - el.getBoundingClientRect().left
      if (Math.abs(dx) < 0.5) continue
      el.style.transform = `translate3d(${dx}px, 0, 0)`
      moved.push(el)
    }
    if (moved.length > 0) {
      // Start the glide from the inverted spot.
      void strip.offsetWidth
      for (const el of moved) {
        el.style.transition = SETTLE_TRANSITION
        el.style.transform = ""
      }
    }
    const tail = this.resetTail(drag)
    this.settleLater(tail ? [...drag.els, ...els, tail] : [...drag.els, ...els])
  }

  /**
   * End the press: `commit` for a release (the drop happens where it was
   * let go), not for a cancel. Everything the drag set up is undone first,
   * so whatever the drop then does (or throws), nothing stays lifted, the
   * listeners are gone and the next press starts afresh.
   */
  private finish(commit: boolean, end: TabDragEnd) {
    const press = this.press
    if (!press) return
    const drag = press.drag
    const releasedAt = now()
    if (drag) {
      drag.trace.release(end)
      // The release's own position counts, whatever frame is pending.
      if (drag.raf != null) cancelAnimationFrame(drag.raf)
      drag.raf = null
      if (commit) {
        try {
          this.frame()
        } catch (err) {
          console.error("[tab-strip] the release's frame failed:", err)
          commit = false
        }
      }
      if (drag.raf != null) cancelAnimationFrame(drag.raf)
      drag.raf = null
    }
    this.press = null
    this.detach()
    if (press.longPress) clearTimeout(press.longPress)
    press.touchGuard?.()
    if (!drag) return
    const strip = this.opts.stripRef.current
    tabDropBadge.set(null)
    tabDetachGhost.hide()
    document.removeEventListener("selectstart", preventSelect, true)
    if (strip) {
      strip.removeAttribute("data-strip-dragging")
      try {
        if (strip.hasPointerCapture?.(press.pointerId)) {
          strip.releasePointerCapture(press.pointerId)
        }
      } catch {
        /* already released */
      }
    }
    // The tabs taken along are no longer waiting: undimmed before they glide.
    for (const i of drag.along) drag.els[i].removeAttribute("data-strip-along")
    if (commit) suppressNextClick(strip)
    let result: TabDragResult = "back"
    try {
      result = this.drop(press, drag, commit)
    } finally {
      drag.trace.dropped(result, now() - releasedAt)
    }
  }

  /** What the release does, once the drag is torn down. */
  private drop(press: Press, drag: Drag, commit: boolean): TabDragResult {
    const opts = this.opts
    const slot = drag.model.slots[drag.from]
    const handler = tabTearOffHandler()
    if (commit && drag.tearOff && handler && opts.tearOffRequest) {
      // Out of the window: the tear-off handler's (see `lib/tab-tear-off`).
      const request = this.tearOffRequest(press, drag)
      if (!request) {
        this.putBack(drag)
        endExternal(opts)
        return "back"
      }
      endExternal(opts)
      let outcome: void | Promise<boolean> = undefined
      try {
        outcome = handler.drop(request)
      } finally {
        this.handOff(drag, outcome)
      }
      return "tear-off"
    }
    if (drag.tearOff) handler?.cancel?.()
    if (commit && drag.external != null && opts.external) {
      const target = drag.external as T
      this.handOff(drag, undefined)
      try {
        opts.external.drop(slot, press.x, press.y, target)
      } finally {
        endExternal(opts)
      }
      return "external"
    }
    endExternal(opts)
    const drop = commit && !drag.offStrip ? drag.lastDrop : null
    // Tabs taken along gather by the lifted one even where it started.
    if (
      drop &&
      (drop.plan.changed || (drop.kind === "tab" && drop.along.length > 0))
    ) {
      this.commitWithGlide(drag, () => opts.onDrop(drop))
      return "reorder"
    }
    this.putBack(drag)
    return "back"
  }

  // ── Start ────────────────────────────────────────────────────────────────
  private start(): boolean {
    const press = this.press
    const opts = this.opts
    const strip = opts.stripRef.current
    if (!press || !strip) return false
    const model = opts.getModel()
    const from = model.slots.findIndex((slot) => slot.key === press.slotKey)
    const lift = from >= 0 ? model.liftAt(from) : null
    if (!lift) return false
    const count = lift.kind === "run" ? lift.count : 1
    const along =
      lift.kind === "tab"
        ? (model.alongWith?.(from) ?? []).filter(
            (i) => i !== from && i >= 0 && i < model.slots.length
          )
        : []
    const byKey = new Map<string, HTMLElement>()
    for (const el of strip.querySelectorAll<HTMLElement>("[data-strip-slot]")) {
      byKey.set(el.dataset.stripSlot ?? "", el)
    }
    const els: HTMLElement[] = []
    for (const slot of model.slots) {
      const el = byKey.get(slot.key)
      if (!el) return false
      els.push(el)
    }
    // Every box, once: nothing is measured again until the drop.
    const stripRect = strip.getBoundingClientRect()
    const scroll = strip.scrollLeft
    const rects = els.map((el) => el.getBoundingClientRect())
    const boxes = rects.map((r) => ({
      left: r.left - stripRect.left + scroll,
      width: r.width,
    }))
    const liftedRect = rects[from]
    const tail = strip.querySelector<HTMLElement>("[data-strip-tail]")
    const visibleRight = tail
      ? Math.min(tail.getBoundingClientRect().left, stripRect.right)
      : stripRect.right
    let liftedWidth = 0
    for (let i = from; i < from + count; i++) liftedWidth += boxes[i].width
    if (this.settleTimer) {
      clearTimeout(this.settleTimer)
      this.settleTimer = null
    }
    this.settling.clear()
    this.endHandOff("cancel")
    const reducedMotion = prefersReducedMotion()
    els.forEach((el, i) => {
      const lifted = i >= from && i < from + count
      el.style.transform = ""
      el.style.opacity = ""
      if (lifted) {
        el.style.transition = "none"
        el.style.zIndex = "40"
        el.style.willChange = "transform"
        el.setAttribute("data-strip-lifted", "")
      } else {
        // Less motion: the neighbours jump to make room (or close up).
        el.style.transition = reducedMotion ? "none" : SHIFT_TRANSITION
        el.style.zIndex = ""
      }
    })
    for (const i of along) els[i].setAttribute("data-strip-along", "")
    const leaving: number[] = []
    for (let i = from; i < from + count; i++) leaving.push(i)
    leaving.push(...along)
    // The tail follows the strip closing up, unless it is pinned to the
    // edge of a strip that scrolls.
    let gone = 0
    for (const i of leaving) gone += boxes[i].width
    const tailCollapse =
      tail && strip.scrollWidth <= strip.clientWidth + 1 ? -gone : 0
    if (tail) {
      tail.style.transition = reducedMotion ? "none" : SHIFT_TRANSITION
      tail.style.transform = ""
    }
    press.drag = {
      model,
      from,
      count,
      lift,
      along,
      els,
      boxes,
      liftedLeft: boxes[from].left,
      liftedWidth,
      stripLeft: stripRect.left,
      stripRight: stripRect.right,
      stripTop: stripRect.top,
      stripBottom: stripRect.bottom,
      visibleRight,
      viewWidth: window.innerWidth,
      viewHeight: window.innerHeight,
      band: {
        left: stripRect.left,
        right: stripRect.right,
        top: stripRect.top,
        bottom: stripRect.bottom,
        tabHeight: liftedRect.height || stripRect.height || FALLBACK_TAB_PX,
      },
      grab: {
        x: press.startX - liftedRect.left,
        y: press.startY - liftedRect.top,
      },
      collapse: collapseShifts(
        boxes.map((box) => box.width),
        new Set(leaving)
      ),
      leaving,
      reducedMotion,
      tail,
      tailCollapse,
      tailShift: 0,
      startContentX: press.startX - stripRect.left + scroll,
      shifts: new Array<number>(els.length).fill(0),
      translate: 0,
      offStrip: false,
      ghost: false,
      outside: false,
      overExternal: false,
      tearOff: false,
      canLeave: null,
      tearOffBase: null,
      external: null,
      lastDrop: null,
      blocked: false,
      raf: null,
      trace: startTabDragTrace({ slots: model.slots.length }),
    }
    strip.setAttribute("data-strip-dragging", "")
    try {
      strip.setPointerCapture?.(press.pointerId)
    } catch {
      /* the pointer is gone */
    }
    document.addEventListener("selectstart", preventSelect, true)
    window.getSelection?.()?.removeAllRanges()
    this.schedule()
    return true
  }

  // ── Pointer ──────────────────────────────────────────────────────────────
  private onPointerMove = (event: PointerEvent) => {
    const press = this.press
    if (!press || event.pointerId !== press.pointerId) return
    // A mouse moving with no button down was released where this page could
    // not see it (another window, a menu, a native drag took the release):
    // the press is over, wherever it was.
    if (press.pointerType === "mouse" && event.buttons === 0) {
      this.finish(false, "released")
      return
    }
    press.x = event.clientX
    press.y = event.clientY
    press.screenX = event.screenX
    press.screenY = event.screenY
    if (press.drag) {
      press.drag.trace.move()
      this.schedule()
      return
    }
    const dx = event.clientX - press.startX
    const dy = event.clientY - press.startY
    if (press.pointerType !== "mouse") {
      // Moving before the long press is up: a scroll, not a drag.
      if (Math.hypot(dx, dy) > TOUCH_SLOP_PX) this.finish(false, "cancel")
      return
    }
    if (Math.hypot(dx, dy) < MOUSE_SLOP_PX) return
    if (this.start()) return
    // It doesn't drag: once pulled far enough sideways, say why.
    if (Math.abs(dx) >= BLOCKED_SLOP_PX) {
      const opts = this.opts
      const slot = opts.getModel().slots.find((s) => s.key === press.slotKey)
      this.finish(false, "cancel")
      if (slot) opts.onBlockedPress?.(slot)
    }
  }

  private onPointerUp = (event: PointerEvent) => {
    const press = this.press
    if (!press || event.pointerId !== press.pointerId) return
    press.x = event.clientX
    press.y = event.clientY
    this.finish(true, "up")
  }

  private onPointerCancel = (event: PointerEvent) => {
    const press = this.press
    if (!press || event.pointerId !== press.pointerId) return
    this.finish(false, "cancel")
  }

  /** The strip lost the pointer mid-drag (its release went unseen, or
   *  something took the capture): the drag cannot go on reliably. A release
   *  the strip saw has ended the press before this arrives. */
  private onLostCapture = (event: PointerEvent) => {
    const press = this.press
    if (!press?.drag || event.pointerId !== press.pointerId) return
    if (event.target !== this.opts.stripRef.current) return
    this.finish(false, "lost-capture")
  }

  private onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !this.press?.drag) return
    event.preventDefault()
    event.stopPropagation()
    this.finish(false, "escape")
  }

  /** A press anywhere while this one is open: a mouse is pressed once at a
   *  time, so this one's release went unseen. (Listened to from the press
   *  on, so the press itself never sees its own event here.) */
  private onAnyPointerDown = (event: PointerEvent) => {
    const press = this.press
    if (!press) return
    if (
      (event.pointerType || "mouse") === "mouse" ||
      event.pointerId === press.pointerId
    ) {
      this.finish(false, "stale")
    }
  }

  /** The window lost focus: its release may go to whatever took it. */
  private onBlur = () => {
    if (this.press) this.finish(false, "blur")
  }

  private onVisibilityChange = () => {
    if (this.press && document.visibilityState === "hidden") {
      this.finish(false, "hidden")
    }
  }

  private attach() {
    window.addEventListener("pointerdown", this.onAnyPointerDown, true)
    window.addEventListener("pointermove", this.onPointerMove, true)
    window.addEventListener("pointerup", this.onPointerUp, true)
    window.addEventListener("pointercancel", this.onPointerCancel, true)
    window.addEventListener("lostpointercapture", this.onLostCapture, true)
    window.addEventListener("keydown", this.onKeyDown, true)
    window.addEventListener("blur", this.onBlur)
    document.addEventListener("visibilitychange", this.onVisibilityChange)
  }

  private detach() {
    window.removeEventListener("pointerdown", this.onAnyPointerDown, true)
    window.removeEventListener("pointermove", this.onPointerMove, true)
    window.removeEventListener("pointerup", this.onPointerUp, true)
    window.removeEventListener("pointercancel", this.onPointerCancel, true)
    window.removeEventListener("lostpointercapture", this.onLostCapture, true)
    window.removeEventListener("keydown", this.onKeyDown, true)
    window.removeEventListener("blur", this.onBlur)
    document.removeEventListener("visibilitychange", this.onVisibilityChange)
  }

  /** A touch held still: keep the page from scrolling while it waits and
   *  while it drags (the pointer would be cancelled by a scroll). */
  private guardTouch(press: Press): () => void {
    const onTouchMove = (event: TouchEvent) => {
      if (this.press !== press) return
      if (!press.drag) {
        const touch = event.touches[0]
        if (
          touch &&
          Math.hypot(
            touch.clientX - press.startX,
            touch.clientY - press.startY
          ) > TOUCH_SLOP_PX
        ) {
          return
        }
      }
      if (event.cancelable) event.preventDefault()
    }
    window.addEventListener("touchmove", onTouchMove, {
      capture: true,
      passive: false,
    })
    return () => window.removeEventListener("touchmove", onTouchMove, true)
  }

  onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    const pointerType = event.pointerType || "mouse"
    if (this.press) {
      // A mouse is pressed once at a time, so a new press means the last
      // one's release went unseen: let go of it. A second finger is ignored.
      if (pointerType !== "mouse" && event.pointerId !== this.press.pointerId) {
        return
      }
      this.finish(false, "stale")
    }
    if (event.button !== 0) return
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
      return
    }
    if (isEditable(event.target)) return
    const strip = this.opts.stripRef.current
    const slotEl = (event.target as Element | null)?.closest?.(
      "[data-strip-slot]"
    )
    if (!strip || !slotEl || !strip.contains(slotEl)) return
    const slotKey = slotEl.getAttribute("data-strip-slot")
    if (!slotKey) return
    const touch = pointerType !== "mouse"
    if (touch && !this.opts.isCoarsePointer) return
    const press: Press = {
      pointerId: event.pointerId,
      pointerType,
      slotKey,
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      screenX: event.screenX,
      screenY: event.screenY,
      longPress: null,
      touchGuard: null,
      drag: null,
    }
    this.press = press
    this.attach()
    if (touch) {
      press.touchGuard = this.guardTouch(press)
      press.longPress = setTimeout(() => {
        press.longPress = null
        if (this.press !== press) return
        if (!this.start()) this.finish(false, "cancel")
      }, LONG_PRESS_MS)
    }
  }

  /** The strip went away mid-drag: let go of everything. */
  dispose() {
    if (this.press) this.finish(false, "unmount")
    if (this.settleTimer) clearTimeout(this.settleTimer)
    this.settleTimer = null
    this.settling.clear()
    this.endHandOff("cancel")
  }
}

function endExternal<T>(opts: StripDragOptions<T>) {
  try {
    opts.external?.end()
  } catch (err) {
    console.error("[tab-strip] ending the drag's external targets failed:", err)
  }
}

export function useStripDrag<T>(options: StripDragOptions<T>) {
  const optionsRef = useRef(options)
  useEffect(() => {
    optionsRef.current = options
  })
  const [controller] = useState(() => new StripDragController<T>(optionsRef))
  useEffect(() => () => controller.dispose(), [controller])
  return { onPointerDown: controller.onPointerDown }
}
