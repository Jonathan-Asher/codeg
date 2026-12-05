"use client"

import { createPortal } from "react-dom"
import { useTabStore } from "@/contexts/tab-context"
import { TabDropBadge } from "./tab-drop-badge"

/**
 * Floating chip that follows the pointer while a conversation tab is dragged
 * over ANOTHER split group, or over a view it would split (`splitOver`). The
 * dragged tab itself stays inside its own strip (see `use-strip-drag`), so
 * this ghost is the only visual that crosses group boundaries — it appears
 * exactly while a foreign drop target is live, alongside that target's
 * highlight. Mounted once for the window, it also hosts the badge saying what
 * a drop on the strip would do (`TabDropBadge`).
 *
 * Its content comes from the store (`tabDrag`, written only when the target
 * changes); its position does not: the strip's drag moves it every frame by a
 * transform written straight to its element (`moveTabDragGhost`), so
 * following the pointer re-renders nothing.
 *
 * Portal to <body>: ancestors animate with transforms, which would re-anchor
 * `position: fixed` to themselves instead of the viewport.
 *
 * Text-selection suppression during a drag is NOT here: it belongs to every tab
 * drag (within-group sorting, the unsplit strip), not just the cross-group ones
 * that produce a ghost, so the strip's drag holds it (`use-strip-drag`).
 */
export function TabDragGhost() {
  return (
    <>
      <TabDragGhostChip />
      <TabDropBadge />
    </>
  )
}

/** Offset of the chip from the pointer. */
const GHOST_OFFSET = { x: 10, y: 12 }

let ghostPosition = { x: 0, y: 0 }
let ghostElement: HTMLDivElement | null = null

function placeGhost() {
  if (!ghostElement) return
  ghostElement.style.transform = `translate3d(${
    ghostPosition.x + GHOST_OFFSET.x
  }px, ${ghostPosition.y + GHOST_OFFSET.y}px, 0)`
}

/** Where the pointer is, for the chip (client coordinates). Cheap enough to
 *  call every frame: one transform, nothing rendered. */
export function moveTabDragGhost(x: number, y: number): void {
  const nx = Math.round(x)
  const ny = Math.round(y)
  if (nx === ghostPosition.x && ny === ghostPosition.y) return
  ghostPosition = { x: nx, y: ny }
  placeGhost()
}

function TabDragGhostChip() {
  const drag = useTabStore((s) => s.tabDrag)
  if (!drag || (drag.overGroupId == null && drag.splitOver == null)) {
    return null
  }
  return createPortal(
    <div
      ref={(node) => {
        ghostElement = node
        placeGhost()
      }}
      aria-hidden
      data-tab-drag-ghost=""
      className="pointer-events-none fixed top-0 left-0 z-[100] flex max-w-56 items-center rounded-md border border-border bg-background/95 px-2.5 py-1 text-xs text-foreground shadow-md"
    >
      <span className="truncate">{drag.title}</span>
    </div>,
    document.body
  )
}
