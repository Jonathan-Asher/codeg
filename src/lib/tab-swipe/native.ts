/**
 * The desktop app's native side of the tab swipe (macOS,
 * `src-tauri/.../space_gestures.rs`): this window tells it where its
 * conversation column is, and hears back a sideways two-finger swipe that
 * starts there, with the trackpad's real phases. The events are the space
 * swipe's (`lib/space-swipe/native.ts`), under their own name.
 */

import { getShellTransport } from "@/lib/transport"
import {
  nativeSpaceGesturesPossible,
  type CssRect,
} from "@/lib/space-swipe/native"

/** Mirrored by `TAB_SWIPE_EVENT` in `space_gestures.rs`. */
export const TAB_SWIPE_EVENT = "space-gesture://tab-swipe"

let columnRegion: CssRect | null = null

/** Where this window last told the native side its conversation column is
 *  (for the swipe's trace line). */
export function lastNativeTabSwipeRegion(): CssRect | null {
  return columnRegion
}

/** Tell the native side where the conversation column is (null: none on
 *  screen). True when the native side reads the swipe for this window. */
export async function setNativeTabSwipeRegion(
  region: CssRect | null
): Promise<boolean> {
  if (!nativeSpaceGesturesPossible()) return false
  columnRegion = region
  try {
    const answer = await getShellTransport().call<{ native?: boolean }>(
      "set_tab_swipe_region",
      {
        region,
        viewportWidth: typeof window === "undefined" ? 0 : window.innerWidth,
      }
    )
    return answer?.native === true
  } catch {
    return false
  }
}
