"use client"

import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react"
import { useTabStore } from "@/contexts/tab-context"
import {
  chatDropTargetAt,
  markChatDropTarget,
  type ChatDropTarget,
} from "@/lib/chat-drop-target"
import { emitAttachSessionsToSession } from "@/lib/session-attachment-events"
import type { DbConversationSummary } from "@/lib/types"
import {
  clearSidebarSelection,
  isInSidebarMultiSelection,
  useSidebarSelectionStore,
} from "@/stores/sidebar-selection-store"
import { pinDropIndexAt, reorderedPinIds } from "./pinned-reorder"
import { sessionDragGhost } from "./session-drag-ghost"
import type {
  ConversationRow,
  SidebarRow,
} from "./sidebar-conversation-grouping"
import { sessionRowOfEvent } from "./use-sidebar-selection"

/**
 * Dragging session rows out of the sidebar into a chat, and pinned rows up and
 * down their section.
 *
 * Pointer events, not HTML5 drag-and-drop: in the desktop app a drag over the
 * webview is handed to Tauri's native drag-drop handler (the one that takes
 * files dropped into the composer), and WebKit then never delivers the
 * target-side `dragover` / `drop` to the page — only `dragstart` / `dragend`
 * arrive. Pointer events always reach the page, which is why the folder reorder
 * is built on them too.
 *
 * One press is one of two drags, by where the pointer is:
 *
 * - A **reference** drag mentions sessions in the chat they are dropped on: the
 *   whole selection when the row pressed is part of one, else that row's
 *   session. A label follows the pointer and the composer that would take them
 *   lights up; a drop anywhere else does nothing.
 * - A **reorder** moves a pinned row within the Pinned section, for as long as
 *   the pointer is over the sidebar. Outside it the same drag is a reference
 *   one, and back inside it reorders again. Several selected rows never
 *   reorder.
 *
 * A press only becomes a drag once it has moved, so a plain click still opens
 * the session, and the click that ends a drag is swallowed. Escape cancels.
 * Mouse and pen only: on touch the same gesture scrolls the list.
 *
 * Nothing renders while the pointer moves: the label and the highlight are
 * written straight to their elements, once a frame. The element around the list
 * holds the pointer meanwhile, so rows it passes neither light up nor open
 * their details, and a release outside the window still ends the drag.
 */

/** How far a press on a pinned row must travel vertically (px) to reorder. */
const REORDER_THRESHOLD_PX = 4
/** How far any press must travel to drag its session: a little more, as every
 *  row's click opens something and a click is rarely perfectly still. */
const DRAG_THRESHOLD_PX = 6

/** On the element around the list while a row is dragged (its cursor). */
export const ROW_DRAGGING_ATTR = "data-row-dragging"

/**
 * Whether the pointer left the sidebar for the rest of the window. Only
 * sideways, as the sidebar runs the window's full height, and only on the side
 * where there is a window: past its outer edge a row is still being reordered.
 */
export function isBesideSidebar(
  sidebar: { left: number; right: number },
  x: number,
  viewWidth: number
): boolean {
  return (
    (x > sidebar.right && sidebar.right < viewWidth) ||
    (x < sidebar.left && sidebar.left > 0)
  )
}

function swallow(event: MouseEvent) {
  event.stopPropagation()
  event.preventDefault()
}

/**
 * Swallow the click the browser fires right after the pointerup that ends a
 * drag, so the drop does not also open the conversation under the pointer. If
 * no click follows (a release outside the window), the listener is dropped on
 * the next task instead of eating a later, real click.
 */
function swallowNextClick() {
  window.addEventListener("click", swallow, { capture: true, once: true })
  setTimeout(() => window.removeEventListener("click", swallow, true), 0)
}

/** The same for a drag cancelled with the button still down: its click comes
 *  with the release. */
function swallowClickOfRelease() {
  const stop = () => {
    window.removeEventListener("pointerup", onUp, true)
    window.removeEventListener("pointerdown", stop, true)
  }
  const onUp = () => {
    stop()
    swallowNextClick()
  }
  window.addEventListener("pointerup", onUp, true)
  // A new press: the release was never seen.
  window.addEventListener("pointerdown", stop, true)
}

function preventDefault(event: Event) {
  event.preventDefault()
}

/** The pinned row being moved, and where it would land (null: nowhere, the
 *  pointer is off the sidebar). */
interface PinDrag {
  id: number
  dropIndex: number | null
}

interface Press {
  pointerId: number
  startX: number
  startY: number
  x: number
  y: number
  row: ConversationRow
  /** The element around the list. */
  surface: HTMLElement
  sidebar: Element
  /** "pressed" until it has moved enough to be a drag. */
  mode: "pressed" | "reorder" | "reference"
  canReorder: boolean
  sessions: readonly DbConversationSummary[]
  /** `sessions` is the selection, rather than the pressed row alone. */
  wholeSelection: boolean
  target: ChatDropTarget | null
  frame: number | null
}

