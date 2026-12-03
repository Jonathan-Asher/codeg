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

function TabDragGhostChip() {
  const drag = useTabStore((s) => s.tabDrag)
  if (!drag || (drag.overGroupId == null && drag.splitOver == null)) {
    return null
  }
  return createPortal(
    <div
      aria-hidden
      className="pointer-events-none fixed z-[100] flex max-w-56 items-center rounded-md border border-border bg-background/95 px-2.5 py-1 text-xs text-foreground shadow-md"
      style={{ left: drag.x + 10, top: drag.y + 12 }}
    >
      <span className="truncate">{drag.title}</span>
    </div>,
    document.body
  )
}
