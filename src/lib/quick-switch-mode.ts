import { create } from "zustand"

/**
 * Which way the ⌘K switcher is open. `replace` is its "switch this tab" mode
 * (its own shortcut): Enter loads the picked session into the tab in front
 * instead of following the "When you open a session" rule. `splitTabId` is
 * its "split with…" mode (the tab menu's item and its own shortcut): the
 * picked session opens in the second pane of that tab. Set by whatever opens
 * it and back to the plain mode whenever it closes.
 */
interface QuickSwitchModeState {
  replace: boolean
  splitTabId: string | null
}

export const useQuickSwitchMode = create<QuickSwitchModeState>(() => ({
  replace: false,
  splitTabId: null,
}))

export function setQuickSwitchReplaceMode(replace: boolean): void {
  const state = useQuickSwitchMode.getState()
  if (state.replace === replace && (!replace || state.splitTabId == null)) {
    return
  }
  // One mode at a time.
  useQuickSwitchMode.setState(
    replace ? { replace, splitTabId: null } : { replace }
  )
}

export function isQuickSwitchReplaceMode(): boolean {
  return useQuickSwitchMode.getState().replace
}

/** The "split with…" mode for the tab `tabId`, or back out of it (null). */
export function setQuickSwitchSplitTab(tabId: string | null): void {
  const state = useQuickSwitchMode.getState()
  if (state.splitTabId === tabId && (tabId == null || !state.replace)) return
  useQuickSwitchMode.setState(
    tabId != null ? { splitTabId: tabId, replace: false } : { splitTabId: null }
  )
}

export function quickSwitchSplitTab(): string | null {
  return useQuickSwitchMode.getState().splitTabId
}

/** Back to the plain switcher. */
export function resetQuickSwitchMode(): void {
  const state = useQuickSwitchMode.getState()
  if (!state.replace && state.splitTabId == null) return
  useQuickSwitchMode.setState({ replace: false, splitTabId: null })
}
