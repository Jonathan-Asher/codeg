"use client"

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react"
import {
  ArrowDownWideNarrow,
  Maximize2,
  Minimize2,
  SquarePen,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { cn } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useTabActions, useTabStore } from "@/contexts/tab-context"
import type { TabItem as TabItemData } from "@/contexts/tab-context"
import {
  useWorkspaceActions,
  useWorkspaceView,
} from "@/contexts/workspace-context"
import { useIsMobile } from "@/hooks/use-mobile"
import { useFolderTabsStore } from "@/stores/folder-tabs-store"
import {
  canSplitTabWithTab,
  groupOfTab,
  isDraftTab,
  useVisibleConversationLayout,
  useVisibleConversationTabs,
} from "@/stores/tab-store"
import {
  shownSplitTabs,
  splitTabHostOf,
  withSplitPartners,
  withoutSplitPartners,
} from "@/lib/split-tabs"
import { setQuickSwitchSplitTab } from "@/lib/quick-switch-mode"
import {
  normalizeSelection,
  selectRangeTo,
  selectionInOrder,
  toggleSelected,
} from "@/lib/tab-selection"
import { useOptionalSearchDialogSetter } from "@/contexts/search-dialog-context"
import {
  firstLeafId,
  leafIds,
  type SplitDirection,
} from "@/lib/tab-group-layout"
import { dropIndexFromMidpoints } from "@/lib/tab-drag-drop"
import {
  gapAnchor,
  laneOrderAfterDrop,
  orderAfterDrop,
  type StripSlot,
} from "@/lib/tab-strip-drag"
import {
  manualGroupTintVars,
  orderWithGroupsPermuted,
  type ManualGroupColor,
} from "@/lib/manual-tab-groups"
import type { TabTearOffRequest } from "@/lib/tab-tear-off"
import { useWorkbenchRoute } from "@/contexts/workbench-route-context"
import { useIsCoarsePointer } from "@/hooks/use-is-coarse-pointer"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  ANCHORED_RUN_KEY,
  STATUS_BAND_COLOR,
  TAB_GROUP_BYS,
  TAB_SORTS,
  UNGROUPED_RUN_KEY,
  bandOrder,
  effectiveSort,
  folderAccentColor,
  holdForRecentDrop,
  isRunCollapsed,
  mergeGroupOrder,
  reinsertInGroupOrder,
  sortAllowsDrag,
  tabsWithClosableRight,
  type TabGroupBy,
  type TabRun,
  type TabSort,
  type TabStatusBand,
} from "@/lib/tab-arrangement"
import { folderTitleTintVars } from "@/lib/theme-presets"
import {
  SESSION_OPEN_MODES,
  type SessionOpenMode,
} from "@/lib/session-open-decision"
import { useTabArrangeStore } from "@/stores/tab-arrangement-store"
import {
  useArrangedTabs,
  useSwitchToManualOrder,
} from "@/hooks/use-arranged-tabs"
import { useConversationAttentionStore } from "@/stores/conversation-attention-store"
import { STRIP_ICON_BTN } from "./strip-icon-button"
import {
  TabItem,
  type TabGroupMenu,
  type TabGroupOption,
  type TabMoveTarget,
  type TabSelectGesture,
} from "./tab-item"
import type { TabSelectionMenu } from "./tab-selection-menu"
import { ForkPlaceholderTab } from "./fork-placeholder-tab"
import { useForkPlaceholderStore } from "@/stores/fork-placeholder-store"
import { useTabStepStore } from "@/stores/tab-step-store"
import {
  ManualGroupChip,
  TabGroupLabel,
  type ManualGroupChipActions,
} from "./tab-group-label"
import {
  useStripDrag,
  type StripDragModel,
  type StripDrop,
  type StripExternalTargets,
  type StripLifted,
} from "./use-strip-drag"
import type { TabDropBadgeContent } from "./tab-drop-badge"
import { tabInsertMarker, type TabDetachGhostContent } from "./tab-detach-ghost"
import { getAgentLabel } from "@/lib/custom-agents"

/** i18n keys (Folder.tabs) for the view menu and the status band labels.
 *  `as const` keeps them literal: next-intl's `t` is typed against the
 *  message catalogue and rejects a plain `string` key. */
const GROUP_BY_LABEL = {
  none: { label: "groupNone", hint: "groupNoneHint" },
  folder: { label: "groupByFolder", hint: "groupByFolderHint" },
  status: { label: "groupByStatus", hint: "groupByStatusHint" },
} as const satisfies Record<TabGroupBy, { label: string; hint: string }>
const SORT_LABEL = {
  manual: { label: "sortManual", hint: "sortManualHint" },
  status: { label: "sortStatus", hint: "sortStatusHint" },
  recent: { label: "sortRecent", hint: "sortRecentHint" },
  name: { label: "sortName", hint: "sortNameHint" },
} as const satisfies Record<TabSort, { label: string; hint: string }>
const OPEN_MODE_LABEL = {
  smart: { label: "openSmart", hint: "openSmartHint" },
  new_tab: { label: "openNewTab", hint: "openNewTabHint" },
  replace: { label: "openReplace", hint: "openReplaceHint" },
} as const satisfies Record<SessionOpenMode, { label: string; hint: string }>
const STATUS_BAND_LABEL = {
  needs_you: "bandNeedsYou",
  awaiting_reply: "bandAwaitingReply",
  running: "bandRunning",
  other: "bandOther",
} as const satisfies Record<TabStatusBand, string>

const DRAG_NEEDS_MANUAL_TOAST_ID = "tab-drag-needs-manual-order"
const GROUPS_SHOWN_TOAST_ID = "tab-groups-shown"

/** What is off the strip under a dragged tab: another split group's strip or
 *  shell (a move there), or a view's right half (a split tab). */
type ExternalTarget =
  | { kind: "group"; gid: string; el: Element; strip: boolean }
  | { kind: "split"; gid: string }

/** One entry of the strip as displayed. */
type StripEntry =
  | {
      kind: "label"
      run: TabRun<TabItemData>
      count: number
      attentionCount: number
      collapsed: boolean
    }
  | {
      kind: "tab"
      tab: TabItemData
      /** Its lane (see `StripSlot.runKey`). */
      runKey: string
      manualGroupId?: string
      collapsed?: boolean
    }
  | { kind: "fork-placeholder"; id: string }

function entrySlot(entry: StripEntry): StripSlot {
  if (entry.kind === "tab") {
    return {
      key: `tab:${entry.tab.id}`,
      kind: "tab",
      tabId: entry.tab.id,
      runKey: entry.runKey,
      manualGroupId: entry.manualGroupId,
      collapsed: entry.collapsed,
      anchored: entry.tab.isAnchored === true,
    }
  }
  if (entry.kind === "label") {
    return {
      key: `run:${entry.run.key}`,
      kind: "chip",
      runKey: entry.run.key,
      manualGroupId:
        entry.run.kind === "manual" ? entry.run.groupId : undefined,
      collapsed: entry.collapsed,
    }
  }
  return { key: `fork:${entry.id}`, kind: "other" }
}

/** The focusable parts of a strip, in order: tabs and group chips. */
const STRIP_FOCUSABLE =
  '[data-strip-slot] [role="tab"]:not([aria-disabled]), [data-strip-slot] [data-tab-group-toggle]'

/** The keys that open a focused tab's or chip's menu: the menu key,
 *  Shift+F10, or Alt/Option+Enter. */
function isMenuKey(event: ReactKeyboardEvent): boolean {
  return (
    event.key === "ContextMenu" ||
    (event.key === "F10" && event.shiftKey) ||
    (event.key === "Enter" && event.altKey)
  )
}

interface TabBarProps {
  /** Split-group strip: render only this group's tabs, highlight the GROUP's
   *  selected tab, and target new tabs/reorders at the group. Omitted = the
   *  single title-bar strip shown while unsplit. */
  groupId?: string
  /** Carry the conversation column's maximize/restore button. The column has
   *  one, so exactly one strip does: the unsplit strip, or while split the
   *  top-right group's — the strip in the unsplit one's place. */
  maximizeControl?: boolean
}

