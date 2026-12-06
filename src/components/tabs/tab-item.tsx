"use client"

import {
  memo,
  useCallback,
  useMemo,
  useRef,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from "react"
import { BotIcon, Columns2, Pin, Rows2, X } from "lucide-react"
import { useTranslations } from "next-intl"
import { cn, handleMiddleClickClose } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { AgentIcon } from "@/components/agent-icon"
import { CriticalFlag } from "@/components/conversations/critical-flag"
import { TalkBadge } from "@/components/conversations/talk-badge"
import { SessionActionsMenuItems } from "@/components/conversations/session-actions-menu"
import {
  openSessionDialog,
  useKnownConversationSummary,
} from "@/components/conversations/session-dialog-host"
import { useSessionActionHandlers } from "@/hooks/use-session-action-handlers"
import type { ConversationStatus } from "@/lib/types"
<<<<<<< HEAD
import {
  ConversationStatusDot,
  type ConversationStatusDotActivity,
} from "@/components/conversations/conversation-status-dot"
import { useBackgroundTitle } from "@/components/conversations/session-activity"
import { useConversationBackground } from "@/stores/conversation-background-store"
import { useConversationAttentionStore } from "@/stores/conversation-attention-store"
import {
  ATTENTION_KIND_VISUAL,
  AttentionKindBadge,
} from "@/components/conversations/attention-kind"
=======
import { ConversationStatusDot } from "@/components/conversations/conversation-status-dot"
import { useAwaitingAnswer } from "@/hooks/use-conversation-attention"
>>>>>>> upstream/main
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { TabWindowMenuItems } from "./tab-window-menu"
import { TabHistoryMenuItems } from "./tab-history-menu"
import {
  TabSelectionMenuItems,
  type TabSelectionMenu,
} from "./tab-selection-menu"
import type { TabItem as TabItemData } from "@/contexts/tab-context"
import type { SplitDirection } from "@/lib/tab-group-layout"
import type { SplitTabOrientation } from "@/lib/split-tabs"
import {
  manualGroupTintVars,
  type ManualGroupColor,
} from "@/lib/manual-tab-groups"

/** A group this tab could move to (every group EXCEPT the tab's own), labeled
 *  by its traversal-order number and its selected tab's title. */
export interface TabMoveTarget {
  groupId: string
  index: number
  title: string | null
}

/** How a modified click on a tab changes the strip's selection: Shift takes
 *  the range from the tab in front (`range`), ⌘/Ctrl adds or removes the tab
 *  (`toggle`), both add the range. */
export interface TabSelectGesture {
  range: boolean
  toggle: boolean
}

/** A click with Shift, ⌘ or Ctrl held: a selection gesture, not a switch. */
function selectGestureOf(event: {
  shiftKey: boolean
  metaKey: boolean
  ctrlKey: boolean
}): TabSelectGesture | null {
  const toggle = event.metaKey || event.ctrlKey
  if (!event.shiftKey && !toggle) return null
  return { range: event.shiftKey, toggle }
}

/** One of the user's tab groups on the strip, as the tab menu lists it. */
export interface TabGroupOption {
  id: string
  name: string
  color: ManualGroupColor
}

/** The tab menu's tab-group items, shared by every tab of a strip: stable
 *  while the strip's groups don't change (this component is memoized). */
export interface TabGroupMenu {
  /** The groups on this strip, in strip order. */
  groups: readonly TabGroupOption[]
  onNewGroup: (tabId: string) => void
  onAddToGroup: (tabId: string, groupId: string) => void
  onRemoveFromGroup: (tabId: string) => void
}

interface TabItemProps {
  tab: TabItemData
  /** Its slot on the strip (`data-strip-slot`): what the strip's drag finds
   *  it by. */
  slotKey: string
  isActive: boolean
  isTileMode: boolean
  /** Browser-style shrink: fill/shrink to share the row width instead of a
   *  fixed intrinsic size (title-bar embedded strips). Off = mobile scroll row. */
  embedded?: boolean
  /** Whether this tab immediately precedes/follows the active tab. With a
   *  workspace background image the active tab's transparent reverse-corner foot
   *  flares 0.5rem over this neighbour; the strip drives this so the neighbour can
   *  inset its baseline to meet the foot instead of poking a stub under it. */
  adjacentActive?: "before" | "after"
  folderName: string | null
  folderBranch: string | null
  /** More than one split group exists — shows the group-management items. */
  isSplit: boolean
  /** This tab's group has ≥ 2 tabs, so "Split and Move" leaves a non-empty
   *  group behind (moving the only tab would just shift the group). */
  canSplitMove: boolean
  /** This tab may change groups at all. False for DRAFTS: an unsent draft is the
   *  group's own scratch slot (its composer text, folder and agent live with the
   *  group), and every group can spawn one from its own strip. Only the move
   *  affordances are hidden — the group-management items stay. */
  canMoveToGroup: boolean
  moveTargets: TabMoveTarget[]
  onSwitch: (tabId: string) => void
  onClose: (tabId: string) => void
  onCloseOthers: (tabId: string) => void
  /** An unpinned tab follows this one in the strip. */
  canCloseToRight?: boolean
  onCloseToRight?: (tabId: string) => void
  onCloseAll: () => void
  /** Keep a preview open (double click). Not "Pin tab": see `anchored`. */
  onPin: (tabId: string) => void
  /** Pinned to the start of the strip ("Pin tab"): compact, with a pin mark
   *  where the close button would be, and no close button — the tab menu,
   *  a middle click or the close shortcut still close it. */
  anchored?: boolean
  onSetAnchored?: (tabId: string, anchored: boolean) => void
  /** Set while the strip is sorted: make the order on screen the manual one
   *  (see `useSwitchToManualOrder`). */
  onSwitchToManualOrder?: () => void
  onToggleTile: () => void
  onSplit: (tabId: string, direction: SplitDirection, move: boolean) => void
  onMoveToGroup: (tabId: string, targetGroupId: string) => void
  onToggleSplitOrientation: () => void
  onUnsplit: () => void
  onUnsplitAll: () => void
  isCoarsePointer: boolean
  /** False while the strip is sorted by status or name: that order is
   *  derived, so a drag would have nothing coherent to write back (a drag on a
   *  recent-activity strip holds the tab instead, see `TabSortHold`). Defaults
   *  to true. The drag itself is the strip's (`use-strip-drag`). */
  reorderable?: boolean
  /** Appended to the tooltip while `reorderable` is false, saying why. */
  dragDisabledHint?: string
  /** The group (run key) this tab is shown in while the strip is grouped. */
  runKey?: string
  /** Tint vars (`folderTitleTintVars`) for the thin group-color stripe along
   *  the tab's top edge, shown while grouped / sorted. Must be referentially
   *  stable per group — this component is memoized. */
  accentStyle?: CSSProperties
  /** `group`: the stripe of one of the user's tab groups, edge to edge, so
   *  the group's tabs read as one band in its color. */
  accentVariant?: "run" | "group"
  /** The tab the keyboard enters the strip on (roving tab index): the tab
   *  in front. */
  focusable?: boolean
  /** The user's tab group it is in. */
  manualGroupId?: string
  /** The tab-group items of its menu; omitted, the menu has none. */
  groupMenu?: TabGroupMenu
  /** Brings the conversation workspace back over a workbench route, for the
   *  session menu's "New Conversation". Must be stable. */
  onOpenConversations?: () => void
  /** A split tab: the tab in its second pane (`tab` is the first). The entry
   *  shows both titles, each with its own status, and acts on the pair. */
  splitPartner?: TabItemData
  splitOrientation?: SplitTabOrientation
  /** Which pane has the focus, while the split tab is the one in front. */
  focusedPane?: "first" | "second" | null
  /** A click on the second pane's half of a split tab focuses that pane. */
  onFocusPane?: (tabId: string) => void
  /** "Split with…" (or, on a split tab, "Change second pane…"): the picker
   *  for this tab's second pane. */
  onSplitWith?: (tabId: string) => void
  onUnsplitTab?: (tabId: string) => void
  onToggleSplitTabOrientation?: (tabId: string) => void
  /** Selected with other tabs (Shift/⌘-click): highlighted, and its menu
   *  acts on all of them. */
  selected?: boolean
  /** The strip's selected entries in strip order, while this tab is one of
   *  two or more (its menu is then `selectionMenu`'s). */
  selection?: readonly string[]
  selectionMenu?: TabSelectionMenu
  /** A click with Shift, ⌘ or Ctrl: changes the selection instead of
   *  switching. Omitted, such a click switches like any other. */
  onSelectGesture?: (tabId: string, gesture: TabSelectGesture) => void
}

export const TabItem = memo(function TabItem({
  tab,
  isActive,
  isTileMode,
  embedded = false,
  adjacentActive,
  folderName,
  folderBranch,
  isSplit,
  canSplitMove,
  canMoveToGroup,
  moveTargets,
  onSwitch,
  onClose,
  onCloseOthers,
  canCloseToRight = false,
  onCloseToRight,
  onCloseAll,
  onPin,
  anchored = false,
  onSetAnchored,
  onSwitchToManualOrder,
  onToggleTile,
  onSplit,
  onMoveToGroup,
  onToggleSplitOrientation,
  onUnsplit,
  onUnsplitAll,
  isCoarsePointer,
  reorderable = true,
  dragDisabledHint,
  runKey,
  accentStyle,
  accentVariant = "run",
  focusable = false,
  manualGroupId,
  groupMenu,
  slotKey,
  onOpenConversations,
  splitPartner,
  splitOrientation = "row",
  focusedPane = null,
  onFocusPane,
  onSplitWith,
  onUnsplitTab,
  onToggleSplitTabOrientation,
  selected = false,
  selection,
  selectionMenu,
  onSelectGesture,
}: TabItemProps) {
  const t = useTranslations("Folder.tabs")
<<<<<<< HEAD
  const tSidebar = useTranslations("Folder.sidebar")
  // A primitive per tab, so a change to any other conversation's row does not
  // re-render this tab.
  const conversationId = tab.conversationId
  const isCritical = useAppWorkspaceStore(
    (s) =>
      conversationId != null &&
      s.conversations.find((c) => c.id === conversationId)?.critical === true
  )
  const isTalk = useAppWorkspaceStore(
    (s) =>
      conversationId != null &&
      s.conversations.find((c) => c.id === conversationId)?.talk_mode === true
  )
  const { attention, dotActivity, dotTitle } = useTabStatusMark(conversationId)
=======
  // 等待原因复用侧栏已翻译好的三种说法，不新增文案。
  const tSidebar = useTranslations("Folder.sidebar")
  const itemRef = useRef<HTMLDivElement>(null)
  // Read off the same conversation-keyed index as the sidebar, so the tab and
  // its row agree (a delegated sub-agent's prompt marks both). The value is a
  // primitive: a prompt raised elsewhere re-renders only the tab it concerns.
  // A draft has no conversation row yet, so there is nothing to mark.
  const awaiting = useAwaitingAnswer(tab.conversationId)
>>>>>>> upstream/main

  const resolvedFolderName = folderName ?? String(tab.folderId)
  // A split tab names both its sessions.
  const shownTitle = splitPartner
    ? `${tab.title}  ⟷  ${splitPartner.title}`
    : tab.title
  const baseTooltip = folderBranch
    ? `${resolvedFolderName} · ${folderBranch}  —  ${shownTitle}`
    : `${resolvedFolderName}  —  ${shownTitle}`
  const tooltip =
    !reorderable && dragDisabledHint
      ? `${baseTooltip}\n${dragDisabledHint}`
      : baseTooltip

  const handleClick = useCallback(
    (event: ReactMouseEvent) => {
      const gesture = onSelectGesture ? selectGestureOf(event) : null
      if (gesture) {
        // The keyboard stays on the strip: Escape and Shift+arrows go on
        // from here.
        if (event.currentTarget instanceof HTMLElement) {
          event.currentTarget.focus({ preventScroll: true })
        }
        onSelectGesture?.(tab.id, gesture)
        return
      }
      onSwitch(tab.id)
    },
    [onSelectGesture, onSwitch, tab.id]
  )

  const handleDoubleClick = useCallback(
    (event: ReactMouseEvent) => {
      // Two quick Shift/⌘-clicks select; they keep no preview open.
      if (onSelectGesture && selectGestureOf(event)) return
      if (!tab.isPinned) {
        onPin(tab.id)
      }
    },
    [onPin, onSelectGesture, tab.id, tab.isPinned]
  )

  const handleClose = useCallback(() => {
    onClose(tab.id)
  }, [onClose, tab.id])

  const handleCloseOthers = useCallback(() => {
    onCloseOthers(tab.id)
  }, [onCloseOthers, tab.id])

  const handleCloseToRight = useCallback(() => {
    onCloseToRight?.(tab.id)
  }, [onCloseToRight, tab.id])

  const handleToggleAnchored = useCallback(() => {
    onSetAnchored?.(tab.id, !anchored)
  }, [anchored, onSetAnchored, tab.id])

  const handleSplitRight = useCallback(
    () => onSplit(tab.id, "right", false),
    [onSplit, tab.id]
  )
  const handleSplitDown = useCallback(
    () => onSplit(tab.id, "down", false),
    [onSplit, tab.id]
  )
  const handleSplitMoveRight = useCallback(
    () => onSplit(tab.id, "right", true),
    [onSplit, tab.id]
  )
  const handleSplitMoveDown = useCallback(
    () => onSplit(tab.id, "down", true),
    [onSplit, tab.id]
  )
  const handleMoveToOpposite = useCallback(() => {
    const target = moveTargets[0]
    if (target) onMoveToGroup(tab.id, target.groupId)
  }, [moveTargets, onMoveToGroup, tab.id])
  const handleSplitWith = useCallback(
    () => onSplitWith?.(tab.id),
    [onSplitWith, tab.id]
  )
  const handleUnsplitTab = useCallback(
    () => onUnsplitTab?.(tab.id),
    [onUnsplitTab, tab.id]
  )
  const handleToggleSplitTabOrientation = useCallback(
    () => onToggleSplitTabOrientation?.(tab.id),
    [onToggleSplitTabOrientation, tab.id]
  )
  // The tab menu's session actions: the pane with the focus, for a split tab.
  const menuConversationId =
    splitPartner && focusedPane === "second"
      ? splitPartner.conversationId
      : conversationId
  // The same pane's back / forward: a session's tab has them, a draft or a
  // sub-agent's thread not.
  const menuHistoryTab =
    splitPartner && focusedPane === "second" ? splitPartner : tab
  const menuHistoryTabId =
    menuHistoryTab.kind === "conversation" &&
    menuHistoryTab.conversationId != null
      ? menuHistoryTab.id
      : null

  // The tab-group items of the menu.
  // A new group asks for its name in place: the menu must not hand focus
  // back to the tab as it closes, or the name field loses it at once.
  const keepFocusRef = useRef(false)
  const handleNewGroup = useCallback(() => {
    keepFocusRef.current = true
    groupMenu?.onNewGroup(tab.id)
  }, [groupMenu, tab.id])
  const handleMenuCloseFocus = useCallback((event: Event) => {
    if (!keepFocusRef.current) return
    keepFocusRef.current = false
    event.preventDefault()
  }, [])
  const handleRemoveFromGroup = useCallback(
    () => groupMenu?.onRemoveFromGroup(tab.id),
    [groupMenu, tab.id]
  )
  const joinableGroups = useMemo(
    () =>
      (groupMenu?.groups ?? []).filter((group) => group.id !== manualGroupId),
    [groupMenu, manualGroupId]
  )
  const keepFocusOnClose = useCallback(() => {
    keepFocusRef.current = true
  }, [])
  // Opened on one of several selected tabs: the menu acts on all of them.
  const multiSelection =
    selected && selectionMenu && selection && selection.length >= 2
      ? selection
      : null

  return (
    <div
      data-strip-slot={slotKey}
      data-tab-id={tab.id}
      data-tab-run={runKey}
      data-manual-group={manualGroupId}
      data-tab-item
      data-active={embedded && isActive ? "true" : undefined}
      data-adjacent-active={embedded ? adjacentActive : undefined}
      data-anchored={anchored ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      data-split-tab={splitPartner ? splitPartner.id : undefined}
      className={cn(
        "relative",
        reorderable && "cursor-grab active:cursor-grabbing",
        // Embedded (browser-style): every tab is EQUAL width (`basis-48` = 12rem,
        // `grow-0` so they don't stretch to fill), so a long title and a short one
        // read uniform instead of one wide / one narrow. They still `shrink`
        // together (down to `min-w-28`, the label fading) once the row fills —
        // past that the strip scrolls instead of squeezing names away; above
        // that the fixed basis keeps them equal. The new-conversation button hugs
        // the last tab and the leftover row stays a window-drag region.
        // `browser-tab-item` draws the left-edge hairline separator (globals.css)
        // as a 1px divider at each shared edge; tabs sit flush (no gutter) so the
        // line is the only separation, and the inner row owns its own
        // `overflow-hidden`. The active tab is raised (`z-10`) so its reverse-corner
        // seat is never covered by a hovered neighbour's flare. Standalone: rounded
        // pill, intrinsic size + horizontal scroll (mobile). A pinned tab is
        // compact and never shrinks: a fixed 7.5rem, under the 12rem basis of
        // the rest, whose title is cut short (globals.css `data-anchored`).
        // A split tab holds two titles, so it is wider: half again a tab's
        // basis, and a pinned one a wider compact size.
        embedded
          ? anchored
            ? splitPartner
              ? "browser-tab-item w-48 shrink-0 grow-0 data-[active=true]:z-10"
              : "browser-tab-item w-30 shrink-0 grow-0 data-[active=true]:z-10"
            : splitPartner
              ? "browser-tab-item min-w-40 grow-0 shrink basis-72 data-[active=true]:z-10"
              : "browser-tab-item min-w-28 grow-0 shrink basis-48 data-[active=true]:z-10"
          : "rounded-full shrink-0",
        !isCoarsePointer && !embedded && "active:opacity-90 active:shadow-md",
        // Pushed against the edge of where it may go (its group, under a
        // sort or automatic grouping).
        "data-[drag-blocked=true]:opacity-60 data-[drag-blocked=true]:ring-1 data-[drag-blocked=true]:ring-destructive/60"
      )}
    >
      {/* Reverse (concave) bottom corners — the browser-tab seat (globals.css).
          Absolute + decorative, so it never affects layout. Rendered for every
          embedded tab; CSS reveals it when the tab is active or hovered. */}
      {embedded && <span aria-hidden className="browser-tab-seat" />}
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            role="tab"
            aria-selected={isActive}
            // Roving tab index: the strip is one stop for Tab, the arrow keys
            // move along it (see the strip's key handling).
            tabIndex={focusable ? 0 : -1}
            onClick={handleClick}
            onDoubleClick={handleDoubleClick}
            onMouseDown={(event) => handleMiddleClickClose(event, handleClose)}
            className={cn(
              "group/tab relative flex items-center h-full gap-1.5 text-xs",
              "cursor-pointer select-none transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset",
              embedded
                ? [
                    // Browser-style tab: seats against the shaded strip with a
                    // white (bg-background) active fill and a rounded top, reaching
                    // the strip's bottom so it merges into the detail header below.
                    // With a workspace background image on, the whole strip + all
                    // tabs go transparent (reveal the image); a hairline bottom
                    // border (ws-strip-line) runs under every non-active region
                    // while the active tab omits it and instead is outlined by a
                    // top+side "archway" (the browser-tab-item `::after`, globals.css)
                    // whose reverse-corner feet (browser-tab-seat) drop back onto
                    // that line — so the active tab is a gap the border detours
                    // around, not a filled box.
                    // `overflow-hidden` clips the shrunken
                    // row so a tight tab can't paint/click over its neighbor.
                    // `pb-1.5` balances the group's `pt-1.5` gap so the content
                    // (dot/title/close) centers on the h-10 strip's midline, not
                    // 3px low in the shorter tab box (the fill still reaches the
                    // strip bottom — padding only insets the content).
                    // `browser-tab-content` is the hover anchor for the label's
                    // state-driven fade (globals.css `.browser-tab-content:hover`
                    // widens the mask so the close button never covers the title).
                    "browser-tab-content w-full min-w-0 overflow-hidden rounded-t-lg px-2 pb-1.5",
                    isActive
                      ? "bg-background ws-transparent-bg text-foreground"
                      : "isolate browser-tab-hover text-muted-foreground hover:text-foreground ws-strip-line",
                    // Its selection mark paints between its fill and label.
                    isActive && selected && "isolate",
                    !isActive && selected && "text-foreground",
                  ]
                : [
                    "shrink-0 rounded-full px-3 hover:bg-primary/8",
                    isActive
                      ? "bg-primary/10 text-foreground"
                      : "text-muted-foreground",
                    selected && "isolate",
                  ]
            )}
          >
<<<<<<< HEAD
            {selected && (
              <span
                aria-hidden
                data-tab-selection-mark
                className="tab-selection-mark"
              />
            )}
            {accentStyle && (
              // Group color along the top edge (folder or status band), like a
              // browser's tab-group underline. `folder-title-tint` resolves the
              // light/dark tone in CSS; `bg-current` paints it. A tab group's
              // runs edge to edge, so its tabs read as one band.
              <span
                aria-hidden
                data-tab-accent={accentVariant}
                className={cn(
                  "folder-title-tint pointer-events-none absolute top-0 bg-current",
                  accentVariant === "group"
                    ? "inset-x-0 h-[3px]"
                    : "inset-x-2 h-0.5 rounded-b-full"
                )}
                style={accentStyle}
              />
            )}
            {splitPartner &&
              (splitOrientation === "column" ? (
                <Rows2
                  role="img"
                  aria-label={t("splitTab")}
                  data-split-tab-icon
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
              ) : (
                <Columns2
                  role="img"
                  aria-label={t("splitTab")}
                  data-split-tab-icon
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
              ))}
            {attention ? (
              <AttentionKindBadge
                kind={attention}
                label={tSidebar(ATTENTION_KIND_VISUAL[attention].label)}
                testId="tab-attention-badge"
                className="-mx-0.5"
              />
            ) : (
              <ConversationStatusDot
                status={tab.status as ConversationStatus | undefined}
                activity={dotActivity}
                title={dotTitle || undefined}
              />
            )}
            {/* A sub-agent's thread, read-only: said by its icon. A pinned
                tab's title is cut short, so its agent says which one it is,
                like a pinned browser tab's site icon. */}
            {tab.kind === "subagent" ? (
              <BotIcon
                aria-label={t("subagentTab")}
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            ) : anchored ? (
              <AgentIcon
                agentType={tab.agentType}
                className="size-3.5 shrink-0"
              />
            ) : null}
            {isCritical ? <CriticalFlag /> : null}
            {isTalk ? <TalkBadge /> : null}
=======
            <ConversationStatusDot
              status={tab.status as ConversationStatus | undefined}
              attention={awaiting}
              // 悬停可读到"在等什么"：静态紫色点本身说明不了原因，标签标题上
              // 的 folder / branch / title 组合也不会替它解释。
              title={
                awaiting ? tSidebar(`statusAwaiting.${awaiting}`) : undefined
              }
            />
>>>>>>> upstream/main
            <span
              className={cn(
                // Embedded: grow + shrink as the tab tightens, but instead of an
                // ellipsis the overflowing title fades out on the right
                // (browser-tab-label mask) — dissolving toward the close button so
                // the whole width is used. Standalone: ellipsis cap in the scroll row.
                // A split tab's first title sits mid-tab, clear of the close
                // button: its fade stays narrow on hover (split-tab-label).
                embedded
                  ? splitPartner
                    ? "min-w-0 flex-1 overflow-hidden whitespace-nowrap split-tab-label"
                    : "min-w-0 flex-1 overflow-hidden whitespace-nowrap browser-tab-label"
                  : "truncate max-w-[8.75rem]",
                !tab.isPinned && "[font-style:oblique]",
                focusedPane === "second" && "text-muted-foreground"
              )}
              data-split-pane-title={splitPartner ? "first" : undefined}
              title={tooltip}
            >
              {tab.title}
            </span>
            {splitPartner && (
              <SplitPaneSegment
                tab={splitPartner}
                embedded={embedded}
                dimmed={focusedPane === "first"}
                tooltip={tooltip}
                onFocus={onFocusPane}
              />
            )}
            {anchored ? (
              // Where the close button sits on other tabs, always shown. A
              // pinned tab has no close button, as in a browser.
              <span
                role="img"
                aria-label={t("pinnedMark")}
                data-tab-pin-mark
                className={cn(
                  "text-muted-foreground",
                  embedded
                    ? "pointer-events-none absolute right-2 top-0 bottom-1.5 my-auto flex h-4 w-4 items-center justify-center"
                    : "shrink-0 p-0.5"
                )}
              >
                <Pin className="h-3 w-3" />
              </span>
            ) : (
              <button
                type="button"
                // Not a stop of its own for Tab: the strip is one (see the
                // tab's roving tab index); the menu and ⌘W close by keyboard.
                tabIndex={-1}
                className={cn(
                  "rounded-md hover:bg-foreground/10",
                  // Embedded: an absolute overlay pinned to the right edge, so it
                  // claims no row space — the label runs the full width and fades
                  // under it (browser-tab-label), instead of the label stopping
                  // short of an always-reserved in-flow button. Centered via
                  // `top-0 bottom-1.5 my-auto` (no transform → crisp on WebKit; the
                  // `bottom-1.5` mirrors the content's `pb-1.5` so it lines up with
                  // the title). Pointer events are gated off while hidden so it can't
                  // eat clicks. Standalone: an in-flow chip in the scroll row.
                  embedded
                    ? "absolute right-2 top-0 bottom-1.5 my-auto flex h-4 w-4 items-center justify-center"
                    : "shrink-0 p-0.5",
                  isActive
                    ? "opacity-100"
                    : embedded
                      ? "opacity-0 pointer-events-none group-hover/tab:opacity-100 group-hover/tab:pointer-events-auto"
                      : "opacity-0 group-hover/tab:opacity-100"
                )}
                onClick={(event) => {
                  event.stopPropagation()
                  handleClose()
                }}
                aria-label={t("closeConversationTab")}
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent onCloseAutoFocus={handleMenuCloseFocus}>
          {multiSelection && selectionMenu ? (
            <TabSelectionMenuItems
              tabIds={multiSelection}
              menu={selectionMenu}
              groups={groupMenu?.groups ?? []}
              onBeforeNewGroup={keepFocusOnClose}
            />
          ) : (
            <>
              {/* Back / forward through the sessions the tab (the pane with
              the focus, for a split tab) showed before. */}
              {menuHistoryTabId != null && (
                <>
                  <TabHistoryMenuItems tabId={menuHistoryTabId} />
                  <ContextMenuSeparator />
                </>
              )}
              {onSetAnchored && (
                <ContextMenuItem
                  data-tab-pin-toggle
                  onSelect={handleToggleAnchored}
                >
                  {anchored ? t("unpinTab") : t("pinTab")}
                </ContextMenuItem>
              )}
              {/* Sorted strips don't drag; this makes the order on screen the
              manual one so they do. */}
              {onSwitchToManualOrder && (
                <ContextMenuItem
                  data-tab-keep-order
                  onSelect={onSwitchToManualOrder}
                >
                  {t("switchToManualOrder")}
                </ContextMenuItem>
              )}
              {/* The user's tab groups, as in a browser: a new group, one of the
              strip's groups, or out of its own. */}
              {groupMenu && (
                <>
                  <ContextMenuItem data-tab-new-group onSelect={handleNewGroup}>
                    {t("addToNewGroup")}
                  </ContextMenuItem>
                  {joinableGroups.length > 0 && (
                    <ContextMenuSub>
                      <ContextMenuSubTrigger data-tab-add-to-group>
                        {t("addToGroup")}
                      </ContextMenuSubTrigger>
                      <ContextMenuSubContent>
                        {joinableGroups.map((group) => (
                          <ContextMenuItem
                            key={group.id}
                            data-tab-group-option={group.id}
                            onSelect={() =>
                              groupMenu.onAddToGroup(tab.id, group.id)
                            }
                          >
                            <span
                              aria-hidden
                              className="manual-group-chip size-2.5 shrink-0 rounded-full"
                              style={manualGroupTintVars(group.color)}
                            />
                            <span className="max-w-48 truncate">
                              {group.name || t("unnamedGroup")}
                            </span>
                          </ContextMenuItem>
                        ))}
                      </ContextMenuSubContent>
                    </ContextMenuSub>
                  )}
                  {manualGroupId != null && (
                    <ContextMenuItem
                      data-tab-remove-from-group
                      onSelect={handleRemoveFromGroup}
                    >
                      {t("removeFromGroup")}
                    </ContextMenuItem>
                  )}
                </>
              )}
              {(onSetAnchored || onSwitchToManualOrder || groupMenu) && (
                <ContextMenuSeparator />
              )}
              <ContextMenuItem onSelect={handleClose}>
                {t("close")}
              </ContextMenuItem>
              <ContextMenuItem onSelect={handleCloseOthers}>
                {t("closeOthers")}
              </ContextMenuItem>
              {onCloseToRight && (
                <ContextMenuItem
                  data-tab-close-right
                  disabled={!canCloseToRight}
                  onSelect={handleCloseToRight}
                >
                  {t("closeToRight")}
                </ContextMenuItem>
              )}
              <ContextMenuSeparator />
              <TabWindowMenuItems
                tabId={tab.id}
                isSplit={splitPartner != null}
              />
              {/* The session's own actions, the very ones its sidebar row
              offers (rename, fork, move, continue in another agent, pin,
              critical, Talk, details, status, delete…). A draft has no
              session yet, and a sub-agent's thread is no session row. */}
              {menuConversationId != null && (
                <TabSessionActions
                  conversationId={menuConversationId}
                  onOpenConversations={onOpenConversations}
                />
              )}
              {/* One tab, two sessions: "Split with…" picks the session for its
              second pane (the same switcher as ⌘K); on a split tab it changes
              that pane, and the rest act on the pair. */}
              {onSplitWith && (
                <ContextMenuItem data-split-with onSelect={handleSplitWith}>
                  {splitPartner ? t("changeSecondPane") : t("splitWith")}
                </ContextMenuItem>
              )}
              {splitPartner && onToggleSplitTabOrientation && (
                <ContextMenuItem
                  data-split-tab-orientation
                  onSelect={handleToggleSplitTabOrientation}
                >
                  {splitOrientation === "column"
                    ? t("panesSideBySide")
                    : t("stackPanes")}
                </ContextMenuItem>
              )}
              {splitPartner && onUnsplitTab && (
                <ContextMenuItem data-unsplit-tab onSelect={handleUnsplitTab}>
                  {t("unsplitTab")}
                </ContextMenuItem>
              )}
              {(onSplitWith || (splitPartner && onUnsplitTab)) && (
                <ContextMenuSeparator />
              )}
              {/* IDEA-style split-group vocabulary. Plain "Split" seeds the new
              group with a fresh draft (a conversation can't be open in two
              groups at once), "Split and Move" relocates this tab. */}
              <ContextMenuItem onSelect={handleSplitRight}>
                {t("splitRight")}
              </ContextMenuItem>
              <ContextMenuItem onSelect={handleSplitDown}>
                {t("splitDown")}
              </ContextMenuItem>
              <ContextMenuItem
                disabled={!canSplitMove}
                onSelect={handleSplitMoveRight}
              >
                {t("splitAndMoveRight")}
              </ContextMenuItem>
              <ContextMenuItem
                disabled={!canSplitMove}
                onSelect={handleSplitMoveDown}
              >
                {t("splitAndMoveDown")}
              </ContextMenuItem>
              {isSplit && (
                <>
                  {/* Move affordances only — `moveTargets` still drives the
                  "Unsplit All" gate below, so a draft keeps every
                  group-management item. */}
                  {canMoveToGroup &&
                    (moveTargets.length === 1 ? (
                      <ContextMenuItem onSelect={handleMoveToOpposite}>
                        {t("moveToOppositeGroup")}
                      </ContextMenuItem>
                    ) : (
                      <ContextMenuSub>
                        <ContextMenuSubTrigger>
                          {t("moveToGroup")}
                        </ContextMenuSubTrigger>
                        <ContextMenuSubContent>
                          {moveTargets.map((target) => (
                            <ContextMenuItem
                              key={target.groupId}
                              onSelect={() =>
                                onMoveToGroup(tab.id, target.groupId)
                              }
                            >
                              <span className="shrink-0">
                                {t("groupLabel", { index: target.index })}
                              </span>
                              {target.title && (
                                <span className="max-w-40 truncate text-muted-foreground">
                                  {target.title}
                                </span>
                              )}
                            </ContextMenuItem>
                          ))}
                        </ContextMenuSubContent>
                      </ContextMenuSub>
                    ))}
                  <ContextMenuItem onSelect={onToggleSplitOrientation}>
                    {t("changeSplitterOrientation")}
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={onUnsplit}>
                    {t("unsplit")}
                  </ContextMenuItem>
                  {moveTargets.length >= 2 && (
                    <ContextMenuItem onSelect={onUnsplitAll}>
                      {t("unsplitAll")}
                    </ContextMenuItem>
                  )}
                </>
              )}
              <ContextMenuSeparator />
              <ContextMenuItem onSelect={onToggleTile}>
                {isTileMode ? t("untileDisplay") : t("tileDisplay")}
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem onSelect={onCloseAll}>
                {t("closeAll")}
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
    </div>
  )
})

/**
 * A tab's session section (`SessionActionsMenuItems`), mounted with the menu's
 * content, so only while the menu is open: the tab itself subscribes to no
 * more than the marks it draws. Nothing shows for a session this window has
 * no summary of yet. Its dialogs open in the workspace's host, clear of the
 * strip (see `SessionDialogHost`).
 */
function TabSessionActions({
  conversationId,
  onOpenConversations,
}: {
  conversationId: number
  onOpenConversations?: () => void
}) {
  const conversation = useKnownConversationSummary(conversationId)
  const handlers = useSessionActionHandlers(onOpenConversations)
  // The sidebar offers Export on its pinned rows (the section that reads as
  // "my go-to conversations"); a tab offers it for the same sessions.
  const exportMarkdown =
    conversation?.pinned_at != null ? handlers.onExportMarkdown : undefined
  const menuHandlers = useMemo(
    () => ({ ...handlers, onExportMarkdown: exportMarkdown }),
    [handlers, exportMarkdown]
  )
  const onOpenDialog = useCallback(
    (kind: Parameters<typeof openSessionDialog>[1]) =>
      openSessionDialog(conversationId, kind),
    [conversationId]
  )
  if (!conversation) return null
  return (
    <>
      <SessionActionsMenuItems
        conversation={conversation}
        handlers={menuHandlers}
        onOpenDialog={onOpenDialog}
        item={ContextMenuItem}
        surface="tab"
      />
      <ContextMenuSeparator />
    </>
  )
}

/**
 * What a tab's status mark shows for its session: blocked on the user (a
 * permission, a question, a plan), which outranks the dot, else the review
 * status dot with the live background activity it can't show by itself (the
 * agent running a turn of its own, or idle while its background tasks run).
 * Subscribed per conversation, so another session's update re-renders nothing.
 */
function useTabStatusMark(conversationId: number | null) {
  const background = useConversationBackground(conversationId)
  // A sub-agent the turn waits for is part of the turn, not background work.
  const besideTurn = background
    ? background.task_count -
      (background.tasks ?? []).filter((task) => task.kind === "subagent").length
    : 0
  const dotActivity: ConversationStatusDotActivity | null =
    background?.out_of_turn
      ? "working"
      : background && (besideTurn > 0 || background.held_open)
        ? "background"
        : null
  const dotTitle = useBackgroundTitle(dotActivity ?? "idle", background, null)
  const attention = useConversationAttentionStore((s) =>
    conversationId != null ? s.byConversationId.get(conversationId) : undefined
  )
  return { attention, dotActivity, dotTitle }
}

/**
 * The second pane's half of a split tab's entry: its own status mark (so a
 * pane that needs the user, or runs, says so whichever pane has the focus) and
 * title. A click on it focuses that pane.
 */
function SplitPaneSegment({
  tab,
  embedded,
  dimmed,
  tooltip,
  onFocus,
}: {
  tab: TabItemData
  embedded: boolean
  dimmed: boolean
  tooltip: string
  onFocus?: (tabId: string) => void
}) {
  const tSidebar = useTranslations("Folder.sidebar")
  const { attention, dotActivity, dotTitle } = useTabStatusMark(
    tab.conversationId
  )
  return (
    <span
      data-split-pane-segment={tab.id}
      onClick={(event) => {
        // Shift/⌘-click selects the split tab, as on its first half.
        if (!onFocus || selectGestureOf(event)) return
        event.stopPropagation()
        onFocus(tab.id)
      }}
      className={cn(
        "flex min-w-0 flex-1 items-center gap-1.5 border-l border-current/15 pl-1.5",
        dimmed && "text-muted-foreground"
      )}
    >
      {attention ? (
        <AttentionKindBadge
          kind={attention}
          label={tSidebar(ATTENTION_KIND_VISUAL[attention].label)}
          testId="tab-attention-badge"
          className="-mx-0.5"
        />
      ) : (
        <ConversationStatusDot
          status={tab.status as ConversationStatus | undefined}
          activity={dotActivity}
          title={dotTitle || undefined}
        />
      )}
      {tab.kind === "subagent" ? (
        <BotIcon
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground"
        />
      ) : null}
      <span
        className={cn(
          embedded
            ? "min-w-0 flex-1 overflow-hidden whitespace-nowrap browser-tab-label"
            : "truncate max-w-[8.75rem]"
        )}
        data-split-pane-title="second"
        title={tooltip}
      >
        {tab.title}
      </span>
    </span>
  )
}
