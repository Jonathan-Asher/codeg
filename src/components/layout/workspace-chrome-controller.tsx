"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { openSettingsWindow } from "@/lib/api"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useIsActiveChatMode } from "@/hooks/use-is-active-chat-mode"
import { useSidebarContext } from "@/contexts/sidebar-context"
import { useAuxPanelActions } from "@/contexts/aux-panel-context"
import { useTerminalContext } from "@/contexts/terminal-context"
import { useTabActions, useTabStore } from "@/contexts/tab-context"
import {
  useWorkspaceActions,
  useWorkspaceFileTabs,
  useWorkspaceView,
  type WorkspacePane,
} from "@/contexts/workspace-context"
import { useWorkbenchRoute } from "@/contexts/workbench-route-context"
import {
  useSearchDialog,
  useSearchDialogSetter,
} from "@/contexts/search-dialog-context"
import { useShortcutSettings } from "@/hooks/use-shortcut-settings"
import {
  isConversationDeleted,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import { popClosedTab } from "@/lib/closed-tab-stack"
<<<<<<< HEAD
import { useArrangedTabs } from "@/hooks/use-arranged-tabs"
import { shownTabs } from "@/lib/tab-arrangement"
import { useTabArrangeStore } from "@/stores/tab-arrangement-store"
import { stepConversationTab, tabStepPreviewId } from "@/stores/tab-step-store"
import {
  isTerminalCtrlPress,
=======
import { isAssistantsPageCurrent } from "@/lib/assistants-page"
import {
  assistantShortcutFromEvent,
>>>>>>> upstream/main
  matchShortcutEvent,
  numberedSpaceIndexFromEvent,
  numberedTabIndexFromEvent,
  pickNumberedTabId,
  tabHistoryStepFromEvent,
  withoutCtrlBindings,
} from "@/lib/keyboard-shortcuts"
import { tabHistoryKey, writeTabHistory } from "@/lib/tab-history"
import {
  TAB_HISTORY_MENU_EVENT,
  setTabHistoryStepHandler,
  tabViewIdAt,
  type TabHistoryMenuPayload,
  type TabHistoryPoint,
} from "@/lib/tab-history-step"
import { browserGoBack, browserGoForward } from "@/lib/browser/browser-api"
import { browserTabBackendId } from "@/lib/file-tab-id"
import { stepSpace, switchSpaceByIndex } from "@/lib/space-switch-registry"
import {
  CLOSE_SHORTCUT_EVENT,
  closeShortcutOrigin,
  tabShortcutTarget,
  workspacePaneOf,
  type CloseShortcutPayload,
} from "@/lib/menu-close-shortcut"
import { getCurrentWindowLabel } from "@/lib/browser/window-label"
import { closeCurrentWindow } from "@/lib/platform"
import { getShellTransport, isDesktop } from "@/lib/transport"
import {
  askToCloseWindow,
  currentEmptyWindowClose,
} from "@/lib/empty-window-close"
import { SearchCommandDialog } from "@/components/conversations/search-command-dialog"
import {
  splitTabFocusTarget,
  useVisibleConversationTabs,
} from "@/stores/tab-store"
import {
  shownSplitTabs,
  splitTabHostOf,
  withoutSplitPartners,
} from "@/lib/split-tabs"
import { WorkspaceFolderDialog } from "@/components/layout/workspace-folder-dialog"
import { armQuickSwitchTypeahead } from "@/lib/quick-switch-typeahead"
import { markQuickSwitchKey } from "@/lib/quick-switch-perf"
import {
  isQuickSwitchReplaceMode,
  quickSwitchSplitTab,
  resetQuickSwitchMode,
  setQuickSwitchReplaceMode,
  setQuickSwitchSplitTab,
} from "@/lib/quick-switch-mode"

/** The search dialog, bound to the shared open-state. */
function SearchDialogHost() {
  const { open, setOpen } = useSearchDialog()
  return <SearchCommandDialog open={open} onOpenChange={setOpen} />
}

/**
 * Headless owner of the workspace's global keyboard shortcuts and the two
 * dialogs the shortcuts summon (search, remote directory browser). These used
 * to live in the full-width `FolderTitleBar`; with the desktop title bar removed
 * (its buttons relocated into per-column edge clusters), this component keeps
 * the shortcuts + dialogs alive on BOTH desktop and mobile, independent of any
 * visible bar. Renders no visible chrome — only the dialogs.
 */
export function WorkspaceChromeController() {
  const { activeFolder } = useActiveFolder()
  const isChatMode = useIsActiveChatMode()
  const { toggle } = useSidebarContext()
  const { toggle: toggleAuxPanel } = useAuxPanelActions()
  const { toggle: toggleTerminal } = useTerminalContext()
  const {
    openNewConversationTab,
    openTab,
    switchTab,
    closeTab,
    closeSelectedTabs,
  } = useTabActions()
  const tabs = useVisibleConversationTabs()
  const activeTabId = useTabStore((s) => s.activeTabId)
  // A split tab is one strip entry, its first pane: the walk steps over the
  // second, and lands on the pane that last had the focus.
  const splitTabs = useTabStore((s) => s.splitTabs)
  const shownSplit = useMemo(
    () => shownSplitTabs(splitTabs, new Set(tabs.map((tab) => tab.id))),
    [splitTabs, tabs]
  )
  const stripTabs = useMemo(
    () => withoutSplitPartners(tabs, shownSplit),
    [tabs, shownSplit]
  )
  const activeEntryId = splitTabHostOf(shownSplit, activeTabId) ?? activeTabId
  // Tab switching walks the strip as displayed: grouped or sorted, with
  // collapsed groups folded away (`shownTabs`), not the manual order behind it.
  const { arranged: navArranged, shown: navTabs } = useArrangedTabs(
    stripTabs,
    activeEntryId
  )
  // Tab-close/navigation shortcuts used to live in the visible tab strips.
  // Mobile no longer mounts those strips, so this always-mounted controller now
  // owns them too (see the keydown handler below).
  const { mode, activePane, filesMaximized, conversationMaximized } =
    useWorkspaceView()
  const { activeFileTabId, fileTabs, allFileTabs } = useWorkspaceFileTabs()
  // Every folder's, not just the strip's: they are all in this window.
  const windowFileTabCount = (allFileTabs ?? fileTabs).length
  const {
    closeFileTab,
    closeAllFileTabs,
    switchFileTab,
    openFilePreview,
    openBrowserTab,
    setActivePane,
  } = useWorkspaceActions()
  const { openConversations } = useWorkbenchRoute()
  const { shortcuts: allShortcuts } = useShortcutSettings()
  // What a Ctrl press in the terminal sees: the bindings that hold Ctrl stand
  // aside, so ^C, ^1 and the rest reach the shell (`isTerminalCtrlPress`).
  const terminalCtrlShortcuts = useMemo(
    () => withoutCtrlBindings(allShortcuts),
    [allShortcuts]
  )
  // Search open-state is shared (see search-dialog-context): the trigger lives
  // in the sidebar, but this always-mounted controller owns the dialog and the
  // ⌘K shortcut so search works even when the sidebar is collapsed. Only the
  // setter here: opening must not re-render this controller (the dialog host
  // below is the one place that reads the state).
  const setSearchOpen = useSearchDialogSetter()
  const [browserOpen, setBrowserOpen] = useState(false)

  // One dialog on every platform: it owns directory selection *and* the
  // follow-up step that links other folders into the new workspace, so the
  // native picker can't be a separate path that skips half the flow.
  const handleOpenFolder = useCallback(() => setBrowserOpen(true), [])

  const handleOpenSettings = useCallback(() => {
    openSettingsWindow().catch((err) => {
      console.error("[WorkspaceChromeController] failed to open settings:", err)
    })
  }, [])

  // With nothing left in the window but a New tab (or no tab at all), ⌘W
  // closes the window, as a browser's does — through the window's own close,
  // so `main` follows its close preference and the window leaves the set the
  // next launch reopens. Unsent text in an extra window's New tab, which goes
  // with the window, is asked about first (see `empty-window-close`). False
  // when the window holds more, or cannot close itself (a browser tab).
  const tabsT = useTranslations("Folder.tabs")
  const closeWindowIfEmpty = useCallback((): boolean => {
    if (!isDesktop()) return false
    const decision = currentEmptyWindowClose(windowFileTabCount)
    if (decision == null) return false
    if (decision === "close") {
      void closeCurrentWindow()
      return true
    }
    void askToCloseWindow({
      title: tabsT("closeWindowUnsentTitle"),
      message: tabsT("closeWindowUnsentMessage"),
      confirm: tabsT("closeWindowUnsentConfirm"),
      cancel: tabsT("closeWindowUnsentCancel"),
    }).then((confirmed) => {
      if (confirmed) void closeCurrentWindow()
    })
    return true
  }, [tabsT, windowFileTabCount])

  // Close the current tab of the strip that belongs to `pane`: a conversation
  // (or new-chat) tab, or a file / built-in browser tab in the file pane.
  // False when there is none. Closing the last session leaves the New tab
  // closing it with the mouse leaves; ⌘W on that New tab, with nothing else
  // in the window, closes the window (`closeWindowIfEmpty`).
  const closeCurrentTab = useCallback(
    (pane: WorkspacePane): boolean => {
      const target = tabShortcutTarget(
        mode,
        pane,
        filesMaximized,
        conversationMaximized
      )
      if (target.conversation) {
        // Tabs selected together on the strip (Shift/⌘-click) close as one.
        if (closeSelectedTabs()) return true
        if (closeWindowIfEmpty()) return true
        if (!activeTabId) return false
        closeTab(activeTabId)
        return true
      }
      if (target.files) {
        if (!activeFileTabId) return closeWindowIfEmpty()
        closeFileTab(activeFileTabId)
        return true
      }
      return false
    },
    [
      activeFileTabId,
      activeTabId,
      closeFileTab,
      closeSelectedTabs,
      closeTab,
      closeWindowIfEmpty,
      conversationMaximized,
      filesMaximized,
      mode,
    ]
  )

  // ⌘W the macOS app menu caught (see `menu-close-shortcut`): pressed where
  // the listener below cannot hear it — inside an iframe, a browser page, an
  // HTML document view — or let through by it (close-tab bound elsewhere).
  // The first kind is routed as if it had been pressed at the element that
  // stands for that spot, the rest to the active pane. ⌘W closes one tab, and
  // the window only once it holds nothing but a New tab; with no tab there and
  // more in the window, nothing happens (closing the window outright is the
  // close_window shortcut, Shift+⌘W by default).
  const handleMenuClose = useCallback(
    (payload: CloseShortcutPayload) => {
      const origin = closeShortcutOrigin(payload.surfaceTabId)
      // A surface this document does not show: nothing here is safe to close.
      if (origin.kind === "unknown") return
      let pane = activePane
      const pressedIn =
        origin.kind === "element" ? workspacePaneOf(origin.element) : null
      if (pressedIn) {
        pane = pressedIn
        // What a click there would have done (see the pane handlers in the
        // workspace layout): a page gives the workspace no pointer or focus
        // event of its own. It also routes the next ⌘W, which arrives with
        // no view holding the keyboard once this page has closed. Never into
        // a column the other one is maximized over.
        const covered =
          pressedIn === "files" ? conversationMaximized : filesMaximized
        if (mode === "fusion" && !covered) {
          setActivePane(pressedIn)
        }
      }
      closeCurrentTab(pane)
    },
    [
      activePane,
      closeCurrentTab,
      conversationMaximized,
      filesMaximized,
      mode,
      setActivePane,
    ]
  )
  const handleMenuCloseRef = useRef(handleMenuClose)
  useEffect(() => {
    handleMenuCloseRef.current = handleMenuClose
  }, [handleMenuClose])
  useEffect(() => {
    if (!isDesktop()) return
    let disposed = false
    let unsubscribe: (() => void) | null = null
    // This app's own backend — the menu is local even in a window whose
    // workspace is on a remote server.
    getShellTransport()
      .subscribe<CloseShortcutPayload>(CLOSE_SHORTCUT_EVENT, (payload) => {
        if (payload.window !== getCurrentWindowLabel()) return
        handleMenuCloseRef.current(payload)
      })
      .then((fn) => {
        if (disposed) fn()
        else unsubscribe = fn
      })
      .catch((err) => {
        console.error("[WorkspaceChromeController] ⌘W listener failed:", err)
      })
    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [])

  // Back / forward where the user is: the tab under `at` (a mouse button),
  // else the pane in front — a conversation tab's sessions, a built-in
  // browser tab's pages. False when nothing moved.
  const stepTabHistoryHere = useCallback(
    (direction: -1 | 1, at?: TabHistoryPoint, paneHint?: WorkspacePane) => {
      let pane = paneHint ?? activePane
      if (at) {
        const under = document.elementFromPoint(at.x, at.y)
        const tabId = tabViewIdAt(under)
        if (tabId) {
          return useTabStore.getState().navigateTabHistory(tabId, direction)
        }
        const pressedIn = under ? workspacePaneOf(under) : null
        if (pressedIn) pane = pressedIn
      }
      const target = tabShortcutTarget(
        mode,
        pane,
        filesMaximized,
        conversationMaximized
      )
      if (target.conversation) {
        if (!activeTabId) return false
        return useTabStore.getState().navigateTabHistory(activeTabId, direction)
      }
      if (target.files) {
        const tab = fileTabs.find((t) => t.id === activeFileTabId)
        const backendId =
          tab?.kind === "browser" ? browserTabBackendId(tab.id) : null
        if (!backendId) return false
        void (direction < 0 ? browserGoBack : browserGoForward)(backendId)
        return true
      }
      return false
    },
    [
      activePane,
      activeFileTabId,
      activeTabId,
      conversationMaximized,
      fileTabs,
      filesMaximized,
      mode,
    ]
  )
  const stepTabHistoryHereRef = useRef(stepTabHistoryHere)
  useEffect(() => {
    stepTabHistoryHereRef.current = stepTabHistoryHere
  }, [stepTabHistoryHere])
  useEffect(() => {
    setTabHistoryStepHandler((direction, at) =>
      stepTabHistoryHereRef.current(direction, at)
    )
    return () => setTabHistoryStepHandler(null)
  }, [])

  // The app menu's Back / Forward (macOS): ⌘[ / ⌘] pressed where the keydown
  // listener below cannot hear it — a built-in browser page, which then goes
  // back or forward itself; an iframe — or chosen in the menu.
  const allFileTabsRef = useRef(allFileTabs ?? fileTabs)
  useEffect(() => {
    allFileTabsRef.current = allFileTabs ?? fileTabs
  }, [allFileTabs, fileTabs])
  useEffect(() => {
    if (!isDesktop()) return
    let disposed = false
    let unsubscribe: (() => void) | null = null
    getShellTransport()
      .subscribe<TabHistoryMenuPayload>(TAB_HISTORY_MENU_EVENT, (payload) => {
        if (payload.window !== getCurrentWindowLabel()) return
        const direction = payload.direction === "back" ? -1 : 1
        if (payload.surfaceTabId !== null) {
          const surface = payload.surfaceTabId
          const isBrowserTab = allFileTabsRef.current.some(
            (tab) =>
              tab.kind === "browser" && browserTabBackendId(tab.id) === surface
          )
          if (isBrowserTab) {
            void (direction < 0 ? browserGoBack : browserGoForward)(surface)
          }
          return
        }
        const origin = closeShortcutOrigin(null)
        const pane =
          origin.kind === "element" ? workspacePaneOf(origin.element) : null
        stepTabHistoryHereRef.current(direction, undefined, pane ?? undefined)
      })
      .then((fn) => {
        if (disposed) fn()
        else unsubscribe = fn
      })
      .catch((err) => {
        console.error("[WorkspaceChromeController] back/forward menu:", err)
      })
    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [])

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      const shortcuts = isTerminalCtrlPress(e)
        ? terminalCtrlShortcuts
        : allShortcuts
      if (matchShortcutEvent(e, shortcuts.toggle_search)) {
        e.preventDefault()
        markQuickSwitchKey()
        // ⌘K then Enter is one gesture: keys that follow belong to the
        // switcher even if they beat its search box to focus.
        armQuickSwitchTypeahead()
        // Over the "switch this tab" switcher it goes back to the plain one
        // rather than closing it.
        const fromMode =
          isQuickSwitchReplaceMode() || quickSwitchSplitTab() != null
        resetQuickSwitchMode()
        setSearchOpen((prev) => (prev && fromMode ? true : !prev))
        return
      }
      if (matchShortcutEvent(e, shortcuts.switch_session_in_tab)) {
        e.preventDefault()
        markQuickSwitchKey()
        armQuickSwitchTypeahead()
        // The same switcher, where Enter replaces the session in front.
        // Pressed again over it, it closes; over the plain one, it turns it
        // into this mode.
        const wasReplace = isQuickSwitchReplaceMode()
        setQuickSwitchReplaceMode(true)
        setSearchOpen((prev) => !(prev && wasReplace))
        return
      }
      if (matchShortcutEvent(e, shortcuts.split_tab)) {
        // The same switcher once more, picking the session for the second
        // pane of the tab in front (see `splitTabWithConversation`). Pressed
        // again over it, it closes.
        if (!activeTabId) return
        if (
          !tabShortcutTarget(
            mode,
            activePane,
            filesMaximized,
            conversationMaximized
          ).conversation
        ) {
          return
        }
        e.preventDefault()
        markQuickSwitchKey()
        armQuickSwitchTypeahead()
        const wasSplit = quickSwitchSplitTab() != null
        setQuickSwitchSplitTab(activeTabId)
        setSearchOpen((prev) => !(prev && wasSplit))
        return
      }
      if (matchShortcutEvent(e, shortcuts.focus_split_pane)) {
        // Across the divider of the split tab in front; nothing to claim
        // when it is no split tab.
        if (useTabStore.getState().focusOtherSplitPane()) e.preventDefault()
        return
      }
      if (matchShortcutEvent(e, shortcuts.toggle_sidebar)) {
        e.preventDefault()
        toggle()
        return
      }
      if (matchShortcutEvent(e, shortcuts.toggle_terminal)) {
        e.preventDefault()
        toggleTerminal()
        return
      }
      if (matchShortcutEvent(e, shortcuts.toggle_aux_panel)) {
        // The aux panel hosts the Session Details tab, so it's usable in chat
        // mode too; only suppress the toggle when there's nothing to show.
        if (!activeFolder && !isChatMode) return
        e.preventDefault()
        toggleAuxPanel()
        return
      }
      if (matchShortcutEvent(e, shortcuts.new_conversation)) {
        if (!activeFolder) return
        e.preventDefault()
        // Return to the conversation workspace if a route (e.g. Automations) was
        // covering the content region, else the new tab opens unseen.
        openConversations()
        openNewConversationTab(activeFolder.id, activeFolder.path)
        return
      }
      if (matchShortcutEvent(e, shortcuts.open_folder)) {
        e.preventDefault()
        void handleOpenFolder()
        return
      }
      if (matchShortcutEvent(e, shortcuts.open_settings)) {
        e.preventDefault()
        handleOpenSettings()
        return
      }

      // Tab navigation + close. These once lived in the visible tab strips,
      // which mobile no longer mounts; owning them here keeps mod+w / mod+tab /
      // mod+shift+tab working at every width — and, crucially, keeps
      // preventDefault firing so mod+w never falls through to closing the OS
      // window. Routing mirrors the old split: conversation pane vs files pane.
      // On the assistants page its own keys switch assistants on these
      // chords (`useAssistantShortcuts`); the tabs are under the page there.
      if (
        isAssistantsPageCurrent() &&
        assistantShortcutFromEvent(e, shortcuts) !== null
      ) {
        return
      }

      const { conversation: conversationPaneActive, files: filesPaneActive } =
        tabShortcutTarget(
          mode,
          activePane,
          filesMaximized,
          conversationMaximized
        )

      const isNextTab = matchShortcutEvent(e, shortcuts.next_tab)
      const isPrevTab = matchShortcutEvent(e, shortcuts.prev_tab)
      if (isNextTab || isPrevTab) {
        if (!conversationPaneActive) return
        // A press moves the strip's highlight first and the switch follows
        // (see `stepConversationTab`), so the next press steps on from the
        // highlighted tab, which can be ahead of the active one.
        const fromTabId = tabStepPreviewId() ?? activeTabId
        const fromId = splitTabHostOf(shownSplit, fromTabId) ?? fromTabId
        if (navTabs.length < 2 || !fromId) return
        // The strip keeps the tab it highlights in view next to a folded
        // group's label, so the walk does too.
        const walk =
          fromId === activeEntryId
            ? navTabs
            : shownTabs(
                navArranged,
                useTabArrangeStore.getState().collapsedRuns,
                fromId
              )
        const currentIndex = walk.findIndex((tab) => tab.id === fromId)
        if (currentIndex === -1) return
        e.preventDefault()
        const offset = isNextTab ? 1 : -1
        const nextIndex = (currentIndex + offset + walk.length) % walk.length
        stepConversationTab(
          splitTabFocusTarget(walk[nextIndex].id),
          e,
          (event) =>
            matchShortcutEvent(event, shortcuts.next_tab) ||
            matchShortcutEvent(event, shortcuts.prev_tab)
        )
        return
      }

      // Spaces are the Spaces UI's (`space-switch-registry`). Where it is not
      // installed, or does not switch, the key goes on as if unbound.
      const spaceIndex = numberedSpaceIndexFromEvent(e, shortcuts)
      if (spaceIndex !== null && switchSpaceByIndex(spaceIndex)) {
        e.preventDefault()
        return
      }
      const isNextSpace = matchShortcutEvent(e, shortcuts.next_space)
      if (
        (isNextSpace || matchShortcutEvent(e, shortcuts.prev_space)) &&
        stepSpace(isNextSpace ? 1 : -1)
      ) {
        e.preventDefault()
        return
      }
      // Back / forward in the tab in front: ⌘[ / ⌘] by default (macOS),
      // Alt+← / Alt+→ elsewhere. Left alone when something focused already
      // took the press (the code editor's indent / outdent), and for an Alt
      // or Ctrl chord in the terminal. Claimed even with nowhere to go, so a
      // browser running the web build never takes it for its own back.
      const historyStep = tabHistoryStepFromEvent(e, shortcuts)
      if (historyStep !== null) {
        e.preventDefault()
        stepTabHistoryHere(historyStep)
        return
      }

      const numberedIndex = numberedTabIndexFromEvent(e, shortcuts)
      if (numberedIndex !== null) {
        // A Ctrl chord belongs to a focused terminal — with the defaults it is
        // a control code, and Ctrl+6 is the Ctrl+^ that switches vim's
        // alternate file — so decline there, the same way the zoom listener
        // declines Ctrl+-/Ctrl+= (see appearance-provider). This covers a
        // remapped Ctrl binding too, which is the behaviour we want. Cmd
        // carries no shell meaning, so on macOS the jump keeps working over a
        // focused terminal.
        if (
          e.ctrlKey &&
          !e.metaKey &&
          e.target instanceof Element &&
          e.target.closest('[data-terminal-panel-region="true"]')
        ) {
          return
        }
        if (conversationPaneActive) {
          const tabId = pickNumberedTabId(
            navTabs.map((tab) => tab.id),
            numberedIndex
          )
          if (!tabId) return
          e.preventDefault()
          switchTab(splitTabFocusTarget(tabId))
          return
        }
        if (filesPaneActive) {
          const tabId = pickNumberedTabId(
            fileTabs.map((tab) => tab.id),
            numberedIndex
          )
          if (!tabId) return
          e.preventDefault()
          switchFileTab(tabId)
          return
        }
        return
      }

      if (
        filesPaneActive &&
        matchShortcutEvent(e, shortcuts.close_all_file_tabs)
      ) {
        e.preventDefault()
        closeAllFileTabs()
        return
      }

      if (matchShortcutEvent(e, shortcuts.close_window)) {
        // The same close as the window's own close button (for the main
        // window that runs its close-behavior preference; a remote workspace
        // window simply closes). Only the focused window sees the key, so
        // another window is never taken down. A browser tab can't close
        // itself, so the web build leaves the key alone.
        if (!isDesktop()) return
        e.preventDefault()
        void closeCurrentWindow()
        return
      }

      if (matchShortcutEvent(e, shortcuts.close_current_tab)) {
        // Always claimed, even with no tab to close: a key the page leaves
        // alone goes on to the native menu, and closing a tab must never
        // become closing the window behind this handler's back — the window
        // closes only when this handler finds nothing in it but a New tab.
        e.preventDefault()
        closeCurrentTab(activePane)
        return
      }

      if (matchShortcutEvent(e, shortcuts.reopen_last_closed_tab)) {
        e.preventDefault()
        // Every entry carries the slot it was closed from, and each opener
        // puts the tab back there (clamped to the strip) rather than at the
        // end.
        while (true) {
          const closed = popClosedTab()
          if (!closed) return
          if (closed.kind === "file") {
            void openFilePreview(closed.path, {
              folderId: closed.folderId ?? undefined,
              index: closed.index,
            })
            return
          }
          if (closed.kind === "browser") {
            // Back at the page it was showing; a tab already on that page is
            // activated instead (the usual one-tab-per-URL rule).
            openBrowserTab(closed.url, {
              folderId: closed.folderId ?? undefined,
              index: closed.index,
              profile: closed.profile,
              // Said only when it was remote: otherwise the address decides,
              // as it does when the tab comes back after a restart.
              ...(closed.remote === true ? { remote: true } : {}),
              ...(closed.device ? { device: closed.device } : {}),
            })
            return
          }
          if (closed.kind === "subagent") {
            // Its session deleted since: nothing to read the thread from.
            if (isConversationDeleted(closed.target.parentConversationId)) {
              continue
            }
            openConversations()
            useTabStore.getState().openSubagentTab(closed.target, {
              pin: closed.isPinned,
              title: closed.title,
              index: closed.index,
              folderId: closed.folderId,
            })
            return
          }
          if (closed.conversationId != null) {
            // A deletion seen at any point wins. `applyConversationRemove`
            // purges what is on the stack when it runs, but a tab that was
            // still open then gets recorded afterwards, when the user closes
            // it by hand — that entry can only be caught here.
            if (isConversationDeleted(closed.conversationId)) continue
            openConversations()
            openTab(
              closed.folderId,
              closed.conversationId,
              closed.agentType,
              closed.isPinned,
              closed.title,
              { index: closed.index }
            )
            // Its back / forward history comes back with it (unless it
            // opened in another window).
            const reopenedId = closed.conversationId
            if (
              closed.history &&
              useTabStore
                .getState()
                .rawTabs.some(
                  (t) =>
                    t.conversationId === reopenedId &&
                    t.agentType === closed.agentType
                )
            ) {
              writeTabHistory(
                tabHistoryKey(closed.agentType, reopenedId),
                closed.history
              )
            }
            return
          }
          const folder = useAppWorkspaceStore
            .getState()
            .getFolder(closed.folderId)
          const workingDir = closed.workingDir ?? folder?.path
          if (!workingDir) continue
          openConversations()
          openNewConversationTab(closed.folderId, workingDir, {
            index: closed.index,
          })
          return
        }
      }
    }
    document.addEventListener("keydown", handleKeyDown)
    return () => document.removeEventListener("keydown", handleKeyDown)
  }, [
    activeFolder,
    handleOpenFolder,
    handleOpenSettings,
    openConversations,
    openNewConversationTab,
    openTab,
    openFilePreview,
    openBrowserTab,
    setSearchOpen,
    allShortcuts,
    terminalCtrlShortcuts,
    toggle,
    toggleAuxPanel,
    toggleTerminal,
    isChatMode,
    tabs,
    navTabs,
    navArranged,
    activeTabId,
    activeEntryId,
    shownSplit,
    switchTab,
    closeCurrentTab,
    mode,
    activePane,
    filesMaximized,
    conversationMaximized,
    fileTabs,
    closeAllFileTabs,
    switchFileTab,
    stepTabHistoryHere,
  ])

  return (
    <>
      <SearchDialogHost />
      <WorkspaceFolderDialog open={browserOpen} onOpenChange={setBrowserOpen} />
    </>
  )
}