// Rendered inside the desktop conversation-column title strip while unsplit,
// or once per group shell (with `groupId`) while split. The old standalone
// mobile variant is gone — mobile shows the conversation detail header instead
// and navigates tabs from the sidebar.
export function TabBar({ groupId, maximizeControl = false }: TabBarProps) {
  const t = useTranslations("Folder.conversationCard")
  const tTabs = useTranslations("Folder.tabs")
  const { mode, conversationMaximized } = useWorkspaceView()
  const { toggleConversationMaximized } = useWorkspaceActions()
  const isMobile = useIsMobile()
  // Maximizing means covering the file column, so it is offered only while
  // there is one (fusion) — the file strip's own button follows the same rule.
  // Mobile shows one pane at a time and has nothing to cover.
  const showMaximize = maximizeControl && mode === "fusion" && !isMobile
  const tabsFollowFolder = useFolderTabsStore((s) => s.enabled)
  const tabs = useVisibleConversationTabs()
  const activeTabId = useTabStore((s) => s.activeTabId)
  const groupOf = useTabStore((s) => s.groupOf)
  const groupLayout = useTabStore((s) => s.groupLayout)
  const groupSelection = useTabStore((s) => s.groupSelection)
  const tileByGroup = useTabStore((s) => s.tileByGroup)
  const manualGroups = useTabStore((s) => s.manualGroups)
  const forkPlaceholders = useForkPlaceholderStore((s) => s.placeholders)
  const {
    switchTab,
    closeOtherTabs,
    closeTabsToRight,
    closeAllTabs,
    pinTab,
    setTabAnchored,
    toggleGroupTile,
    splitTab,
    moveTabToGroup,
    toggleGroupOrientation,
    dissolveGroup,
    unsplitAll,
    updateTabDrag,
    endTabDrag,
    openNewConversationTab,
    openChatModeTab,
    closeSplitTab,
    splitTabWithTab,
    unsplitTab,
    toggleSplitTabOrientation,
    createManualTabGroup,
    addTabToManualGroup,
    removeTabFromManualGroup,
    updateManualTabGroup,
    ungroupManualTabGroup,
    closeManualTabGroup,
    moveManualTabGroup,
    commitTabStripDrop,
    closeTabs,
    setTabSelection,
    clearTabSelection,
    setTabsAnchored,
  } = useTabActions()
  const selectedTabIds = useTabStore((s) => s.selectedTabIds)
  const splitTabs = useTabStore((s) => s.splitTabs)
  const allFolders = useAppWorkspaceStore((s) => s.allFolders)
  const branches = useAppWorkspaceStore((s) => s.branches)
  const { activeFolder } = useActiveFolder()
  const { openConversations } = useWorkbenchRoute()

  // The group this strip represents (unsplit strip = the single first leaf),
  // its tabs, and its displayed "active" tab: the GROUP's selected tab — for
  // the focused group (and the unsplit strip) that IS the global active tab.
  const stripGroupId =
    groupId ??
    (tabs[0]
      ? groupOfTab(groupOf, groupLayout, tabs[0].id)
      : firstLeafId(groupLayout))
  const groupTabs = useMemo(
    () =>
      groupId == null
        ? tabs
        : tabs.filter(
            (tab) => groupOfTab(groupOf, groupLayout, tab.id) === groupId
          ),
    [tabs, groupId, groupOf, groupLayout]
  )
  // A split tab is one entry: its first pane, carrying the second (which the
  // strip leaves out). Both panes are in this group (see `splitTabs`).
  const shownSplit = useMemo(
    () => shownSplitTabs(splitTabs, new Set(groupTabs.map((tab) => tab.id))),
    [splitTabs, groupTabs]
  )
  const stripTabs = useMemo(
    () => withoutSplitPartners(groupTabs, shownSplit),
    [groupTabs, shownSplit]
  )
  const tabById = useMemo(
    () => new Map(groupTabs.map((tab) => [tab.id, tab])),
    [groupTabs]
  )
  // A next/previous-tab press moves the highlight ahead of the switch itself
  // (see `stepConversationTab`); the strip holding that tab shows it.
  const stepPreviewId = useTabStepStore((s) => s.previewTabId)
  const displayActiveId =
    stepPreviewId != null && groupTabs.some((tab) => tab.id === stepPreviewId)
      ? stepPreviewId
      : groupId == null
        ? activeTabId
        : (groupSelection[groupId] ?? null)
  // The entry it is on: the split tab, for either of its panes.
  const displayEntryId =
    splitTabHostOf(shownSplit, displayActiveId) ?? displayActiveId

  // Display view: grouping (none / work folder / status band) and sorting
  // (manual / status / recent activity / name) are independent choices. Pure
  // presentation over `groupTabs`: the manual order underneath is what a
  // manual sort shows and what a drag writes back to. Every strip (split
  // groups included) follows the one per-device choice. With grouping off,
  // the tab groups the user made show (see `lib/manual-tab-groups`).
  const groupBy = useTabArrangeStore((s) => s.groupBy)
  const sort = useTabArrangeStore((s) => s.sort)
  const groupOrder = useTabArrangeStore((s) => s.groupOrder)
  const setGroupBy = useTabArrangeStore((s) => s.setGroupBy)
  const setSort = useTabArrangeStore((s) => s.setSort)
  const setFolderOrder = useTabArrangeStore((s) => s.setFolderOrder)
  const setBandOrder = useTabArrangeStore((s) => s.setBandOrder)
  const sessionOpenMode = useTabArrangeStore((s) => s.sessionOpenMode)
  const setSessionOpenMode = useTabArrangeStore((s) => s.setSessionOpenMode)
  const setSortHold = useTabArrangeStore((s) => s.setSortHold)
  const shownSort = effectiveSort({ groupBy, sort })
  const sortIsManual = shownSort === "manual"
  // Recent activity drags too: a dropped tab is held where it was dropped
  // until its session shows new activity (see `TabSortHold`).
  const sortDrags = sortAllowsDrag(shownSort)
  const sortIsRecent = shownSort === "recent"
  const grouped = groupBy !== "none"
  // A group or band can be folded to its label (click the label). The tab in
  // use stays visible next to a folded label, so it never vanishes.
  const collapsedRuns = useTabArrangeStore((s) => s.collapsedRuns)
  const toggleRunCollapsed = useTabArrangeStore((s) => s.toggleRunCollapsed)
  const {
    arranged,
    shown: displayTabs,
    activity,
    holds,
  } = useArrangedTabs(stripTabs, displayEntryId)
  // Pinned tabs lead the strip under every view. They keep the manual order,
  // so they always drag; a tab dragged in among them is pinned, one dragged
  // out of them unpinned.
  const switchToManualOrder = useSwitchToManualOrder()
  const attentionByConversationId = useConversationAttentionStore(
    (s) => s.byConversationId
  )
  const isTileMode = !!tileByGroup[stripGroupId]
  const handleToggleTile = useCallback(
    () => toggleGroupTile(stripGroupId),
    [toggleGroupTile, stripGroupId]
  )

  // Split-group context-menu wiring, shared by every tab in this strip: the
  // groups on screen are the split targets. While tabs follow the folder that
  // is the folder's own layout, which the visible one narrows to its tabs
  // before the tab set is known.
  const visibleLayout = useVisibleConversationLayout()
  const orderedLeaves = useMemo(() => leafIds(visibleLayout), [visibleLayout])
  const isSplit = orderedLeaves.length > 1
  const canSplitMove = stripTabs.length >= 2
  const moveTargets = useMemo<TabMoveTarget[]>(() => {
    if (!isSplit) return []
    return orderedLeaves
      .map((leafId, index) => ({
        groupId: leafId,
        index: index + 1,
        title:
          tabs.find((tab) => tab.id === groupSelection[leafId])?.title ?? null,
      }))
      .filter((target) => target.groupId !== stripGroupId)
  }, [isSplit, orderedLeaves, tabs, groupSelection, stripGroupId])
  const handleSplit = useCallback(
    (tabId: string, direction: SplitDirection, move: boolean) =>
      splitTab(tabId, direction, { move }),
    [splitTab]
  )
  const handleToggleSplitOrientation = useCallback(
    () => toggleGroupOrientation(stripGroupId),
    [toggleGroupOrientation, stripGroupId]
  )
  const handleUnsplit = useCallback(
    () => dissolveGroup(stripGroupId),
    [dissolveGroup, stripGroupId]
  )

  // Moving a tab to another split group by dragging: only in the plain view
  // (no grouping, manual sort). Grouped, a tab is held inside its own group;
  // sorted, the order is derived (a recent-activity drag only holds a tab in
  // its own strip). A pinned tab is held among the pinned ones (its menu still
  // moves it).
  const crossDragEnabled =
    groupId != null && isSplit && !grouped && sortIsManual
  const crossDragEnabledRef = useRef(crossDragEnabled)
  useEffect(() => {
    crossDragEnabledRef.current = crossDragEnabled
  }, [crossDragEnabled])

  // ── Off the strip: other split groups, and the split-view drop ───────────
  // The dragged tab stays in its own strip, so crossing groups is
  // pointer-based: hit-test the element under the cursor for another group's
  // strip or shell, highlight it, and commit the move on release. Same-group
  // hits resolve to null.
  const isDropTarget = useTabStore(
    (s) => groupId != null && s.tabDrag?.overGroupId === groupId
  )
  const resolveDropTarget = useCallback(
    (
      clientX: number,
      clientY: number
    ): { gid: string; el: Element; strip: boolean } | null => {
      if (groupId == null) return null
      const el = document.elementFromPoint(clientX, clientY)
      if (!el) return null
      const strip = el.closest("[data-conv-group-strip]")
      if (strip) {
        const gid = strip.getAttribute("data-conv-group-strip")
        return gid && gid !== groupId ? { gid, el: strip, strip: true } : null
      }
      const shell = el.closest("[data-conv-group-shell]")
      if (shell) {
        const gid = shell.getAttribute("data-conv-group-shell")
        return gid && gid !== groupId ? { gid, el: shell, strip: false } : null
      }
      return null
    },
    [groupId]
  )
  // Dropping a tab on the right half of a view's content area shows it there,
  // beside that view's tab: a split tab (see `splitTabWithTab`). Any group's
  // view, this strip's own included. A split tab itself can't go into a pane.
  const resolveSplitTarget = useCallback(
    (clientX: number, clientY: number, tab: TabItemData): string | null => {
      const el = document.elementFromPoint(clientX, clientY)
      const content = el?.closest("[data-conv-group-content]")
      const gid = content?.getAttribute("data-conv-group-content")
      if (!content || !gid) return null
      const rect = content.getBoundingClientRect()
      if (clientX < rect.left + rect.width / 2) return null
      const st = useTabStore.getState()
      if (st.splitTabs[tab.id]) return null
      const shown = st.groupSelection[gid]
      if (!shown || splitTabHostOf(st.splitTabs, shown) === tab.id) return null
      return canSplitTabWithTab(shown, tab.id) ? gid : null
    },
    []
  )
  // Drafts never move groups (see `moveTabToGroup`), nor does a split tab
  // holding one; a pinned tab moves by its menu.
  const crossTargetFor = useCallback(
    (tab: TabItemData, clientX: number, clientY: number) => {
      if (!crossDragEnabledRef.current) return null
      if (isDraftTab(tab) || tab.isAnchored === true) return null
      const st = useTabStore.getState()
      const partnerId = st.splitTabs[tab.id]?.partner
      const partner = partnerId
        ? st.rawTabs.find((t) => t.id === partnerId)
        : undefined
      if (partner && isDraftTab(partner)) return null
      return resolveDropTarget(clientX, clientY)
    },
    [resolveDropTarget]
  )
  const external = useMemo<StripExternalTargets<ExternalTarget>>(() => {
    const tabOf = (slot: StripSlot) =>
      slot.tabId
        ? useTabStore.getState().tabs.find((tab) => tab.id === slot.tabId)
        : undefined
    // Another group's strip under the pointer: where its tabs are, read once
    // when it becomes the target, so the insert marker costs nothing a frame.
    const stripCache: {
      measured: {
        el: Element
        mids: number[]
        edges: number[]
        top: number
        height: number
      } | null
    } = { measured: null }
    const marker = (target: ExternalTarget | null, x: number) => {
      if (!target || target.kind !== "group" || !target.strip) {
        stripCache.measured = null
        tabInsertMarker.hide()
        return
      }
      if (stripCache.measured?.el !== target.el) {
        const strip = target.el.getBoundingClientRect()
        const rects = Array.from(target.el.querySelectorAll("[data-tab-id]"))
          .map((tabEl) => tabEl.getBoundingClientRect())
          .filter((rect) => rect.width > 0)
        stripCache.measured = {
          el: target.el,
          mids: rects.map((rect) => rect.left + rect.width / 2),
          // The gap before each tab, and after the last.
          edges: rects.length
            ? [...rects.map((rect) => rect.left), rects[rects.length - 1].right]
            : [strip.left + 8],
          top: (rects[0]?.top ?? strip.top) + 4,
          height: Math.max(12, (rects[0]?.height ?? strip.height) - 8),
        }
      }
      const at = dropIndexFromMidpoints(x, stripCache.measured.mids)
      tabInsertMarker.show({
        x: stripCache.measured.edges[
          Math.min(at, stripCache.measured.edges.length - 1)
        ],
        top: stripCache.measured.top,
        height: stripCache.measured.height,
      })
    }
    return {
      resolve: (slot, x, y) => {
        const tab = tabOf(slot)
        if (!tab) return null
        const splitOver = resolveSplitTarget(x, y, tab)
        if (splitOver) return { kind: "split", gid: splitOver }
        const target = crossTargetFor(tab, x, y)
        return target ? { kind: "group", ...target } : null
      },
      // Every frame off the strip: the tab's card follows the pointer by
      // itself (the strip's drag moves it); the store hears only of a new
      // target (it drives the highlights); another group's strip shows where
      // the tab would land.
      move: (slot, x, _y, target) => {
        if (!target) {
          marker(null, x)
          endTabDrag()
          return
        }
        const tab = tabOf(slot)
        if (!tab) {
          marker(null, x)
          endTabDrag()
          return
        }
        marker(target, x)
        updateTabDrag({
          tabId: tab.id,
          title: tab.title,
          overGroupId: target.kind === "group" ? target.gid : null,
          splitOver: target.kind === "split" ? target.gid : null,
        })
      },
      drop: (slot, x, _y, target) => {
        const tab = tabOf(slot)
        if (!tab) return
        if (target.kind === "split") {
          const shown = useTabStore.getState().groupSelection[target.gid]
          if (shown) splitTabWithTab(shown, tab.id)
          return
        }
        // Strip drop: land at the cursor position (midpoint count). Shell
        // body drop: append (the store clamps the oversized index).
        const index = target.strip
          ? dropIndexFromMidpoints(
              x,
              Array.from(target.el.querySelectorAll("[data-tab-id]")).map(
                (tabEl) => {
                  const rect = tabEl.getBoundingClientRect()
                  return rect.left + rect.width / 2
                }
              )
            )
          : Number.MAX_SAFE_INTEGER
        moveTabToGroup(tab.id, target.gid, { index })
      },
      end: () => {
        stripCache.measured = null
        tabInsertMarker.hide()
        endTabDrag()
      },
    }
  }, [
    crossTargetFor,
    endTabDrag,
    moveTabToGroup,
    resolveSplitTarget,
    splitTabWithTab,
    updateTabDrag,
  ])

  // "Split with…": the ⌘K switcher, picking the session for the tab's second
  // pane. Opened once the menu has closed, so the menu handing focus back to
  // its tab does not take it from the switcher's search box.
  const setSearchOpen = useOptionalSearchDialogSetter()
  const openSplitPicker = useMemo(
    () =>
      setSearchOpen
        ? (tabId: string) => {
            openConversations()
            setQuickSwitchSplitTab(tabId)
            window.setTimeout(() => setSearchOpen(true), 0)
          }
        : undefined,
    [openConversations, setSearchOpen]
  )

  // New-conversation affordance at the end of the tab strip. Mirrors the
  // sidebar's "New chat": return to the conversation workspace, then open a
  // draft — or a folderless chat when no context resolves, so the button is
  // never a dead end. Group strips seed from the GROUP's own selection (its
  // folder / chat mode) rather than the globally-active folder: each group is
  // its own workspace slice, and the focused group may be a different one.
  const handleNewConversation = useCallback(() => {
    openConversations()
    const groupOptions = groupId != null ? { targetGroup: groupId } : undefined
    if (groupId != null) {
      const selTab =
        groupTabs.find((tab) => tab.id === displayActiveId) ?? groupTabs[0]
      const selFolder = selTab
        ? allFolders.find((f) => f.id === selTab.folderId)
        : undefined
      if (selTab?.isChat === true || selFolder?.kind === "chat") {
        openChatModeTab(groupOptions)
        return
      }
      if (selTab && selFolder) {
        openNewConversationTab(
          selFolder.id,
          selTab.workingDir ?? selFolder.path,
          groupOptions
        )
        return
      }
      // Group context unresolvable (folder deleted) — fall through to the
      // active-folder default.
    }
    if (!activeFolder) {
      openChatModeTab(groupOptions)
      return
    }
    openNewConversationTab(activeFolder.id, activeFolder.path, groupOptions)
  }, [
    activeFolder,
    allFolders,
    displayActiveId,
    groupId,
    groupTabs,
    openChatModeTab,
    openConversations,
    openNewConversationTab,
  ])

  const folderIndex = useMemo(() => {
    const map = new Map<
      number,
      { name: string; alias: string | null; color: string; isChat: boolean }
    >()
    for (const f of allFolders) {
      map.set(f.id, {
        name: f.name,
        alias: f.alias,
        color: f.color,
        isChat: f.kind === "chat",
      })
    }
    return map
  }, [allFolders])

  // Label + stable tint per group run (folder color, the status band's, or
  // the user's group's own). Stable objects: TabItem is memoized on
  // `accentStyle`.
  const runVisuals = useMemo(() => {
    const byRun = new Map<
      string,
      { label: string; style: CSSProperties | undefined }
    >()
    for (const run of arranged.runs ?? []) {
      if (run.kind !== "loose") byRun.set(run.key, runVisual(run))
    }
    return byRun

    function runVisual(run: TabRun<TabItemData>) {
      if (run.kind === "status") {
        const color = STATUS_BAND_COLOR[run.band]
        return {
          label: tTabs(STATUS_BAND_LABEL[run.band]),
          style: color ? folderTitleTintVars(color) : undefined,
        }
      }
      if (run.kind === "manual") {
        const group = manualGroups.groups[run.groupId]
        return {
          label: group?.name || tTabs("unnamedGroup"),
          style: manualGroupTintVars(group?.color ?? "grey"),
        }
      }
      if (run.kind === "loose") return { label: "", style: undefined }
      const folder = folderIndex.get(run.folderId)
      return {
        label: folder?.isChat
          ? tTabs("chatGroup")
          : folder?.alias || folder?.name || String(run.folderId),
        style: folderTitleTintVars(
          folderAccentColor(run.folderId, folder?.color)
        ),
      }
    }
  }, [arranged, folderIndex, manualGroups.groups, tTabs])

  // "Close to the Right" follows the strip as displayed (folded groups
  // included). Read through a ref so the menu callback stays stable: every tab
  // is memoized, and the order changes with any title or status update.
  const closableRight = useMemo(
    () => tabsWithClosableRight(arranged.ordered),
    [arranged.ordered]
  )
  // With every split tab's second pane after its first: "to the right" of an
  // entry takes the whole split tabs there (the store keeps the menu's own).
  const orderedIds = useMemo(
    () =>
      withSplitPartners(arranged.ordered, groupTabs, shownSplit).map(
        (tab) => tab.id
      ),
    [arranged.ordered, groupTabs, shownSplit]
  )
  const orderedRef = useRef(orderedIds)
  useEffect(() => {
    orderedRef.current = orderedIds
  }, [orderedIds])
  const handleCloseToRight = useCallback(
    (tabId: string) => closeTabsToRight(tabId, orderedRef.current),
    [closeTabsToRight]
  )

  // ── The user's tab groups ────────────────────────────────────────────────
  // The groups with a tab on this strip, in strip order: what the tab menu
  // offers to add a tab to. Listed whatever the grouping; adding a tab to one
  // while grouped by folder or status turns the grouping off, so the groups
  // show.
  const groupOptionsKey = useMemo(() => {
    const seen = new Set<string>()
    const parts: string[] = []
    for (const tab of stripTabs) {
      const id = manualGroups.members[tab.id]
      const group = id != null ? manualGroups.groups[id] : undefined
      if (!group || seen.has(id)) continue
      seen.add(id)
      parts.push(JSON.stringify([group.id, group.name, group.color]))
    }
    return parts.join("\n")
  }, [manualGroups, stripTabs])
  const groupOptions = useMemo<TabGroupOption[]>(
    () =>
      groupOptionsKey === ""
        ? []
        : groupOptionsKey.split("\n").map((part) => {
            const [id, name, color] = JSON.parse(part) as [
              string,
              string,
              ManualGroupColor,
            ]
            return { id, name, color }
          }),
    [groupOptionsKey]
  )
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null)
  const showGroups = useCallback(() => {
    if (useTabArrangeStore.getState().groupBy === "none") return
    setGroupBy("none")
    toast(tTabs("groupsShownTitle"), {
      id: GROUPS_SHOWN_TOAST_ID,
      description: tTabs("groupsShownDescription"),
    })
  }, [setGroupBy, tTabs])
  const stripGroupOpt = useMemo(
    () => (groupId != null ? { stripGroupId: groupId } : undefined),
    [groupId]
  )
  const groupMenu = useMemo<TabGroupMenu>(
    () => ({
      groups: groupOptions,
      onNewGroup: (tabId) => {
        showGroups()
        const id = createManualTabGroup(tabId, stripGroupOpt)
        // Name it right away, as a browser asks to.
        if (id) setEditingGroupId(id)
      },
      onAddToGroup: (tabId, id) => {
        showGroups()
        addTabToManualGroup(tabId, id, stripGroupOpt)
      },
      onRemoveFromGroup: (tabId) =>
        removeTabFromManualGroup(tabId, stripGroupOpt),
    }),
    [
      addTabToManualGroup,
      createManualTabGroup,
      groupOptions,
      removeTabFromManualGroup,
      showGroups,
      stripGroupOpt,
    ]
  )
  const chipActions = useMemo<ManualGroupChipActions>(
    () => ({
      onToggle: (id) => {
        const group = useTabStore.getState().manualGroups.groups[id]
        if (group) updateManualTabGroup(id, { collapsed: !group.collapsed })
      },
      onStartRename: setEditingGroupId,
      onRename: (id, name) => updateManualTabGroup(id, { name }),
      onEndRename: () => setEditingGroupId(null),
      onColor: (id, color) => updateManualTabGroup(id, { color }),
      onMove: (id, direction) =>
        moveManualTabGroup(id, direction, {
          ...stripGroupOpt,
          skipLoose: effectiveSort(useTabArrangeStore.getState()) !== "manual",
        }),
      onUngroup: ungroupManualTabGroup,
      onClose: closeManualTabGroup,
    }),
    [
      closeManualTabGroup,
      moveManualTabGroup,
      stripGroupOpt,
      ungroupManualTabGroup,
      updateManualTabGroup,
    ]
  )

  const scrollRef = useRef<HTMLDivElement>(null)
  const isCoarsePointer = useIsCoarsePointer()

  // Keep the active tab in view: when it changes, and when the arrangement
  // moves it (switching to grouped / sorted, a status change, a group folding)
  // while its id stays the same.
  const shownOrderKey = displayTabs.map((tab) => tab.id).join("|")
  useEffect(() => {
    if (!displayEntryId || !scrollRef.current) return
    const el = scrollRef.current.querySelector(
      `[data-tab-id="${displayEntryId}"]`
    )
    el?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [displayEntryId, shownOrderKey])

  // The strip scrolls sideways once its tabs reach their minimum width; a
  // plain (vertical) mouse wheel scrolls it too.
  const handleStripWheel = useCallback((e: React.WheelEvent) => {
    const el = scrollRef.current
    if (!el || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return
    el.scrollLeft += e.deltaY
  }, [])

  // ── The strip as displayed ───────────────────────────────────────────────
  // The pinned tabs, then the rest, with a label (or a user's group's chip)
  // ahead of each group. Adjacency to the active tab is computed over THIS
  // sequence, so a label flanking the active tab gets the same baseline inset
  // a neighbouring tab would (`data-adjacent-active`, globals.css).
  const entries = useMemo<StripEntry[]>(() => {
    const out: StripEntry[] = arranged.anchored.map((tab) => ({
      kind: "tab",
      tab,
      runKey: ANCHORED_RUN_KEY,
    }))
    if (arranged.runs) {
      for (const run of arranged.runs) {
        const collapsed = isRunCollapsed(run, collapsedRuns)
        const visible = collapsed
          ? run.tabs.filter((tab) => tab.id === displayEntryId)
          : run.tabs
        if (run.kind !== "loose") {
          // Waiting on the user, so a folded group still says so.
          const attentionCount = run.tabs.filter(
            (tab) =>
              tab.conversationId != null &&
              attentionByConversationId.has(tab.conversationId)
          ).length
          out.push({
            kind: "label",
            run,
            count: run.tabs.length,
            attentionCount,
            collapsed,
          })
        }
        const manualGroupId = run.kind === "manual" ? run.groupId : undefined
        for (const tab of visible) {
          out.push({
            kind: "tab",
            tab,
            runKey: run.key,
            manualGroupId,
            collapsed,
          })
        }
      }
    } else {
      for (const tab of arranged.ordered.slice(arranged.anchored.length)) {
        out.push({ kind: "tab", tab, runKey: UNGROUPED_RUN_KEY })
      }
    }
    // A fork on its way into a new tab stands right after the tab it was
    // taken from (see `stores/fork-placeholder-store`) — in the sequence, so
    // the active-tab adjacency below treats it as the neighbour it is.
    if (forkPlaceholders.length === 0) return out
    return out.flatMap((entry): StripEntry[] =>
      entry.kind === "tab"
        ? [
            entry,
            ...forkPlaceholders
              .filter((p) => p.sourceTabId === entry.tab.id)
              .map((p) => ({ kind: "fork-placeholder" as const, id: p.id })),
          ]
        : [entry]
    )
  }, [
    arranged,
    attentionByConversationId,
    collapsedRuns,
    displayEntryId,
    forkPlaceholders,
  ])

  // ── Several tabs selected ─────────────────────────────────────────────────
  // Shift+click takes the range from the tab in front (the anchor) to the
  // clicked one along the strip as shown, ⌘/Ctrl+click adds or removes one
  // tab, a plain click or Escape ends it (see `lib/tab-selection`). The tab
  // menu, a drag and ⌘W then act on all of them.
  const shownEntryIds = useMemo(
    () =>
      entries.flatMap((entry) => (entry.kind === "tab" ? [entry.tab.id] : [])),
    [entries]
  )
  // The selected tabs on this strip, in its order. Only what shows counts: a
  // tab folded away in its group is left out.
  const stripSelection = useMemo(
    () => selectionInOrder(shownEntryIds, selectedTabIds),
    [shownEntryIds, selectedTabIds]
  )
  const selectedSet = useMemo(() => new Set(stripSelection), [stripSelection])
  // A selected tab folded away (its group collapsed) leaves the selection.
  useEffect(() => {
    const mine = selectedTabIds.filter((id) => tabById.has(id))
    if (mine.length === 0 || mine.length === stripSelection.length) return
    setTabSelection(normalizeSelection(stripSelection, displayEntryId))
  }, [displayEntryId, selectedTabIds, setTabSelection, stripSelection, tabById])
  const selectionStateRef = useRef({
    order: shownEntryIds,
    selection: stripSelection,
    anchor: displayEntryId,
    shownActiveId: displayActiveId,
  })
  useEffect(() => {
    selectionStateRef.current = {
      order: shownEntryIds,
      selection: stripSelection,
      anchor: displayEntryId,
      shownActiveId: displayActiveId,
    }
  }, [displayActiveId, displayEntryId, shownEntryIds, stripSelection])
  const handleSelectGesture = useCallback(
    (tabId: string, gesture: TabSelectGesture) => {
      const { order, anchor, shownActiveId } = selectionStateRef.current
      let { selection } = selectionStateRef.current
      if (anchor == null || shownActiveId == null) {
        switchTab(tabId)
        return
      }
      // Selecting happens on the focused strip: another split group's is
      // brought forward first, its tab in front staying the anchor.
      const st = useTabStore.getState()
      const front =
        st.activeTabId != null
          ? (splitTabHostOf(st.splitTabs, st.activeTabId) ?? st.activeTabId)
          : null
      if (front !== anchor) {
        switchTab(shownActiveId)
        selection = []
      }
      setTabSelection(
        gesture.range
          ? selectRangeTo(selection, order, anchor, tabId, gesture.toggle)
          : toggleSelected(selection, anchor, tabId)
      )
    },
    [setTabSelection, switchTab]
  )
  // A plain click: the tab alone, in front.
  const handleTabSwitch = useCallback(
    (tabId: string) => {
      clearTabSelection()
      switchTab(tabId)
    },
    [clearTabSelection, switchTab]
  )
  // The tab menu on one of the selected tabs: the same actions, for all.
  const selectionMenu = useMemo<TabSelectionMenu>(
    () => ({
      onClose: (ids) => closeTabs(ids),
      onCloseOthers: (ids) => {
        if (ids.length === 0) return
        // Kept in front: the tab in front, which is one of them.
        const st = useTabStore.getState()
        const front = st.activeTabId
        const keepFront =
          front != null &&
          ids.includes(splitTabHostOf(st.splitTabs, front) ?? front)
        closeOtherTabs(keepFront ? front : ids[0], { keep: ids })
      },
      onSetAnchored: (ids, anchored) => setTabsAnchored(ids, anchored),
      onNewGroup: (ids) => {
        if (ids.length === 0) return
        showGroups()
        const id = createManualTabGroup(ids[0], stripGroupOpt)
        if (!id) return
        for (const tabId of ids.slice(1)) {
          addTabToManualGroup(tabId, id, stripGroupOpt)
        }
        setEditingGroupId(id)
      },
      onAddToGroup: (ids, id) => {
        showGroups()
        for (const tabId of ids) addTabToManualGroup(tabId, id, stripGroupOpt)
      },
    }),
    [
      addTabToManualGroup,
      closeOtherTabs,
      closeTabs,
      createManualTabGroup,
      setTabsAnchored,
      showGroups,
      stripGroupOpt,
    ]
  )

  // Which of the user's groups can move left / right ("Move group left" in
  // its chip's menu): past the tab or group beside it, never past the pinned
  // tabs; sorted, only past another group.
  const groupMoves = useMemo(() => {
    const blocks: (string | null)[] = []
    for (const run of arranged.runs ?? []) {
      if (run.kind === "manual") blocks.push(run.groupId)
      else if (run.kind === "loose" && sortIsManual) {
        for (let i = 0; i < run.tabs.length; i++) blocks.push(null)
      }
    }
    const moves = new Map<string, { left: boolean; right: boolean }>()
    blocks.forEach((block, i) => {
      if (block == null) return
      moves.set(block, { left: i > 0, right: i < blocks.length - 1 })
    })
    return moves
  }, [arranged.runs, sortIsManual])

  // ── Dragging ─────────────────────────────────────────────────────────────
  const slots = useMemo(() => entries.map(entrySlot), [entries])
  const runKinds = useMemo(() => {
    const kinds = new Map<string, "manual" | "auto">()
    for (const run of arranged.runs ?? []) {
      if (run.kind === "manual") kinds.set(run.key, "manual")
      else if (run.kind !== "loose") kinds.set(run.key, "auto")
    }
    return kinds
  }, [arranged.runs])
  const autoRunCount = useMemo(
    () => [...runKinds.values()].filter((kind) => kind === "auto").length,
    [runKinds]
  )
  const dragModel = useMemo<StripDragModel>(
    () => ({
      slots,
      rules: { free: !grouped && sortIsManual, tabsDrag: sortDrags },
      liftAt: (index) => {
        const slot = slots[index]
        if (!slot) return null
        if (slot.kind === "tab") {
          return slot.anchored === true || sortDrags ? { kind: "tab" } : null
        }
        if (slot.kind !== "chip" || !slot.runKey) return null
        const runKind = runKinds.get(slot.runKey)
        if (!runKind) return null
        if (runKind === "auto" && autoRunCount < 2) return null
        let count = 1
        while (
          index + count < slots.length &&
          slots[index + count].kind !== "chip" &&
          slots[index + count].runKey === slot.runKey
        ) {
          count++
        }
        return { kind: "run", runKind, count }
      },
      // A selected tab takes the others along, in the plain view (grouping
      // off, manual sort), where they can all go wherever it goes.
      alongWith: (index) => {
        const id = slots[index]?.tabId
        if (grouped || !sortIsManual || id == null || !selectedSet.has(id)) {
          return null
        }
        const along: number[] = []
        slots.forEach((slot, i) => {
          if (
            i !== index &&
            slot.tabId != null &&
            selectedSet.has(slot.tabId)
          ) {
            along.push(i)
          }
        })
        return along
      },
    }),
    [
      autoRunCount,
      grouped,
      runKinds,
      selectedSet,
      slots,
      sortDrags,
      sortIsManual,
    ]
  )
  const dragModelRef = useRef(dragModel)
  useEffect(() => {
    dragModelRef.current = dragModel
  }, [dragModel])

  // Everything a drop reads, current at the drop.
  const dropContext = {
    arranged,
    groupTabs,
    shownSplit,
    stripTabs,
    tabById,
    activity,
    holds,
    groupBy,
    groupOrder,
    sortIsManual,
    sortIsRecent,
    manualMembers: manualGroups.members,
    // For the card of a tab pulled off the strip.
    folderIndex,
    runVisuals,
    entries,
  }
  const dropContextRef = useRef(dropContext)
  useEffect(() => {
    dropContextRef.current = dropContext
  })

  const handleDrop = useCallback(
    (drop: StripDrop) => {
      const ctx = dropContextRef.current
      const stripOpt = groupId != null ? { stripGroupId: groupId } : {}
      const runFirst = (runKey: string) =>
        ctx.arranged.runs?.find((run) => run.key === runKey)?.tabs[0]?.id
      const withPartners = (list: readonly TabItemData[]) =>
        withSplitPartners(list, ctx.groupTabs, ctx.shownSplit)
      const free = dragModelRef.current.rules.free

      if (drop.kind === "run") {
        const { slot, plan, rest } = drop
        if (drop.runKind === "auto") {
          // A whole automatic group: the groups' own order, saved per
          // grouping for every strip.
          const before = rest
            .slice(0, plan.gap)
            .filter((s) => s.kind === "chip").length
          const keys = rest
            .filter((s) => s.kind === "chip" && s.runKey)
            .map((s) => s.runKey!)
          keys.splice(before, 0, slot.runKey!)
          const runByKey = new Map(
            (ctx.arranged.runs ?? []).map((run) => [run.key, run])
          )
          const nextRuns = keys.flatMap((key) => {
            const run = runByKey.get(key)
            return run ? [run] : []
          })
          if (ctx.groupBy === "folder") {
            setFolderOrder(
              mergeGroupOrder(
                ctx.groupOrder.folder,
                nextRuns.flatMap((run) =>
                  run.kind === "folder" ? [run.folderId] : []
                )
              )
            )
          } else if (ctx.groupBy === "status") {
            setBandOrder(
              mergeGroupOrder(
                bandOrder(ctx.groupOrder.status),
                nextRuns.flatMap((run) =>
                  run.kind === "status" ? [run.band] : []
                )
              )
            )
          }
          return
        }
        // A whole user's group.
        const id = slot.manualGroupId!
        const members = ctx.arranged.ordered.filter(
          (tab) => ctx.manualMembers[tab.id] === id
        )
        if (members.length === 0) return
        if (ctx.sortIsManual) {
          const ordered = orderAfterDrop(
            ctx.arranged.ordered,
            members.map((tab) => tab.id),
            gapAnchor(rest, plan.gap),
            runFirst
          )
          commitTabStripDrop({
            ...stripOpt,
            ordered: withPartners(ordered),
            tabId: members[0].id,
          })
          return
        }
        // Sorted: only the groups' order among themselves changes.
        const before = rest
          .slice(0, plan.gap)
          .filter((s) => s.kind === "chip").length
        const order = rest
          .filter((s) => s.kind === "chip" && s.manualGroupId)
          .map((s) => s.manualGroupId!)
        order.splice(before, 0, id)
        const manualIds = withPartners(ctx.stripTabs).map((tab) => tab.id)
        const next = orderWithGroupsPermuted(
          manualIds,
          ctx.manualMembers,
          order
        )
        if (!next) return
        const byId = new Map(ctx.groupTabs.map((tab) => [tab.id, tab]))
        commitTabStripDrop({
          ...stripOpt,
          ordered: next.flatMap((tabId) => {
            const tab = byId.get(tabId)
            return tab ? [tab] : []
          }),
          tabId: members[0].id,
        })
        return
      }

      // A tab.
      const { slot, rest, plan, along } = drop
      const tabId = slot.tabId!
      const target = plan.target
      const wasAnchored = slot.anchored === true
      const fromGroup = slot.manualGroupId ?? null
      if (free) {
        // Grouping off and the manual sort: the order on screen is the
        // manual order, so the new one is written as it will show. Selected
        // tabs dragged together land there in their order, and all take the
        // place's pin and group.
        const movedIds = [
          tabId,
          ...along.flatMap((s) => (s.tabId ? [s.tabId] : [])),
        ]
        const ordered = orderAfterDrop(
          ctx.arranged.ordered,
          movedIds,
          gapAnchor(rest, target.gap),
          runFirst
        )
        commitTabStripDrop({
          ...stripOpt,
          // Always the whole order shown: the manual order behind it may
          // differ (pinned tabs synced elsewhere, a group's tab pulled out
          // of line), and the drop makes them one.
          ordered: withPartners(ordered),
          tabId,
          ...(movedIds.length > 1
            ? {
                tabIds: movedIds,
                anchored: target.anchored,
                manualGroupId: target.groupId,
              }
            : {
                anchored:
                  target.anchored !== wasAnchored ? target.anchored : undefined,
                manualGroupId:
                  target.groupId !== fromGroup ? target.groupId : undefined,
              }),
        })
        return
      }
      // Grouped or sorted: a tab moves within its own run, or is pinned or
      // unpinned.
      if (target.anchored !== wasAnchored && !target.anchored) {
        // Unpinned: the view puts it where it goes (as "Unpin tab" does).
        setTabAnchored(tabId, false)
        return
      }
      const inPinned = (s: StripSlot) => s.kind === "tab" && s.anchored === true
      const inRun = (s: StripSlot) =>
        s.kind === "tab" && s.anchored !== true && s.runKey === slot.runKey
      const lane = laneOrderAfterDrop(
        rest,
        target.gap,
        tabId,
        target.anchored ? inPinned : inRun
      )
      if (!target.anchored && ctx.sortIsRecent) {
        // Sorted by recent activity: the tab is held where it now sits among
        // its run, between its new neighbours' activity; the manual order
        // stays as it is.
        const hold = holdForRecentDrop(
          lane.flatMap((id) => {
            const tab = ctx.tabById.get(id)
            return tab ? [tab] : []
          }),
          tabId,
          ctx.activity,
          ctx.holds
        )
        if (hold !== undefined) setSortHold(tabId, hold)
        return
      }
      const order = reinsertInGroupOrder(ctx.stripTabs, lane, tabId)
      commitTabStripDrop({
        ...stripOpt,
        ordered: order ? withPartners(order) : undefined,
        tabId,
        anchored: target.anchored !== wasAnchored ? target.anchored : undefined,
      })
    },
    [
      commitTabStripDrop,
      groupId,
      setBandOrder,
      setFolderOrder,
      setSortHold,
      setTabAnchored,
    ]
  )

  // What a tab drop would do, said beside it: pin, unpin, into or out of a
  // group. A plain move says nothing (its neighbours make room).
  const describeDrop = useCallback(
    (drop: StripDrop): TabDropBadgeContent | null => {
      if (drop.kind !== "tab") return null
      const { slot, plan } = drop
      const target = plan.target
      if (target.anchored && slot.anchored !== true) {
        return { kind: "pin", text: tTabs("dropPin") }
      }
      if (!target.anchored && slot.anchored === true) {
        return { kind: "unpin", text: tTabs("dropUnpin") }
      }
      if (target.groupId === (slot.manualGroupId ?? null)) return null
      if (target.groupId == null) {
        return { kind: "leave", text: tTabs("dropLeaveGroup") }
      }
      const group = useTabStore.getState().manualGroups.groups[target.groupId]
      return {
        kind: "join",
        text: tTabs("dropJoinGroup", {
          name: group?.name || tTabs("unnamedGroup"),
        }),
        tint: manualGroupTintVars(group?.color ?? "grey"),
      }
    },
    [tTabs]
  )

  // Selected tabs dragged together: how many go, with what the drop does to
  // them.
  const describeStripDrop = useCallback(
    (drop: StripDrop): TabDropBadgeContent | null => {
      if (drop.kind !== "tab" || drop.along.length === 0) {
        return describeDrop(drop)
      }
      const count = drop.along.length + 1
      const change = drop.plan.changed ? describeDrop(drop) : null
      return change
        ? { ...change, count }
        : { kind: "move", text: tTabs("draggedTabs", { count }) }
    },
    [describeDrop, tTabs]
  )

  // A press on a tab of a sorted strip that is pulled sideways: say why it
  // won't move, with a way out.
  const handleBlockedPress = useCallback(
    (slot: StripSlot) => {
      if (slot.kind !== "tab" || slot.anchored === true) return
      toast(tTabs("dragSortedTitle"), {
        id: DRAG_NEEDS_MANUAL_TOAST_ID,
        description: tTabs("dragSortedDescription"),
        action: {
          label: tTabs("switchToManualOrder"),
          onClick: switchToManualOrder,
        },
      })
    },
    [switchToManualOrder, tTabs]
  )

  // Out of the window: what a tear-off handler gets (see `lib/tab-tear-off`).
  const tearOffRequest = useCallback(
    (
      lifted: {
        kind: "tab" | "run"
        slot: StripSlot
        along: readonly StripSlot[]
      },
      point: {
        clientX: number
        clientY: number
        screenX: number
        screenY: number
      }
    ): TabTearOffRequest | null => {
      const st = useTabStore.getState()
      const panesOf = (id: string) => {
        const partner = st.splitTabs[id]?.partner
        return partner ? [id, partner] : [id]
      }
      const base = { stripGroupId: groupId ?? null, ...point }
      if (lifted.kind === "tab" && lifted.slot.tabId && lifted.along.length) {
        // Selected tabs dragged out together: the ones that can move (no
        // drafts or sub-agent threads), in strip order, as loose tabs.
        const picked = new Set(
          [lifted.slot, ...lifted.along].flatMap((s) =>
            s.tabId ? [s.tabId] : []
          )
        )
        const movable = dropContextRef.current.arranged.ordered
          .map((tab) => tab.id)
          .filter((id) => picked.has(id) && st.exportTabTransfer(id) != null)
        if (movable.length === 0) return null
        return {
          ...base,
          kind: "tab",
          tabIds: movable.flatMap(panesOf),
          title: tTabs("draggedTabs", { count: movable.length }),
        }
      }
      if (lifted.kind === "tab" && lifted.slot.tabId) {
        const tab = st.tabs.find((t) => t.id === lifted.slot.tabId)
        if (!tab) return null
        return {
          ...base,
          kind: "tab",
          tabIds: panesOf(tab.id),
          title: tab.title,
        }
      }
      const id = lifted.slot.manualGroupId
      if (!id) return null
      const ordered = dropContextRef.current.arranged.ordered
      return {
        ...base,
        kind: "group",
        tabIds: ordered
          .filter((tab) => st.manualGroups.members[tab.id] === id)
          .flatMap((tab) => panesOf(tab.id)),
        title: st.manualGroups.groups[id]?.name ?? "",
      }
    },
    [groupId, tTabs]
  )

  // Pulled off the strip: the card that follows the pointer (the tab as it
  // looks on the strip, with who runs it and where; a group by its name and
  // color; how many tabs go).
  const ghostOf = useCallback(
    (lifted: StripLifted): TabDetachGhostContent | null => {
      const st = useTabStore.getState()
      const ctx = dropContextRef.current
      if (lifted.kind === "tab") {
        const id = lifted.slot.tabId
        const tab = id ? st.tabs.find((t) => t.id === id) : undefined
        if (!tab) return null
        const partnerId = st.splitTabs[tab.id]?.partner
        const partner = partnerId
          ? st.tabs.find((t) => t.id === partnerId)
          : undefined
        const folder = ctx.folderIndex.get(tab.folderId)
        const subagent = tab.kind === "subagent"
        return {
          kind: "tab",
          count: 1 + lifted.along.length,
          tab: {
            title: tab.title,
            agentType: subagent ? null : tab.agentType,
            agentLabel: subagent ? null : getAgentLabel(tab.agentType),
            status: tab.status,
            folderName: folder
              ? folder.isChat
                ? tTabs("chatGroup")
                : folder.alias || folder.name
              : null,
            subagent,
            splitTitle: partner?.title ?? null,
            preview: !tab.isPinned,
          },
        }
      }
      const runKey = lifted.slot.runKey
      const label = ctx.entries.find(
        (entry) => entry.kind === "label" && entry.run.key === runKey
      )
      const count =
        label?.kind === "label" ? label.count : Math.max(1, lifted.count - 1)
      const groupId = lifted.slot.manualGroupId
      if (groupId) {
        const group = st.manualGroups.groups[groupId]
        return {
          kind: "group",
          name: group?.name || tTabs("unnamedGroup"),
          tint: manualGroupTintVars(group?.color ?? "grey"),
          tintKind: "manual",
          count,
        }
      }
      const visual = runKey ? ctx.runVisuals.get(runKey) : undefined
      return {
        kind: "group",
        name: visual?.label ?? "",
        tint: visual?.style,
        tintKind: "run",
        count,
      }
    },
    [tTabs]
  )

  const { onPointerDown: handleStripPointerDown } = useStripDrag({
    stripRef: scrollRef,
    getModel: () => dragModelRef.current,
    isCoarsePointer,
    onDrop: handleDrop,
    onBlockedPress: handleBlockedPress,
    describe: describeStripDrop,
    external,
    ghostOf,
    tearOffRequest,
  })

  // ── Keyboard ─────────────────────────────────────────────────────────────
  // The strip is one Tab stop (the tab in front); the arrow keys, Home and End
  // move along its tabs and group chips; Enter or Space picks a tab (a chip,
  // a button, folds its group); the menu key, Shift+F10 or Alt+Enter opens the
  // focused tab's or chip's menu.
  const handleStripKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const strip = scrollRef.current
      const target = event.target as HTMLElement | null
      if (!strip || !target || target.closest("input, textarea")) return
      const focusables = Array.from(
        strip.querySelectorAll<HTMLElement>(STRIP_FOCUSABLE)
      )
      // Only the strip's own tabs and chips: a key pressed in a tab's menu
      // (a portal, so its events bubble here) is the menu's.
      const at = focusables.indexOf(target)
      if (at < 0) return
      // Escape lets go of the selection (a Shift/⌘-click leaves the keyboard
      // on the clicked tab).
      if (
        event.key === "Escape" &&
        useTabStore.getState().selectedTabIds.length > 0
      ) {
        event.preventDefault()
        event.stopPropagation()
        clearTabSelection()
        return
      }
      const go = (index: number) => {
        const next =
          focusables[Math.max(0, Math.min(focusables.length - 1, index))]
        if (!next) return
        event.preventDefault()
        event.stopPropagation()
        next.focus()
        next.scrollIntoView?.({ block: "nearest", inline: "nearest" })
      }
      // Shift+←/→: on to the next tab, the selection running from the tab in
      // front to it.
      if (
        event.shiftKey &&
        !event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        (event.key === "ArrowRight" || event.key === "ArrowLeft")
      ) {
        const step = event.key === "ArrowRight" ? 1 : -1
        let i = at + step
        while (
          i >= 0 &&
          i < focusables.length &&
          focusables[i].getAttribute("role") !== "tab"
        ) {
          i += step
        }
        event.preventDefault()
        event.stopPropagation()
        const next = focusables[i]
        if (!next) return
        next.focus()
        next.scrollIntoView?.({ block: "nearest", inline: "nearest" })
        const id = next.closest("[data-tab-id]")?.getAttribute("data-tab-id")
        if (id) handleSelectGesture(id, { range: true, toggle: false })
        return
      }
      if (isMenuKey(event)) {
        event.preventDefault()
        event.stopPropagation()
        const rect = target.getBoundingClientRect()
        target.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: rect.left + Math.min(16, rect.width / 2),
            clientY: rect.bottom,
          })
        )
        return
      }
      // A chord is a shortcut (⌘⌥← / ⌘⌥→ step through spaces), not a move
      // along the strip.
      if (event.metaKey || event.ctrlKey || event.altKey) return
      switch (event.key) {
        case "ArrowRight":
          go(at + 1)
          return
        case "ArrowLeft":
          go(at - 1)
          return
        case "Home":
          go(0)
          return
        case "End":
          go(focusables.length - 1)
          return
        case "Enter":
        case " ": {
          if (target.getAttribute("role") !== "tab") return
          const id = target
            .closest("[data-tab-id]")
            ?.getAttribute("data-tab-id")
          if (!id) return
          event.preventDefault()
          event.stopPropagation()
          handleTabSwitch(id)
          return
        }
      }
    },
    [clearTabSelection, handleSelectGesture, handleTabSwitch]
  )

  // While tabs follow the folder, the unsplit strip stays up for a folder with
  // nothing open: its "+" is how that folder gets its first conversation.
  if (groupTabs.length === 0 && (groupId != null || !tabsFollowFolder)) {
    return null
  }

  const activePos = entries.findIndex(
    (e) => e.kind === "tab" && e.tab.id === displayEntryId
  )
  const adjacencyAt = (pos: number): "before" | "after" | undefined =>
    activePos < 0
      ? undefined
      : pos === activePos - 1
        ? "before"
        : pos === activePos + 1
          ? "after"
          : undefined
  // When the LAST entry is the active tab, the trailing new-conversation
  // wrapper is its right neighbour — it needs the same baseline inset a tab
  // neighbour gets, so the active tab's right reverse-corner foot doesn't leave
  // a stray line poking out from under it (globals.css).
  const lastTabActive = activePos >= 0 && activePos === entries.length - 1
  // The keyboard's way in: the tab in front, or the first tab.
  const focusEntryId =
    activePos >= 0
      ? displayEntryId
      : (
          entries.find((e) => e.kind === "tab") as
            | { kind: "tab"; tab: TabItemData }
            | undefined
        )?.tab.id

  return (
    <div
      ref={scrollRef}
      role="tablist"
      aria-orientation="horizontal"
      onPointerDown={handleStripPointerDown}
      onKeyDown={handleStripKeyDown}
      // Cross-group drop target: group strips advertise their group id for the
      // drag hit-test and tint while a foreign tab hovers.
      data-conv-group-strip={groupId ?? undefined}
      onWheel={handleStripWheel}
      // Fills the title-bar strip and shrinks browser-style to share the row (see
      // TabItem): flush (`gap-0`) so hairline separators read as dividers, no
      // scrollbar (`overflow-hidden` still scrolls programmatically), and no
      // bottom border so the active (white) tab merges into the detail header
      // below. It hosts the trailing new-conversation button + drag spacer as its
      // own last children so the tabs, button, and spacer size in ONE flex line:
      // the tabs keep their equal `basis-48` width until the row fills, then
      // shrink together, and the button always hugs the last tab. `pl-2` only
      // (NOT `px-2`): the first tab keeps its left gutter for the first-child
      // seam-patch, but there's NO right padding so the trailing wrapper's
      // `ws-strip-line` reaches the group's right edge and the bottom hairline
      // stays continuous into the right reserve. `scroll-pr-32` keeps a tab
      // scrolled into view clear of the sticky buttons at the right edge.
      className={cn(
        "pt-1.5 flex h-full min-w-0 flex-1 items-stretch gap-0 overflow-x-auto overflow-y-hidden pl-2 scroll-pr-32 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        isDropTarget && "bg-primary/8"
      )}
    >
      {entries.map((entry, pos) => {
        if (entry.kind === "fork-placeholder") {
          return (
            <ForkPlaceholderTab
              key={entry.id}
              slotKey={`fork:${entry.id}`}
              adjacentActive={adjacencyAt(pos)}
            />
          )
        }
        if (entry.kind === "label") {
          const run = entry.run
          if (run.kind === "manual") {
            const group = manualGroups.groups[run.groupId]
            const moves = groupMoves.get(run.groupId)
            return (
              <ManualGroupChip
                key={`group-label-${run.key}`}
                slotKey={`run:${run.key}`}
                runKey={run.key}
                groupId={run.groupId}
                name={group?.name ?? ""}
                color={group?.color ?? "grey"}
                count={entry.count}
                attentionCount={entry.attentionCount}
                collapsed={entry.collapsed}
                adjacentActive={adjacencyAt(pos)}
                editing={editingGroupId === run.groupId}
                canMoveLeft={moves?.left ?? false}
                canMoveRight={moves?.right ?? false}
                actions={chipActions}
              />
            )
          }
          const visual = runVisuals.get(run.key)
          return (
            <TabGroupLabel
              key={`group-label-${run.key}`}
              slotKey={`run:${run.key}`}
              runKey={run.key}
              label={visual?.label ?? ""}
              count={entry.count}
              attentionCount={entry.attentionCount}
              collapsed={entry.collapsed}
              accentStyle={visual?.style}
              adjacentActive={adjacencyAt(pos)}
              movable={autoRunCount > 1}
              onToggle={toggleRunCollapsed}
            />
          )
        }
        const tab = entry.tab
        const folderInfo = folderIndex.get(tab.folderId)
        // Drafts are group-bound: no cross-group drag, no move / split-and-move
        // menu items. Within-group sorting is untouched. See `moveTabToGroup`
        // for why. A sub-agent's tab has no conversation either, and is no
        // draft: it moves like a session's.
        const isDraft = tab.conversationId == null && tab.kind !== "subagent"
        const split = shownSplit[tab.id]
        const splitPartner = split ? tabById.get(split.partner) : undefined
        // A split tab with a draft in a pane stays in its group, like the
        // draft itself.
        const groupBound =
          isDraft || (splitPartner != null && isDraftTab(splitPartner))
        const isActive = tab.id === displayEntryId
        // Neighbours of the active tab inset their workspace-bg baseline so the
        // active tab's transparent reverse-corner foot (which flares over them)
        // doesn't leave a stray line under it (globals.css `data-adjacent-active`).
        const adjacentActive = adjacencyAt(pos)
        const anchored = tab.isAnchored === true
        const reorderable = sortDrags || anchored
        const inGroup = entry.manualGroupId != null
        return (
          <TabItem
            key={tab.id}
            slotKey={`tab:${tab.id}`}
            tab={tab}
            isActive={isActive}
            focusable={tab.id === focusEntryId}
            isTileMode={isTileMode}
            embedded
            adjacentActive={adjacentActive}
            folderName={folderInfo?.name ?? null}
            folderBranch={branches.get(tab.folderId) ?? null}
            isSplit={isSplit}
            canSplitMove={canSplitMove && !groupBound}
            canMoveToGroup={!groupBound}
            moveTargets={moveTargets}
            onSwitch={handleTabSwitch}
            // A split tab closes as one (`closeSplitTab` is `closeTab` for
            // any other tab).
            onClose={closeSplitTab}
            onCloseOthers={closeOtherTabs}
            canCloseToRight={closableRight.has(tab.id)}
            onCloseToRight={handleCloseToRight}
            onCloseAll={closeAllTabs}
            onPin={pinTab}
            anchored={anchored}
            onSetAnchored={setTabAnchored}
            onSwitchToManualOrder={
              sortIsManual ? undefined : switchToManualOrder
            }
            onToggleTile={handleToggleTile}
            onSplit={handleSplit}
            onMoveToGroup={moveTabToGroup}
            onToggleSplitOrientation={handleToggleSplitOrientation}
            onUnsplit={handleUnsplit}
            onUnsplitAll={unsplitAll}
            isCoarsePointer={isCoarsePointer}
            reorderable={reorderable}
            dragDisabledHint={
              reorderable ? undefined : tTabs("dragNeedsManualSort")
            }
            runKey={entry.runKey}
            accentStyle={
              entry.runKey !== ANCHORED_RUN_KEY
                ? runVisuals.get(entry.runKey)?.style
                : undefined
            }
            accentVariant={inGroup ? "group" : "run"}
            manualGroupId={manualGroups.members[tab.id]}
            groupMenu={groupMenu}
            onOpenConversations={openConversations}
            splitPartner={splitPartner}
            splitOrientation={split?.orientation}
            focusedPane={
              isActive && splitPartner
                ? displayActiveId === splitPartner.id
                  ? "second"
                  : "first"
                : null
            }
            onFocusPane={handleTabSwitch}
            onSplitWith={openSplitPicker}
            onUnsplitTab={unsplitTab}
            onToggleSplitTabOrientation={toggleSplitTabOrientation}
            selected={selectedSet.has(tab.id)}
            selection={selectedSet.has(tab.id) ? stripSelection : undefined}
            selectionMenu={selectionMenu}
            onSelectGesture={handleSelectGesture}
          />
        )
      })}
      {/* The new-conversation button + drag spacer (+ the maximize/restore
          button, flush right, while a file column sits beside this one) are the
          strip's own trailing children, so they share the tabs' flex line —
          the new-conversation button hugs the last tab and the spacer fills
          the leftover row as a window-drag region. They are no slots, so
          dragging a tab only ever permutes the tabs. Wrapped in one `flex-1`
          `ws-strip-line` box so the workspace-bg bottom hairline runs
          unbroken under all of them — the short `self-start h-7` buttons
          can't carry the line themselves. NO `min-w-0`: its min-content (the
          shrink-0 buttons + the spacer's `min-w-10`) is its floor, so under
          many-tab overflow the tabs shrink to reserve it instead of it
          collapsing to 0 and clipping the buttons. */}
      <div
        // `relative` anchors two decorative pseudo-elements: the
        // `data-adjacent-active` inset baseline (globals.css `.ws-strip-line`
        // `::after`) used when the last tab is active, and the `tab-strip-tail`
        // `::before` vertical separator shown between the last NON-active tab and
        // the new-conversation button. Inter-tab separators sit on each tab's
        // LEFT edge (`.browser-tab-item::before`), so the last tab's RIGHT edge —
        // where this flush-pinned button begins — otherwise has none. Only the
        // conversation strip carries `tab-strip-tail`: the file strip pins an
        // add-tab button in the same place but stays divider-free, so its "+"
        // reads as belonging to the empty run of strip rather than to the tabs.
        data-adjacent-active={lastTabActive ? "after" : undefined}
        // Where the visible row ends for a drag's edge scrolling.
        data-strip-tail
        // Sticky: once the tabs overflow and the strip scrolls, the buttons
        // stay pinned at its right edge on the strip's own background.
        className="tab-strip-tail sticky right-0 z-20 flex h-full flex-1 items-stretch bg-muted ws-transparent-bg ws-strip-line"
      >
        <button
          type="button"
          onClick={handleNewConversation}
          // Ghost-style CIRCULAR icon button (STRIP_ICON_BTN: the shape, the
          // midline seating and the frosted adaptive hover), evenly inset from
          // the strip's three visible edges so its round hover fill never
          // touches the last tab: seated against the group's `pt-1.5` top it
          // has 6px above and below, and `ml-1.5` adds a matching 6px LEFT gap
          // from the last tab's edge.
          className={cn(STRIP_ICON_BTN, "ml-1.5 mr-0.5")}
          aria-label={t("newConversation")}
          title={t("newConversation")}
        >
          <SquarePen className="h-3.5 w-3.5" />
        </button>
        {/* The strip's view: how tabs are grouped and how they are sorted,
            two independent choices. Same ghost-circle style as the
            new-conversation button; tinted while anything but the plain view
            is on, so a strip that won't drag never looks like a bug. The menu
            stays open on a pick, so both can be set in one go. */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-tab-arrange-trigger
              className={cn(
                STRIP_ICON_BTN,
                "mr-0.5",
                (grouped || !sortIsManual) && "text-primary"
              )}
              aria-label={tTabs("arrangeTabs")}
              title={tTabs("arrangeTabs")}
            >
              <ArrowDownWideNarrow className="h-3.5 w-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            <DropdownMenuLabel>{tTabs("groupBy")}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={groupBy}
              onValueChange={(value) => setGroupBy(value as TabGroupBy)}
            >
              {TAB_GROUP_BYS.map((option) => (
                <DropdownMenuRadioItem
                  key={option}
                  value={option}
                  data-tab-group-by={option}
                  onSelect={(event) => event.preventDefault()}
                >
                  <span className="flex flex-col gap-0.5">
                    <span>{tTabs(GROUP_BY_LABEL[option].label)}</span>
                    <span className="text-xs text-muted-foreground">
                      {tTabs(GROUP_BY_LABEL[option].hint)}
                    </span>
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{tTabs("sortBy")}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={shownSort}
              onValueChange={(value) => setSort(value as TabSort)}
            >
              {TAB_SORTS.map((option) => {
                // Status bands already are one status each.
                const redundant = option === "status" && groupBy === "status"
                return (
                  <DropdownMenuRadioItem
                    key={option}
                    value={option}
                    data-tab-sort={option}
                    disabled={redundant}
                    onSelect={(event) => event.preventDefault()}
                  >
                    <span className="flex flex-col gap-0.5">
                      <span>{tTabs(SORT_LABEL[option].label)}</span>
                      <span className="text-xs text-muted-foreground">
                        {redundant
                          ? tTabs("sortStatusRedundant")
                          : tTabs(SORT_LABEL[option].hint)}
                      </span>
                    </span>
                  </DropdownMenuRadioItem>
                )
              })}
            </DropdownMenuRadioGroup>
            {/* "Manual" above brings back the order last dragged; this keeps
                the one on screen instead, so nothing moves. */}
            {!sortIsManual && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  data-tab-keep-order
                  onSelect={switchToManualOrder}
                >
                  <span className="flex flex-col gap-0.5">
                    <span>{tTabs("switchToManualOrder")}</span>
                    <span className="text-xs text-muted-foreground">
                      {tTabs("switchToManualOrderHint")}
                    </span>
                  </span>
                </DropdownMenuItem>
              </>
            )}
            {/* Where a session picked in the sidebar or ⌘K opens. A tab
                preference like the two above, kept per device. */}
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{tTabs("openSessionIn")}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={sessionOpenMode}
              onValueChange={(value) =>
                setSessionOpenMode(value as SessionOpenMode)
              }
            >
              {SESSION_OPEN_MODES.map((option) => (
                <DropdownMenuRadioItem
                  key={option}
                  value={option}
                  data-session-open-mode={option}
                  onSelect={(event) => event.preventDefault()}
                >
                  <span className="flex flex-col gap-0.5">
                    <span>{tTabs(OPEN_MODE_LABEL[option].label)}</span>
                    <span className="text-xs text-muted-foreground">
                      {tTabs(OPEN_MODE_LABEL[option].hint)}
                    </span>
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            {/* Whatever the choice, the gesture can ask for one or the
                other: a line for the sidebar, where ⌘ and ⇧ select, and one
                for ⌘K (see `intentFromModifiers`). */}
            <p className="px-3 pt-1 pb-2 text-xs whitespace-pre-line text-muted-foreground">
              {tTabs("openModifiersHint")}
            </p>
          </DropdownMenuContent>
        </DropdownMenu>
        {/* Drag spacer, floored at `min-w-10` (40px) instead of `min-w-0`: even
            when many tabs overflow and squeeze this region, a grabbable
            window-drag gap always remains to the RIGHT of the new-conversation
            button, so the button never reaches the strip's right edge (or the
            maximize button) and the packed strip stays draggable. Group strips
            keep the drag region too: while split there is NO dedicated
            title-bar row above the shells (the workspace layout drops it), so
            each strip's tail is that group's slice of the window-drag surface —
            for the top row it IS the title bar, and lower rows offer the same
            grab area, mirroring the unsplit strip. */}
        <div data-tauri-drag-region className="h-full min-w-10 flex-1" />
        {/* Maximize/restore, flush right like the file strip's own: the
            conversation column over the whole middle area with the file column
            hidden under it, and back. `mr-1.5` gives it the 6px inset from the
            strip's right edge it has above and below. */}
        {showMaximize && groupTabs.length > 0 && (
          <button
            type="button"
            onClick={toggleConversationMaximized}
            className={cn(
              STRIP_ICON_BTN,
              "mr-1.5",
              conversationMaximized && "text-primary"
            )}
            aria-label={conversationMaximized ? t("restore") : t("maximize")}
            aria-pressed={conversationMaximized}
            title={conversationMaximized ? t("restore") : t("maximize")}
          >
            {conversationMaximized ? (
              <Minimize2 className="h-3.5 w-3.5" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
          </button>
        )}
      </div>
    </div>
  )
}
