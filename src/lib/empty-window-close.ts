/**
 * ⌘W in a workspace window that holds nothing but a New tab closes the window,
 * as a browser's does. ⌘W on any other tab closes that tab and keeps the
 * window: closing the last session leaves its New tab, and the next ⌘W closes
 * the window.
 *
 * "Nothing but a New tab" is the whole window: every conversation tab of every
 * folder and group (a session, a sub-agent's thread, a draft) and every file
 * or browser tab. The window holds at most one tab, an unsent draft — or none.
 *
 * Closing goes through the window's own close, the one its close button and
 * ⇧⌘W use: `main` follows its close preference (to the tray, quit, or ask), a
 * remote or extra window closes, and either way it leaves the windows the next
 * launch reopens.
 *
 * The New tab's unsent text is never dropped silently. A primary window
 * (`main`, a remote server's window) keeps its tabs while it is closed, so the
 * draft and its text are there when it is opened again; an extra window's tabs
 * go with it, so with text in its New tab, the window asks first.
 */

import { currentTabSet } from "@/lib/workspace-window"
import { isBlankDraft, isDraftTab, useTabStore } from "@/stores/tab-store"
import type { TabItem } from "@/stores/tab-store"

/** What ⌘W does to the window: close it, ask first, or leave it (`null`). */
export type EmptyWindowClose = "close" | "ask" | null

type WindowTab = Pick<TabItem, "kind" | "conversationId">

/**
 * Decide for a window holding `tabs` (its conversation tabs, all of them) and
 * `fileTabCount` file or browser tabs. `isBlank` tells a draft with nothing in
 * its composer; `keepsTabs` is a window whose tabs survive its close.
 */
export function emptyWindowClose<T extends WindowTab>(
  tabs: readonly T[],
  fileTabCount: number,
  isBlank: (tab: T) => boolean,
  keepsTabs: boolean
): EmptyWindowClose {
  if (fileTabCount > 0 || tabs.length > 1) return null
  const [only] = tabs
  if (!only) return "close"
  if (!isDraftTab(only)) return null
  return keepsTabs || isBlank(only) ? "close" : "ask"
}

/** {@link emptyWindowClose} for this window, as it is now. */
export function currentEmptyWindowClose(
  fileTabCount: number
): EmptyWindowClose {
  return emptyWindowClose(
    useTabStore.getState().rawTabs,
    fileTabCount,
    isBlankDraft,
    // A space's tabs outlive the window (they are the server's); a window's
    // own untitled set goes with it.
    currentTabSet().kind !== "loose"
  )
}

export interface CloseWindowPrompt {
  title: string
  message: string
  confirm: string
  cancel: string
}

/**
 * Ask whether to close the window and lose the New tab's unsent text. A sheet
 * on the window (the dialog plugin); `false` when it cannot be shown, so the
 * text is kept rather than lost unasked.
 */
export async function askToCloseWindow(
  prompt: CloseWindowPrompt
): Promise<boolean> {
  try {
    const { ask } = await import("@tauri-apps/plugin-dialog")
    return await ask(prompt.message, {
      title: prompt.title,
      kind: "warning",
      okLabel: prompt.confirm,
      cancelLabel: prompt.cancel,
    })
  } catch (err) {
    console.warn("[empty-window-close] could not ask:", err)
    return false
  }
}
