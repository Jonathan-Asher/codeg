"use client"

import { useSyncExternalStore, type CSSProperties } from "react"
import { createPortal } from "react-dom"
import { FolderMinus, Layers, Pin, PinOff } from "lucide-react"

/**
 * What a tab drag on the strip would do on release, said next to the lifted
 * tab: pin it, unpin it, put it in a tab group or take it out of one. Shown
 * only while the drop would change one of those (a plain reorder speaks for
 * itself: its neighbours make room) — and for selected tabs dragged together,
 * how many go (`move`, or `count` beside what the drop does).
 *
 * The strip's drag drives it outside React (`tabDropBadge`): its content
 * changes only when what the drop would do changes, and it moves by a
 * transform written straight to its element every frame, so the drag never
 * re-renders anything for it. One for the whole window: one drag at a time.
 */
export interface TabDropBadgeContent {
  kind: "pin" | "unpin" | "join" | "leave" | "move"
  text: string
  /** The group's tint vars, for "join". */
  tint?: CSSProperties
  /** How many tabs the drop takes, when more than one. */
  count?: number
}

let content: TabDropBadgeContent | null = null
let position = { x: 0, y: 0 }
let element: HTMLDivElement | null = null
const listeners = new Set<() => void>()

function place() {
  if (element) {
    element.style.transform = `translate3d(${position.x}px, ${position.y}px, 0)`
  }
}

export const tabDropBadge = {
  set(next: TabDropBadgeContent | null) {
    if (
      next === content ||
      (next != null &&
        content != null &&
        next.kind === content.kind &&
        next.text === content.text &&
        next.tint === content.tint &&
        next.count === content.count)
    ) {
      return
    }
    content = next
    for (const listener of listeners) listener()
  },
  move(x: number, y: number) {
    position = { x: Math.round(x), y: Math.round(y) }
    place()
  },
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function TabDropBadge() {
  const shown = useSyncExternalStore(
    subscribe,
    () => content,
    () => null
  )
  if (!shown || typeof document === "undefined") return null
  const Icon =
    shown.kind === "pin"
      ? Pin
      : shown.kind === "unpin"
        ? PinOff
        : shown.kind === "move"
          ? Layers
          : FolderMinus
  return createPortal(
    <div
      ref={(node) => {
        element = node
        place()
      }}
      aria-hidden
      data-tab-drop-badge={shown.kind}
      className="pointer-events-none fixed top-0 left-0 z-[100] flex max-w-60 items-center gap-1.5 rounded-md border border-border bg-background/95 px-2 py-1 text-xs text-foreground shadow-md"
    >
      {shown.kind === "join" ? (
        <span
          className="manual-group-chip size-2.5 shrink-0 rounded-full"
          style={shown.tint}
        />
      ) : (
        <Icon className="size-3.5 shrink-0 text-primary" />
      )}
      <span className="truncate">{shown.text}</span>
      {shown.count != null && shown.count > 1 && (
        <span
          data-tab-drop-badge-count
          className="shrink-0 rounded-full bg-primary px-1.5 text-[0.625rem] leading-4 font-medium text-primary-foreground tabular-nums"
        >
          {shown.count}
        </span>
      )}
    </div>,
    document.body
  )
}