export interface SidebarRowDragOptions {
  rowsRef: RefObject<readonly SidebarRow[]>
  /** The Pinned section's current order, top to bottom. */
  pinnedIds: readonly number[]
  /** Called once per finished drag that changes that order. */
  onCommitPinOrder: (orderedIds: number[]) => void
}

/** One list's row drag, outside React: a press, then a drag, driven by window
 *  listeners while it lasts. */
class RowDragController {
  private press: Press | null = null

  constructor(
    private readonly optionsRef: RefObject<SidebarRowDragOptions>,
    private readonly setPinDrag: (
      update: (current: PinDrag | null) => PinDrag | null
    ) => void
  ) {}

  onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || event.pointerType === "touch") return
    // A mouse is pressed once at a time: the last release went unseen.
    if (this.press) this.finish(false)
    const surface = event.currentTarget
    const hit = sessionRowOfEvent(
      event,
      this.optionsRef.current.rowsRef.current
    )
    if (!hit) return
    // The row's own controls (expand, pin, status) stay plain buttons. The row
    // body is a <button> as well — the one carrying `data-conversation-id` —
    // and that one is the drag handle.
    const control = (event.target as Element).closest(
      "button, a, input, textarea"
    )
    if (control && !control.hasAttribute("data-conversation-id")) return
    const { row } = hit
    this.press = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      row,
      surface,
      sidebar: surface.closest("aside") ?? surface,
      mode: "pressed",
      canReorder:
        row.pinned === true && !isInSidebarMultiSelection(row.conversation.id),
      sessions: [],
      wholeSelection: false,
      target: null,
      frame: null,
    }
    this.attach()
  }

  /** The list went away mid-drag: let go of everything. */
  dispose() {
    this.finish(false)
  }

  private onPointerMove = (event: PointerEvent) => {
    const press = this.press
    if (!press || event.pointerId !== press.pointerId) return
    // A mouse moving with no button down was released where the page could not
    // see it (another window, a native menu).
    if (event.pointerType === "mouse" && event.buttons === 0) {
      this.finish(false)
      return
    }
    press.x = event.clientX
    press.y = event.clientY
    const reorders = press.canReorder && !this.isBeside(press)
    if (press.mode === "pressed") {
      const dx = press.x - press.startX
      const dy = press.y - press.startY
      const moved = reorders
        ? Math.abs(dy) >= REORDER_THRESHOLD_PX
        : Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX
      if (!moved) return
      this.start(press)
    }
    this.setMode(press, reorders ? "reorder" : "reference")
    if (reorders) {
      const dropIndex = pinDropIndexAt(
        this.optionsRef.current.pinnedIds,
        press.y
      )
      this.showPinDrag({ id: press.row.conversation.id, dropIndex })
    } else {
      press.frame ??= requestAnimationFrame(this.draw)
    }
  }

  private isBeside(press: Press): boolean {
    return isBesideSidebar(
      press.sidebar.getBoundingClientRect(),
      press.x,
      window.innerWidth
    )
  }

  private start(press: Press) {
    const { id } = press.row.conversation
    const selection = useSidebarSelectionStore.getState()
    press.wholeSelection = selection.ids.has(id)
    press.sessions = press.wholeSelection
      ? selection.sessions
      : [press.row.conversation]
    press.surface.setAttribute(ROW_DRAGGING_ATTR, "")
    try {
      press.surface.setPointerCapture?.(press.pointerId)
    } catch {
      /* the pointer is gone */
    }
    document.addEventListener("selectstart", preventDefault, true)
    document.addEventListener("dragstart", preventDefault, true)
  }

  private setMode(press: Press, mode: "reorder" | "reference") {
    if (press.mode === mode) return
    press.mode = mode
    if (mode === "reference") {
      // A pinned row on its way out stays dimmed in its place.
      if (press.canReorder) {
        this.showPinDrag({ id: press.row.conversation.id, dropIndex: null })
      }
      sessionDragGhost.show(press.sessions, press.x, press.y)
    } else {
      this.leaveReference(press)
    }
  }

  private leaveReference(press: Press) {
    if (press.frame !== null) cancelAnimationFrame(press.frame)
    press.frame = null
    this.setTarget(press, null)
    sessionDragGhost.hide()
  }

  private showPinDrag(next: PinDrag | null) {
    this.setPinDrag((current) =>
      current?.id === next?.id && current?.dropIndex === next?.dropIndex
        ? current
        : next
    )
  }

  /** One frame of a reference drag. The hit test goes first, so it reads the
   *  layout the last frame left. */
  private draw = () => {
    const press = this.press
    if (!press) return
    press.frame = null
    this.setTarget(press, this.targetAt(press))
    sessionDragGhost.move(press.x, press.y)
  }

  private targetAt(press: Press): ChatDropTarget | null {
    return this.isBeside(press)
      ? chatDropTargetAt(press.x, press.y, press.target)
      : null
  }

  private setTarget(press: Press, target: ChatDropTarget | null) {
    if (press.target === target) return
    markChatDropTarget(press.target, target)
    press.target = target
    sessionDragGhost.over(target !== null)
  }

  private onPointerUp = (event: PointerEvent) => {
    const press = this.press
    if (!press || event.pointerId !== press.pointerId) return
    press.x = event.clientX
    press.y = event.clientY
    this.finish(true)
  }

  private onPointerCancel = (event: PointerEvent) => {
    if (event.pointerId === this.press?.pointerId) this.finish(false)
  }

  /** The press opened a menu (Ctrl-click on a Mac), or the window lost the
   *  focus: the release goes to whatever took over. */
  private onInterrupted = () => this.finish(false)

  private onKeyDown = (event: KeyboardEvent) => {
    const press = this.press
    if (event.key !== "Escape" || !press || press.mode === "pressed") return
    // This Escape ends the drag and nothing else: not the selection, nor a
    // turn or a panel.
    event.preventDefault()
    event.stopPropagation()
    // The button is still down: the list keeps the pointer until it is let go,
    // or a release over a frame in the chat would never reach this page.
    this.finish(false, true)
    swallowClickOfRelease()
  }

  /** The press is over; `released`: by letting go of the button, which drops
   *  what was dragged. */
  private finish(released: boolean, keepPointer = false) {
    const press = this.press
    if (!press) return
    this.press = null
    this.detach()
    if (press.mode === "pressed") return

    const { mode, surface, pointerId } = press
    const target =
      released && mode === "reference" ? this.targetAt(press) : null
    this.leaveReference(press)
    this.showPinDrag(null)
    document.removeEventListener("selectstart", preventDefault, true)
    document.removeEventListener("dragstart", preventDefault, true)
    surface.removeAttribute(ROW_DRAGGING_ATTR)
    if (!keepPointer && surface.hasPointerCapture?.(pointerId)) {
      surface.releasePointerCapture(pointerId)
    }
    if (!released) return
    swallowNextClick()
    if (mode === "reorder") this.dropPin(press)
    else if (target) this.dropOnChat(press, target)
  }

  private dropPin(press: Press) {
    const { pinnedIds, onCommitPinOrder } = this.optionsRef.current
    const index = pinDropIndexAt(pinnedIds, press.y)
    if (index === null) return
    const next = reorderedPinIds(pinnedIds, press.row.conversation.id, index)
    if (next) onCommitPinOrder(next)
  }

  private dropOnChat(press: Press, target: ChatDropTarget) {
    const accepted = emitAttachSessionsToSession({
      tabId: target.tabId,
      conversations: press.sessions,
      point: { x: press.x, y: press.y },
    })
    if (!accepted) return
    if (press.wholeSelection) clearSidebarSelection()
    // The pane it went to is the one he works in now, as after a click there.
    const { activeTabId, switchTab } = useTabStore.getState()
    if (activeTabId !== target.tabId) switchTab(target.tabId)
  }

  private attach() {
    window.addEventListener("pointermove", this.onPointerMove)
    window.addEventListener("pointerup", this.onPointerUp)
    window.addEventListener("pointercancel", this.onPointerCancel)
    window.addEventListener("contextmenu", this.onInterrupted, true)
    window.addEventListener("blur", this.onInterrupted)
    window.addEventListener("keydown", this.onKeyDown, true)
  }

  private detach() {
    window.removeEventListener("pointermove", this.onPointerMove)
    window.removeEventListener("pointerup", this.onPointerUp)
    window.removeEventListener("pointercancel", this.onPointerCancel)
    window.removeEventListener("contextmenu", this.onInterrupted, true)
    window.removeEventListener("blur", this.onInterrupted)
    window.removeEventListener("keydown", this.onKeyDown, true)
  }
}

export function useSidebarRowDrag(options: SidebarRowDragOptions) {
  const [pinDrag, setPinDrag] = useState<PinDrag | null>(null)
  // Read at event time, so the window listeners never act on a stale order.
  const optionsRef = useRef(options)
  useEffect(() => {
    optionsRef.current = options
  })
  const [controller] = useState(
    () => new RowDragController(optionsRef, setPinDrag)
  )
  useEffect(() => () => controller.dispose(), [controller])
  return {
    draggingPinId: pinDrag?.id ?? null,
    pinDropIndex: pinDrag?.dropIndex ?? null,
    onPointerDown: controller.onPointerDown,
  }
}
