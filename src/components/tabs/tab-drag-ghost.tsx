"use client"

import { TabDropBadge } from "./tab-drop-badge"
import { TabDetachGhost, TabInsertMarker } from "./tab-detach-ghost"

/**
 * What a conversation tab drag shows outside the strip it started on,
 * mounted once for the window:
 *
 * - the card of a tab pulled off its strip, following the pointer anywhere
 *   in the window and saying what a release outside the window would do
 *   (`TabDetachGhost`);
 * - where a drop on another split group's strip would land
 *   (`TabInsertMarker`), with that group lit up by its own strip and view
 *   (the store's `tabDrag`, written only when the target changes);
 * - beside a tab still on its strip, what its drop would do: pin it, put it
 *   in a group (`TabDropBadge`).
 *
 * None of them re-renders while the pointer moves: the strip's drag
 * (`use-strip-drag`) moves them by transforms written straight to their
 * elements, and their content changes only when what they say does.
 *
 * Portals to <body>: ancestors animate with transforms, which would re-anchor
 * `position: fixed` to themselves instead of the viewport.
 *
 * Text-selection suppression during a drag is NOT here: it belongs to every
 * tab drag (within-group sorting, the unsplit strip), so the strip's drag
 * holds it (`use-strip-drag`).
 */
export function TabDragGhost() {
  return (
    <>
      <TabDetachGhost />
      <TabInsertMarker />
      <TabDropBadge />
    </>
  )
}
