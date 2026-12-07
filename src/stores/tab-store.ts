import { useMemo } from "react"
import {
  folderScope,
  useFolderTabsStore,
  type TabScope,
} from "@/stores/folder-tabs-store"
import { create } from "zustand"
import { useShallow } from "zustand/react/shallow"
import {
  isConversationDeleted,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import { prewarmConversationsFromDisk } from "@/stores/conversation-runtime-store"
import { registerBackendScopedStoreReset } from "@/stores/backend-scoped-store-reset"
import { getFolderConversation } from "@/lib/api"
import {
  currentSplitTabsKey,
  draftIdsInStoredRecords,
  isDefaultTabSet,
  isServerSyncedTabSet,
  loadTabSet,
  manualGroupsKey,
  readLooseTabSet,
  readTabGroupsRecord,
  saveTabSet,
  writeTabGroupsRecord,
  writeWindowTabs,
} from "@/lib/tab-set-backend"
import {
  cachedTabSet,
  clearTabSetCache,
  noteServerTabSet,
  rememberLeftTabSet,
} from "@/lib/tab-set-cache"
import { deferHiddenTabViews } from "@/lib/tab-view-mount-gate"
import {
  parkTabSet,
  resetParkedTabViews,
  unparkTabSet,
  type ParkedTabSet,
} from "@/stores/parked-tab-views-store"
import { perfMark } from "@/lib/perf-marks"
import {
  ackWindowHandoff,
  newTransferId,
  takeWindowHandoff,
  transferGroups,
  type TabTransfer,
  type TransferGroup,
} from "@/lib/window-handoff"
import { windowBusKey } from "@/lib/window-bus"
import {
  currentScope,
  currentServerKey,
  currentTabSet,
  sameTabSet,
  setCurrentTabSet,
  tabSetKey,
  type TabSetRef,
} from "@/lib/workspace-window"
import type { SpaceTabsChanged } from "@/lib/spaces-api"
import {
  resolveDefaultAgent,
  type ResolveDefaultAgentResult,
} from "@/lib/resolve-default-agent"
import { formatConversationTitle } from "@/lib/conversation-title"
import { isMobileViewport } from "@/hooks/use-mobile"
import {
  firstLeafId,
  isLayoutNode,
  leafIds,
  makeGroupId,
  neighborGroupId,
  normalizeTree,
  removeGroup,
  resizeSplitAt,
  singleGroupLayout,
  splitGroup,
  toggleOrientation,
  type LayoutNode,
  type SplitDirection,
} from "@/lib/tab-group-layout"
import {
  loadLastActiveContext,
  saveLastActiveContext,
  clearLastActiveContext,
} from "@/lib/last-active-context-storage"
import {
  buildNewConversationDraftStorageKey,
  clearMessageInputDraftV2,
  hasLiveComposerContent,
  loadMessageInputDraftV2,
  moveMessageInputDraft,
  sweepOrphanDraftKeys,
} from "@/lib/message-input-draft"
import { discardAskSelectionPrompts } from "@/lib/ask-selection-handoff"
import { discardComposerPrefill } from "@/lib/composer-prefill-handoff"
import {
  clearContinuationLink,
  moveContinuationLink,
} from "@/lib/continuation-links"
import { noteTabActivation, requestComposerFocus } from "@/lib/composer-focus"
import {
  batchCloseSlots,
  forgetClosedTab,
  pushClosedTab,
  snapshotStripTab,
  switchClosedTabStack,
} from "@/lib/closed-tab-stack"
import { hasOpenMessageEdit } from "@/lib/open-message-edits"
import {
  EMPTY_TAB_HISTORY,
  applyTabHistoryStep,
  planTabHistoryStep,
  readTabHistory,
  recordTabReplaced,
  tabHistoryKey,
  undoTabReplaced,
  writeTabHistory,
  type TabHistoryDirection,
  type TabHistoryEntry,
  type TabHistoryUndo,
  type TabHistoryUse,
} from "@/lib/tab-history"
import { windowShowingConversation } from "@/lib/window-registry"
import {
  NO_SPLIT_TABS,
  clampSplitTabRatio,
  newSplitTab,
  normalizeSplitTabs,
  persistSplitTabs,
  readPersistedSplitTabs,
  renameSplitTabPane,
  splitTabHostOf,
  splitTabOtherPane,
  withoutSplitTab,
  type SplitTabs,
} from "@/lib/split-tabs"
import { sameSelection } from "@/lib/tab-selection"
import {
  NO_MANUAL_GROUPS,
  newManualGroupId,
  nextManualGroupColor,
  normalizeManualGroups,
  orderWithGroupMoved,
  orderWithTabAtGroupEnd,
  persistManualGroups,
  readPersistedManualGroups,
  renameManualGroupMember,
  withManualGroupPatch,
  withNewManualGroup,
  withTabsInManualGroup,
  withoutManualGroup,
  type ManualGroupColor,
  type ManualTabGroup,
  type ManualTabGroups,
} from "@/lib/manual-tab-groups"
import type {
  AgentType,
  ConversationChange,
  ConversationStatus,
  DbConversationSummary,
  OpenedTab,
  TabsChanged,
} from "@/lib/types"

/**
 * Workspace tab state as a Zustand store. Replaces the former single
 * merged-value `TabContext`, whose value changed identity on every tab/status
 * update and re-rendered all ~20 consumers (including every keep-alive
 * `ConversationTabView`, which reads the context internally and so could not be
 * memo-blocked). Consumers now subscribe to the narrowest slice they render via
 * `useTabStore(selector)` / `useTabActions()`.
 *
 * The store owns all state, the cross-derive-stable `tabs` derivation, and every
 * mutation + orchestration action (hydration, debounced CAS save, cross-client
 * `tabs://changed` apply, sub-session summary seeding, provisional-agent
 * correction, post-hydration recovery). `TabRuntimeEffects` (in
 * `contexts/tab-context.tsx`) is a thin component that injects the React-land
 * dependencies (i18n labels, `activateConversationPane`, `acpDisconnect`, the
 * agent availability list) and drives the effects that need a React lifecycle
 * (platform subscriptions, timers, gates).
 */

/**
 * What a sub-agent tab shows: the thread of the Claude Code sub-agent that an
 * Agent call in a conversation's transcript launched, read from the
 * sub-agent's own transcript (`get_claude_subagent_thread`). A sub-agent has
 * no conversation row of its own, so the tab is keyed by the call.
 */
export interface SubagentTabTarget {
  /** The conversation whose transcript holds the Agent call. */
  parentConversationId: number
  /** The Agent call (its `tool_use` id). */
  toolCallId: string
  /** The sub-agent's `agentId`, once known: it names its transcript. */
  agentId?: string | null
  /** `general-purpose`, `Explore`, … */
  subagentType?: string | null
  /** What the call asked of it, in a few words. */
  description?: string | null
}

export interface TabItemInternal {
  id: string
  /**
   * `conversation`: a session (`conversationId` set) or a draft (`null`).
   * `subagent`: a read-only view of a Claude Code sub-agent's thread
   * (`subagent`); `conversationId` stays `null`, but it is no draft — see
   * `isDraftTab`. Device-local, like a draft: never in `opened_tabs`.
   */
  kind: "conversation" | "subagent"
  folderId: number
  conversationId: number | null
  /** The runtime session key used by ConversationRuntimeContext.
   *  For new conversations this is a virtual (negative) ID that differs
   *  from the persisted `conversationId`. */
  runtimeConversationId?: number
  agentType: AgentType
  title: string
  /**
   * Not a preview: a tab the user is keeping open. A tab without it is the
   * group's preview (italic title), which the next session opened in the group
   * replaces; a double click, or starting to work in it, sets it. Synced
   * (`opened_tabs.is_pinned`). Not what the tab menu's "Pin tab" does: that is
   * `isAnchored`.
   */
  isPinned: boolean
  /**
   * Pinned to the start of the strip — the tab menu's "Pin tab", a browser's
   * pinned tab. Shown first and compact whatever the grouping or sort, dragged
   * only among the other pinned tabs, and skipped by "Close Others", "Close to
   * the Right" and "Close All" (a plain close still closes it). Implies
   * `isPinned`: a pinned tab is never a preview. Synced for conversation tabs
   * (`opened_tabs.is_anchored`); a draft's or a sub-agent tab's rides the
   * device-local group blob, like the tab itself.
   */
  isAnchored?: boolean
  workingDir?: string
  status?: ConversationStatus
  /**
   * Marks `agentType` as a system best-guess that should be replaced once
   * the agent list becomes fresh. True for draft tabs whose default came
   * from a stale localStorage seed or the AGENT_DISPLAY_ORDER fallback;
   * cleared by `confirmDraftAgent` (user click), `bindConversationTab`
   * (draft → real conversation), or the correction effect (fresh agent
   * list arrives). **Not persisted** to opened_tabs — hydrated drafts
   * default to false and are re-evaluated only when their agent_type is
   * no longer in the fresh sorted list (the `!sortedAvailableAgents.
   * includes(...)` branch of correction). Internal-only: no UI component
   * reads it, so a stale `true` value is harmless if correction never
   * runs (e.g. `acpListAgents()` keeps failing).
   */
  agentTypeProvisional?: boolean
  /**
   * The user picked `agentType` by hand in this draft (`confirmDraftAgent`).
   * Not the same as a non-provisional agent, which can also be a settled
   * default. A picked agent survives "new conversation" reusing the draft (see
   * `keepsPickedAgent`); it ends when something else replaces the agent or the
   * draft binds to its conversation.
   */
  agentPicked?: boolean
  /**
   * Marks a tab as "chat mode" (folderless). Set by `openChatModeTab`. It
   * survives the draft binding to its conversation (`bindConversationTab`
   * spreads the tab), alongside the hidden chat folder that then also drives
   * chat-mode chrome via `useIsActiveChatMode`; it is cleared when that
   * conversation is moved into a project (`alignConversationTabFolders`).
   * **Internal-only and never persisted** — opened_tabs does not carry it, so a
   * tab restored from the server never has it. While set on a draft, the draft
   * has no resolvable folder, so the composer hides the branch picker and shows
   * the "no-folder" chip.
   */
  isChat?: boolean
  /** Set exactly on a `subagent` tab. */
  subagent?: SubagentTabTarget
}

export type TabItem = TabItemInternal

/** An unsent draft: a conversation tab with no conversation yet. A sub-agent
 *  tab has no conversation either, and is not one. */
export function isDraftTab(
  tab: Pick<TabItemInternal, "kind" | "conversationId">
): boolean {
  return tab.kind === "conversation" && tab.conversationId == null
}

/** The group's preview tab: the one the next opened session replaces. Never a
 *  pinned tab. */
export function isPreviewTab(
  tab: Pick<TabItemInternal, "isPinned" | "isAnchored">
): boolean {
  return !tab.isPinned && tab.isAnchored !== true
}

/** A read-only view of a Claude Code sub-agent's thread. */
export function isSubagentTab(
  tab: TabItemInternal
): tab is TabItemInternal & { kind: "subagent"; subagent: SubagentTabTarget } {
  return tab.kind === "subagent" && tab.subagent != null
}

/** `known` with what `update` adds; the same object when it adds nothing. */
function mergeSubagentTarget(
  known: SubagentTabTarget | undefined,
  update: Partial<SubagentTabTarget>
): SubagentTabTarget | undefined {
  if (!known) return known
  let next: SubagentTabTarget | undefined
  for (const key of ["agentId", "subagentType", "description"] as const) {
    const value = update[key]
    if (value && value !== known[key]) {
      next = { ...(next ?? known), [key]: value }
    }
  }
  return next ?? known
}

/** A sub-agent tab's id: stable across restarts, one per Agent call. */
export function makeSubagentTabId(
  parentConversationId: number,
  toolCallId: string
): string {
  return `sub-${parentConversationId}-${toolCallId}`
}

interface DraftRetargetRequest {
  tabId: string
  expectedAgent: AgentType
  folderId: number
  workingDir: string
  agentType: AgentType
  provisional: boolean
}

/**
 * What a "new conversation" open resolved to: the draft tab that ended up
 * serving the request — the freshly created one, or the target group's existing
 * draft it reused — and the identity that tab will be carrying once the open has
 * fully settled.
 *
 * `agentType`/`folderId` are a PROMISE, not necessarily the tab's state right
 * now: reusing a draft that belongs to another folder or agent retargets it
 * asynchronously (see `consumeDraftRetargets`), so the tab only takes on this
 * identity after its stale ACP session has been torn down. Callers that hand
 * work to the tab must gate on it rather than acting the moment they get the id.
 */
export interface OpenedDraftTarget {
  tabId: string
  agentType: AgentType
  folderId: number
}

/** i18n strings the store needs for seed titles, injected from `TabProvider`
 *  (the store itself is locale-agnostic). Defaults to the raw keys until the
 *  provider's first effect injects the translated values — a one-frame window
 *  that only touches cosmetic seed titles, which the `tabs` derivation then
 *  overwrites from `conversations`. */
export interface TabLabels {
  loadingConversation: string
  newConversation: string
  untitledConversation: string
}

export interface TabStoreState {
  rawTabs: TabItemInternal[]
  activeTabId: string | null
  previewReplacedTabIds: string[]
  draftRetargetRequests: DraftRetargetRequest[]
  tabsHydrated: boolean
  /**
   * IDEA-style split groups (device-local, like tile mode). `groupLayout` is
   * the splitter tree (leaves = groups); `groupOf` maps tab id → group id
   * (missing = first leaf); `groupSelection` is each group's selected tab
   * (the visible one in non-tiled mode); `tileByGroup` is the per-group tile
   * flag. Group state never enters the synced `opened_tabs` payload — it is
   * persisted to localStorage by `persistGroupState` and re-keyed to
   * canonical tab ids there so it survives restarts.
   */
  groupLayout: LayoutNode
  groupOf: Record<string, string>
  groupSelection: Record<string, string>
  tileByGroup: Record<string, boolean>
  /**
   * The group state of every tab view not on screen, by view key. While tabs
   * follow the folder each folder has its own view — its own split layout,
   * assignments, selection and tile flags — and the normal-mode view waits
   * here under "all"; the fields above always belong to the view on screen.
   * Device-local and persisted with them (see `persistGroupState`).
   */
  groupViews: Record<string, GroupView>
  /**
   * Split tabs (see `lib/split-tabs`): pairs of tabs shown as one strip tab
   * with two panes, keyed by the first pane's tab id. Both panes stay
   * ordinary tabs in `rawTabs`, in one group; the strip shows only the first.
   * Device-local, stored per server by canonical tab id (see
   * `persistSplitTabsState`).
   */
  splitTabs: SplitTabs
  /**
   * The user's own tab groups (see `lib/manual-tab-groups`): a name, a color
   * and a folded state each, and which tabs are in which. Shown while the
   * strip's automatic grouping is off. Device-local, stored per server by
   * canonical tab id (see `persistManualGroupsState`).
   */
  manualGroups: ManualTabGroups
  /**
   * Transient cross-group tab drag (never persisted): the dragged tab and the
   * FOREIGN group currently under the pointer (null while over the tab's own
   * strip / no valid target). Drives the drop-target highlight and the
   * floating ghost chip's content; cleared on drag end. It changes only when
   * the target does: the chip follows the pointer outside React
   * (`moveTabDragGhost`), so a drag never writes the store once a frame.
   * `splitOver` is the group whose view the tab would join as a second pane
   * (the right half of its content area is under the pointer).
   */
  tabDrag: {
    tabId: string
    title: string
    overGroupId: string | null
    splitOver?: string | null
  } | null
  /**
   * The tabs selected together on a strip (Shift/⌘-click, see
   * `lib/tab-selection`): strip entries (a split tab by its first pane), the
   * strip's tab in front among them, or empty. Per window and never
   * persisted: a new tab in front, a closed tab and another tab set (a space
   * switched in) clear it.
   */
  selectedTabIds: string[]
  childSummaries: Map<number, DbConversationSummary>
  /**
   * Derived from `rawTabs` × `conversations` × `childSummaries`: tab titles and
   * status decorated from the live conversation list, with cross-derive
   * reference reuse so an update that touches no open tab keeps the array (and
   * every item's) identity stable. Recomputed on every relevant write and on
   * `conversations` change (see the module-level app-workspace subscription).
   */
  tabs: TabItemInternal[]
  /** Bumped on reconnect to re-run the child-summary reconcile. */
  reseedTick: number
  /** Bumped from a save's resolution to re-run the save effect when the local
   *  set moved while the save was in flight. */
  saveReconcileTick: number

  // ── Mutations ──────────────────────────────────────────────────────────────
  openTab: (
    folderId: number,
    conversationId: number,
    agentType: AgentType,
    /** Ignored (always pinned) on a mobile viewport — see the action. */
    pin?: boolean,
    title?: string,
    opts?: {
      /** rawTabs slot for a tab that needs a NEW slot (clamped); omitted =
       *  append. Reopening a closed tab passes the slot it was closed from. A
       *  conversation that is already open is focused where it is, and a
       *  preview still replaces the group's current preview in place. */
      index?: number
      /** Open it in THIS window even when another window of the same server
       *  shows it (see `setCrossWindowOpenHandler`). */
      here?: boolean
    }
  ) => void
  /**
   * Show a session in place of the tab `tabId`: same slot, same split group,
   * and that tab's turn left running (the replaced session is released like a
   * replaced preview: only once idle). The replaced session goes on the
   * reopen-closed-tab stack, as a kept tab: ⌘⇧T then brings it back beside
   * the session that took its place, where a preview would take that one's
   * slot. A session already open is focused where it is instead, and a tab
   * that may not be replaced — pinned, an unsent draft with something in it,
   * a message open in its editor, another folder's slot while tabs follow the
   * folder, or gone — makes this an ordinary `openTab(…, pin)`.
   */
  replaceTabWithConversation: (
    tabId: string,
    folderId: number,
    conversationId: number,
    agentType: AgentType,
    opts: {
      pin: boolean
      title?: string
      /** In THIS window even when another window shows it (`openTab`'s). */
      here?: boolean
    }
  ) => void
  /**
   * Take back the latest `replaceTabWithConversation`, while the session it
   * showed (`conversationId`) still holds that slot: the tab it replaced comes
   * back in its slot and group, just before it, and leaves the reopen stack;
   * the session stays in front. A replaced preview stays gone — showing
   * another session always took the preview. Returns whether it did. For a
   * double-click on a sidebar row, whose first click did the replacing.
   */
  undoTabReplacement: (conversationId: number, agentType: AgentType) => boolean
  /**
   * Back (-1) or Forward (1) in the tab `tabId`: the session it showed before
   * (or went back from) takes its place, in its slot, group and split pane,
   * pinned or kept as the tab was (see `lib/tab-history`), and the tab comes
   * to the front. The session left is released like a replaced one, only once
   * idle. Entries whose session is deleted are dropped; ones open in another
   * tab or window are passed over and kept. False when there is nowhere to
   * go, or the tab may not change now (a message open in its editor).
   */
  navigateTabHistory: (tabId: string, direction: TabHistoryDirection) => boolean
  /**
   * `recordForReopen: false` closes without offering the tab to
   * `reopen_last_closed_tab`. Pass it whenever the tab is going away because
   * its conversation no longer exists — resurrecting it would mint a tab (and
   * an `opened_tabs` row) pointing at a deleted conversation.
   */
  closeTab: (tabId: string, options?: { recordForReopen?: boolean }) => void
  closeConversationTab: (
    folderId: number,
    conversationId: number,
    agentType: AgentType
  ) => void
  /** Closes the rest of the tab's group, except the pinned tabs (and the
   *  strip entries in `keep`: the other tabs selected with it). */
  closeOtherTabs: (tabId: string, opts?: { keep?: readonly string[] }) => void
  /** Close several strip entries at once (a split tab closes as one). The
   *  tab in front goes last, so it hands over to a tab that stays. */
  closeTabs: (tabIds: readonly string[]) => void
  /** ⌘W with tabs selected: closes them. False when none are. */
  closeSelectedTabs: () => boolean
  /** Replace the strip's selection (`selectedTabIds`). */
  setTabSelection: (tabIds: readonly string[]) => void
  clearTabSelection: () => void
  /**
   * "Close to the Right": closes the tabs listed after `tabId` in `shownOrder`
   * (the strip's display order, which only the strip knows: it depends on the
   * grouping and sort), except the pinned ones.
   */
  closeTabsToRight: (tabId: string, shownOrder: readonly string[]) => void
  /** Closes every tab on screen except the pinned ones. */
  closeAllTabs: () => void
  closeTabsByFolder: (folderId: number) => void
  switchTab: (tabId: string) => void
  /** Keep a preview open (`isPinned`). Not "Pin tab": see `setTabAnchored`. */
  pinTab: (tabId: string) => void
  /**
   * "Pin tab" / "Unpin tab" (`isAnchored`). As in a browser, a newly pinned
   * tab goes after the pinned tabs already there, and an unpinned one becomes
   * the first of the rest. Pinning also keeps it open (`isPinned`).
   */
  setTabAnchored: (tabId: string, anchored: boolean) => void
  /** `setTabAnchored` for several strip entries (in strip order), which keep
   *  their order: pinned after the pinned tabs, unpinned at the start of the
   *  rest. */
  setTabsAnchored: (tabIds: readonly string[], anchored: boolean) => void
  toggleGroupTile: (groupId: string) => void
  splitTab: (
    tabId: string,
    direction: SplitDirection,
    opts: { move: boolean }
  ) => void
  moveTabToGroup: (
    tabId: string,
    targetGroupId: string,
    opts?: {
      /** Position within the target group (clamped). Omitted = keep the tab's
       *  global rawTabs slot (menu moves — no reorder, no synced save). */
      index?: number
    }
  ) => void
  updateTabDrag: (drag: NonNullable<TabStoreState["tabDrag"]>) => void
  endTabDrag: () => void
  toggleGroupOrientation: (groupId: string) => void
  dissolveGroup: (groupId: string) => void
  unsplitAll: () => void
  reorderGroupTabs: (groupId: string, orderedTabs: TabItem[]) => void
  resizeGroupSplit: (
    splitId: string,
    handleIndex: number,
    boundaryFraction: number
  ) => void
  openNewConversationTab: (
    folderId: number,
    workingDir: string,
    options?: {
      inheritFromActive?: boolean
      folderDefaultAgent?: AgentType | null
      targetGroup?: string
      /** Pin the draft to this agent, outranking BOTH the folder default and
       *  the inherit/fallback chain. For callers that must reproduce a specific
       *  agent (e.g. "ask about this selection" continues the conversation the
       *  text came from), not merely suggest one. */
      forceAgent?: AgentType
      /** rawTabs slot for the draft (clamped); omitted = append / leave put.
       *  Reopening a closed draft passes the slot it was closed from — and
       *  since the per-group singleton may hand it the group's EXISTING draft
       *  instead of a new tab, that draft is moved to the slot. */
      index?: number
      /** Move THIS unbound draft to the folder (the composer's folder picker)
       *  rather than resolving the target group's draft. Matters while tabs
       *  follow the folder, where the target folder may have a draft of its
       *  own. */
      retargetTabId?: string
    }
  ) => OpenedDraftTarget
  openChatModeTab: (options?: {
    targetGroup?: string
    /** See `openNewConversationTab`'s `forceAgent`. */
    forceAgent?: AgentType
    /** See `openNewConversationTab`'s `retargetTabId`. */
    retargetTabId?: string
  }) => OpenedDraftTarget
  setChatDraftWorkingDir: (tabId: string, workingDir: string) => void
  confirmDraftAgent: (tabId: string, agentType: AgentType) => void
  setDraftAgentFromFallback: (tabId: string, agentType: AgentType) => void
  bindConversationTab: (
    tabId: string,
    conversationId: number,
    agentType: AgentType,
    title: string,
    runtimeConversationId?: number,
    folderId?: number,
    workingDir?: string
  ) => void
  setTabRuntimeConversationId: (
    tabId: string,
    runtimeConversationId: number
  ) => void
  reorderTabs: (reorderedTabs: TabItem[]) => void
  /**
   * Make `tabId` a split tab whose second pane shows the session: its open
   * tab when it has one (taken out of any other split tab), else a new one.
   * The second pane sits right after the first, in its group, and takes the
   * focus; both are kept tabs, never previews. On a split tab already it
   * replaces the second pane, which goes back to being a tab of its own right
   * after the pair. False when it can't: `tabId` is gone, or tabs follow the
   * folder and the session is another folder's.
   */
  splitTabWithConversation: (
    tabId: string,
    folderId: number,
    conversationId: number,
    agentType: AgentType,
    title?: string
  ) => boolean
  /** `splitTabWithConversation` for a tab already open (one dragged onto the
   *  view). Also false for a draft of another group (a draft stays in its
   *  group) and for the split tab itself. */
  splitTabWithTab: (tabId: string, otherTabId: string) => boolean
  /** Back to two plain tabs: the first pane keeps the tab, the second gets a
   *  tab of its own right after it. The first pane has the focus after. */
  unsplitTab: (tabId: string) => void

  // ── Moving tabs between windows (see `window-handoff.ts`) ────────────────
  /** The strip entry `tabId` is in (a tab, or both panes of its split tab),
   *  ready to hand to another window — or null when it cannot move: drafts,
   *  chat drafts and sub-agent tabs keep live per-window state. */
  exportTabTransfer: (tabId: string) => TabTransfer | null
  /** `exportTabTransfer` for several strip entries at once (a tab group's
   *  chip dragged out): null when any of them cannot move. `withGroups`: the
   *  tab groups of the moved tabs go along (with the moved tabs only), for
   *  the receiving window to make again; otherwise the tabs arrive loose. */
  exportTabsTransfer: (
    tabIds: readonly string[],
    opts?: { withGroups?: boolean }
  ) => TabTransfer | null
  /** Take tabs handed over by another window: a session already open here is
   *  focused, not duplicated; the rest land at `index` (a rawTabs slot; after
   *  the active tab when omitted) in `groupId` (the focused group when
   *  omitted), a split tab and a tab group moving whole are made again (a
   *  group with the tabs that are new here), and the handed-over active tab
   *  is focused. False when nothing could be adopted. */
  adoptTabTransfer: (
    transfer: TabTransfer,
    opts?: { index?: number; groupId?: string }
  ) => boolean
  /** Let go of tabs another window has taken: closed without a reopen-stack
   *  entry (they are open elsewhere). */
  releaseTransferredTabs: (transfer: TabTransfer) => void
  /** Close every tab of a deleted conversation, and its sub-agent tabs. What
   *  the server does to a primary window's synced set; an extra window does
   *  it itself. */
  closeTabsOfDeletedConversation: (conversationId: number) => void
  /** Close the split tab `tabId` is in: both panes (a plain close of a pane,
   *  `closeTab`, leaves the other one as the tab). */
  closeSplitTab: (tabId: string) => void
  /** The first pane's share of the split tab (clamped). */
  resizeSplitTab: (tabId: string, ratio: number) => void
  /** Side by side ↔ one above the other. */
  toggleSplitTabOrientation: (tabId: string) => void
  /** Focus the other pane of the split tab in front. False when the tab in
   *  front is no split tab. */
  focusOtherSplitPane: () => boolean
  /**
   * "Add tab to new group": a new group (next palette color, no name) holding
   * the tab (a split tab: both panes), which stays where it is. A pinned tab
   * is unpinned first: pinned tabs are in no group. Returns the group's id,
   * or null when the tab is gone.
   */
  createManualTabGroup: (
    tabId: string,
    opts?: { name?: string; color?: ManualGroupColor; stripGroupId?: string }
  ) => string | null
  /** "Add tab to group": into `groupId`, moved to right after the group's
   *  last tab on its strip (`stripGroupId`: the split group the strip shows;
   *  omitted = the unsplit strip). */
  addTabToManualGroup: (
    tabId: string,
    groupId: string,
    opts?: { stripGroupId?: string }
  ) => void
  /** "Remove from group": out of its group, to right after what is left of
   *  the group, so the group stays in one piece. */
  removeTabFromManualGroup: (
    tabId: string,
    opts?: { stripGroupId?: string }
  ) => void
  /** Rename, recolor, fold or unfold. */
  updateManualTabGroup: (
    groupId: string,
    patch: Partial<Pick<ManualTabGroup, "name" | "color" | "collapsed">>
  ) => void
  /** "Ungroup": the group goes, its tabs stay. */
  ungroupManualTabGroup: (groupId: string) => void
  /** "Close group": closes every tab in the group. */
  closeManualTabGroup: (groupId: string) => void
  /** "Move group left / right" on its strip: past the tab or group beside it
   *  (`skipLoose`: past the group beside it — a sorted strip's tabs of no
   *  group follow the groups). */
  moveManualTabGroup: (
    groupId: string,
    direction: -1 | 1,
    opts?: { stripGroupId?: string; skipLoose?: boolean }
  ) => void
  /**
   * A drop on the strip, in one write: the strip's new order (`ordered`, its
   * tabs with every split tab's second pane after its first; omitted = the
   * order stays), and the dropped tab's pin and group (omitted = unchanged).
   * `tabIds`: every strip entry dropped (selected tabs dragged together),
   * which all take that pin and group; omitted = `tabId` alone.
   */
  commitTabStripDrop: (drop: {
    stripGroupId?: string
    ordered?: readonly TabItem[]
    tabId: string
    tabIds?: readonly string[]
    anchored?: boolean
    manualGroupId?: string | null
  }) => void
  /**
   * Open (or focus) the tab of a Claude Code sub-agent's thread, next to its
   * parent conversation's tab when that is open (in its group), else in the
   * focused group. A preview by default: it takes the place of the group's
   * preview, and a double click pins it. A parent that is itself the group's
   * preview is pinned first, so opening its sub-agent never closes it.
   * Returns the tab's id.
   */
  openSubagentTab: (
    target: SubagentTabTarget,
    opts?: {
      pin?: boolean
      title?: string
      /** rawTabs slot (clamped), from the closed-tab stack. */
      index?: number
      /** The folder of the parent, when the caller knows it better. */
      folderId?: number
    }
  ) => string
  /** Patch what a sub-agent tab knows about its sub-agent (its id once
   *  read, its type and description, its title and running state). */
  updateSubagentTab: (
    tabId: string,
    patch: Partial<
      Pick<SubagentTabTarget, "agentId" | "subagentType" | "description">
    > & { title?: string; status?: ConversationStatus }
  ) => void
  consumeRemoteActivation: () => boolean
  onPreviewTabReplaced: (callback: (tabId: string) => void) => () => void

  // ── Orchestration (driven by TabRuntimeEffects) ──────────────────────────────
  hydrate: () => () => void
  runSaveEffect: () => void
  clearSaveTimer: () => void
  reconcileChildSummaries: () => void
  handleChildConversationChange: (change: ConversationChange) => void
  handleChildReconnect: () => void
  handleTabsChanged: (change: TabsChanged) => void
  /** `space-tabs://changed`: applied only while this window shows that
   *  space. */
  handleSpaceTabsChanged: (change: SpaceTabsChanged) => void
  refetchTabs: () => Promise<void>
  correctDraftAgents: () => void
  recoverActiveContext: () => void
  consumePreviewReplaced: () => void
  consumeDraftRetargets: () => void
  syncActiveFolderId: () => void
  persistLastActiveContext: () => void

  // ── Runtime dependency injection ─────────────────────────────────────────────
  setLabels: (labels: TabLabels) => void
  setSideEffects: (deps: {
    activateConversationPane: () => void
    acpDisconnect: (contextKey: string) => Promise<void>
  }) => void
  setAgentAvailability: (sortedTypes: AgentType[], fresh: boolean) => void
}

/** Legacy pre-groups tile flag — read once as the first group's default. */
const TILE_MODE_STORAGE_KEY = "workspace:tile-mode"
// Device-local split-group state (layout tree, assignments, selection, tile
// flags, drafts), keyed by canonical tab ids, the split tabs and the user's
// tab groups: one record per WINDOW (`tabGroupsKey` / `currentSplitTabsKey` /
// `manualGroupsKey` in `tab-set-backend.ts`). Windows of different servers
// share this origin's storage and hold different tabs, and so do two windows
// of the same server.

/** Per-window/session identity stamped on every tab save and echoed back on
 *  `tabs://changed`, so this client ignores its own broadcast (echo
 *  suppression). Regenerated each load — it identifies the window for echo
 *  suppression, not the user, so nothing about it needs to persist. */
const TAB_ORIGIN = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`

// ── React-land dependencies, injected by TabRuntimeEffects ─────────────────────
// Kept out of the reactive store state so updating them never notifies
// consumers; actions read them directly.
interface TabRuntime {
  labels: TabLabels
  activateConversationPane: () => void
  acpDisconnect: (contextKey: string) => Promise<void>
  sortedAvailableAgents: AgentType[]
  agentsFresh: boolean
}

function defaultRuntime(): TabRuntime {
  return {
    labels: {
      loadingConversation: "loadingConversation",
      newConversation: "newConversation",
      untitledConversation: "untitledConversation",
    },
    activateConversationPane: () => {},
    acpDisconnect: async () => {},
    sortedAvailableAgents: [],
    agentsFresh: false,
  }
}

let runtime: TabRuntime = defaultRuntime()

/**
 * Asked before `openTab` opens a session this window does not show: true when
 * another window of the same server shows it and has been asked to focus it
 * (then nothing opens here). Installed by the workspace's window bridge (see
 * `window-registry.ts`); absent, every open is local.
 */
export type CrossWindowOpenHandler = (target: {
  folderId: number
  conversationId: number
  agentType: AgentType
}) => boolean
let crossWindowOpen: CrossWindowOpenHandler | null = null

export function setCrossWindowOpenHandler(
  handler: CrossWindowOpenHandler | null
): void {
  crossWindowOpen = handler
}

// ── Cross-client / coordination state (non-reactive; see original TabProvider) ──
// `version` — last workspace tab version this client observed/applied; every
//   save sends it as the CAS `expected_version`.
// `applyingRemote` — one-shot guard so applying a remote snapshot does not echo
//   back as a save.
// `pendingRemote` — a remote change that beat hydration; applied once hydrated.
// `lastSavedPayload` — JSON of the last persisted payload; draft-only changes
//   match it and skip the save.
let version = 0
// The tab set on screen, as a generation: bumped whenever the window moves to
// another set in place (`reloadTabSet`). Every async step that reads or writes
// a set — a save's answer, a refetch, hydration, a deferred remote snapshot —
// captures it when it starts and drops its result once it no longer matches,
// so nothing meant for one space can land in another.
let tabSetEpoch = 0
// The generation whose set `reloadTabSet` put on screen from this window's
// copy (`tab-set-cache.ts`): its `hydrate` has nothing to read, the
// subscription's refetch reconciles it with the server.
let seededEpoch: number | null = null
// The save armed by `runSaveEffect` (waiting out its debounce), and the one
// on its way to the backend: `flushTabSet` runs the first now and awaits the
// second.
let armedSave: (() => void) | null = null
let inFlightSave: Promise<void> | null = null
let applyingRemote = false
let remoteActivationPending = false
// True while `applyRemoteSnapshot` writes the store: an activeTabId change made
// then mirrors another client's focus, and must not move this window's keyboard
// (see `noteTabActivation`).
let applyingRemoteFocus = false
let pendingRemote: TabsChanged | null = null
let lastSavedPayload: string | null = null
let saveTimer: ReturnType<typeof setTimeout> | null = null
// Conversation tabs the SERVER is known to hold, as of the last snapshot this
// client read, applied, or successfully saved. It is the common ancestor of the
// three-way merge in `applyRemoteSnapshot`: without it, "absent from the
// snapshot" is ambiguous — a tab another client closed and a tab this client
// just opened look identical, and adopting the snapshot wholesale silently
// discards the second. That is not hypothetical: a server-side invalidation
// bumps the tab version WITHOUT broadcasting when it removes no row (see
// `delete_conversation_tabs_and_bump`), so a client can sit on a stale version
// indefinitely and have its next save rejected — which used to erase whatever
// tab that save was carrying, most visibly the draft that had just bound to a
// freshly-sent conversation.
let serverKnownTabKeys = new Set<string>()
// Last JSON written to TAB_GROUPS_STORAGE_KEY (no-op gate), plus the trailing
// debounce used while a split divider is being dragged.
let lastGroupBlob: string | null = null
let groupPersistTimer: ReturnType<typeof setTimeout> | null = null
// The stored split tabs, read by `hydrate` and held here until the open-tab
// set is known: they name tabs by canonical id, which match nothing before
// then, and the invariant pass drops a pair whose panes aren't open. Merged in
// (and cleared) by the first invariant pass that knows the tab set; nothing is
// written back before that.
let pendingStoredSplitTabs: SplitTabs | null = null
// Last JSON written to the split-tab record (no-op gate).
let lastSplitTabsBlob: string | null = null
// The stored user tab groups, held until the open-tab set is known, like
// `pendingStoredSplitTabs`, and the last JSON written for them.
let pendingStoredManualGroups: ManualTabGroups | null = null
let lastManualGroupsBlob: string | null = null
// The pane of each split tab that last had the focus, so stepping onto the
// tab (next tab, ⌘1…) lands where the user left it. Not persisted.
const splitPaneFocus = new Map<string, string>()
// Device-local draft tabs read from the blob at store creation, consumed once by
// `hydrate` (kept out of store state: they are an input to hydration, not
// renderable state). Refreshed whenever `initialTabState()` runs.
let pendingRestoreDrafts: PersistedDraft[] = []
let pendingRestoreActiveDraft: string | null = null
// The same for the pinned sub-agent tabs (see `PersistedSubagentTab`).
let pendingRestoreSubagents: PersistedSubagentTab[] = []
let orphanDraftPruneRan = false
// True once a tab snapshot has actually been read from the backend (hydration,
// a refetch, or a remote change). Until then the open-tab set is UNKNOWN — a
// failed `listOpenedTabs` leaves it empty — and treating that emptiness as truth
// would prune every group assignment, collapse the layout, and write that ruin
// over the good blob (destroying the user's remembered layout on a transient
// backend hiccup). Both the invariant prune and the blob write wait for it; the
// session self-heals the moment any snapshot lands.
let tabsSnapshotLoaded = false
const childSummaryInFlight = new Set<number>()
const childSeedBuffer = new Map<
  number,
  { summary?: DbConversationSummary; status?: string; deleted?: boolean }
>()
let seedEpoch = 0
const previewReplacedCallbacks = new Set<(tabId: string) => void>()
// The latest `replaceTabWithConversation`, for `undoTabReplacement`: the tab
// it replaced, as it was, the tab that took its slot, and how the back /
// forward history moved with it.
let lastReplacement: {
  replaced: TabItemInternal
  byTabId: string
  history: TabHistoryUndo
} | null = null
let correctionRan = false
let recoveryRan = false
// Tracks the last `conversations` reference recomputeTabs derived against, so
// the module-level app-workspace subscription recomputes only when it changes.
let lastConversations = useAppWorkspaceStore.getState().conversations

function makeConversationTabId(
  folderId: number,
  agentType: AgentType,
  conversationId: number
): string {
  return `conv-${folderId}-${agentType}-${conversationId}`
}

function makeNewConversationTabId(): string {
  return `new-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

/** Identity of a conversation for tab sync: agent + conversation, deliberately
 *  WITHOUT the folder. A conversation has one tab at most, and the folder is a
 *  property of the conversation that can change under the tab (it was moved to
 *  another project): keyed by folder, the three-way merge would read a moved
 *  conversation's tab as "closed in one folder, opened in another" — and a
 *  close this client hadn't pushed yet would come back as a remote open. */
function conversationSyncKey(
  agentType: AgentType,
  conversationId: number
): string {
  return `${agentType}:${conversationId}`
}

/** Sync identity of a persisted tab (see `conversationSyncKey`). A bound draft
 *  keeps its volatile `new-*` id, so this is deliberately derived from the
 *  fields rather than read off `tab.id`. Drafts have no sync identity (they are
 *  device-local and never persisted) → `null`. */
function tabSyncKey(tab: TabItemInternal): string | null {
  if (tab.conversationId == null) return null
  return conversationSyncKey(tab.agentType, tab.conversationId)
}

function snapshotSyncKeys(items: OpenedTab[]): Set<string> {
  const keys = new Set<string>()
  for (const it of items) {
    if (it.conversation_id == null) continue
    keys.add(conversationSyncKey(it.agent_type, it.conversation_id))
  }
  return keys
}

function findTabIndexForConversation(
  tabs: TabItemInternal[],
  folderId: number,
  agentType: AgentType,
  conversationId: number
): number {
  const canonicalId = makeConversationTabId(folderId, agentType, conversationId)
  const idx = tabs.findIndex((t) => t.id === canonicalId)
  if (idx >= 0) return idx
  return tabs.findIndex(
    (t) =>
      t.folderId === folderId &&
      t.conversationId === conversationId &&
      t.agentType === agentType
  )
}

/** A requested slot clamped to a strip of `length`. */
function clampSlot(index: number, length: number): number {
  return Math.max(0, Math.min(index, length))
}

/** `tabs` with `tab` inserted at `index`, clamped to the array, or appended
 *  when no index is given. Reopening a closed tab passes the slot it was
 *  closed from, so it goes back where it was rather than to the end. */
function insertTab(
  tabs: TabItemInternal[],
  tab: TabItemInternal,
  index: number | undefined
): TabItemInternal[] {
  const at = index == null ? tabs.length : clampSlot(index, tabs.length)
  return [...tabs.slice(0, at), tab, ...tabs.slice(at)]
}

/** `tabs` with the tab already at `tabId` moved to `index` (clamped) — the same
 *  array back when it is absent or already there, so callers can skip the write.
 *  Reopening a closed DRAFT lands here: the per-group draft singleton hands the
 *  reopen an existing draft instead of a new tab, and that draft still has to
 *  take the closed one's slot. */
function moveTabToSlot(
  tabs: TabItemInternal[],
  tabId: string,
  index: number
): TabItemInternal[] {
  const from = tabs.findIndex((t) => t.id === tabId)
  if (from < 0) return tabs
  const without = tabs.filter((t) => t.id !== tabId)
  if (clampSlot(index, without.length) === from) return tabs
  return insertTab(without, tabs[from], index)
}

/**
 * `raw` with the tabs sitting at `slots` rearranged into the order a reorder
 * callback asked for, or `null` when that list is not a permutation of exactly
 * those slots (and so must be ignored).
 *
 * A reorder callback is a request to MOVE tabs, never a new tab set. The
 * distinction matters because `Reorder.Group` emits the order it has measured
 * since its own last render and then drops, by reference, whatever is missing
 * from its current `values` — so mid-drag it can legitimately hand back a list
 * that is short, repeats an id, or carries a tab object from an earlier derive.
 * Resolving every entry back to the live `rawTabs` item by id keeps a drag
 * unable to close a tab, resurrect a closed one, or write a stale copy of a
 * tab's fields over the current one (a draft that bound to a conversation
 * mid-drag would otherwise go back to being an unbound draft).
 */
function permuteSlots(
  raw: TabItemInternal[],
  slots: number[],
  orderedTabs: TabItem[]
): TabItemInternal[] | null {
  if (orderedTabs.length !== slots.length) return null
  const slotIds = new Set(slots.map((i) => raw[i].id))
  const seen = new Set<string>()
  const ordered: TabItemInternal[] = []
  for (const tab of orderedTabs) {
    if (!slotIds.has(tab.id) || seen.has(tab.id)) return null
    seen.add(tab.id)
    const item = raw.find((t) => t.id === tab.id)
    if (!item) return null
    ordered.push(item)
  }
  const next = [...raw]
  slots.forEach((slot, k) => {
    next[slot] = ordered[k]
  })
  return next.every((tab, i) => tab === raw[i]) ? null : next
}

/** Field-wise equality for derived tab items. Backs the cross-derive reuse in
 *  the `tabs` derivation: an item whose every field matches the previous derive
 *  keeps its old reference, so downstream `Object.is` gates (consumers' memos)
 *  can short-circuit. TabItemInternal is a closed shape — keep this list in sync
 *  when adding fields. */
function sameDerivedTab(a: TabItemInternal, b: TabItemInternal): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.folderId === b.folderId &&
    a.conversationId === b.conversationId &&
    a.runtimeConversationId === b.runtimeConversationId &&
    a.agentType === b.agentType &&
    a.title === b.title &&
    a.isPinned === b.isPinned &&
    (a.isAnchored === true) === (b.isAnchored === true) &&
    a.workingDir === b.workingDir &&
    a.status === b.status &&
    a.agentTypeProvisional === b.agentTypeProvisional &&
    a.agentPicked === b.agentPicked &&
    a.isChat === b.isChat &&
    a.subagent === b.subagent
  )
}

/** Build the persisted (synced) tab payload: conversation-bound tabs only
 *  (drafts are device-local), `position` = display index, and `is_active` set on
 *  the focused tab so focus mirrors across clients. Used by both the save effect
 *  and remote-apply so their JSON is byte-identical for the no-op gate. */
function buildPersistItems(
  tabs: TabItemInternal[],
  activeTabId: string | null
): OpenedTab[] {
  return tabs
    .filter((tab) => tab.conversationId != null)
    .map((tab, i) => ({
      id: 0,
      folder_id: tab.folderId,
      conversation_id: tab.conversationId,
      agent_type: tab.agentType,
      position: i,
      is_active: tab.id === activeTabId,
      is_pinned: tab.isPinned,
      is_anchored: tab.isAnchored === true,
    }))
}

/** A synced tab's "Pin tab" flag. A server that predates it sends none. */
function anchoredFromItem(
  item: OpenedTab
): Pick<TabItemInternal, "isAnchored"> {
  return item.is_anchored === true ? { isAnchored: true } : {}
}

/** Resolve a tab's group: its assignment when it points at a live leaf, else
 *  the first leaf. Exported for the strip / detail-panel render filters. */
export function groupOfTab(
  groupOf: Record<string, string>,
  layout: LayoutNode,
  tabId: string
): string {
  const assigned = groupOf[tabId]
  if (assigned != null && leafIds(layout).includes(assigned)) return assigned
  return firstLeafId(layout)
}

/** True when more than one group exists (the canonical tree keeps a split root
 *  only while it has ≥ 2 leaves). */
export function selectIsSplit(s: TabStoreState): boolean {
  return s.groupLayout.type !== "group"
}

/**
 * Unmount classifier for a conversation view: is it being REPARENTED (its tab
 * moved to another split group — remount, keep the ACP connection) or TORN
 * DOWN (disconnect)?
 *
 * Narrowly scoped on purpose. "The tab is still open" alone is NOT a reparent
 * marker: the whole conversation surface also unmounts with tabs left open
 * (mobile conversation→file pane switch, workbench route overlay), and those
 * must still disconnect — the idle sweep skips viewers, so a viewer left
 * attached leaks its subscription. Since group shells are flat siblings keyed
 * by group id, a surviving tab leaves its shell if and only if its shell group
 * (`shellGroupOfTab`) changed, which is exactly what this compares.
 */
export function isReparentUnmount(
  state: GroupResolutionState,
  tabId: string,
  renderedGroupId: string
): boolean {
  if (!state.rawTabs.some((tab) => tab.id === tabId)) return false
  return shellGroupOfTab(state, tabId) !== renderedGroupId
}

/** The conversation view each tab has mounted: the group it rendered under and
 *  the runtime session key it mounted on. Module scope rather than store state
 *  because it tracks React mounts, which nothing renders from. */
const mountedConversationViews = new Map<
  string,
  { groupId: string; runtimeConversationId: number }
>()

/** Record the conversation view `tabId` just mounted. The returned release
 *  drops only its own entry, so it can never unregister a successor. */
export function trackConversationView(
  tabId: string,
  groupId: string,
  runtimeConversationId: number
): () => void {
  const entry = { groupId, runtimeConversationId }
  mountedConversationViews.set(tabId, entry)
  return () => {
    if (mountedConversationViews.get(tabId) === entry) {
      mountedConversationViews.delete(tabId)
    }
  }
}

/**
 * Mount-side counterpart of `isReparentUnmount`: the runtime session key a
 * conversation view arriving for `tabId` must inherit from the view it
 * replaces, or null when a fresh key is right.
 *
 * React renders the arriving view BEFORE the departing one's cleanup runs, so
 * at this view's first render its predecessor is still registered, and that
 * cleanup is about to ask `isReparentUnmount` about its own group. This asks the
 * same question first. Yes means the session is kept, and the arriving view has
 * to carry on with it rather than key itself by the tab's row id — a tab that
 * started as a draft keeps its transcript under a virtual key for good. No
 * means the session is about to be removed (the desktop/mobile layout swap
 * remounts every view in one commit without moving any), so inheriting it
 * would strand the view on a key with nothing behind it; a virtual key never
 * fetches.
 */
export function reparentedViewRuntimeConversationId(
  state: GroupResolutionState,
  tabId: string
): number | null {
  const predecessor = mountedConversationViews.get(tabId)
  if (!predecessor) return null
  return isReparentUnmount(state, tabId, predecessor.groupId)
    ? predecessor.runtimeConversationId
    : null
}

/** Where a new tab should land: the explicit target when it's a live group,
 *  else the focused (active tab's) group. */
function resolveTargetGroup(
  st: Pick<TabStoreState, "activeTabId" | "groupOf" | "groupLayout">,
  explicit?: string
): string {
  if (explicit != null && leafIds(st.groupLayout).includes(explicit)) {
    return explicit
  }
  return st.activeTabId != null
    ? groupOfTab(st.groupOf, st.groupLayout, st.activeTabId)
    : firstLeafId(st.groupLayout)
}

function sanitizeStringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (typeof value !== "object" || value === null) return out
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v
  }
  return out
}

function sanitizeBoolRecord(value: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  if (typeof value !== "object" || value === null) return out
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "boolean") out[k] = v
  }
  return out
}

/** The blob's folder views (written while tabs follow the folder), parked
 *  until the mode is restored — or dropped if it comes back off. */
function sanitizeGroupViews(value: unknown): Record<string, GroupView> {
  const out: Record<string, GroupView> = {}
  if (typeof value !== "object" || value === null) return out
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!key.startsWith(FOLDER_GROUP_VIEW_PREFIX)) continue
    if (typeof raw !== "object" || raw === null) continue
    const view = raw as Record<string, unknown>
    if (!isLayoutNode(view.layout)) continue
    out[key] = {
      layout: view.layout,
      groupOf: sanitizeStringRecord(view.assignments),
      selection: sanitizeStringRecord(view.selection),
      tileByGroup: sanitizeBoolRecord(view.tileByGroup),
      active: null,
    }
  }
  return out
}

/**
 * A device-local draft tab as stored in the group blob. Drafts never reach
 * `opened_tabs` (the lazy-conversation invariant: no DB row before the first
 * send), so without this a split group holding only a draft — the common
 * "conversation | new conversation" layout — lost its member on restart and
 * `normalizeTree` collapsed the whole group.
 *
 * `index` is the draft's position in `rawTabs` at save time (counting only
 * the tabs a restart brings back: a preview sub-agent tab before it does not
 * shift it), so restoring splices it back among the conversation tabs instead
 * of appending. `agentType`
 * is written ONLY for an explicitly-chosen agent (`agentTypeProvisional` is
 * falsy) — persisting a provisional pick would launder a cold-start guess into
 * a user choice, the same rule `last-active-context-storage` documents. Chat
 * drafts omit `workingDir`: their scratch dir is recreated eagerly on focus.
 */
interface PersistedDraft {
  id: string
  group: string
  index: number
  folderId: number
  isChat?: boolean
  workingDir?: string
  agentType?: AgentType
  /** Pinned to the start of the strip (`isAnchored`). */
  anchored?: true
  agentPicked?: boolean
}

function sanitizeDrafts(value: unknown): PersistedDraft[] {
  if (!Array.isArray(value)) return []
  const out: PersistedDraft[] = []
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue
    const e = entry as Record<string, unknown>
    if (typeof e.id !== "string" || e.id.length === 0) continue
    if (typeof e.group !== "string" || e.group.length === 0) continue
    if (typeof e.folderId !== "number" || !Number.isFinite(e.folderId)) continue
    const index =
      typeof e.index === "number" && Number.isFinite(e.index) && e.index >= 0
        ? Math.floor(e.index)
        : out.length
    out.push({
      id: e.id,
      group: e.group,
      index,
      folderId: e.folderId,
      ...(e.isChat === true ? { isChat: true } : {}),
      ...(typeof e.workingDir === "string" && e.workingDir.length > 0
        ? { workingDir: e.workingDir }
        : {}),
      ...(typeof e.agentType === "string" && e.agentType.length > 0
        ? {
            agentType: e.agentType as AgentType,
            ...(e.agentPicked === true ? { agentPicked: true } : {}),
          }
        : {}),
      ...(e.anchored === true ? { anchored: true as const } : {}),
    })
  }
  return out
}

/**
 * A PINNED sub-agent tab as stored in the group blob, so it survives a restart
 * the way a draft does (sub-agent tabs never reach `opened_tabs`). A preview is
 * not kept: it is the tab the next preview replaces anyway. `index` is its
 * slot at save time, like a draft's.
 */
interface PersistedSubagentTab {
  id: string
  group: string
  index: number
  folderId: number
  title: string
  target: SubagentTabTarget
  /** Pinned to the start of the strip (`isAnchored`). */
  anchored?: true
}

function sanitizeSubagentTabs(value: unknown): PersistedSubagentTab[] {
  if (!Array.isArray(value)) return []
  const out: PersistedSubagentTab[] = []
  const text = (v: unknown) =>
    typeof v === "string" && v.length > 0 ? v : undefined
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue
    const e = entry as Record<string, unknown>
    const target = e.target as Record<string, unknown> | null | undefined
    if (typeof target !== "object" || target === null) continue
    const parentConversationId = target.parentConversationId
    const toolCallId = text(target.toolCallId)
    if (
      typeof parentConversationId !== "number" ||
      !Number.isFinite(parentConversationId) ||
      !toolCallId
    ) {
      continue
    }
    const id = makeSubagentTabId(parentConversationId, toolCallId)
    if (e.id !== id) continue
    if (typeof e.group !== "string" || e.group.length === 0) continue
    if (typeof e.folderId !== "number" || !Number.isFinite(e.folderId)) continue
    out.push({
      id,
      group: e.group,
      index:
        typeof e.index === "number" && Number.isFinite(e.index) && e.index >= 0
          ? Math.floor(e.index)
          : out.length,
      folderId: e.folderId,
      title: text(e.title) ?? "",
      target: {
        parentConversationId,
        toolCallId,
        ...(text(target.agentId) ? { agentId: text(target.agentId) } : {}),
        ...(text(target.subagentType)
          ? { subagentType: text(target.subagentType) }
          : {}),
        ...(text(target.description)
          ? { description: text(target.description) }
          : {}),
      },
      ...(e.anchored === true ? { anchored: true as const } : {}),
    })
  }
  return out
}

/** Seed group state from the device-local blob (canonical tab ids — they match
 *  nothing until `hydrate` restores canonical-id tabs; `applyGroupInvariants`
 *  defers pruning until then). Falls back to a single group, seeding its tile
 *  flag from the legacy pre-groups key. The blob's draft entries are parked in
 *  module scope (not store state) for `hydrate` to splice back in. */
function readPersistedGroupState(): {
  groupLayout: LayoutNode
  groupOf: Record<string, string>
  groupSelection: Record<string, string>
  tileByGroup: Record<string, boolean>
  groupViews: Record<string, GroupView>
} {
  pendingRestoreDrafts = []
  pendingRestoreActiveDraft = null
  pendingRestoreSubagents = []
  const fallback = () => ({
    groupLayout: singleGroupLayout() as LayoutNode,
    groupOf: {} as Record<string, string>,
    groupSelection: {} as Record<string, string>,
    tileByGroup: {} as Record<string, boolean>,
    groupViews: {} as Record<string, GroupView>,
  })
  if (typeof window === "undefined") return fallback()
  try {
    const raw = readTabGroupsRecord()
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (parsed && isLayoutNode(parsed.layout)) {
        // Older blobs predate `drafts`/`activeDraft` — both sanitize to empty.
        pendingRestoreDrafts = sanitizeDrafts(parsed.drafts)
        pendingRestoreSubagents = sanitizeSubagentTabs(parsed.subagents)
        pendingRestoreActiveDraft =
          typeof parsed.activeDraft === "string" ? parsed.activeDraft : null
        return {
          groupLayout: parsed.layout,
          groupOf: sanitizeStringRecord(parsed.assignments),
          groupSelection: sanitizeStringRecord(parsed.selection),
          tileByGroup: sanitizeBoolRecord(parsed.tileByGroup),
          groupViews: sanitizeGroupViews(parsed.views),
        }
      }
    }
    const seeded = fallback()
    if (localStorage.getItem(TILE_MODE_STORAGE_KEY) === "true") {
      seeded.tileByGroup[firstLeafId(seeded.groupLayout)] = true
    }
    return seeded
  } catch {
    return fallback()
  }
}

/** Write the group blob: conversation tabs re-keyed to canonical tab ids, draft
 *  tabs carried in `drafts` under their own (now restart-stable) ids so a
 *  draft-only group survives a restart. String-diffed no-op gate; never runs
 *  before hydration so a transient pre-hydration state can't clobber the good
 *  blob. */
function persistGroupState() {
  if (typeof window === "undefined") return
  const st = useTabStore.getState()
  // Both gates matter: pre-hydration the state is transient, and after a FAILED
  // hydration it is missing every conversation tab — writing either would
  // replace the good blob with a collapsed layout.
  if (!st.tabsHydrated || !tabsSnapshotLoaded) return
  persistSplitTabsState(st)
  persistManualGroupsState(st)
  // The top level is always the normal-mode view, as a session with the mode
  // off reads it; folder views (while tabs follow the folder, or parked from
  // the last session until the stored mode is known) ride in `views`.
  const views: Record<string, GroupView> = {
    ...st.groupViews,
    [groupViewKey(useFolderTabsStore.getState())]: groupViewOnScreen(st),
  }
  const normal = views[ALL_GROUP_VIEW] ?? groupViewOnScreen(st)
  const canonicalId = (tab: TabItemInternal) =>
    tab.conversationId != null
      ? makeConversationTabId(tab.folderId, tab.agentType, tab.conversationId)
      : tab.id
  const canonicalSelection = (selection: Record<string, string>) => {
    const out: Record<string, string> = {}
    for (const [groupId, tabId] of Object.entries(selection)) {
      const tab = st.rawTabs.find((t) => t.id === tabId)
      if (tab) out[groupId] = canonicalId(tab)
    }
    return out
  }
  const assignments: Record<string, string> = {}
  const drafts: PersistedDraft[] = []
  const subagents: PersistedSubagentTab[] = []
  // A slot counts only the tabs a restart brings back: a preview sub-agent
  // tab is not one, so the tabs after it must not count it.
  let index = 0
  st.rawTabs.forEach((tab) => {
    const group = groupOfTab(normal.groupOf, normal.layout, tab.id)
    if (tab.conversationId != null) {
      assignments[canonicalId(tab)] = group
      index += 1
      return
    }
    if (isSubagentTab(tab)) {
      if (tab.isPinned) {
        subagents.push({
          id: tab.id,
          group,
          index: index++,
          folderId: tab.folderId,
          title: tab.title,
          target: tab.subagent,
          ...(tab.isAnchored === true ? { anchored: true as const } : {}),
        })
      }
      return
    }
    drafts.push({
      id: tab.id,
      group,
      index: index++,
      folderId: tab.folderId,
      ...(tab.isChat === true ? { isChat: true } : {}),
      // Chat drafts get a fresh scratch dir on focus; persisting the old one
      // would point the connection at a directory the GC may have removed.
      ...(tab.isChat !== true && tab.workingDir
        ? { workingDir: tab.workingDir }
        : {}),
      ...(tab.agentTypeProvisional ? {} : { agentType: tab.agentType }),
      ...(tab.isAnchored === true ? { anchored: true as const } : {}),
      ...(tab.agentPicked ? { agentPicked: true } : {}),
    })
  })
  // Each folder view lists only its own folder's tabs (drafts by their own
  // ids — the draft entries above carry the normal-mode group). A folder with
  // no tabs left has nothing to restore: it starts afresh like any new one.
  const folderViews: Record<string, unknown> = {}
  for (const [key, view] of Object.entries(views)) {
    if (key === ALL_GROUP_VIEW) continue
    const viewAssignments: Record<string, string> = {}
    for (const tab of st.rawTabs) {
      if (folderGroupViewKey(tab) !== key) continue
      viewAssignments[canonicalId(tab)] = groupOfTab(
        view.groupOf,
        view.layout,
        tab.id
      )
    }
    if (Object.keys(viewAssignments).length === 0) continue
    folderViews[key] = {
      layout: view.layout,
      assignments: viewAssignments,
      selection: canonicalSelection(view.selection),
      tileByGroup: view.tileByGroup,
    }
  }
  const activeTab = st.rawTabs.find((t) => t.id === st.activeTabId)
  const blob = JSON.stringify({
    layout: normal.layout,
    assignments,
    selection: canonicalSelection(normal.selection),
    tileByGroup: normal.tileByGroup,
    drafts,
    ...(subagents.length > 0 ? { subagents } : {}),
    // Only a DRAFT (or sub-agent) focus needs restoring here; conversation
    // focus rides the synced `opened_tabs.is_active`.
    activeDraft:
      activeTab && activeTab.conversationId == null ? activeTab.id : null,
    ...(Object.keys(folderViews).length > 0 ? { views: folderViews } : {}),
  })
  if (blob === lastGroupBlob) return
  lastGroupBlob = blob
  writeTabGroupsRecord(blob)
}

/** A tab's restart-stable id: what `hydrate` gives it back (a conversation
 *  tab's canonical id, a draft's or pinned sub-agent tab's own), or null for
 *  a tab a restart does not bring back (a preview sub-agent tab). */
function restartTabId(tab: TabItemInternal): string | null {
  if (tab.conversationId != null) {
    return makeConversationTabId(
      tab.folderId,
      tab.agentType,
      tab.conversationId
    )
  }
  if (isSubagentTab(tab)) return tab.isPinned ? tab.id : null
  return tab.id
}

/** The split tabs stored for this server (see `SPLIT_TABS_STORAGE_KEY_PREFIX`),
 *  or none when nothing readable is there. */
function readStoredSplitTabs(): SplitTabs {
  if (typeof window === "undefined") return NO_SPLIT_TABS
  try {
    const raw = localStorage.getItem(currentSplitTabsKey())
    lastSplitTabsBlob = raw
    return raw ? readPersistedSplitTabs(JSON.parse(raw)) : NO_SPLIT_TABS
  } catch {
    return NO_SPLIT_TABS
  }
}

/** Write the split tabs, each pane by its restart-stable id. Called from
 *  `persistGroupState`, past its gates, and itself waits until the stored
 *  record has been read back in (`pendingStoredSplitTabs`): writing before
 *  would replace it with the empty record of a session still loading. */
function persistSplitTabsState(st: TabStoreState) {
  if (pendingStoredSplitTabs != null) return
  const byId = new Map(st.rawTabs.map((tab) => [tab.id, tab]))
  const record = persistSplitTabs(st.splitTabs, (tabId) => {
    const tab = byId.get(tabId)
    return tab ? restartTabId(tab) : null
  })
  const blob = JSON.stringify(record)
  if (blob === lastSplitTabsBlob) return
  lastSplitTabsBlob = blob
  try {
    if (record.tabs.length === 0) {
      localStorage.removeItem(currentSplitTabsKey())
    } else {
      localStorage.setItem(currentSplitTabsKey(), blob)
    }
  } catch {
    /* ignore */
  }
}

/** The user tab groups stored for this window, or none. */
function readStoredManualGroups(): ManualTabGroups {
  if (typeof window === "undefined") return NO_MANUAL_GROUPS
  try {
    const raw = localStorage.getItem(manualGroupsKey())
    lastManualGroupsBlob = raw
    return raw ? readPersistedManualGroups(JSON.parse(raw)) : NO_MANUAL_GROUPS
  } catch {
    return NO_MANUAL_GROUPS
  }
}

/** Write the user tab groups, each tab by its restart-stable id; like the
 *  split tabs, only once the stored record has been read back in. */
function persistManualGroupsState(st: TabStoreState) {
  if (pendingStoredManualGroups != null) return
  const byId = new Map(st.rawTabs.map((tab) => [tab.id, tab]))
  const record = persistManualGroups(st.manualGroups, (tabId) => {
    const tab = byId.get(tabId)
    return tab ? restartTabId(tab) : null
  })
  const blob = JSON.stringify(record)
  if (blob === lastManualGroupsBlob) return
  lastManualGroupsBlob = blob
  try {
    if (record.groups.length === 0) {
      localStorage.removeItem(manualGroupsKey())
    } else {
      localStorage.setItem(manualGroupsKey(), blob)
    }
  } catch {
    /* ignore */
  }
}

/** The indices in `raw` of the tabs one strip shows: every tab in view on the
 *  unsplit strip, one split group's on a group strip. */
function stripSlotIndices(
  st: Pick<TabStoreState, "groupOf" | "groupLayout">,
  raw: readonly TabItemInternal[],
  stripGroupId: string | undefined
): number[] {
  const out: number[] = []
  raw.forEach((tab, i) => {
    if (!isTabInScope(tab)) return
    if (
      stripGroupId != null &&
      groupOfTab(st.groupOf, st.groupLayout, tab.id) !== stripGroupId
    ) {
      return
    }
    out.push(i)
  })
  return out
}

/** `raw` with one strip's tabs put in the order `orderIds` names (a
 *  permutation of them); null when nothing moves or it isn't one. */
function withStripOrder(
  st: Pick<TabStoreState, "groupOf" | "groupLayout">,
  raw: TabItemInternal[],
  stripGroupId: string | undefined,
  orderIds: readonly string[]
): TabItemInternal[] | null {
  const slots = stripSlotIndices(st, raw, stripGroupId)
  const byId = new Map(raw.map((tab) => [tab.id, tab]))
  const ordered: TabItemInternal[] = []
  for (const id of orderIds) {
    const tab = byId.get(id)
    if (!tab) return null
    ordered.push(tab)
  }
  return permuteSlots(raw, slots, ordered)
}

/** The tab and, for a split tab, its other pane: what a group holds of it. */
function splitTabPanes(splitTabs: SplitTabs, tabId: string): string[] {
  const host = splitTabHostOf(splitTabs, tabId) ?? tabId
  const partner = splitTabs[host]?.partner
  return partner != null ? [host, partner] : [host]
}

/**
 * Splice the blob's draft tabs back among the freshly-hydrated conversation
 * tabs, returning the merged list plus the group assignments to seed. Consumed
 * once (the pending list is cleared), so a later refetch/reconnect never
 * resurrects a draft the user closed.
 *
 * The agent is re-resolved exactly like any new draft unless the blob carried an
 * explicit (non-provisional) choice; the title comes from the current locale's
 * label rather than the stale persisted one.
 */
function mergeRestoredDrafts(restored: TabItemInternal[]): {
  tabs: TabItemInternal[]
  groupOf: Record<string, string>
} {
  const pending = pendingRestoreDrafts
  pendingRestoreDrafts = []
  const pendingSubagents = pendingRestoreSubagents
  pendingRestoreSubagents = []
  if (pending.length === 0 && pendingSubagents.length === 0) {
    return { tabs: restored, groupOf: {} }
  }

  const tabs = [...restored]
  const groupOf: Record<string, string> = {}
  const seen = new Set(restored.map((tab) => tab.id))
  // Drafts and sub-agent tabs splice back in one pass, in slot order: their
  // indices were taken from the same strip.
  const local = [
    ...pending.map((draft) => ({ index: draft.index, draft })),
    ...pendingSubagents.map((sub) => ({ index: sub.index, sub })),
  ].sort((a, b) => a.index - b.index)
  for (const entry of local) {
    if ("sub" in entry) {
      const sub = entry.sub
      if (seen.has(sub.id)) continue
      seen.add(sub.id)
      tabs.splice(Math.min(sub.index, tabs.length), 0, {
        id: sub.id,
        kind: "subagent",
        folderId: sub.folderId,
        conversationId: null,
        agentType: "claude_code",
        title: sub.title || runtime.labels.untitledConversation,
        isPinned: true,
        ...(sub.anchored ? { isAnchored: true } : {}),
        subagent: sub.target,
      })
      groupOf[sub.id] = sub.group
      continue
    }
    const draft = entry.draft
    if (seen.has(draft.id)) continue
    seen.add(draft.id)
    const resolved = draft.agentType
      ? { agentType: draft.agentType, provisional: false }
      : resolveAgentForFolder(draft.folderId, null)
    const tab: TabItemInternal = {
      id: draft.id,
      kind: "conversation",
      folderId: draft.folderId,
      conversationId: null,
      agentType: resolved.agentType,
      title: runtime.labels.newConversation,
      isPinned: true,
      ...(draft.anchored ? { isAnchored: true } : {}),
      workingDir: draft.workingDir,
      agentTypeProvisional: resolved.provisional,
      ...(draft.agentPicked ? { agentPicked: true } : {}),
      ...(draft.isChat === true ? { isChat: true } : {}),
    }
    tabs.splice(Math.min(draft.index, tabs.length), 0, tab)
    groupOf[draft.id] = draft.group
  }
  return { tabs, groupOf }
}

/** Trailing-debounced persist for divider drags (per-frame ratio writes). */
/** The canonical tab id of a handed-over tab. */
function transferTabId(moved: TabTransfer["tabs"][number]): string {
  return makeConversationTabId(
    moved.folderId,
    moved.agentType,
    moved.conversationId
  )
}

/**
 * A window opened to hold moved tabs starts from them: its stored tab set is
 * replaced by them (the active one marked), and a split tab among them is
 * parked for the first invariant pass the way a stored one is.
 */
function seedFromHandoff(handoff: TabTransfer) {
  const active = Math.max(
    0,
    Math.min(handoff.activeIndex, handoff.tabs.length - 1)
  )
  writeWindowTabs(
    handoff.tabs.map((moved, position) => ({
      id: 0,
      folder_id: moved.folderId,
      conversation_id: moved.conversationId,
      agent_type: moved.agentType,
      position,
      is_active: position === active,
      is_pinned: true,
      is_anchored: moved.isAnchored,
    }))
  )
  const splits: Record<string, SplitTabs[string]> = {}
  for (const split of handoff.splits) {
    const first = transferTabId(handoff.tabs[split.first])
    const second = transferTabId(handoff.tabs[split.second])
    if (first === second) continue
    splits[first] = {
      partner: second,
      ratio: clampSplitTabRatio(split.ratio),
      orientation: split.orientation,
    }
  }
  if (Object.keys(splits).length > 0) pendingStoredSplitTabs = splits
  // A tab group dragged out whole arrives as a group, parked like a stored
  // one (this window is new: it has no groups of its own yet).
  const groups: Record<string, ManualTabGroup> = {}
  const members: Record<string, string> = {}
  for (const moved of transferGroups(handoff)) {
    const group: ManualTabGroup = {
      id: newManualGroupId(),
      name: moved.name,
      color: moved.color,
      collapsed: moved.collapsed,
    }
    groups[group.id] = group
    for (const index of moved.tabs) {
      members[transferTabId(handoff.tabs[index])] = group.id
    }
  }
  if (Object.keys(groups).length > 0) {
    pendingStoredManualGroups = { groups, members }
  }
}

/** Once a handed-over window has its tabs: the tab that was in front in the
 *  window they came from is in front here. */
function focusHandoffTab(handoff: TabTransfer) {
  const moved = handoff.tabs[handoff.activeIndex] ?? handoff.tabs[0]
  if (!moved) return
  const id = transferTabId(moved)
  if (useTabStore.getState().rawTabs.some((t) => t.id === id)) focusTab(id)
}

function schedulePersistGroupState() {
  if (groupPersistTimer) clearTimeout(groupPersistTimer)
  groupPersistTimer = setTimeout(() => {
    groupPersistTimer = null
    persistGroupState()
  }, 300)
}

function shallowRecordEqual(
  a: Record<string, string> | Record<string, boolean>,
  b: Record<string, string> | Record<string, boolean>
): boolean {
  const ak = Object.keys(a)
  const bk = Object.keys(b)
  if (ak.length !== bk.length) return false
  return ak.every((k) => a[k] === (b as Record<string, unknown>)[k])
}

/** View filtering is deliberately separate from rawTabs and the CAS payload. */
export function isTabInScope(tab: Pick<TabItem, "folderId">) {
  const state = useFolderTabsStore.getState()
  return !state.enabled || folderScope(tab.folderId) === state.scope
}

export function useVisibleConversationTabs() {
  const enabled = useFolderTabsStore((s) => s.enabled)
  const scope = useFolderTabsStore((s) => s.scope)
  return useTabStore(
    useShallow((s) =>
      enabled
        ? s.tabs.filter((tab) => folderScope(tab.folderId) === scope)
        : s.tabs
    )
  )
}

/** The on-screen view's layout. While tabs follow the folder that is the
 *  folder's own layout, already narrowed to its tabs once the tab set is
 *  known; narrowing here as well covers the moments before that. */
export function useVisibleConversationLayout() {
  const enabled = useFolderTabsStore((s) => s.enabled)
  const tabs = useVisibleConversationTabs()
  const layout = useTabStore((s) => s.groupLayout)
  const groupOf = useTabStore((s) => s.groupOf)
  return useMemo(
    () =>
      enabled
        ? normalizeTree(
            layout,
            new Set(tabs.map((tab) => groupOfTab(groupOf, layout, tab.id)))
          )
        : layout,
    [enabled, tabs, groupOf, layout]
  )
}

/**
 * Split-group state of a tab view that is not on screen. A view is the tabs
 * one layout arranges: every tab in normal mode, or one folder's while tabs
 * follow the folder — so splitting, resizing or unsplitting in one folder
 * leaves every other folder's layout alone. The view on screen lives in the
 * store's own group fields; a switch parks it here and loads the next one.
 */
export interface GroupView {
  layout: LayoutNode
  groupOf: Record<string, string>
  selection: Record<string, string>
  tileByGroup: Record<string, boolean>
  /** Its active tab when it was left, offered back on a folder switch. */
  active: string | null
}

/** Key of the normal-mode view (parked while tabs follow the folder). */
const ALL_GROUP_VIEW = "all"
const FOLDER_GROUP_VIEW_PREFIX = "scope:"

function groupViewKey(state: { enabled: boolean; scope: TabScope }): string {
  return state.enabled
    ? `${FOLDER_GROUP_VIEW_PREFIX}${state.scope}`
    : ALL_GROUP_VIEW
}

/** The folder view a tab belongs to while tabs follow the folder. */
function folderGroupViewKey(tab: Pick<TabItem, "folderId">): string {
  return `${FOLDER_GROUP_VIEW_PREFIX}${folderScope(tab.folderId)}`
}

function groupViewOnScreen(st: TabStoreState): GroupView {
  return {
    layout: st.groupLayout,
    groupOf: st.groupOf,
    selection: st.groupSelection,
    tileByGroup: st.tileByGroup,
    active: st.activeTabId,
  }
}

type GroupResolutionState = Pick<
  TabStoreState,
  "rawTabs" | "groupOf" | "groupLayout"
> &
  Partial<Pick<TabStoreState, "groupViews">>

/** What a tab's group resolves against: the view on screen for a tab it
 *  shows, else the tab's own folder view — parked, or not built yet and so
 *  still the normal-mode one it will be narrowed from. */
function groupViewOfTab(
  state: GroupResolutionState,
  tab: Pick<TabItem, "folderId">
): Pick<GroupView, "groupOf" | "layout"> {
  const onScreen = { groupOf: state.groupOf, layout: state.groupLayout }
  if (isTabInScope(tab)) return onScreen
  const views = state.groupViews ?? {}
  return views[folderGroupViewKey(tab)] ?? views[ALL_GROUP_VIEW] ?? onScreen
}

/**
 * The group shell a tab's conversation view renders in, whichever view is on
 * screen. A hidden tab stays in its own view's group, so switching folders
 * never moves a live conversation to another shell (which would remount it).
 */
export function shellGroupOfTab(
  state: GroupResolutionState,
  tabId: string
): string {
  const tab = state.rawTabs.find((t) => t.id === tabId)
  const view = tab
    ? groupViewOfTab(state, tab)
    : { groupOf: state.groupOf, layout: state.groupLayout }
  return groupOfTab(view.groupOf, view.layout, tabId)
}

/**
 * A folder's first view: the normal-mode arrangement narrowed to the folder's
 * tabs, keeping the group ids, so turning the mode on moves no tab. Until the
 * tab set is known nothing is narrowed — the conversations not loaded yet
 * still need their assignments — and the invariant pass narrows the copy once
 * the set arrives.
 */
function projectGroupView(
  base: GroupView,
  tabs: TabItemInternal[],
  tabSetKnown: boolean
): GroupView {
  if (!tabSetKnown) return { ...base, active: null }
  const groupOf: Record<string, string> = {}
  const live = new Set<string>()
  for (const tab of tabs) {
    const group = groupOfTab(base.groupOf, base.layout, tab.id)
    live.add(group)
    if (base.groupOf[tab.id] === group) groupOf[tab.id] = group
  }
  const layout = normalizeTree(base.layout, live)
  const leaves = new Set(leafIds(layout))
  const selection: Record<string, string> = {}
  for (const [groupId, tabId] of Object.entries(base.selection)) {
    if (leaves.has(groupId)) selection[groupId] = tabId
  }
  const tileByGroup: Record<string, boolean> = {}
  for (const [groupId, tiled] of Object.entries(base.tileByGroup)) {
    if (leaves.has(groupId)) tileByGroup[groupId] = tiled
  }
  return { layout, groupOf, selection, tileByGroup, active: null }
}

/**
 * Re-establish the group invariants of the view on screen after any tab/group
 * write (parked views are repaired when they are loaded):
 *   1. assignments only for the view's open tabs, pointing at live leaves;
 *   2. every leaf has ≥ 1 tab (normalizeTree collapses the rest);
 *   3. each group's selection is one of its members, and the focused group's
 *      selection IS the active tab;
 *   4. per-group tile flags only for live groups.
 * Pruning/normalizing waits until the open-tab set is KNOWN — before hydration
 * the blob-seeded canonical-id state matches nothing yet, and after a failed
 * snapshot fetch the set is empty for want of data, not because the tabs closed
 * (selection repair still runs either way, for the live drafts). Never touches
 * rawTabs/tabs — no recursion with `recomputeTabs`.
 */
function applyGroupInvariants() {
  const st = useTabStore.getState()
  const visibleTabs = st.rawTabs.filter(isTabInScope)
  if (
    useFolderTabsStore.getState().enabled &&
    st.activeTabId != null &&
    !visibleTabs.some((t) => t.id === st.activeTabId)
  ) {
    useTabStore.setState({ activeTabId: visibleTabs[0]?.id ?? null })
    applyGroupInvariants()
    return
  }
  const openIds = new Set(st.rawTabs.map((t) => t.id))
  // The view's own tabs: all of them in normal mode, the folder's otherwise.
  const viewIds = new Set(visibleTabs.map((t) => t.id))
  const tabSetKnown = st.tabsHydrated && tabsSnapshotLoaded

  let groupOf = st.groupOf
  let layout = st.groupLayout

  // Split tabs: the stored ones come in once the tab set is known (after the
  // pairs made since, which win a clash); a pair whose pane is no longer
  // open goes; and both panes of a pair the view shows live in one group, the
  // first pane's — a pane moved to another group (the pair's menu moves the
  // first) takes the other one along.
  let splitTabs = st.splitTabs
  if (tabSetKnown && pendingStoredSplitTabs != null) {
    splitTabs = { ...pendingStoredSplitTabs, ...splitTabs }
    pendingStoredSplitTabs = null
  }
  splitTabs = normalizeSplitTabs(splitTabs, (tabId) => openIds.has(tabId))

  // The user's tab groups: the stored ones come in once the tab set is known
  // (the groups made since win a clash); members that closed or were pinned
  // leave, a split tab's second pane follows its first, empty groups go.
  let manualGroups = st.manualGroups
  if (tabSetKnown && pendingStoredManualGroups != null) {
    manualGroups = {
      groups: { ...pendingStoredManualGroups.groups, ...manualGroups.groups },
      members: {
        ...pendingStoredManualGroups.members,
        ...manualGroups.members,
      },
    }
    pendingStoredManualGroups = null
  }
  const anchoredIds = new Set(
    st.rawTabs.filter((t) => t.isAnchored === true).map((t) => t.id)
  )
  manualGroups = normalizeManualGroups(manualGroups, {
    isOpen: (tabId) => openIds.has(tabId),
    isAnchored: (tabId) => anchoredIds.has(tabId),
    pairs: splitTabs,
  })

  for (const [host, pair] of Object.entries(splitTabs)) {
    if (!viewIds.has(host) || !viewIds.has(pair.partner)) continue
    const hostGroup = groupOfTab(groupOf, layout, host)
    if (groupOfTab(groupOf, layout, pair.partner) !== hostGroup) {
      groupOf = { ...groupOf, [pair.partner]: hostGroup }
    }
  }

  if (tabSetKnown) {
    let pruned: Record<string, string> | null = null
    const layoutLeaves = new Set(leafIds(layout))
    for (const [tabId, groupId] of Object.entries(groupOf)) {
      if (!viewIds.has(tabId) || !layoutLeaves.has(groupId)) {
        pruned = pruned ?? { ...groupOf }
        delete pruned[tabId]
      }
    }
    if (pruned) groupOf = pruned

    const firstLeaf = firstLeafId(layout)
    const liveGroups = new Set<string>()
    for (const tab of visibleTabs) {
      liveGroups.add(groupOf[tab.id] ?? firstLeaf)
    }
    layout = normalizeTree(layout, liveGroups)
    if (layout !== st.groupLayout) {
      // Leaves may have merged away — re-validate assignments against the
      // normalized tree so every entry still points at a live leaf.
      const nextLeaves = new Set(leafIds(layout))
      let revalidated: Record<string, string> | null = null
      for (const [tabId, groupId] of Object.entries(groupOf)) {
        if (!nextLeaves.has(groupId)) {
          revalidated = revalidated ?? { ...groupOf }
          delete revalidated[tabId]
        }
      }
      if (revalidated) groupOf = revalidated
    }
  }

  const leaves = leafIds(layout)
  const active =
    st.activeTabId != null && openIds.has(st.activeTabId)
      ? st.activeTabId
      : null
  const activeGroup = active ? groupOfTab(groupOf, layout, active) : null
  const activeSplitHost = splitTabHostOf(splitTabs, active)
  if (activeSplitHost != null && active != null) {
    splitPaneFocus.set(activeSplitHost, active)
  }

  const selection: Record<string, string> = {}
  for (const groupId of leaves) {
    const members = visibleTabs.filter(
      (t) => groupOfTab(groupOf, layout, t.id) === groupId
    )
    if (members.length === 0) {
      // An empty leaf can only stand while the tab set is still unknown; keep
      // its seeded selection for the repair that follows the real snapshot.
      const kept = st.groupSelection[groupId]
      if (!tabSetKnown && kept != null) selection[groupId] = kept
      continue
    }
    if (activeGroup === groupId && active != null) {
      selection[groupId] = active
      continue
    }
    const current = st.groupSelection[groupId]
    selection[groupId] =
      current != null && members.some((t) => t.id === current)
        ? current
        : members[0].id
  }

  let tileByGroup = st.tileByGroup
  if (tabSetKnown) {
    const leafSet = new Set(leaves)
    let prunedTile: Record<string, boolean> | null = null
    for (const groupId of Object.keys(tileByGroup)) {
      if (!leafSet.has(groupId)) {
        prunedTile = prunedTile ?? { ...tileByGroup }
        delete prunedTile[groupId]
      }
    }
    if (prunedTile) tileByGroup = prunedTile
  }

  const changed =
    groupOf !== st.groupOf ||
    layout !== st.groupLayout ||
    tileByGroup !== st.tileByGroup ||
    splitTabs !== st.splitTabs ||
    manualGroups !== st.manualGroups ||
    !shallowRecordEqual(selection, st.groupSelection)
  if (changed) {
    useTabStore.setState({
      groupOf,
      groupLayout: layout,
      groupSelection: selection,
      tileByGroup,
      splitTabs,
      manualGroups,
    })
  }
  persistGroupState()
}

/** The user asked for a tab: when it is already the one in front, no
 *  activeTabId change will hand its composer the keyboard, so ask for it (see
 *  `requestComposerFocus`). Call before the write. */
function noteTabRequested(tabId: string) {
  if (useTabStore.getState().activeTabId === tabId) requestComposerFocus()
}

/** Write state from another client's snapshot (see `applyingRemoteFocus`). */
function setRemoteTabState(partial: Partial<TabStoreState>) {
  applyingRemoteFocus = true
  try {
    useTabStore.setState(partial)
  } finally {
    applyingRemoteFocus = false
  }
}

/** Focus a tab and realign the per-group selection with it. The shared path
 *  for every activeTabId-only write (rawTabs writes get the same invariant
 *  pass via `recomputeTabs`). */
function focusTab(tabId: string) {
  if (useTabStore.getState().activeTabId !== tabId) {
    useTabStore.setState({ activeTabId: tabId })
  }
  applyGroupInvariants()
}

/** A draft holding nothing to lose: no saved text, and its composer reports
 *  no unsaved typing or image attachment either. */
export function isBlankDraft(tab: TabItemInternal): boolean {
  if (!isDraftTab(tab)) return false
  const key = buildNewConversationDraftStorageKey(tab.id)
  return loadMessageInputDraftV2(key) == null && !hasLiveComposerContent(key)
}

/**
 * One draft per group: close the blank drafts that share a group with
 * `keepId` in its own folder view (parked or on screen). While tabs follow
 * the folder, a draft moved into a folder can land beside that folder's own
 * draft; the moved one is what the user is typing in, so it stays. A draft
 * with content is kept too — two drafts beat a lost prompt — and so is the
 * one on screen, which the user may have just switched to.
 */
function closeBlankDraftsBeside(keepId: string) {
  const st = useTabStore.getState()
  const kept = st.rawTabs.find((t) => t.id === keepId)
  if (!kept || !isDraftTab(kept)) return
  const scope = folderScope(kept.folderId)
  const group = shellGroupOfTab(st, keepId)
  for (const tab of st.rawTabs) {
    if (
      tab.id !== keepId &&
      tab.id !== st.activeTabId &&
      isBlankDraft(tab) &&
      folderScope(tab.folderId) === scope &&
      shellGroupOfTab(st, tab.id) === group
    ) {
      useTabStore.getState().closeTab(tab.id, { recordForReopen: false })
    }
  }
}

/**
 * Turning the mode off puts every folder's drafts back in one layout, where a
 * group carries one draft: per group keep the active draft, else one with
 * content, else the first, and close the other blank ones (never one with
 * content).
 */
function closeBlankDraftsPerGroup() {
  const st = useTabStore.getState()
  const draftsByGroup = new Map<string, TabItemInternal[]>()
  for (const tab of st.rawTabs) {
    if (!isDraftTab(tab)) continue
    const group = groupOfTab(st.groupOf, st.groupLayout, tab.id)
    draftsByGroup.set(group, [...(draftsByGroup.get(group) ?? []), tab])
  }
  for (const drafts of draftsByGroup.values()) {
    if (drafts.length < 2) continue
    const keep =
      drafts.find((draft) => draft.id === st.activeTabId) ??
      drafts.find((draft) => !isBlankDraft(draft)) ??
      drafts[0]
    for (const draft of drafts) {
      if (draft !== keep && isBlankDraft(draft)) {
        useTabStore.getState().closeTab(draft.id, { recordForReopen: false })
      }
    }
  }
}

/**
 * Recompute the decorated `tabs` from `rawTabs` × `conversations` ×
 * `childSummaries`, reusing prior-derive references so an update touching no open
 * tab keeps the array identity stable (no consumer re-render). Called after every
 * rawTabs/childSummaries write, on `conversations` change, and when labels change.
 */
/**
 * The conversation row a tab of `conversationId` shows, when this client knows
 * it: a root from the sidebar list, or a sub-session's seeded summary.
 */
function knownConversationRow(
  conversationId: number,
  agentType: AgentType
): DbConversationSummary | undefined {
  const root = useAppWorkspaceStore
    .getState()
    .conversations.find((c) => c.id === conversationId)
  const row = root ?? useTabStore.getState().childSummaries.get(conversationId)
  return row && row.agent_type === agentType ? row : undefined
}

/**
 * The folder a conversation tab must be opened in: the folder its row is in
 * NOW when this client knows the row, else the one the caller named. Callers
 * often carry a folder id from an older snapshot — an automation run's
 * worktree, the closed-tab stack — and a conversation may have been moved to
 * another project since.
 */
function canonicalConversationFolder(
  folderId: number,
  conversationId: number,
  agentType: AgentType
): number {
  return knownConversationRow(conversationId, agentType)?.folder_id ?? folderId
}

// ── Back / forward in a tab (`lib/tab-history`) ─────────────────────────────

/** The history key of the session a tab shows; null for a draft or a
 *  sub-agent's thread, which have no history. */
function tabHistoryKeyOf(tab: TabItemInternal): string | null {
  if (tab.kind !== "conversation" || tab.conversationId == null) return null
  return tabHistoryKey(tab.agentType, tab.conversationId)
}

/** The page a tab shows, as its history records it (titled as the strip
 *  shows it); null for a draft or a sub-agent's thread. */
function tabHistoryEntryOf(
  st: TabStoreState,
  tab: TabItemInternal
): TabHistoryEntry | null {
  if (tab.kind !== "conversation" || tab.conversationId == null) return null
  return {
    folderId: tab.folderId,
    conversationId: tab.conversationId,
    agentType: tab.agentType,
    title: st.tabs.find((t) => t.id === tab.id)?.title ?? tab.title,
  }
}

/**
 * Whether the tab `tab` may land on `entry`. A deleted session is gone. One
 * open in another tab here or in another window of this server is passed over
 * (a session has one tab) and kept for later, as is one of another folder
 * while tabs follow the folder.
 */
function tabHistoryUse(
  st: TabStoreState,
  tab: TabItemInternal,
  entry: TabHistoryEntry
): TabHistoryUse {
  if (isConversationDeleted(entry.conversationId)) return "gone"
  const open = st.rawTabs.some(
    (t) =>
      t.conversationId === entry.conversationId &&
      t.agentType === entry.agentType
  )
  if (open) return "skip"
  if (
    windowShowingConversation(
      currentServerKey(),
      entry.conversationId,
      entry.agentType
    )
  ) {
    return "skip"
  }
  if (useFolderTabsStore.getState().enabled) {
    const folderId = canonicalConversationFolder(
      entry.folderId,
      entry.conversationId,
      entry.agentType
    )
    if (folderScope(folderId) !== folderScope(tab.folderId)) return "skip"
  }
  return "ok"
}

/**
 * Where Back (-1) or Forward (1) in the tab `tabId` would land, titled as the
 * conversation list has it now; null when nowhere. Reads, changes nothing.
 */
export function tabHistoryTarget(
  tabId: string,
  direction: TabHistoryDirection
): TabHistoryEntry | null {
  const st = useTabStore.getState()
  const tab = st.rawTabs.find((t) => t.id === tabId)
  const key = tab ? tabHistoryKeyOf(tab) : null
  if (!tab || !key) return null
  const history = readTabHistory(key)
  const index = planTabHistoryStep(history, direction, (entry) =>
    tabHistoryUse(st, tab, entry)
  )
  if (index == null) return null
  const entry = direction === -1 ? history.back[index] : history.forward[index]
  const title = knownConversationRow(
    entry.conversationId,
    entry.agentType
  )?.title
  return title
    ? { ...entry, title: formatConversationTitle(title) || entry.title }
    : entry
}

/**
 * Invariant: a conversation tab lives in the folder its conversation row is in.
 *
 * The tab's folder is where the agent works (its connection's cwd is the
 * folder's path) and part of the tab's sync key, so a conversation moved to
 * another project — from this client, another one, or while this one was
 * offline — must take its open tabs along. Run on every derive, so it covers a
 * row upsert, the full refetch after a reconnect, an applied remote snapshot
 * (including a rejected save's reconcile) and hydration alike. Each tab is
 * re-pointed in place: same id, position, pin, group and focus; its working
 * dir is dropped so the connection re-derives it from the new folder (the
 * connection lifecycle reconnects on a working-dir change). A bound chat tab
 * whose row has become a regular project conversation also leaves chat mode.
 * A second tab for the same conversation goes.
 *
 * Tabs whose row this client doesn't know are left alone, and so are drafts;
 * nothing moves while the conversation list is being refetched.
 * The three-way merge in `applyRemoteSnapshot` keys tabs by conversation, not
 * folder (`conversationSyncKey`), so a re-pointed tab is the same tab to it
 * whether or not the server has re-pointed its own copy yet, and a close this
 * client has not pushed yet survives a move made elsewhere. A worktree removal
 * closes its tabs on the server before the conversations are refetched, so
 * nothing is "rescued" here.
 */
function alignConversationTabFolders() {
  const st = useTabStore.getState()
  const { conversations, conversationsLoading, allFolders } =
    useAppWorkspaceStore.getState()
  // Mid-refetch the rows may be older than the tab set — after a reconnect the
  // tab snapshot can land first, already showing a move this list predates —
  // and pointing tabs back at a stale folder would push that back to the
  // server. Wait for the refetch; its settling re-runs the derive.
  if (conversationsLoading) return
  if (conversations.length === 0 && st.childSummaries.size === 0) return
  if (!st.rawTabs.some((t) => t.conversationId != null || isSubagentTab(t))) {
    return
  }
  // Runs on every derive (status ticks included): one pass over the list, not
  // one per tab.
  const roots = new Map(conversations.map((c) => [c.id, c]))
  const rowOf = (tab: TabItemInternal) => {
    const id = tab.conversationId as number
    const row = roots.get(id) ?? st.childSummaries.get(id)
    return row && row.agent_type === tab.agentType ? row : undefined
  }
  let changed = false
  // A sub-agent tab that only follows its parent changes nothing synced.
  let syncedChanged = false
  let activeTabId = st.activeTabId
  const next: TabItemInternal[] = []
  const keys = new Set<string>()
  for (const tab of st.rawTabs) {
    let item = tab
    if (isSubagentTab(tab)) {
      // A sub-agent's thread lives with its session: in its folder.
      const parentId = tab.subagent.parentConversationId
      const parent = roots.get(parentId) ?? st.childSummaries.get(parentId)
      if (parent && parent.folder_id !== tab.folderId) {
        item = { ...tab, folderId: parent.folder_id }
        changed = true
      }
    } else if (tab.conversationId != null) {
      const row = rowOf(tab)
      if (row) {
        const rowFolderKind = allFolders.find(
          (f) => f.id === row.folder_id
        )?.kind
        const leavesChat =
          tab.isChat === true &&
          row.kind !== "chat" &&
          rowFolderKind != null &&
          rowFolderKind !== "chat"
        if (row.folder_id !== tab.folderId || leavesChat) {
          item = {
            ...tab,
            folderId: row.folder_id,
            ...(row.folder_id !== tab.folderId
              ? { workingDir: undefined }
              : {}),
            ...(leavesChat ? { isChat: false } : {}),
          }
          changed = true
          syncedChanged = true
        }
      }
      const key = tabSyncKey(item)
      if (key != null) {
        if (keys.has(key)) {
          // The conversation is already open in another tab: keep that one.
          const kept = next.find((t) => tabSyncKey(t) === key)
          if (activeTabId === tab.id) activeTabId = kept?.id ?? null
          changed = true
          syncedChanged = true
          continue
        }
        keys.add(key)
      }
    }
    next.push(item)
  }
  if (!changed) return
  // A remote apply may have armed the echo guard for the set it just
  // committed; this correction is ours and has to be pushed.
  if (syncedChanged) {
    applyingRemote = false
    lastSavedPayload = null
  }
  useTabStore.setState({ rawTabs: next, activeTabId })
}

function recomputeTabs() {
  alignConversationTabFolders()
  const st = useTabStore.getState()
  const { rawTabs, childSummaries } = st
  const conversations = useAppWorkspaceStore.getState().conversations
  const prev = st.tabs

  let next: TabItemInternal[]
  if (conversations.length === 0 && childSummaries.size === 0) {
    next = rawTabs
  } else {
    const conversationMap = new Map<string, (typeof conversations)[number]>()
    for (const c of conversations) {
      conversationMap.set(`${c.folder_id}-${c.agent_type}-${c.id}`, c)
    }
    const prevById = prev.length ? new Map(prev.map((d) => [d.id, d])) : null
    next = rawTabs.map((tab) => {
      if (tab.conversationId != null) {
        const conv =
          conversationMap.get(
            `${tab.folderId}-${tab.agentType}-${tab.conversationId}`
          ) ?? childSummaries.get(tab.conversationId)
        if (conv) {
          const newTitle =
            formatConversationTitle(conv.title) ||
            runtime.labels.untitledConversation
          const newStatus = conv.status as ConversationStatus | undefined
          if (tab.title !== newTitle || tab.status !== newStatus) {
            const derived = { ...tab, title: newTitle, status: newStatus }
            const prevItem = prevById?.get(tab.id)
            return prevItem && sameDerivedTab(prevItem, derived)
              ? prevItem
              : derived
          }
        }
      }
      return tab
    })
  }

  if (
    prev.length === next.length &&
    next.every((item, i) => item === prev[i])
  ) {
    // Membership may have changed even when the derived output didn't (it
    // usually can't, but the invariant pass is cheap and self-no-ops).
    applyGroupInvariants()
    return
  }
  useTabStore.setState({ tabs: next })
  applyGroupInvariants()
}

/** Pick the agent + provisional flag for a new draft tab. Wraps the pure
 *  `resolveDefaultAgent` helper with tab-store-scoped lookups (folder default
 *  from the live app-workspace store, latest sorted types, fresh flag). */
function resolveAgentForFolder(
  folderId: number,
  inherit: AgentType | null,
  // `undefined` = look the folder default up; `null` = explicitly none.
  folderDefaultOverride?: AgentType | null
): ResolveDefaultAgentResult {
  const folderDefault =
    folderDefaultOverride !== undefined
      ? folderDefaultOverride
      : (useAppWorkspaceStore.getState().folders.find((f) => f.id === folderId)
          ?.default_agent_type ?? null)
  return resolveDefaultAgent({
    folderDefault,
    inherit,
    sortedTypes: runtime.sortedAvailableAgents,
    fresh: runtime.agentsFresh,
  })
}

/** Whether a reused draft stays on the agent its user picked by hand. An agent
 *  known to be gone from the list is not worth keeping. */
function keepsPickedAgent(draft: TabItemInternal): boolean {
  return (
    draft.agentPicked === true &&
    (!runtime.agentsFresh ||
      runtime.sortedAvailableAgents.includes(draft.agentType))
  )
}

/** `agentPicked` for a draft being put on `agentType`: the pick only holds for
 *  the agent that was picked. */
function samePick(draft: TabItemInternal, agentType: AgentType): boolean {
  return draft.agentPicked === true && draft.agentType === agentType
}

function makeReplacementDraftTab(preferred?: TabItemInternal): TabItemInternal {
  const { folders, allFolders } = useAppWorkspaceStore.getState()
  // A closing chat-mode tab (its hidden chat folder, or the in-memory draft
  // flag) must not seed the replacement draft — that folder is hidden from
  // folder lists and has no real project cwd. Fall back to a real folder.
  // Detection reads `allFolders` (the in-memory draft flag is dropped on reload,
  // and `folders` excludes chat folders after refetch), while the fallback pool
  // reads the user-facing `folders`.
  const preferredIsChat =
    preferred?.isChat === true ||
    allFolders.find((f) => f.id === preferred?.folderId)?.kind === "chat"
  const nonChatFallbackId = folders.find((f) => f.kind !== "chat")?.id ?? 0
  const folderId = preferredIsChat
    ? nonChatFallbackId
    : (preferred?.folderId ?? nonChatFallbackId)
  const workingDir = preferredIsChat
    ? (folders.find((f) => f.id === folderId)?.path ?? "")
    : (preferred?.workingDir ??
      folders.find((f) => f.id === folderId)?.path ??
      "")
  // If we have a preferred (closing) tab, inherit BOTH its agent and its
  // provisional flag — never silently launder a system best-guess into a
  // confirmed value just because the source tab was closed.
  const { agentType, provisional } = preferred?.agentType
    ? {
        agentType: preferred.agentType,
        provisional: preferred.agentTypeProvisional ?? false,
      }
    : resolveAgentForFolder(folderId, null)
  // A pick carries along only while the replacement stays in the pick's folder,
  // or lands in one without a default of its own — the same rule a reused
  // draft follows when it moves (`openNewConversationTab`).
  const keepsPick =
    preferred?.agentPicked === true &&
    (folderId === preferred.folderId ||
      resolveAgentForFolder(folderId, null).source !== "folderDefault")
  return {
    id: makeNewConversationTabId(),
    kind: "conversation",
    folderId,
    conversationId: null,
    agentType,
    title: runtime.labels.newConversation,
    isPinned: true,
    workingDir,
    agentTypeProvisional: provisional,
    ...(keepsPick ? { agentPicked: true } : {}),
  }
}

/** While tabs follow the folder a view shows one folder's tabs, so a split tab
 *  holds two tabs of one folder: a pair across two could never show. */
function splitTabFitsView(
  first: TabItemInternal,
  otherFolderId: number
): boolean {
  return (
    !useFolderTabsStore.getState().enabled ||
    folderScope(first.folderId) === folderScope(otherFolderId)
  )
}

/**
 * Whether the open tab `otherTabId` may go into the second pane of the split
 * tab `tabId` is in, or makes: not the tab itself, a tab of the same folder
 * while tabs follow the folder, and a draft only within its own group (a
 * draft belongs to its group, see `moveTabToGroup`).
 */
export function canSplitTabWithTab(tabId: string, otherTabId: string): boolean {
  const st = useTabStore.getState()
  const first = st.rawTabs.find((t) => t.id === tabId)
  const other = st.rawTabs.find((t) => t.id === otherTabId)
  if (!first || !other) return false
  const host = splitTabHostOf(st.splitTabs, tabId) ?? tabId
  if (otherTabId === host) return false
  if (!splitTabFitsView(first, other.folderId)) return false
  return (
    !isDraftTab(other) ||
    groupOfTab(st.groupOf, st.groupLayout, otherTabId) ===
      groupOfTab(st.groupOf, st.groupLayout, host)
  )
}

/**
 * Show the open tab `secondId` in the second pane of the split tab `tabId` is
 * in, or makes (see `splitTabWithConversation`). The callers have checked the
 * pair can stand. The second pane goes right after the first, in its group,
 * pinned or not with it and kept (a pane is never a preview), and takes the
 * focus. A split tab it was in loses it (its other pane is a plain tab
 * again), and a second pane it replaces goes back to being a tab of its own,
 * right after the pair.
 */
function pairSplitPanes(tabId: string, secondId: string): boolean {
  const st = useTabStore.getState()
  const host = splitTabHostOf(st.splitTabs, tabId) ?? tabId
  const hostTab = st.rawTabs.find((t) => t.id === host)
  const secondTab = st.rawTabs.find((t) => t.id === secondId)
  if (!hostTab || !secondTab || host === secondId) return false
  const previous = st.splitTabs[host]
  if (previous?.partner === secondId) {
    st.switchTab(secondId)
    return true
  }
  const displaced =
    previous != null
      ? st.rawTabs.find((t) => t.id === previous.partner)
      : undefined
  const splitTabs: SplitTabs = {
    ...withoutSplitTab(st.splitTabs, secondId),
    [host]: { ...(previous ?? newSplitTab(secondId)), partner: secondId },
  }
  const anchored = hostTab.isAnchored === true
  const first: TabItemInternal = hostTab.isPinned
    ? hostTab
    : { ...hostTab, isPinned: true }
  const second: TabItemInternal = {
    ...secondTab,
    isPinned: true,
    isAnchored: anchored,
  }
  const moving = new Set([host, secondId, displaced?.id])
  const rest = st.rawTabs.filter((t) => !moving.has(t.id))
  const at = st.rawTabs
    .slice(
      0,
      st.rawTabs.findIndex((t) => t.id === host)
    )
    .filter((t) => !moving.has(t.id)).length
  const rawTabs = [
    ...rest.slice(0, at),
    first,
    second,
    ...(displaced ? [displaced] : []),
    ...rest.slice(at),
  ]
  const hostGroup = groupOfTab(st.groupOf, st.groupLayout, host)
  noteTabRequested(secondId)
  useTabStore.setState({
    rawTabs,
    splitTabs,
    groupOf: { ...st.groupOf, [secondId]: hostGroup },
    activeTabId: secondId,
  })
  recomputeTabs()
  runtime.activateConversationPane()
  return true
}

/** What a hydration reads from this device before the set itself: the
 *  stored split tabs and tab groups (parked until the tab set is known), and
 *  the tab each group showed, read back from the history cache meanwhile. */
function readStoredRecordsForHydration() {
  // Read here rather than with the group blob at store creation: the keys
  // are per window, and only now is the window's server known.
  pendingStoredSplitTabs = readStoredSplitTabs()
  pendingStoredManualGroups = readStoredManualGroups()
  // The tab each group showed when this device last closed: read back from
  // the history cache while the server lists the tabs (device-local, so
  // possibly stale; a session read for nothing just sits in memory).
  prewarmConversationsFromDisk(
    Object.values(useTabStore.getState().groupSelection).flatMap((tabId) => {
      const id = /^conv-.+-(\d+)$/.exec(tabId)?.[1]
      return id ? [Number(id)] : []
    })
  )
}

/**
 * Put a snapshot of the set on screen as its first state: the conversation
 * tabs it lists, this device's drafts and pinned sub-agent tabs spliced back
 * in. `serverKeys` is the server's side of it when `items` hold changes the
 * server may not have yet (a set left with a save on its way, see
 * `rememberLeftTabSet`): they are then pushed again rather than taken as
 * saved, and the three-way merge starts from what the server had.
 */
function restoreTabSetSnapshot(snap: {
  version: number
  items: OpenedTab[]
  serverKeys?: readonly string[]
}) {
  // The views this window kept of the set since it last showed it are live
  // again with these rows (`parked-tab-views-store.ts`), in this same step.
  const parked = unparkTabSet(tabSetKey(currentTabSet()))
  tabsSnapshotLoaded = true
  version = snap.version
  serverKnownTabKeys = snap.serverKeys
    ? new Set(snap.serverKeys)
    : snapshotSyncKeys(snap.items)
  const items = snap.items
  const restored: TabItemInternal[] = items.map((it) => ({
    id:
      it.conversation_id != null
        ? makeConversationTabId(it.folder_id, it.agent_type, it.conversation_id)
        : makeNewConversationTabId(),
    kind: "conversation",
    folderId: it.folder_id,
    conversationId: it.conversation_id,
    agentType: it.agent_type,
    title:
      it.conversation_id != null
        ? runtime.labels.loadingConversation
        : runtime.labels.newConversation,
    isPinned: it.is_pinned,
    ...anchoredFromItem(it),
  }))
  const activeItem = items.find(
    (it) => it.is_active && it.conversation_id != null
  )
  // Read the restored tabs' sessions back from the history cache while
  // their views mount: the active one first, the rest behind it.
  prewarmConversationsFromDisk([
    ...(activeItem?.conversation_id != null
      ? [activeItem.conversation_id]
      : []),
    ...items.flatMap((it) =>
      it.conversation_id != null && it !== activeItem
        ? [it.conversation_id]
        : []
    ),
  ])
  let restoredActive: string | null = activeItem
    ? makeConversationTabId(
        activeItem.folder_id,
        activeItem.agent_type,
        activeItem.conversation_id as number
      )
    : null
  // Splice the device-local drafts back in (same frame as the conversation
  // tabs, so the first invariant pass sees complete groups and can't
  // collapse a draft-only one).
  const { tabs: withDrafts, groupOf: draftGroups } =
    mergeRestoredDrafts(restored)
  if (
    pendingRestoreActiveDraft != null &&
    withDrafts.some((tab) => tab.id === pendingRestoreActiveDraft)
  ) {
    restoredActive = pendingRestoreActiveDraft
  }
  if (!restoredActive && withDrafts.length > 0) {
    restoredActive = withDrafts[0].id
  }
  const st = useTabStore.getState()
  useTabStore.setState({
    rawTabs: parked ? withParkedRowState(withDrafts, parked) : withDrafts,
    activeTabId: restoredActive,
    ...(Object.keys(draftGroups).length > 0
      ? { groupOf: { ...st.groupOf, ...draftGroups } }
      : {}),
  })
  recomputeTabs()
  // Baseline from the POST-restore state: drafts never enter the payload,
  // so restoring focus onto a draft simply means no tab carries
  // `is_active`. Seeding that as the baseline keeps the restore free of a
  // CAS save (and of the focus broadcast that would follow it). A set left
  // with changes the server may not have has no baseline: the save effect
  // pushes them (a refusal merges, as any).
  lastSavedPayload = snap.serverKeys
    ? null
    : JSON.stringify(buildPersistItems(withDrafts, restoredActive))
}

/**
 * Rows coming back with a view that stayed mounted (parked): a row that is
 * the tab the window left is that very row object again — what the view holds
 * (`parkedTabRow`), so it sees no change and does not re-render, and with it
 * what only this window knew of the tab and the server does not keep (the
 * runtime session key of a session started here as a draft, its title, a
 * draft's directory). A row that differs takes back the runtime key only.
 */
function withParkedRowState(
  rows: TabItemInternal[],
  parked: ParkedTabSet
): TabItemInternal[] {
  const kept = new Map(parked.views.map((view) => [view.tab.id, view.tab]))
  let changed = false
  const next = rows.map((row) => {
    const was = kept.get(row.id)
    if (!was || was.kind !== row.kind) return row
    if (was.conversationId !== row.conversationId) return row
    if (sameLeftRow(row, was)) {
      changed = true
      return was
    }
    if (
      row.runtimeConversationId != null ||
      was.runtimeConversationId == null
    ) {
      return row
    }
    changed = true
    return { ...row, runtimeConversationId: was.runtimeConversationId }
  })
  return changed ? next : rows
}

/** Whether a restored row is the tab `left` was, in everything a restore
 *  carries (the rest is the window's own: title, status, runtime key). */
function sameLeftRow(row: TabItemInternal, left: TabItemInternal): boolean {
  return (
    row.folderId === left.folderId &&
    row.agentType === left.agentType &&
    row.isPinned === left.isPinned &&
    (row.isAnchored === true) === (left.isAnchored === true) &&
    (row.workingDir === undefined || row.workingDir === left.workingDir) &&
    (row.kind !== "subagent" ||
      JSON.stringify(row.subagent) === JSON.stringify(left.subagent))
  )
}

/** The end of a hydration of generation `epoch`, whether its read worked
 *  (`snapshotLoaded`) or not. */
function finishHydration(
  epoch: number,
  snapshotLoaded: boolean,
  handoff: TabTransfer | null
) {
  useTabStore.setState({ tabsHydrated: true })
  // First full invariant pass: with hydration done, blob-seeded group
  // entries that matched nothing (tabs closed on another client) prune
  // and ghost empty groups collapse.
  applyGroupInvariants()
  // Retire composer drafts left behind by tabs that no longer exist
  // (crash / pre-per-tab-key builds). The live set is read when the
  // sweep runs, so a draft opened in the meantime is never swept. Only
  // safe once the tab set is known — after a failed fetch every key
  // would look orphaned and the user's unsent text would be deleted.
  if (snapshotLoaded) {
    // Other windows' drafts are alive too: their ids are in their
    // own stored records.
    sweepOrphanDraftKeys(
      () =>
        new Set([
          ...useTabStore
            .getState()
            .rawTabs.filter(isDraftTab)
            .map((tab) => tab.id),
          ...draftIdsInStoredRecords(),
        ])
    )
  }
  if (handoff) {
    // The moved tabs are here: the window they came from may let go.
    focusHandoffTab(handoff)
    ackWindowHandoff(handoff)
  }
  // Apply a remote change that raced ahead of hydration. Call
  // applyRemoteSnapshot directly (not handleTabsChanged): `pending` is
  // an authoritative server snapshot, and routing it through the live
  // handler's `version` gate would drop an equal-version reconcile.
  const pending = pendingRemote
  if (pending && pending.version > version) {
    pendingRemote = null
    applyRemoteSnapshot(pending, epoch)
  }
}

function initialTabState() {
  return {
    rawTabs: [] as TabItemInternal[],
    activeTabId: null as string | null,
    previewReplacedTabIds: [] as string[],
    draftRetargetRequests: [] as DraftRetargetRequest[],
    tabsHydrated: false,
    ...readPersistedGroupState(),
    splitTabs: NO_SPLIT_TABS,
    manualGroups: NO_MANUAL_GROUPS,
    tabDrag: null as TabStoreState["tabDrag"],
    selectedTabIds: [] as string[],
    childSummaries: new Map<number, DbConversationSummary>(),
    tabs: [] as TabItemInternal[],
    reseedTick: 0,
    saveReconcileTick: 0,
  }
}

export const useTabStore = create<TabStoreState>()((set, get) => ({
  ...initialTabState(),

  openTab: (
    requestedFolderId,
    conversationId,
    agentType,
    pinRequested = false,
    title,
    opts
  ) => {
    // A preview (unpinned) tab is made permanent by a second click; a phone
    // has no such gesture — a tap on a sidebar row opens it and closes the
    // drawer — so there every opened conversation is a pinned tab rather than
    // one the next open silently replaces.
    const pin = pinRequested || isMobileViewport()
    const folderId = canonicalConversationFolder(
      requestedFolderId,
      conversationId,
      agentType
    )
    // Shown by another window of this server: that window's tab is focused
    // instead of a second one opening here.
    if (
      opts?.here !== true &&
      findTabIndexForConversation(
        get().rawTabs,
        folderId,
        agentType,
        conversationId
      ) < 0 &&
      crossWindowOpen?.({ folderId, conversationId, agentType }) === true
    ) {
      return
    }
    useFolderTabsStore.getState().activateScope(folderScope(folderId))
    const prevState = get()
    const existingIndex = findTabIndexForConversation(
      prevState.rawTabs,
      folderId,
      agentType,
      conversationId
    )

    if (existingIndex >= 0) {
      const activateTabId = prevState.rawTabs[existingIndex].id
      noteTabRequested(activateTabId)
      if (pin && !prevState.rawTabs[existingIndex].isPinned) {
        const updated = [...prevState.rawTabs]
        updated[existingIndex] = { ...updated[existingIndex], isPinned: true }
        set({ rawTabs: updated, activeTabId: activateTabId })
        recomputeTabs()
      } else {
        focusTab(activateTabId)
      }
      runtime.activateConversationPane()
      return
    }

    // New tabs land in the focused group (the active tab's group).
    const targetGroup = resolveTargetGroup(prevState)

    // Format the seed title so a draft/conversation title carrying an inline
    // reference link (`[README.md](file://…)`) shows its label, not raw
    // Markdown, before the `tabs` derivation re-derives it from the refreshed
    // conversation list.
    const resolvedTitle =
      formatConversationTitle(
        title ??
          useAppWorkspaceStore
            .getState()
            .conversations.find(
              (c) =>
                c.id === conversationId &&
                c.agent_type === agentType &&
                c.folder_id === folderId
            )?.title
      ) || runtime.labels.untitledConversation

    const tabId = makeConversationTabId(folderId, agentType, conversationId)
    const newTab: TabItemInternal = {
      id: tabId,
      kind: "conversation",
      folderId,
      conversationId,
      agentType,
      title: resolvedTitle,
      isPinned: pin,
    }
    const historyKey = tabHistoryKey(agentType, conversationId)

    if (pin) {
      // A tab of its own starts without history (reopening a closed tab
      // gives its own back afterwards).
      writeTabHistory(historyKey, EMPTY_TAB_HISTORY)
      set({
        rawTabs: insertTab(prevState.rawTabs, newTab, opts?.index),
        activeTabId: tabId,
        groupOf: { ...prevState.groupOf, [tabId]: targetGroup },
      })
      recomputeTabs()
      runtime.activateConversationPane()
      return
    }

    // Preview replacement stays within the focused group — a preview parked in
    // another group is left alone (the new tab gets a slot of its own instead).
    // A pinned tab is never the preview, even one a client predating the pin
    // flag synced without `isPinned`.
    const previewIndex = prevState.rawTabs.findIndex(
      (t) =>
        isPreviewTab(t) &&
        isTabInScope(t) &&
        groupOfTab(prevState.groupOf, prevState.groupLayout, t.id) ===
          targetGroup
    )
    if (previewIndex >= 0) {
      const updated = [...prevState.rawTabs]
      const replacedPreview = updated[previewIndex]
      const replacedPreviewTabId = replacedPreview.id
      // A page of the preview tab: Back goes to the session it showed.
      recordTabReplaced(
        tabHistoryKeyOf(replacedPreview),
        tabHistoryEntryOf(prevState, replacedPreview),
        historyKey
      )
      updated[previewIndex] = newTab
      set({
        rawTabs: updated,
        activeTabId: tabId,
        groupOf: { ...prevState.groupOf, [tabId]: targetGroup },
        // The session takes the preview's place, in its tab group too.
        manualGroups: renameManualGroupMember(
          prevState.manualGroups,
          replacedPreviewTabId,
          tabId
        ),
        previewReplacedTabIds: [
          ...prevState.previewReplacedTabIds,
          replacedPreviewTabId,
        ],
      })
      recomputeTabs()
      runtime.activateConversationPane()
      return
    }

    writeTabHistory(historyKey, EMPTY_TAB_HISTORY)
    set({
      rawTabs: insertTab(prevState.rawTabs, newTab, opts?.index),
      activeTabId: tabId,
      groupOf: { ...prevState.groupOf, [tabId]: targetGroup },
    })
    recomputeTabs()
    runtime.activateConversationPane()
  },

  replaceTabWithConversation: (
    tabId,
    requestedFolderId,
    conversationId,
    agentType,
    { pin, title, here }
  ) => {
    const folderId = canonicalConversationFolder(
      requestedFolderId,
      conversationId,
      agentType
    )
    const prevState = get()
    const index = prevState.rawTabs.findIndex((t) => t.id === tabId)
    const target = index >= 0 ? prevState.rawTabs[index] : undefined
    const replaceable =
      target != null &&
      target.isAnchored !== true &&
      (!isDraftTab(target) || isBlankDraft(target)) &&
      !hasOpenMessageEdit(target.id) &&
      (!useFolderTabsStore.getState().enabled ||
        folderScope(target.folderId) === folderScope(folderId)) &&
      findTabIndexForConversation(
        prevState.rawTabs,
        folderId,
        agentType,
        conversationId
      ) < 0
    if (!target || !replaceable) {
      if (here === true) {
        get().openTab(folderId, conversationId, agentType, pin, title, {
          here: true,
        })
      } else {
        get().openTab(folderId, conversationId, agentType, pin, title)
      }
      return
    }
    // Shown by another window: focused there, this tab left as it is.
    if (
      here !== true &&
      crossWindowOpen?.({ folderId, conversationId, agentType }) === true
    ) {
      return
    }
    useFolderTabsStore.getState().activateScope(folderScope(folderId))
    const state = get()
    const slot = state.rawTabs.findIndex((t) => t.id === target.id)
    if (slot < 0) return
    const group = groupOfTab(state.groupOf, state.groupLayout, target.id)
    const resolvedTitle =
      formatConversationTitle(
        title ??
          useAppWorkspaceStore
            .getState()
            .conversations.find(
              (c) =>
                c.id === conversationId &&
                c.agent_type === agentType &&
                c.folder_id === folderId
            )?.title
      ) || runtime.labels.untitledConversation
    const newId = makeConversationTabId(folderId, agentType, conversationId)
    // In a pane of a split tab, the session takes that pane; a pane is never
    // a preview.
    const inSplitTab = splitTabHostOf(state.splitTabs, target.id) != null
    const newTab: TabItemInternal = {
      id: newId,
      kind: "conversation",
      folderId,
      conversationId,
      agentType,
      title: resolvedTitle,
      isPinned: pin || inSplitTab,
    }
    // Back in this tab goes to the session it showed (its history moves
    // along). Before the reopen stack records it, which would take the
    // history with it.
    const history = recordTabReplaced(
      tabHistoryKeyOf(target),
      tabHistoryEntryOf(state, target),
      tabHistoryKey(agentType, conversationId)
    )
    // ⌘⇧T brings the replaced session back, kept: as a preview it would
    // take the preview slot of the session now in its place (or of another
    // in the group) instead of coming back beside it. An empty draft has
    // nothing to bring back; its (empty) composer state goes with it.
    if (isDraftTab(target)) {
      clearMessageInputDraftV2(buildNewConversationDraftStorageKey(target.id))
      clearContinuationLink(target.id)
    } else {
      pushClosedTab({ ...snapshotStripTab(target, slot), isPinned: true })
    }
    discardAskSelectionPrompts(target.id)
    discardComposerPrefill(target.id)
    const rawTabs = [...state.rawTabs]
    rawTabs[slot] = newTab
    set({
      rawTabs,
      activeTabId: newId,
      groupOf: { ...state.groupOf, [newId]: group },
      splitTabs: renameSplitTabPane(state.splitTabs, target.id, newId),
      manualGroups: renameManualGroupMember(
        state.manualGroups,
        target.id,
        newId
      ),
      // Released like a replaced preview: disconnected only once idle, so a
      // turn still running in it goes on (see `disconnectIfIdle`).
      previewReplacedTabIds: [...state.previewReplacedTabIds, target.id],
    })
    lastReplacement = { replaced: target, byTabId: newId, history }
    recomputeTabs()
    runtime.activateConversationPane()
  },

  undoTabReplacement: (conversationId, agentType) => {
    const last = lastReplacement
    lastReplacement = null
    if (!last || isPreviewTab(last.replaced)) return false
    const state = get()
    const slot = state.rawTabs.findIndex((t) => t.id === last.byTabId)
    const by = slot >= 0 ? state.rawTabs[slot] : undefined
    if (
      !by ||
      by.conversationId !== conversationId ||
      by.agentType !== agentType ||
      state.rawTabs.some((t) => t.id === last.replaced.id)
    ) {
      return false
    }
    const rawTabs = [...state.rawTabs]
    rawTabs.splice(slot, 0, last.replaced)
    set({
      rawTabs,
      groupOf: {
        ...state.groupOf,
        [last.replaced.id]: groupOfTab(state.groupOf, state.groupLayout, by.id),
      },
      // A pane it took goes back to the tab it replaced; it stays beside it.
      splitTabs: renameSplitTabPane(state.splitTabs, by.id, last.replaced.id),
      // Beside it in its tab group too.
      manualGroups:
        state.manualGroups.members[by.id] != null
          ? withTabsInManualGroup(
              state.manualGroups,
              [last.replaced.id],
              state.manualGroups.members[by.id]
            )
          : state.manualGroups,
      // Not released after all, if that has not run yet; once it has, the tab
      // connects again when shown, like any other tab coming back.
      previewReplacedTabIds: state.previewReplacedTabIds.filter(
        (id) => id !== last.replaced.id
      ),
    })
    forgetClosedTab(last.replaced.id)
    // Each tab has its own history again: the session's new tab none.
    undoTabReplaced(last.history)
    recomputeTabs()
    return true
  },

  navigateTabHistory: (tabId, direction) => {
    const state = get()
    if (!state.tabsHydrated) return false
    const slot = state.rawTabs.findIndex((t) => t.id === tabId)
    const tab = slot >= 0 ? state.rawTabs[slot] : undefined
    const key = tab ? tabHistoryKeyOf(tab) : null
    const current = tab ? tabHistoryEntryOf(state, tab) : null
    if (!tab || !key || !current) return false
    // An earlier message open in its editor would be lost.
    if (hasOpenMessageEdit(tab.id)) return false
    const history = readTabHistory(key)
    const usable = (entry: TabHistoryEntry) => tabHistoryUse(state, tab, entry)
    const index = planTabHistoryStep(history, direction, usable)
    if (index == null) {
      // Nothing to land on; what is gone need not be passed over again.
      const kept = {
        back: history.back.filter((e) => usable(e) !== "gone"),
        forward: history.forward.filter((e) => usable(e) !== "gone"),
      }
      if (
        kept.back.length !== history.back.length ||
        kept.forward.length !== history.forward.length
      ) {
        writeTabHistory(key, kept)
      }
      return false
    }
    const step = applyTabHistoryStep(
      history,
      current,
      direction,
      index,
      (entry) => usable(entry) === "gone"
    )
    if (!step) return false
    const { target } = step
    const folderId = canonicalConversationFolder(
      target.folderId,
      target.conversationId,
      target.agentType
    )
    const knownTitle = knownConversationRow(
      target.conversationId,
      target.agentType
    )?.title
    const newId = makeConversationTabId(
      folderId,
      target.agentType,
      target.conversationId
    )
    const newTab: TabItemInternal = {
      id: newId,
      kind: "conversation",
      folderId,
      conversationId: target.conversationId,
      agentType: target.agentType,
      title:
        formatConversationTitle(knownTitle ?? target.title) ||
        runtime.labels.untitledConversation,
      // The tab's own state: a kept tab stays kept, a preview a preview, a
      // pinned tab pinned.
      isPinned: tab.isPinned,
      ...(tab.isAnchored === true ? { isAnchored: true } : {}),
    }
    useFolderTabsStore.getState().activateScope(folderScope(folderId))
    const rawTabs = [...state.rawTabs]
    rawTabs[slot] = newTab
    discardAskSelectionPrompts(tab.id)
    discardComposerPrefill(tab.id)
    if (lastReplacement?.byTabId === tab.id) lastReplacement = null
    set({
      rawTabs,
      activeTabId: newId,
      groupOf: {
        ...state.groupOf,
        [newId]: groupOfTab(state.groupOf, state.groupLayout, tab.id),
      },
      splitTabs: renameSplitTabPane(state.splitTabs, tab.id, newId),
      manualGroups: renameManualGroupMember(state.manualGroups, tab.id, newId),
      // The session left is released like a replaced one: only once idle, so
      // a turn running in it goes on. The one it lands on may still be
      // waiting for that release: it stays.
      previewReplacedTabIds: [
        ...state.previewReplacedTabIds.filter((id) => id !== newId),
        tab.id,
      ],
    })
    writeTabHistory(key, EMPTY_TAB_HISTORY)
    writeTabHistory(
      tabHistoryKey(target.agentType, target.conversationId),
      step.history
    )
    recomputeTabs()
    runtime.activateConversationPane()
    return true
  },

  closeTab: (tabId, options) => {
    const shouldActivateConversation = tabId === get().activeTabId

    const prevState = get()
    const index = prevState.rawTabs.findIndex((t) => t.id === tabId)
    if (index >= 0) {
      const closingTab = prevState.rawTabs[index]
      if (options?.recordForReopen !== false) {
        pushClosedTab(snapshotStripTab(closingTab, index))
      }
      let next = prevState.rawTabs.filter((t) => t.id !== tabId)
      // A pane of a split tab: the other pane is the tab now. It takes the
      // closed one's focus (below) and, when the first pane closed, its slot,
      // so the tab stays where it was on the strip. The pair itself goes in
      // the invariant pass (its pane is no longer open).
      const otherPaneId = splitTabOtherPane(prevState.splitTabs, tabId)
      const otherPane =
        otherPaneId != null
          ? next.find((t) => t.id === otherPaneId && isTabInScope(t))
          : undefined
      if (otherPane && splitTabHostOf(prevState.splitTabs, tabId) === tabId) {
        const without = next.filter((t) => t.id !== otherPane.id)
        const slot = prevState.rawTabs
          .slice(0, index)
          .filter((t) => t.id !== otherPane.id).length
        next = insertTab(without, otherPane, slot)
      }
      // A closing draft's composer text is scoped to that tab's key. Drop it —
      // unless this close spawns the replacement draft, which continues the same
      // slot and inherits the text instead of losing it silently.
      const closingDraftKey = isDraftTab(closingTab)
        ? buildNewConversationDraftStorageKey(closingTab.id)
        : null
      // An "ask about this selection" prompt parked for this tab has no panel
      // left to drain it. Drop it rather than leave it in the module buffer for
      // the rest of the session — the tab id is never reused, so it could only
      // sit there.
      discardAskSelectionPrompts(closingTab.id)
      discardComposerPrefill(closingTab.id)

      let draftKeyHandedOver = false

      if (useFolderTabsStore.getState().enabled && !next.some(isTabInScope)) {
        set({ rawTabs: next, activeTabId: null })
      } else if (next.length === 0) {
        if (useAppWorkspaceStore.getState().folders.length === 0) {
          set({ rawTabs: [], activeTabId: null })
        } else {
          const replacementTab = makeReplacementDraftTab(closingTab)
          set({ rawTabs: [replacementTab], activeTabId: replacementTab.id })
          if (closingDraftKey) {
            draftKeyHandedOver = true
            moveMessageInputDraft(
              closingDraftKey,
              buildNewConversationDraftStorageKey(replacementTab.id)
            )
            // What the draft continues goes with its text.
            moveContinuationLink(closingTab.id, replacementTab.id)
          }
        }
      } else if (tabId === prevState.activeTabId && otherPane) {
        set({ rawTabs: next, activeTabId: otherPane.id })
      } else if (tabId === prevState.activeTabId) {
        // Pick the neighbor within the closed tab's group; when the group
        // emptied, fall to the neighboring group's selected tab. While tabs
        // follow the folder only the folder's tabs and groups count: a hidden
        // neighbor would be replaced by the folder's first tab. (The layout is
        // the folder's own, narrowed to its tabs once the tab set is known —
        // narrowed here too for the moments before.)
        const { groupOf, groupLayout, groupSelection } = prevState
        const followsFolder = useFolderTabsStore.getState().enabled
        const closedGroup = groupOfTab(groupOf, groupLayout, tabId)
        const inGroup = (t: TabItemInternal) =>
          isTabInScope(t) &&
          groupOfTab(groupOf, groupLayout, t.id) === closedGroup
        const indexInGroup = prevState.rawTabs
          .filter(inGroup)
          .findIndex((t) => t.id === tabId)
        const groupAfter = next.filter(inGroup)
        let newActiveId: string
        if (groupAfter.length > 0) {
          newActiveId =
            groupAfter[Math.min(indexInGroup, groupAfter.length - 1)].id
        } else {
          const layout = followsFolder
            ? normalizeTree(
                groupLayout,
                new Set(
                  prevState.rawTabs
                    .filter(isTabInScope)
                    .map((t) => groupOfTab(groupOf, groupLayout, t.id))
                )
              )
            : groupLayout
          const neighbor = neighborGroupId(layout, closedGroup)
          const neighborSelection = neighbor
            ? groupSelection[neighbor]
            : undefined
          newActiveId =
            neighborSelection != null &&
            next.some((t) => t.id === neighborSelection && isTabInScope(t))
              ? neighborSelection
              : (next.find(isTabInScope) ?? next[0]).id
        }
        set({ rawTabs: next, activeTabId: newActiveId })
      } else {
        set({ rawTabs: next })
      }
      if (closingDraftKey && !draftKeyHandedOver) {
        clearMessageInputDraftV2(closingDraftKey)
        clearContinuationLink(closingTab.id)
      }
      recomputeTabs()
    }

    if (shouldActivateConversation) {
      runtime.activateConversationPane()
    }
  },

  closeConversationTab: (folderId, conversationId, agentType) => {
    const target = get().rawTabs.find(
      (tab) =>
        tab.folderId === folderId &&
        tab.conversationId === conversationId &&
        tab.agentType === agentType
    )
    // Every caller reaches here right after `deleteConversation` — the row is
    // gone, so the tab must not be offered back by "reopen closed tab". Its
    // sub-agents' threads go with it.
    for (const tab of get().rawTabs) {
      if (
        isSubagentTab(tab) &&
        tab.subagent.parentConversationId === conversationId
      ) {
        get().closeTab(tab.id, { recordForReopen: false })
      }
    }
    if (!target) return
    get().closeTab(target.id, { recordForReopen: false })
  },

  closeOtherTabs: (tabId, opts) => {
    const prevState = get()
    const target = prevState.rawTabs.find((tab) => tab.id === tabId)
    if (!target) return
    // Group-scoped while split: "others" are the target's group siblings only —
    // the other groups keep their tabs (IDEA semantics). Pinned tabs stay, as
    // in a browser.
    const { groupOf, groupLayout } = prevState
    const targetGroup = groupOfTab(groupOf, groupLayout, tabId)
    // A split tab's other pane is part of the tab, not one of the others;
    // so are the tabs selected with it, with theirs.
    const kept = new Set(
      [tabId, ...(opts?.keep ?? [])].flatMap((id) =>
        splitTabPanes(prevState.splitTabs, id)
      )
    )
    const keep =
      groupLayout.type === "group"
        ? prevState.rawTabs.filter(
            (tab) =>
              kept.has(tab.id) || !isTabInScope(tab) || tab.isAnchored === true
          )
        : prevState.rawTabs.filter(
            (tab) =>
              kept.has(tab.id) ||
              !isTabInScope(tab) ||
              tab.isAnchored === true ||
              groupOfTab(groupOf, groupLayout, tab.id) !== targetGroup
          )
    if (keep.length === prevState.rawTabs.length) {
      // Nothing to close (already alone in its group) — just focus.
      focusTab(tabId)
      return
    }
    const keepIds = new Set(keep.map((tab) => tab.id))
    const closing = batchCloseSlots(
      prevState.rawTabs,
      (tab) => !keepIds.has(tab.id)
    )
    for (const [tab, slot] of closing) {
      pushClosedTab(snapshotStripTab(tab, slot))
    }
    set({ rawTabs: keep, activeTabId: tabId })
    recomputeTabs()
  },

  closeTabs: (tabIds) => {
    const st = get()
    const open = new Set(st.rawTabs.map((tab) => tab.id))
    const entries = [
      ...new Set(tabIds.map((id) => splitTabHostOf(st.splitTabs, id) ?? id)),
    ].filter((id) => open.has(id))
    if (entries.length === 0) return
    if (st.selectedTabIds.length > 0) set({ selectedTabIds: [] })
    const front =
      st.activeTabId != null
        ? (splitTabHostOf(st.splitTabs, st.activeTabId) ?? st.activeTabId)
        : null
    // One close each (a reopen entry per tab, the last closed reopening
    // first), the tab in front last: it then picks its neighbour among the
    // tabs that stay, and the view switches once.
    for (const id of entries) {
      if (id !== front) get().closeSplitTab(id)
    }
    if (front != null && entries.includes(front)) get().closeSplitTab(front)
  },

  closeSelectedTabs: () => {
    const selected = get().selectedTabIds
    if (selected.length === 0) return false
    get().closeTabs(selected)
    return true
  },

  setTabSelection: (tabIds) => {
    if (sameSelection(get().selectedTabIds, tabIds)) return
    set({ selectedTabIds: [...tabIds] })
  },

  clearTabSelection: () => {
    if (get().selectedTabIds.length > 0) set({ selectedTabIds: [] })
  },

  closeTabsToRight: (tabId, shownOrder) => {
    const at = shownOrder.indexOf(tabId)
    if (at < 0) return
    const right = new Set(shownOrder.slice(at + 1))
    const prevState = get()
    // A split tab's other pane is part of the tab the menu was opened on.
    const otherPane = splitTabOtherPane(prevState.splitTabs, tabId)
    if (otherPane != null) right.delete(otherPane)
    const closes = (tab: TabItemInternal) =>
      right.has(tab.id) && tab.isAnchored !== true
    if (!prevState.rawTabs.some(closes)) return
    for (const [tab, slot] of batchCloseSlots(prevState.rawTabs, closes)) {
      pushClosedTab(snapshotStripTab(tab, slot))
    }
    const rawTabs = prevState.rawTabs.filter((tab) => !closes(tab))
    // The tab the menu was opened on takes over when the one in front went.
    const activeClosed =
      prevState.activeTabId != null &&
      !rawTabs.some((tab) => tab.id === prevState.activeTabId)
    set({ rawTabs, ...(activeClosed ? { activeTabId: tabId } : {}) })
    recomputeTabs()
  },

  closeAllTabs: () => {
    // Pinned tabs stay, as in a browser. With any of them on screen nothing
    // needs replacing: the one in front stays, or the first pinned tab takes
    // over.
    const current = get()
    const pinnedOnScreen = current.rawTabs.filter(
      (tab) => isTabInScope(tab) && tab.isAnchored === true
    )
    if (pinnedOnScreen.length > 0) {
      const closes = (tab: TabItemInternal) =>
        isTabInScope(tab) && tab.isAnchored !== true
      if (!current.rawTabs.some(closes)) return
      for (const [tab, slot] of batchCloseSlots(current.rawTabs, closes)) {
        pushClosedTab(snapshotStripTab(tab, slot))
      }
      const activeStays = pinnedOnScreen.some(
        (tab) => tab.id === current.activeTabId
      )
      set({
        rawTabs: current.rawTabs.filter((tab) => !closes(tab)),
        activeTabId: activeStays ? current.activeTabId : pinnedOnScreen[0].id,
      })
      recomputeTabs()
      if (!activeStays) runtime.activateConversationPane()
      return
    }
    if (useFolderTabsStore.getState().enabled) {
      const st = get()
      for (const [tab, slot] of batchCloseSlots(st.rawTabs, isTabInScope)) {
        pushClosedTab(snapshotStripTab(tab, slot))
      }
      set({
        rawTabs: st.rawTabs.filter((tab) => !isTabInScope(tab)),
        activeTabId: null,
      })
      recomputeTabs()
      return
    }
    if (useAppWorkspaceStore.getState().folders.length === 0) {
      const prevState = get()
      if (prevState.rawTabs.length === 0 && prevState.activeTabId == null) {
        return
      }
      for (const [tab, slot] of batchCloseSlots(prevState.rawTabs)) {
        pushClosedTab(snapshotStripTab(tab, slot))
      }
      set({ rawTabs: [], activeTabId: null })
      recomputeTabs()
      return
    }

    const prevState = get()
    const seedTab =
      prevState.rawTabs.find((t) => isDraftTab(t) && t.workingDir) ??
      prevState.rawTabs.find((t) => t.id === prevState.activeTabId) ??
      prevState.rawTabs[0]
    const replacementTab = makeReplacementDraftTab(seedTab)
    for (const [tab, slot] of batchCloseSlots(prevState.rawTabs)) {
      pushClosedTab(snapshotStripTab(tab, slot))
    }
    set({ rawTabs: [replacementTab], activeTabId: replacementTab.id })
    recomputeTabs()
    runtime.activateConversationPane()
  },

  closeTabsByFolder: (folderId) => {
    const prevState = get()
    const remaining = prevState.rawTabs.filter((t) => t.folderId !== folderId)
    if (remaining.length === prevState.rawTabs.length) return
    // Deliberately not recorded for reopen: this runs when the folder itself
    // stops existing (a removed worktree, or the sidebar's "remove folder"),
    // so every tab it drops points at a cwd that is gone.

    const currentActive = prevState.activeTabId
    const stillActive =
      currentActive != null && remaining.some((t) => t.id === currentActive)

    set({
      rawTabs: remaining,
      activeTabId: stillActive ? currentActive : (remaining[0]?.id ?? null),
    })
    recomputeTabs()
  },

  switchTab: (tabId) => {
    if (!get().rawTabs.some((t) => t.id === tabId)) return
    noteTabRequested(tabId)
    const tab = get().rawTabs.find((t) => t.id === tabId)!
    useFolderTabsStore.getState().activateScope(folderScope(tab.folderId))
    focusTab(tabId)
    runtime.activateConversationPane()
  },

  pinTab: (tabId) => {
    const prev = get().rawTabs
    const idx = prev.findIndex((t) => t.id === tabId)
    // No-op when the tab is absent or already pinned — `map` would otherwise
    // always allocate a new array (and a new object for the matched tab),
    // needlessly re-rendering that tab's `ownTab` subscriber.
    if (idx < 0 || prev[idx].isPinned) return
    const next = prev.map((t, i) => (i === idx ? { ...t, isPinned: true } : t))
    set({ rawTabs: next })
    recomputeTabs()
  },

  setTabAnchored: (requestedTabId, anchored) => {
    const { splitTabs } = get()
    // A split tab is pinned as one: its first pane moves as below and the
    // second follows it.
    const tabId = splitTabHostOf(splitTabs, requestedTabId) ?? requestedTabId
    const secondPane = splitTabs[tabId]?.partner
    const prev =
      secondPane != null
        ? get().rawTabs.filter((t) => t.id !== secondPane)
        : get().rawTabs
    const secondTab =
      secondPane != null
        ? get().rawTabs.find((t) => t.id === secondPane)
        : undefined
    const from = prev.findIndex((t) => t.id === tabId)
    if (from < 0) return
    if ((prev[from].isAnchored === true) === anchored) {
      if (!secondTab || (secondTab.isAnchored === true) === anchored) return
    }
    // The manual order is what every view falls back to, so it follows the
    // move a browser makes: a pinned tab goes after the last pinned one, an
    // unpinned one before the first tab that isn't pinned (the start of the
    // rest, in whichever group). Pinned tabs show first either way.
    const without = prev.filter((_, i) => i !== from)
    let at: number
    if (anchored) {
      at = 0
      without.forEach((t, i) => {
        if (t.isAnchored === true) at = i + 1
      })
    } else {
      at = without.findIndex((t) => t.isAnchored !== true)
      if (at < 0) at = without.length
    }
    const tab: TabItemInternal = anchored
      ? { ...prev[from], isAnchored: true, isPinned: true }
      : { ...prev[from], isAnchored: false }
    let rawTabs = insertTab(without, tab, at)
    if (secondTab) {
      const second: TabItemInternal = anchored
        ? { ...secondTab, isAnchored: true, isPinned: true }
        : { ...secondTab, isAnchored: false }
      rawTabs = insertTab(rawTabs, second, at + 1)
    }
    set({ rawTabs })
    recomputeTabs()
  },

  setTabsAnchored: (tabIds, anchored) => {
    // One at a time, each where a browser puts it: a pinned tab after the
    // pinned ones (so in order), an unpinned one at the start of the rest (so
    // the last first).
    const ordered = anchored ? tabIds : [...tabIds].reverse()
    for (const id of ordered) get().setTabAnchored(id, anchored)
  },

  toggleGroupTile: (groupId) => {
    const st = get()
    set({
      tileByGroup: { ...st.tileByGroup, [groupId]: !st.tileByGroup[groupId] },
    })
    persistGroupState()
  },

  splitTab: (tabId, direction, opts) => {
    const st = get()
    const tab = st.rawTabs.find((t) => t.id === tabId)
    if (!tab) return
    const sourceGroup = groupOfTab(st.groupOf, st.groupLayout, tabId)

    if (opts.move) {
      // A draft belongs to the group that spawned it (see `moveTabToGroup`);
      // plain split still seeds the new group with its own draft.
      if (isDraftTab(tab)) return
      // Moving the group's only tab would just shift the group — pointless.
      const groupSize = st.rawTabs.filter(
        (t) =>
          isTabInScope(t) &&
          groupOfTab(st.groupOf, st.groupLayout, t.id) === sourceGroup
      ).length
      if (groupSize < 2) return
      const newGroupId = makeGroupId()
      const nextLayout = splitGroup(
        st.groupLayout,
        sourceGroup,
        direction,
        newGroupId
      )
      if (nextLayout === st.groupLayout) return
      set({
        groupLayout: nextLayout,
        groupOf: { ...st.groupOf, [tabId]: newGroupId },
        activeTabId: tabId,
        manualGroups: withTabsInManualGroup(
          st.manualGroups,
          splitTabPanes(st.splitTabs, tabId),
          null
        ),
      })
      recomputeTabs()
      runtime.activateConversationPane()
      return
    }

    // Split without moving: the new group opens with a fresh draft seeded from
    // the context tab (conversations can't be duplicated across groups).
    const newGroupId = makeGroupId()
    const nextLayout = splitGroup(
      st.groupLayout,
      sourceGroup,
      direction,
      newGroupId
    )
    if (nextLayout === st.groupLayout) return
    const inherit =
      tab.conversationId != null || !tab.agentTypeProvisional
        ? tab.agentType
        : null
    const { allFolders, folders } = useAppWorkspaceStore.getState()
    const contextIsChat =
      tab.isChat === true ||
      allFolders.find((f) => f.id === tab.folderId)?.kind === "chat"
    let newTab: TabItemInternal
    if (contextIsChat) {
      const { agentType, provisional } = resolveAgentForFolder(0, inherit, null)
      newTab = {
        id: makeNewConversationTabId(),
        kind: "conversation",
        folderId: 0,
        conversationId: null,
        agentType,
        title: runtime.labels.newConversation,
        isPinned: true,
        workingDir: undefined,
        agentTypeProvisional: provisional,
        isChat: true,
      }
    } else {
      const { agentType, provisional } = resolveAgentForFolder(
        tab.folderId,
        inherit
      )
      newTab = {
        id: makeNewConversationTabId(),
        kind: "conversation",
        folderId: tab.folderId,
        conversationId: null,
        agentType,
        title: runtime.labels.newConversation,
        isPinned: true,
        workingDir:
          tab.workingDir ?? folders.find((f) => f.id === tab.folderId)?.path,
        agentTypeProvisional: provisional,
      }
    }
    set({
      rawTabs: [...st.rawTabs, newTab],
      groupLayout: nextLayout,
      groupOf: { ...st.groupOf, [newTab.id]: newGroupId },
      activeTabId: newTab.id,
    })
    recomputeTabs()
    runtime.activateConversationPane()
  },

  moveTabToGroup: (tabId, targetGroupId, opts) => {
    const st = get()
    const moving = st.rawTabs.find((t) => t.id === tabId)
    if (!moving) return
    if (!leafIds(st.groupLayout).includes(targetGroupId)) return
    if (groupOfTab(st.groupOf, st.groupLayout, tabId) === targetGroupId) return
    // Drafts are group-bound: each group owns its unsent scratch conversation
    // (its own composer text, its own folder/agent context), and every group can
    // spawn one on demand from its own strip. Moving one would leave a group
    // without its slot and hand another a second. Reordering WITHIN the group is
    // unaffected (that path never reaches here). The UI hides both move
    // affordances for drafts; this backstops the programmatic path.
    if (isDraftTab(moving)) return

    // A tab group lives on one strip: a tab moved to another split group
    // leaves its tab group, as a tab dragged to another browser window does.
    const manualGroups = withTabsInManualGroup(
      st.manualGroups,
      splitTabPanes(st.splitTabs, tabId),
      null
    )
    if (opts?.index == null) {
      // Menu move: only the assignment changes — the tab keeps its global
      // rawTabs slot (group order = filtered order), so the synced payload
      // stays byte-identical and no save fires.
      set({
        groupOf: { ...st.groupOf, [tabId]: targetGroupId },
        activeTabId: tabId,
        manualGroups,
      })
      recomputeTabs()
      runtime.activateConversationPane()
      return
    }

    // Drag drop: land at `index` within the target group. Splice the tab out,
    // then insert it before the target group's k-th visible member (after
    // its last visible member when k = member count). Hidden members do not
    // have drop slots. This partition insert preserves every OTHER
    // group's relative order. rawTabs order changes, which
    // syncs like any user reorder.
    const without = st.rawTabs.filter((t) => t.id !== tabId)
    const memberSlots: number[] = []
    without.forEach((t, i) => {
      if (
        groupOfTab(st.groupOf, st.groupLayout, t.id) === targetGroupId &&
        isTabInScope(t)
      ) {
        memberSlots.push(i)
      }
    })
    const k = Math.max(0, Math.min(opts.index, memberSlots.length))
    const insertPos =
      k < memberSlots.length
        ? memberSlots[k]
        : memberSlots.length > 0
          ? memberSlots[memberSlots.length - 1] + 1
          : without.length
    const nextRaw = [
      ...without.slice(0, insertPos),
      moving,
      ...without.slice(insertPos),
    ]
    set({
      rawTabs: nextRaw,
      groupOf: { ...st.groupOf, [tabId]: targetGroupId },
      activeTabId: tabId,
      manualGroups,
    })
    recomputeTabs()
    runtime.activateConversationPane()
  },

  updateTabDrag: (drag) => {
    const prev = get().tabDrag
    // Called every frame of a drag: only a new target is written.
    if (
      prev != null &&
      prev.tabId === drag.tabId &&
      prev.title === drag.title &&
      prev.overGroupId === drag.overGroupId &&
      (prev.splitOver ?? null) === (drag.splitOver ?? null)
    ) {
      return
    }
    set({ tabDrag: drag })
  },

  endTabDrag: () => {
    if (get().tabDrag == null) return
    set({ tabDrag: null })
  },

  toggleGroupOrientation: (groupId) => {
    const st = get()
    const next = toggleOrientation(st.groupLayout, groupId)
    if (next === st.groupLayout) return
    set({ groupLayout: next })
    persistGroupState()
  },

  dissolveGroup: (groupId) => {
    const st = get()
    const target = neighborGroupId(st.groupLayout, groupId)
    if (!target) return
    const groupOf = { ...st.groupOf }
    for (const tab of st.rawTabs) {
      if (
        isTabInScope(tab) &&
        groupOfTab(st.groupOf, st.groupLayout, tab.id) === groupId
      ) {
        groupOf[tab.id] = target
      }
    }
    set({ groupOf, groupLayout: removeGroup(st.groupLayout, groupId) })
    recomputeTabs()
  },

  unsplitAll: () => {
    const st = get()
    if (st.groupLayout.type === "group") return
    // Everyone falls back to the (kept) first leaf; rawTabs order is already
    // the merged display order, so the synced payload doesn't change. Only
    // the view on screen unsplits: its assignments are its own.
    set({
      groupLayout: singleGroupLayout(firstLeafId(st.groupLayout)),
      groupOf: {},
    })
    recomputeTabs()
  },

  reorderGroupTabs: (groupId, orderedTabs) => {
    const st = get()
    const raw = st.rawTabs
    const slots: number[] = []
    raw.forEach((tab, i) => {
      if (
        isTabInScope(tab) &&
        groupOfTab(st.groupOf, st.groupLayout, tab.id) === groupId
      ) {
        slots.push(i)
      }
    })
    // Partition permutation: only this group's slots move, so the other
    // groups' persisted positions stay byte-stable.
    const next = permuteSlots(raw, slots, orderedTabs)
    if (!next) return
    set({ rawTabs: next })
    recomputeTabs()
  },

  resizeGroupSplit: (splitId, handleIndex, boundaryFraction) => {
    const st = get()
    const next = resizeSplitAt(
      st.groupLayout,
      splitId,
      handleIndex,
      boundaryFraction
    )
    if (next === st.groupLayout) return
    set({ groupLayout: next })
    schedulePersistGroupState()
  },

  reorderTabs: (reorderedTabs) => {
    // The unsplit strip shows every tab, so its slots are the whole array —
    // otherwise identical to a group reorder, guards included.
    const raw = get().rawTabs
    const next = permuteSlots(
      raw,
      raw.flatMap((tab, i) => (isTabInScope(tab) ? [i] : [])),
      reorderedTabs
    )
    if (!next) return
    set({ rawTabs: next })
    recomputeTabs()
  },

  splitTabWithConversation: (
    tabId,
    requestedFolderId,
    conversationId,
    agentType,
    title
  ) => {
    const folderId = canonicalConversationFolder(
      requestedFolderId,
      conversationId,
      agentType
    )
    const st = get()
    const existing = findTabIndexForConversation(
      st.rawTabs,
      folderId,
      agentType,
      conversationId
    )
    if (existing >= 0) {
      return get().splitTabWithTab(tabId, st.rawTabs[existing].id)
    }
    const first = st.rawTabs.find((t) => t.id === tabId)
    if (!first || !splitTabFitsView(first, folderId)) return false
    const resolvedTitle =
      formatConversationTitle(
        title ??
          useAppWorkspaceStore
            .getState()
            .conversations.find(
              (c) =>
                c.id === conversationId &&
                c.agent_type === agentType &&
                c.folder_id === folderId
            )?.title
      ) || runtime.labels.untitledConversation
    const second: TabItemInternal = {
      id: makeConversationTabId(folderId, agentType, conversationId),
      kind: "conversation",
      folderId,
      conversationId,
      agentType,
      title: resolvedTitle,
      isPinned: true,
    }
    // Appended first, so the shared path below sees an open tab to pair.
    set({ rawTabs: [...st.rawTabs, second] })
    return pairSplitPanes(tabId, second.id)
  },

  splitTabWithTab: (tabId, otherTabId) => {
    if (!canSplitTabWithTab(tabId, otherTabId)) return false
    return pairSplitPanes(tabId, otherTabId)
  },

  unsplitTab: (tabId) => {
    const st = get()
    const host = splitTabHostOf(st.splitTabs, tabId)
    if (host == null) return
    const second = st.splitTabs[host].partner
    const secondTab = st.rawTabs.find((t) => t.id === second)
    let rawTabs = st.rawTabs
    if (secondTab) {
      const without = rawTabs.filter((t) => t.id !== second)
      const at = without.findIndex((t) => t.id === host)
      rawTabs = insertTab(without, secondTab, at < 0 ? undefined : at + 1)
    }
    const focused =
      st.activeTabId === host || st.activeTabId === second
        ? host
        : st.activeTabId
    splitPaneFocus.delete(host)
    set({
      rawTabs,
      splitTabs: withoutSplitTab(st.splitTabs, host),
      activeTabId: focused,
    })
    recomputeTabs()
  },

  closeSplitTab: (tabId) => {
    const st = get()
    const host = splitTabHostOf(st.splitTabs, tabId)
    if (host == null) {
      get().closeTab(tabId)
      return
    }
    // The second pane first: closing the first one before it would hand it
    // the tab (see `closeTab`).
    get().closeTab(st.splitTabs[host].partner)
    get().closeTab(host)
  },

  resizeSplitTab: (tabId, ratio) => {
    const st = get()
    const host = splitTabHostOf(st.splitTabs, tabId)
    if (host == null) return
    const pair = st.splitTabs[host]
    const next = clampSplitTabRatio(ratio)
    if (next === pair.ratio) return
    set({ splitTabs: { ...st.splitTabs, [host]: { ...pair, ratio: next } } })
    schedulePersistGroupState()
  },

  toggleSplitTabOrientation: (tabId) => {
    const st = get()
    const host = splitTabHostOf(st.splitTabs, tabId)
    if (host == null) return
    const pair = st.splitTabs[host]
    set({
      splitTabs: {
        ...st.splitTabs,
        [host]: {
          ...pair,
          orientation: pair.orientation === "row" ? "column" : "row",
        },
      },
    })
    persistGroupState()
  },

  focusOtherSplitPane: () => {
    const st = get()
    const other = splitTabOtherPane(st.splitTabs, st.activeTabId)
    const otherTab =
      other != null ? st.rawTabs.find((t) => t.id === other) : undefined
    if (!otherTab || !isTabInScope(otherTab)) return false
    get().switchTab(otherTab.id)
    return true
  },

  createManualTabGroup: (tabId, opts) => {
    if (!get().rawTabs.some((t) => t.id === tabId)) return null
    const host = splitTabHostOf(get().splitTabs, tabId) ?? tabId
    // Pinned tabs are in no group: pinning takes a tab out, grouping it
    // unpins it (as a browser does).
    if (get().rawTabs.find((t) => t.id === host)?.isAnchored === true) {
      get().setTabAnchored(host, false)
    }
    const st = get()
    const group: ManualTabGroup = {
      id: newManualGroupId(),
      name: opts?.name?.trim() ?? "",
      color: opts?.color ?? nextManualGroupColor(st.manualGroups),
      collapsed: false,
    }
    set({
      manualGroups: withNewManualGroup(
        st.manualGroups,
        group,
        splitTabPanes(st.splitTabs, host)
      ),
    })
    applyGroupInvariants()
    return group.id
  },

  addTabToManualGroup: (tabId, groupId, opts) => {
    if (!get().manualGroups.groups[groupId]) return
    const host = splitTabHostOf(get().splitTabs, tabId) ?? tabId
    if (get().rawTabs.find((t) => t.id === host)?.isAnchored === true) {
      get().setTabAnchored(host, false)
    }
    const st = get()
    const panes = splitTabPanes(st.splitTabs, host)
    const stripIds = stripSlotIndices(st, st.rawTabs, opts?.stripGroupId).map(
      (i) => st.rawTabs[i].id
    )
    const order = orderWithTabAtGroupEnd(
      stripIds,
      st.manualGroups.members,
      panes,
      groupId
    )
    const rawTabs = order
      ? (withStripOrder(st, st.rawTabs, opts?.stripGroupId, order) ??
        st.rawTabs)
      : st.rawTabs
    set({
      rawTabs,
      manualGroups: withTabsInManualGroup(st.manualGroups, panes, groupId),
    })
    recomputeTabs()
  },

  removeTabFromManualGroup: (tabId, opts) => {
    const st = get()
    const panes = splitTabPanes(st.splitTabs, tabId)
    const groupId = st.manualGroups.members[panes[0]]
    if (groupId == null) return
    const stripIds = stripSlotIndices(st, st.rawTabs, opts?.stripGroupId).map(
      (i) => st.rawTabs[i].id
    )
    const order = orderWithTabAtGroupEnd(
      stripIds,
      st.manualGroups.members,
      panes,
      groupId
    )
    const rawTabs = order
      ? (withStripOrder(st, st.rawTabs, opts?.stripGroupId, order) ??
        st.rawTabs)
      : st.rawTabs
    set({
      rawTabs,
      manualGroups: withTabsInManualGroup(st.manualGroups, panes, null),
    })
    recomputeTabs()
  },

  updateManualTabGroup: (groupId, patch) => {
    const st = get()
    const manualGroups = withManualGroupPatch(st.manualGroups, groupId, patch)
    if (manualGroups === st.manualGroups) return
    set({ manualGroups })
    applyGroupInvariants()
  },

  ungroupManualTabGroup: (groupId) => {
    const st = get()
    const manualGroups = withoutManualGroup(st.manualGroups, groupId)
    if (manualGroups === st.manualGroups) return
    set({ manualGroups })
    applyGroupInvariants()
  },

  closeManualTabGroup: (groupId) => {
    const st = get()
    // One close per strip entry: a split tab closes as one.
    const entries = st.rawTabs.filter(
      (t) =>
        st.manualGroups.members[t.id] === groupId &&
        (splitTabHostOf(st.splitTabs, t.id) ?? t.id) === t.id
    )
    for (const tab of entries) get().closeSplitTab(tab.id)
  },

  moveManualTabGroup: (groupId, direction, opts) => {
    const st = get()
    if (!st.manualGroups.groups[groupId]) return
    const stripIds = stripSlotIndices(st, st.rawTabs, opts?.stripGroupId).map(
      (i) => st.rawTabs[i].id
    )
    const anchored = new Set(
      st.rawTabs.filter((t) => t.isAnchored === true).map((t) => t.id)
    )
    const order = orderWithGroupMoved(
      stripIds,
      st.manualGroups.members,
      groupId,
      direction,
      { skipLoose: opts?.skipLoose, isAnchored: (id) => anchored.has(id) }
    )
    if (!order) return
    const rawTabs = withStripOrder(st, st.rawTabs, opts?.stripGroupId, order)
    if (!rawTabs) return
    set({ rawTabs })
    recomputeTabs()
  },

  commitTabStripDrop: (drop) => {
    const st = get()
    let rawTabs = st.rawTabs
    if (drop.ordered) {
      const next = withStripOrder(
        st,
        rawTabs,
        drop.stripGroupId,
        drop.ordered.map((tab) => tab.id)
      )
      if (next) rawTabs = next
    }
    const panes = (drop.tabIds ?? [drop.tabId]).flatMap((id) =>
      splitTabPanes(st.splitTabs, id)
    )
    const anchored = drop.anchored
    if (anchored != null) {
      const pane = new Set(panes)
      let touched = false
      const next = rawTabs.map((tab) => {
        if (!pane.has(tab.id) || (tab.isAnchored === true) === anchored) {
          return tab
        }
        touched = true
        return anchored
          ? { ...tab, isAnchored: true, isPinned: true }
          : { ...tab, isAnchored: false }
      })
      if (touched) rawTabs = next
    }
    const manualGroups =
      drop.manualGroupId !== undefined
        ? withTabsInManualGroup(st.manualGroups, panes, drop.manualGroupId)
        : st.manualGroups
    if (rawTabs === st.rawTabs && manualGroups === st.manualGroups) return
    set({ rawTabs, manualGroups })
    recomputeTabs()
  },

  openSubagentTab: (target, opts) => {
    const tabId = makeSubagentTabId(
      target.parentConversationId,
      target.toolCallId
    )
    const known = get().rawTabs.find((t) => t.id === tabId)
    if (known) {
      useFolderTabsStore.getState().activateScope(folderScope(known.folderId))
      noteTabRequested(tabId)
      // What the opener knows now (the sub-agent's id once its call settled)
      // replaces what the tab was opened with; nothing it knew is dropped.
      const merged = mergeSubagentTarget(known.subagent, target)
      const pin = opts?.pin === true && !known.isPinned
      if (pin || merged !== known.subagent) {
        set({
          rawTabs: get().rawTabs.map((t) =>
            t.id === tabId
              ? { ...t, subagent: merged, ...(pin ? { isPinned: true } : {}) }
              : t
          ),
          activeTabId: tabId,
        })
        recomputeTabs()
      } else {
        focusTab(tabId)
      }
      runtime.activateConversationPane()
      return tabId
    }

    const parentOf = (tabs: TabItemInternal[]) =>
      tabs.find(
        (t) =>
          t.kind === "conversation" &&
          t.conversationId === target.parentConversationId
      )
    const before = get()
    const activeTab = before.rawTabs.find((t) => t.id === before.activeTabId)
    const folderId =
      opts?.folderId ??
      parentOf(before.rawTabs)?.folderId ??
      knownConversationRow(target.parentConversationId, "claude_code")
        ?.folder_id ??
      activeTab?.folderId ??
      0
    useFolderTabsStore.getState().activateScope(folderScope(folderId))

    const prevState = get()
    const parent = parentOf(prevState.rawTabs)
    // Beside its parent, in the parent's group; else where new tabs land.
    const targetGroup =
      parent && isTabInScope(parent)
        ? groupOfTab(prevState.groupOf, prevState.groupLayout, parent.id)
        : resolveTargetGroup(prevState)
    const pinned = opts?.pin === true
    const newTab: TabItemInternal = {
      id: tabId,
      kind: "subagent",
      folderId,
      conversationId: null,
      agentType: "claude_code",
      title:
        formatConversationTitle(opts?.title) ||
        target.description ||
        target.subagentType ||
        runtime.labels.untitledConversation,
      isPinned: pinned,
      subagent: target,
    }
    let raw = prevState.rawTabs
    // A parent shown as the group's preview is in use now: keep it.
    if (parent && !parent.isPinned) {
      raw = raw.map((t) => (t.id === parent.id ? { ...t, isPinned: true } : t))
    }
    let at: number | undefined
    let replaced: string | null = null
    if (!pinned) {
      const previewIndex = raw.findIndex(
        (t) =>
          isPreviewTab(t) &&
          isTabInScope(t) &&
          groupOfTab(prevState.groupOf, prevState.groupLayout, t.id) ===
            targetGroup
      )
      if (previewIndex >= 0) {
        replaced = raw[previewIndex].id
        raw = raw.filter((t) => t.id !== replaced)
        at = previewIndex
      }
    }
    if (parent) {
      const parentIndex = raw.findIndex((t) => t.id === parent.id)
      if (parentIndex >= 0) at = parentIndex + 1
    }
    if (opts?.index != null) at = opts.index
    set({
      rawTabs: insertTab(raw, newTab, at),
      activeTabId: tabId,
      groupOf: { ...prevState.groupOf, [tabId]: targetGroup },
      ...(replaced != null
        ? {
            previewReplacedTabIds: [
              ...prevState.previewReplacedTabIds,
              replaced,
            ],
          }
        : {}),
    })
    recomputeTabs()
    runtime.activateConversationPane()
    return tabId
  },

  updateSubagentTab: (tabId, patch) => {
    const prev = get().rawTabs
    const tab = prev.find((t) => t.id === tabId)
    if (!tab || !isSubagentTab(tab)) return
    const subagent = mergeSubagentTarget(tab.subagent, patch)
    const title = patch.title ? formatConversationTitle(patch.title) : ""
    const next: TabItemInternal = {
      ...tab,
      subagent,
      ...(title ? { title } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
    }
    if (sameDerivedTab(next, tab)) return
    set({ rawTabs: prev.map((t) => (t.id === tabId ? next : t)) })
    recomputeTabs()
  },

  openNewConversationTab: (folderId, workingDir, options) => {
    // "New conversation" while a chat conversation is active resolves the active
    // (hidden) chat folder. Never pile a second conversation into a
    // per-conversation chat folder — start a fresh folderless chat draft
    // instead. Single choke point for every "new conversation" entry point.
    if (
      useAppWorkspaceStore.getState().allFolders.find((f) => f.id === folderId)
        ?.kind === "chat"
    ) {
      return get().openChatModeTab({
        ...(options?.targetGroup != null
          ? { targetGroup: options.targetGroup }
          : {}),
        ...(options?.forceAgent != null
          ? { forceAgent: options.forceAgent }
          : {}),
      })
    }
    // Read before any folder scope switch: "inherit from active" means the
    // tab the user is on, not whatever the target folder had selected.
    const inheritFromActive = options?.inheritFromActive === true
    let inherit: AgentType | null = null
    let inheritedFromId: string | null = null
    if (inheritFromActive) {
      const st = get()
      const activeTab = st.rawTabs.find((t) => t.id === st.activeTabId)
      if (
        activeTab &&
        (activeTab.conversationId != null || !activeTab.agentTypeProvisional)
      ) {
        inherit = activeTab.agentType
        inheritedFromId = activeTab.id
      }
    }
    // A draft MOVED to this folder (the composer's folder picker) stays the
    // same tab, so its composer and typed prompt come along. While tabs
    // follow the folder it keeps its scope until the queued retarget lands
    // and the scope follows it (`consumeDraftRetargets`); switching first
    // would hide it and hand the user the target folder's own draft instead.
    const movingDraft =
      options?.retargetTabId != null
        ? get().rawTabs.find(
            (t) => t.id === options.retargetTabId && isDraftTab(t)
          )
        : undefined
    if (!movingDraft) {
      useFolderTabsStore.getState().activateScope(folderScope(folderId))
    }
    // A forced agent short-circuits resolution entirely (it outranks the folder
    // default, which `inherit` would lose to) and is never provisional — it is
    // explicit caller intent, not a guess to be corrected once the agent list
    // goes fresh.
    const resolved =
      options?.forceAgent != null
        ? { agentType: options.forceAgent, provisional: false, source: null }
        : resolveAgentForFolder(folderId, inherit, options?.folderDefaultAgent)

    const tabId = makeNewConversationTabId()
    const prevState = get()
    // Per-group draft singleton: reuse the target group's existing draft tab
    // (regardless of folder), so each group carries at most one draft.
    const targetGroup = movingDraft
      ? groupOfTab(prevState.groupOf, prevState.groupLayout, movingDraft.id)
      : resolveTargetGroup(prevState, options?.targetGroup)
    const existingTab =
      movingDraft ??
      prevState.rawTabs.find(
        (t) =>
          isDraftTab(t) &&
          isTabInScope(t) &&
          groupOfTab(prevState.groupOf, prevState.groupLayout, t.id) ===
            targetGroup
      )

    if (!existingTab) {
      const newTab: TabItemInternal = {
        id: tabId,
        kind: "conversation",
        folderId,
        conversationId: null,
        agentType: resolved.agentType,
        title: runtime.labels.newConversation,
        isPinned: true,
        workingDir,
        agentTypeProvisional: resolved.provisional,
      }
      set({
        rawTabs: insertTab(prevState.rawTabs, newTab, options?.index),
        activeTabId: tabId,
        groupOf: { ...prevState.groupOf, [tabId]: targetGroup },
      })
      recomputeTabs()
      runtime.activateConversationPane()
      return { tabId, agentType: resolved.agentType, folderId }
    }
    noteTabRequested(existingTab.id)

    const folderChanged = existingTab.folderId !== folderId
    // An agent picked by hand in this draft outranks every default, except the
    // one pinned on a folder the draft is only now moving to. It still yields
    // to a forced agent, and to "new conversation" asked for from inside
    // another conversation (continue with THAT agent) — when that agent is
    // what resolution chose; a folder default that outranks it does not
    // outrank the pick.
    const keepPicked =
      options?.forceAgent == null &&
      keepsPickedAgent(existingTab) &&
      !(
        resolved.source === "inherit" &&
        inheritedFromId != null &&
        inheritedFromId !== existingTab.id
      ) &&
      !(folderChanged && resolved.source === "folderDefault")
    const targetAgent = keepPicked ? existingTab.agentType : resolved.agentType
    const provisional = keepPicked ? false : resolved.provisional
    const workingDirChanged = existingTab.workingDir !== workingDir
    const agentChanged = existingTab.agentType !== targetAgent
    const provisionalChanged =
      (existingTab.agentTypeProvisional ?? false) !== provisional

    // The singleton means a reopened draft resolves to THIS draft rather than a
    // tab of its own, so the slot it was closed from has to move this one — a
    // close-all walked back would otherwise leave the draft shunted to the end
    // of the strip it is meant to rebuild. Only the reopen path passes an
    // index, and drafts never reach `buildPersistItems`, so no save fires.
    const nextRawTabs =
      options?.index == null
        ? prevState.rawTabs
        : moveTabToSlot(prevState.rawTabs, existingTab.id, options.index)
    const moved = nextRawTabs !== prevState.rawTabs

    if (folderChanged || agentChanged) {
      set({
        ...(moved ? { rawTabs: nextRawTabs } : {}),
        draftRetargetRequests: [
          ...prevState.draftRetargetRequests,
          {
            tabId: existingTab.id,
            expectedAgent: existingTab.agentType,
            folderId,
            workingDir,
            agentType: targetAgent,
            provisional,
          },
        ],
      })
      focusTab(existingTab.id)
      if (moved) recomputeTabs()
    } else if (workingDirChanged || provisionalChanged) {
      set({
        rawTabs: nextRawTabs.map((tab) =>
          tab.id === existingTab.id
            ? { ...tab, workingDir, agentTypeProvisional: provisional }
            : tab
        ),
        activeTabId: existingTab.id,
      })
      recomputeTabs()
    } else if (moved) {
      set({ rawTabs: nextRawTabs, activeTabId: existingTab.id })
      recomputeTabs()
    } else {
      focusTab(existingTab.id)
    }
    runtime.activateConversationPane()
    // Every branch above leaves the tab on `targetAgent` in `folderId` — either
    // already there, or once its queued retarget lands.
    return { tabId: existingTab.id, agentType: targetAgent, folderId }
  },

  openChatModeTab: (options) => {
    // Inherit the agent like openNewConversationTab's inherit path — read
    // before the folder-tabs switch to the global scope, from the tab the user
    // is on.
    const before = get()
    const activeTab = before.rawTabs.find((x) => x.id === before.activeTabId)
    const inherit =
      activeTab &&
      (activeTab.conversationId != null || !activeTab.agentTypeProvisional)
        ? activeTab.agentType
        : null
    // A draft MOVED into chat mode (the composer's picker) stays the same tab,
    // prompt and all. It is flipped synchronously below, so the global scope
    // shows it straight away.
    const movingDraft =
      options?.retargetTabId != null
        ? before.rawTabs.find(
            (t) => t.id === options.retargetTabId && isDraftTab(t)
          )
        : undefined
    useFolderTabsStore.getState().activateScope("global")
    const st = get()
    // Same short-circuit as openNewConversationTab: an explicitly forced agent
    // is caller intent and skips resolution.
    const resolved =
      options?.forceAgent != null
        ? { agentType: options.forceAgent, provisional: false }
        : resolveAgentForFolder(0, inherit, null)

    // Per-group draft singleton — all draft handling below is scoped to the
    // target group. Capture its existing draft (if any) up front so a stale
    // ACP session can be torn down after we flip it to chat mode.
    const targetGroup = movingDraft
      ? groupOfTab(st.groupOf, st.groupLayout, movingDraft.id)
      : resolveTargetGroup(st, options?.targetGroup)
    const inTargetGroup = (t: TabItemInternal) =>
      groupOfTab(st.groupOf, st.groupLayout, t.id) === targetGroup
    const isTargetDraft = (t: TabItemInternal) =>
      movingDraft
        ? t.id === movingDraft.id
        : isDraftTab(t) && isTabInScope(t) && inTargetGroup(t)
    const existingDraft = st.rawTabs.find(isTargetDraft)
    // `inherit` is always on here, so it is only a suggestion: it does not
    // replace an agent picked by hand in the draft.
    const { agentType: targetAgent, provisional } =
      options?.forceAgent == null &&
      existingDraft != null &&
      keepsPickedAgent(existingDraft)
        ? { agentType: existingDraft.agentType, provisional: false }
        : resolved
    const needsDisconnect =
      existingDraft != null &&
      !(existingDraft.isChat && existingDraft.folderId === 0)

    const tabId = makeNewConversationTabId()
    const prevState = get()
    const existingTab = prevState.rawTabs.find(isTargetDraft)

    if (existingTab) noteTabRequested(existingTab.id)
    if (!existingTab) {
      const newTab: TabItemInternal = {
        id: tabId,
        kind: "conversation",
        folderId: 0,
        conversationId: null,
        agentType: targetAgent,
        title: runtime.labels.newConversation,
        isPinned: true,
        workingDir: undefined,
        agentTypeProvisional: provisional,
        isChat: true,
      }
      set({
        rawTabs: [...prevState.rawTabs, newTab],
        activeTabId: tabId,
        groupOf: { ...prevState.groupOf, [tabId]: targetGroup },
      })
      recomputeTabs()
    } else if (existingTab.isChat && existingTab.folderId === 0) {
      // Already a chat-mode draft. Normally there is nothing to do but focus it
      // — it keeps whatever agent it was on, because `inherit` is only ever a
      // suggestion. A FORCED agent is not: the caller needs this draft to run on
      // that agent (an "ask about this selection" continuing a chat
      // conversation), so re-point it. No explicit disconnect: the connection
      // lifecycle is keyed on the agent and tears the old one down itself, the
      // same way the agent picker's `confirmDraftAgent` relies on.
      if (
        options?.forceAgent != null &&
        (existingTab.agentType !== targetAgent ||
          (existingTab.agentTypeProvisional ?? false) !== provisional)
      ) {
        set({
          activeTabId: existingTab.id,
          rawTabs: prevState.rawTabs.map((tab) =>
            tab.id === existingTab.id
              ? {
                  ...tab,
                  agentType: targetAgent,
                  agentTypeProvisional: provisional,
                  agentPicked: samePick(tab, targetAgent),
                }
              : tab
          ),
        })
        recomputeTabs()
      } else {
        focusTab(existingTab.id)
      }
    } else {
      // Existing draft on a real folder: flip it to chat mode SYNCHRONOUSLY
      // (folderId + isChat together), so a send issued before any async teardown
      // can never still create/send in the old folder. The agent is re-resolved
      // for chat mode (no folder default).
      set({
        activeTabId: existingTab.id,
        rawTabs: prevState.rawTabs.map((tab) =>
          tab.id === existingTab.id
            ? {
                ...tab,
                folderId: 0,
                workingDir: undefined,
                isChat: true,
                agentType: targetAgent,
                agentTypeProvisional: provisional,
                agentPicked: samePick(tab, targetAgent),
              }
            : tab
        ),
      })
      recomputeTabs()
      // A draft moved in from a folder can land beside the chat view's own.
      if (movingDraft && useFolderTabsStore.getState().enabled) {
        closeBlankDraftsBeside(existingTab.id)
      }
    }

    if (needsDisconnect && existingDraft) {
      void runtime.acpDisconnect(existingDraft.id).catch((err) => {
        console.error("[TabStore] disconnect chat-mode draft:", err)
      })
    }
    runtime.activateConversationPane()
    // A reused chat draft that was NOT force-agented keeps its own agent (the
    // focus-only branch above), so report that rather than the resolved one.
    const settledAgent =
      existingTab && existingTab.isChat && existingTab.folderId === 0
        ? options?.forceAgent != null
          ? targetAgent
          : existingTab.agentType
        : targetAgent
    return {
      tabId: existingTab ? existingTab.id : tabId,
      agentType: settledAgent,
      folderId: 0,
    }
  },

  setChatDraftWorkingDir: (tabId, workingDir) => {
    const prev = get().rawTabs
    const next = prev.map((tab) => {
      if (tab.id !== tabId) return tab
      // Guard against a stale eager-prepare result landing after the draft
      // already bound, retargeted, or left chat mode. Only patch a still-unbound
      // chat draft, and skip a redundant write to keep the reference stable.
      if (
        !isDraftTab(tab) ||
        tab.isChat !== true ||
        tab.workingDir === workingDir
      ) {
        return tab
      }
      return { ...tab, workingDir }
    })
    if (next.every((tab, i) => tab === prev[i])) return
    set({ rawTabs: next })
    recomputeTabs()
  },

  confirmDraftAgent: (tabId, agentType) => {
    const prev = get().rawTabs
    const next = prev.map((t) => {
      if (t.id !== tabId) return t
      if (!isDraftTab(t)) return t // not a draft
      if (
        t.agentType === agentType &&
        !t.agentTypeProvisional &&
        t.agentPicked
      ) {
        return t
      }
      return {
        ...t,
        agentType,
        agentTypeProvisional: false,
        agentPicked: true,
      }
    })
    if (next.every((t, i) => t === prev[i])) return
    set({ rawTabs: next })
    recomputeTabs()
  },

  setDraftAgentFromFallback: (tabId, agentType) => {
    const prev = get().rawTabs
    const next = prev.map((t) => {
      if (t.id !== tabId) return t
      if (!isDraftTab(t)) return t // not a draft
      if (t.agentType === agentType && t.agentTypeProvisional) return t
      return {
        ...t,
        agentType,
        agentTypeProvisional: true,
        agentPicked: false,
      }
    })
    if (next.every((t, i) => t === prev[i])) return
    set({ rawTabs: next })
    recomputeTabs()
  },

  bindConversationTab: (
    tabId,
    conversationId,
    agentType,
    title,
    runtimeConversationId,
    folderId,
    workingDir
  ) => {
    const prevState = get()
    const nextTabs = prevState.rawTabs.flatMap((tab) => {
      if (tab.id === tabId) {
        const nextTab: TabItemInternal = {
          ...tab,
          conversationId,
          agentType,
          title: formatConversationTitle(title) || tab.title,
          runtimeConversationId,
          agentTypeProvisional: false,
          agentPicked: false,
          ...(folderId != null ? { folderId } : {}),
          ...(workingDir != null ? { workingDir } : {}),
        }
        return [nextTab]
      }
      // Drop any other tab that already represents the same (conversationId,
      // agentType) — conversation IDs are globally unique.
      if (
        tab.conversationId === conversationId &&
        tab.agentType === agentType
      ) {
        return []
      }
      return [tab]
    })

    const activeStillExists =
      prevState.activeTabId != null &&
      nextTabs.some((tab) => tab.id === prevState.activeTabId)
    const boundTab = nextTabs.find((tab) => tab.id === tabId)

    set({
      rawTabs: nextTabs,
      activeTabId: activeStillExists
        ? prevState.activeTabId
        : (boundTab?.id ?? nextTabs[0]?.id ?? null),
    })
    recomputeTabs()
  },

  setTabRuntimeConversationId: (tabId, runtimeConversationId) => {
    const prev = get().rawTabs
    const target = prev.find((tab) => tab.id === tabId)
    if (!target || target.runtimeConversationId === runtimeConversationId) {
      return
    }
    set({
      rawTabs: prev.map((tab) =>
        tab.id === tabId ? { ...tab, runtimeConversationId } : tab
      ),
    })
    recomputeTabs()
  },

  consumeRemoteActivation: () => {
    if (!remoteActivationPending) return false
    remoteActivationPending = false
    return true
  },

  onPreviewTabReplaced: (callback) => {
    previewReplacedCallbacks.add(callback)
    return () => {
      previewReplacedCallbacks.delete(callback)
    }
  },

  hydrate: () => {
    // Put on screen from this window's copy when the window moved here
    // (`reloadTabSet`): nothing to read, the subscription's refetch
    // reconciles it with the server.
    if (seededEpoch === tabSetEpoch) return () => {}
    let cancelled = false
    // The set this hydration is for; a move to another set drops it.
    const epoch = tabSetEpoch
    const ref = currentTabSet()
    const stale = () => cancelled || epoch !== tabSetEpoch
    readStoredRecordsForHydration()
    void (async () => {
      let snapshotLoaded = false
      // A window opened to hold moved tabs ("Move tab to new window", a tab
      // dragged out) starts from the tabs it was handed, never from whatever
      // its record holds.
      let handoff: TabTransfer | null = null
      if (!isServerSyncedTabSet(ref)) {
        handoff = await takeWindowHandoff().catch(() => null)
        if (stale()) return
        if (handoff) seedFromHandoff(handoff)
      }
      try {
        const snap = await loadTabSet(ref)
        noteServerTabSet(ref, snap.version, snap.items)
        if (stale()) return
        snapshotLoaded = true
        restoreTabSetSnapshot(snap)
        perfMark("tabset:hydrated", { set: tabSetKey(ref), from: "server" })
      } catch (err) {
        console.error("[TabStore] loading the tab set failed:", err)
        if (!stale()) {
          // The snapshot is the CONVERSATION half only; the drafts are
          // device-local and still valid, so restore them rather than starting
          // blank. Everything that could destroy on-disk state — the invariant
          // prune, the blob write, the composer-key sweep — stays parked behind
          // `tabsSnapshotLoaded` until a snapshot actually lands (the refetch
          // that follows the subscription usually rescues it seconds later).
          const { tabs: draftsOnly, groupOf: draftGroups } =
            mergeRestoredDrafts(get().rawTabs)
          if (draftsOnly.length > 0) {
            const focus =
              pendingRestoreActiveDraft != null &&
              draftsOnly.some((tab) => tab.id === pendingRestoreActiveDraft)
                ? pendingRestoreActiveDraft
                : draftsOnly[0].id
            set({
              rawTabs: draftsOnly,
              activeTabId: focus,
              groupOf: { ...get().groupOf, ...draftGroups },
            })
            recomputeTabs()
          }
          // Drafts contribute nothing to the payload, so this baseline is the
          // empty list — which stops the save effect from pushing an empty tab
          // set at the server just because the read failed.
          lastSavedPayload = JSON.stringify(
            buildPersistItems(get().rawTabs, get().activeTabId)
          )
        }
      } finally {
        if (!stale()) finishHydration(epoch, snapshotLoaded, handoff)
      }
    })()
    return () => {
      cancelled = true
    }
  },

  runSaveEffect: () => {
    const st = get()
    if (!st.tabsHydrated) return

    // A remote snapshot just mutated rawTabs/focus — consume the one-shot guard
    // so we don't echo it back (which would re-broadcast and ping-pong).
    if (applyingRemote) {
      applyingRemote = false
      return
    }

    const items = buildPersistItems(st.rawTabs, st.activeTabId)
    const payload = JSON.stringify(items)
    // Reverted to the last-saved state → cancel any save still armed.
    if (payload === lastSavedPayload) {
      if (saveTimer) {
        clearTimeout(saveTimer)
        saveTimer = null
      }
      armedSave = null
      return
    }

    if (saveTimer) clearTimeout(saveTimer)
    const expectedVersion = version
    // The set these items belong to: a save armed before a move to another
    // set never runs against the new one, and its answer is dropped.
    const epoch = tabSetEpoch
    const ref = currentTabSet()
    const save = () => {
      saveTimer = null
      if (armedSave === save) armedSave = null
      if (epoch !== tabSetEpoch) return
      const request = saveTabSet(items, expectedVersion, TAB_ORIGIN, ref)
        .then((res) => {
          // Either way the answer is the server's set as it now stands: the
          // window's copy of it learns it even when the window has moved on.
          noteServerTabSet(ref, res.version, res.tabs)
          if (epoch !== tabSetEpoch) return
          version = Math.max(version, res.version)
          if (!res.accepted) {
            // Rejected (another client committed first) → adopt server truth.
            // Apply directly, NOT via handleTabsChanged: we just advanced
            // `version` to `res.version`, so the live handler's
            // `change.version <= version` gate would drop this equal-version
            // snapshot and leave the stale local set in place. applyRemoteSnapshot
            // reconciles on equal version (its guard is strict `<`).
            applyRemoteSnapshot(
              {
                version: res.version,
                origin: "server",
                tabs: res.tabs,
              },
              epoch
            )
            return
          }
          lastSavedPayload = payload
          // The server now holds exactly what we sent — unless a newer snapshot
          // landed while this was in flight, in which case that apply already
          // recorded the fresher truth and must not be walked back.
          if (res.version === version) {
            serverKnownTabKeys = snapshotSyncKeys(res.tabs)
          }
          const current = JSON.stringify(
            buildPersistItems(get().rawTabs, get().activeTabId)
          )
          if (current !== lastSavedPayload) {
            set({ saveReconcileTick: get().saveReconcileTick + 1 })
          }
        })
        .catch(() => {
          // Ignore save errors; the reconnect refetch reconciles.
        })
      const tracked: Promise<void> = request.finally(() => {
        if (inFlightSave === tracked) inFlightSave = null
      })
      inFlightSave = tracked
    }
    // A loose set is written on this device, at once: nothing to batch for a
    // server, and a window closed (or an app quit) right after a change still
    // keeps it.
    if (isServerSyncedTabSet(ref)) {
      armedSave = save
      saveTimer = setTimeout(save, 500)
    } else {
      armedSave = null
      save()
    }
  },

  clearSaveTimer: () => {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    armedSave = null
  },

  reconcileChildSummaries: () => {
    const { conversations, conversationsLoading } =
      useAppWorkspaceStore.getState()
    if (conversationsLoading) return
    const conversationKeys = new Set<string>()
    for (const c of conversations) {
      conversationKeys.add(`${c.folder_id}-${c.agent_type}-${c.id}`)
    }
    const rawTabs = get().rawTabs
    const openChildIds = new Set<number>()
    for (const tab of rawTabs) {
      const id = tab.conversationId
      if (id == null) continue
      if (conversationKeys.has(`${tab.folderId}-${tab.agentType}-${id}`)) {
        continue
      }
      openChildIds.add(id)
    }
    // Prune cached summaries for child tabs that have since closed.
    const prevChild = get().childSummaries
    let prunedChild: Map<number, DbConversationSummary> | null = null
    for (const id of prevChild.keys()) {
      if (!openChildIds.has(id)) {
        prunedChild = prunedChild ?? new Map(prevChild)
        prunedChild.delete(id)
      }
    }
    if (prunedChild) {
      set({ childSummaries: prunedChild })
      recomputeTabs()
    }
    // Seed the open child tabs that aren't cached or already being fetched.
    for (const id of openChildIds) {
      if (get().childSummaries.has(id)) continue
      if (childSummaryInFlight.has(id)) continue
      childSummaryInFlight.add(id)
      const epoch = seedEpoch
      // Only the SUMMARY is used below, so ask for the smallest window the
      // backend accepts instead of the legacy full detail. Without a window the
      // response carries every turn of the child session — for a long child
      // that is megabytes of transcript transferred and re-parsed purely to
      // read `detail.summary`. `tailTurns: 1` is the smallest window the
      // backend accepts (it still widens back to the last user turn). The
      // summary describes the whole transcript whatever the window, and it is
      // all the tab label and status read.
      void getFolderConversation(id, { tailTurns: 1 })
        .then((detail) => {
          if (seedEpoch !== epoch) return
          const buffered = childSeedBuffer.get(id)
          if (buffered?.deleted) return
          if (!get().rawTabs.some((tb) => tb.conversationId === id)) return
          let summary = buffered?.summary ?? detail.summary
          if (buffered?.status != null) {
            summary = { ...summary, status: buffered.status }
          }
          const nextChild = new Map(get().childSummaries)
          nextChild.set(id, summary)
          set({ childSummaries: nextChild })
          recomputeTabs()
        })
        .catch(() => {
          // Leave unseeded (e.g. deleted) — a later pass or live event retries.
        })
        .finally(() => {
          if (seedEpoch !== epoch) return
          childSummaryInFlight.delete(id)
          childSeedBuffer.delete(id)
        })
    }
  },

  handleChildConversationChange: (change) => {
    const id = change.kind === "upsert" ? change.summary.id : change.id
    if (get().childSummaries.has(id)) {
      if (change.kind === "upsert") {
        const summary = change.summary
        const prev = get().childSummaries
        if (!prev.has(summary.id)) return
        const next = new Map(prev)
        next.set(summary.id, summary)
        set({ childSummaries: next })
        recomputeTabs()
      } else if (change.kind === "status") {
        const prev = get().childSummaries
        const cur = prev.get(change.id)
        if (!cur || cur.status === change.status) return
        const next = new Map(prev)
        next.set(change.id, { ...cur, status: change.status })
        set({ childSummaries: next })
        recomputeTabs()
      } else {
        const prev = get().childSummaries
        if (!prev.has(change.id)) return
        const next = new Map(prev)
        next.delete(change.id)
        set({ childSummaries: next })
        recomputeTabs()
      }
      return
    }
    // Seed for this id is still in flight — accumulate into the pending buffer.
    if (childSummaryInFlight.has(id)) {
      const pending = childSeedBuffer.get(id) ?? {}
      if (change.kind === "deleted") {
        pending.deleted = true
      } else if (!pending.deleted) {
        if (change.kind === "upsert") {
          pending.summary = change.summary
          pending.status = undefined
        } else {
          pending.status = change.status
        }
      }
      childSeedBuffer.set(id, pending)
    }
  },

  handleChildReconnect: () => {
    seedEpoch += 1
    childSummaryInFlight.clear()
    childSeedBuffer.clear()
    if (get().childSummaries.size !== 0) {
      set({ childSummaries: new Map() })
      recomputeTabs()
    }
    set({ reseedTick: get().reseedTick + 1 })
  },

  handleTabsChanged: (change) => {
    noteServerTabSet({ kind: "default" }, change.version, change.tabs)
    // `tabs://changed` carries the Default space's set only: a loose set is
    // this window's own, and a named space has its own channel.
    if (!isDefaultTabSet()) return
    receiveServerTabs(change)
  },

  handleSpaceTabsChanged: (change) => {
    // Every space's broadcast reaches the window's copy of that space.
    noteServerTabSet(
      { kind: "space", spaceId: change.spaceId },
      change.version,
      change.tabs
    )
    const ref = currentTabSet()
    if (ref.kind !== "space" || ref.spaceId !== change.spaceId) return
    receiveServerTabs({
      version: change.version,
      origin: change.origin,
      tabs: change.tabs,
    })
  },

  refetchTabs: async () => {
    // Nothing to catch up on: nobody else writes a loose tab set.
    const ref = currentTabSet()
    if (!isServerSyncedTabSet(ref)) return
    const epoch = tabSetEpoch
    try {
      const snap = await loadTabSet(ref)
      noteServerTabSet(ref, snap.version, snap.items)
      if (epoch !== tabSetEpoch) return
      const change: TabsChanged = {
        version: snap.version,
        origin: "server",
        tabs: snap.items,
      }
      if (!get().tabsHydrated) {
        const pending = pendingRemote
        if (!pending || snap.version >= pending.version) {
          pendingRemote = change
        }
        return
      }
      // While the tab set is still UNKNOWN (hydration failed, so local state is
      // device-local drafts only) the snapshot's CONTENTS matter, not just its
      // version: the backend's version key defaults to 0 when absent, so a
      // non-empty set can legitimately arrive as version 0 and lose the `>`
      // comparison. Treating that as "nothing new" would mark the set known
      // while keeping the drafts-only state, and the next invariant pass would
      // prune the real tabs' groups away and persist the wreckage. Applying is
      // safe on an equal version — `applyRemoteSnapshot` reconciles rather than
      // clobbering (its own guard is a strict `<`).
      if (snap.version > version || !tabsSnapshotLoaded) {
        applyRemoteSnapshot(change, epoch)
      } else {
        version = Math.max(version, snap.version)
      }
    } catch (err) {
      console.error("[TabStore] refetchTabs failed:", err)
    }
  },

  correctDraftAgents: () => {
    const candidates = get().rawTabs.filter((tab) => {
      if (!isDraftTab(tab)) return false
      if (tab.agentTypeProvisional) return true
      if (!runtime.sortedAvailableAgents.includes(tab.agentType)) return true
      return false
    })
    if (candidates.length === 0) return

    for (const tab of candidates) {
      void (async () => {
        const { agentType: newAgent } = resolveAgentForFolder(
          tab.folderId,
          null
        )
        const current = get().rawTabs.find((t) => t.id === tab.id)
        if (!current || !isDraftTab(current)) return

        if (current.agentType === newAgent) {
          if (!current.agentTypeProvisional) return
          const prev = get().rawTabs
          const next = prev.map((t) =>
            t.id === tab.id && isDraftTab(t) && t.agentTypeProvisional
              ? { ...t, agentTypeProvisional: false }
              : t
          )
          if (next.every((t, i) => t === prev[i])) return
          set({ rawTabs: next })
          recomputeTabs()
          return
        }

        const expectedAgent = current.agentType
        try {
          await runtime.acpDisconnect(tab.id)
        } catch (err) {
          console.error("[TabStore] correct provisional disconnect:", err)
        }

        const prev = get().rawTabs
        const target = prev.find((t) => t.id === tab.id)
        if (!target) return
        if (!isDraftTab(target)) return
        if (
          target.agentType !== expectedAgent &&
          !target.agentTypeProvisional
        ) {
          return
        }
        set({
          rawTabs: prev.map((t) =>
            t.id === tab.id
              ? {
                  ...t,
                  agentType: newAgent,
                  agentTypeProvisional: false,
                  agentPicked: false,
                }
              : t
          ),
        })
        recomputeTabs()
      })()
    }
  },

  recoverActiveContext: () => {
    const hint = loadLastActiveContext()
    if (hint?.isChat) {
      get().openChatModeTab()
      return
    }
    const folders = useAppWorkspaceStore.getState().folders
    if (hint) {
      const f = folders.find((x) => x.id === hint.folderId)
      if (f) {
        get().openNewConversationTab(f.id, f.path)
        return
      }
    }
    const first = folders[0]
    if (first) {
      get().openNewConversationTab(first.id, first.path)
      return
    }
    get().openChatModeTab()
  },

  consumePreviewReplaced: () => {
    const consumedIds = get().previewReplacedTabIds
    if (consumedIds.length === 0) return
    for (const tabId of consumedIds) {
      for (const cb of previewReplacedCallbacks) {
        cb(tabId)
      }
    }
    const prev = get().previewReplacedTabIds
    const matchesPrefix = consumedIds.every(
      (tabId, index) => prev[index] === tabId
    )
    if (!matchesPrefix) return
    set({ previewReplacedTabIds: prev.slice(consumedIds.length) })
  },

  consumeDraftRetargets: () => {
    const consumedRequests = get().draftRetargetRequests
    if (consumedRequests.length === 0) return

    const prev = get().draftRetargetRequests
    const matchesPrefix = consumedRequests.every(
      (request, index) => prev[index] === request
    )
    if (matchesPrefix) {
      set({
        draftRetargetRequests: prev.slice(consumedRequests.length),
      })
    }

    for (const request of consumedRequests) {
      void (async () => {
        try {
          await runtime.acpDisconnect(request.tabId)
        } catch (err) {
          console.error("[TabStore] disconnect draft tab:", err)
        }

        const rawTabs = get().rawTabs
        const target = rawTabs.find((tab) => tab.id === request.tabId)
        if (!target) return
        if (!isDraftTab(target)) return
        if (
          target.agentType !== request.expectedAgent &&
          !target.agentTypeProvisional
        ) {
          return
        }
        // Tabs follow the folder: a draft the user is still on carries the
        // view into its new folder, instead of vanishing from the scope it
        // leaves.
        const followScope =
          useFolderTabsStore.getState().enabled &&
          get().activeTabId === request.tabId &&
          folderScope(request.folderId) !== folderScope(target.folderId)
        set({
          rawTabs: rawTabs.map((tab) =>
            tab.id === request.tabId
              ? {
                  ...tab,
                  folderId: request.folderId,
                  workingDir: request.workingDir,
                  agentType: request.agentType,
                  agentTypeProvisional: request.provisional,
                  agentPicked: samePick(tab, request.agentType),
                  isChat: false,
                }
              : tab
          ),
        })
        recomputeTabs()
        if (followScope) {
          useFolderTabsStore
            .getState()
            .activateScope(folderScope(request.folderId))
          focusTab(request.tabId)
        }
        if (useFolderTabsStore.getState().enabled) {
          closeBlankDraftsBeside(request.tabId)
        }
      })()
    }
  },

  syncActiveFolderId: () => {
    const st = get()
    const folderTabs = useFolderTabsStore.getState()
    const activeTab = st.rawTabs.find((t) => t.id === st.activeTabId) ?? null
    if (folderTabs.enabled && (activeTab == null || !isTabInScope(activeTab))) {
      // An empty scope still owns the folder chrome (file tree, terminal).
      useAppWorkspaceStore
        .getState()
        .setActiveFolderId(
          folderTabs.scope === "global" ? null : folderTabs.scope
        )
      return
    }
    // Otherwise the active tab decides, exactly as in normal mode: a chat
    // conversation in the global scope keeps its hidden chat folder, which is
    // how chat mode is recognised (`useIsActiveChatMode`).
    useAppWorkspaceStore
      .getState()
      .setActiveFolderId(activeTab?.folderId ?? null)
  },

  persistLastActiveContext: () => {
    const st = get()
    if (!st.tabsHydrated) return
    const active = st.rawTabs.find((t) => t.id === st.activeTabId)
    if (!active) return
    if (isDraftTab(active)) {
      saveLastActiveContext({
        folderId: active.folderId,
        isChat: active.isChat === true,
      })
    } else {
      clearLastActiveContext()
    }
  },

  exportTabTransfer: (tabId) => get().exportTabsTransfer([tabId]),

  exportTabsTransfer: (tabIds, opts) => {
    const st = get()
    // Every strip entry asked for, each with both panes when it is a split
    // tab, in strip order.
    const wanted = new Set<string>()
    for (const tabId of tabIds) {
      const host = splitTabHostOf(st.splitTabs, tabId) ?? tabId
      wanted.add(host)
      const pair = st.splitTabs[host]
      if (pair) wanted.add(pair.partner)
    }
    if (wanted.size === 0) return null
    const tabs = st.rawTabs.filter((tab) => wanted.has(tab.id))
    if (
      tabs.length !== wanted.size ||
      tabs.some((tab) => tab.conversationId == null || isSubagentTab(tab))
    ) {
      return null
    }
    const ids = tabs.map((tab) => tab.id)
    const splits = ids.flatMap((id, first) => {
      const pair = st.splitTabs[id]
      const second = pair ? ids.indexOf(pair.partner) : -1
      return pair && second >= 0
        ? [
            {
              first,
              second,
              ratio: pair.ratio,
              orientation: pair.orientation,
            },
          ]
        : []
    })
    const focused = st.activeTabId != null ? ids.indexOf(st.activeTabId) : -1
    const groups: TransferGroup[] = []
    if (opts?.withGroups) {
      const byGroup = new Map<string, number[]>()
      ids.forEach((tabId, index) => {
        const groupId = st.manualGroups.members[tabId]
        if (groupId == null || !st.manualGroups.groups[groupId]) return
        const list = byGroup.get(groupId)
        if (list) list.push(index)
        else byGroup.set(groupId, [index])
      })
      for (const [groupId, indices] of byGroup) {
        const group = st.manualGroups.groups[groupId]
        groups.push({
          name: group.name,
          color: group.color,
          collapsed: group.collapsed,
          tabs: indices,
        })
      }
    }
    return {
      transferId: newTransferId(),
      source: windowBusKey(),
      serverKey: currentServerKey(),
      tabs: tabs.map((tab) => ({
        folderId: tab.folderId,
        conversationId: tab.conversationId as number,
        agentType: tab.agentType,
        title: tab.title,
        // Moved on purpose: kept, never the receiving group's preview.
        isPinned: true,
        isAnchored: tab.isAnchored === true,
      })),
      splits,
      activeIndex: focused >= 0 ? focused : 0,
      ...(groups.length > 0 ? { groups } : {}),
    }
  },

  adoptTabTransfer: (transfer, opts) => {
    if (transfer.tabs.length === 0) return false
    const st = get()
    const targetGroup = resolveTargetGroup(st, opts?.groupId)
    let rawTabs = st.rawTabs
    const groupOf = { ...st.groupOf }
    const activeSlot =
      st.activeTabId != null
        ? rawTabs.findIndex((t) => t.id === st.activeTabId)
        : -1
    let insertAt =
      opts?.index ?? (activeSlot >= 0 ? activeSlot + 1 : rawTabs.length)
    const ids: string[] = []
    const addedIds = new Set<string>()
    let added = 0
    for (const moved of transfer.tabs) {
      const folderId = canonicalConversationFolder(
        moved.folderId,
        moved.conversationId,
        moved.agentType
      )
      const existing = findTabIndexForConversation(
        rawTabs,
        folderId,
        moved.agentType,
        moved.conversationId
      )
      if (existing >= 0) {
        const tab = rawTabs[existing]
        if (!tab.isPinned) {
          rawTabs = rawTabs.map((t, i) =>
            i === existing ? { ...t, isPinned: true } : t
          )
        }
        ids.push(tab.id)
        continue
      }
      const id = makeConversationTabId(
        folderId,
        moved.agentType,
        moved.conversationId
      )
      const tab: TabItemInternal = {
        id,
        kind: "conversation",
        folderId,
        conversationId: moved.conversationId,
        agentType: moved.agentType,
        title:
          formatConversationTitle(moved.title) ||
          runtime.labels.untitledConversation,
        isPinned: true,
        ...(moved.isAnchored ? { isAnchored: true as const } : {}),
      }
      rawTabs = insertTab(rawTabs, tab, insertAt)
      insertAt = clampSlot(insertAt, rawTabs.length - 1) + 1
      groupOf[id] = targetGroup
      ids.push(id)
      addedIds.add(id)
      added += 1
    }
    const active =
      ids[Math.max(0, Math.min(transfer.activeIndex, ids.length - 1))]
    // While tabs follow the folder, the folder of the tab now in front is
    // the one on screen.
    const activeTab = rawTabs.find((t) => t.id === active)
    if (activeTab) {
      useFolderTabsStore
        .getState()
        .activateScope(folderScope(activeTab.folderId))
    }
    noteTabRequested(active)
    set({ rawTabs, groupOf, activeTabId: active })
    recomputeTabs()
    let paired = false
    for (const split of transfer.splits) {
      const first = ids[split.first]
      const second = ids[split.second]
      if (first == null || second == null || first === second) continue
      if (!pairSplitPanes(first, second)) continue
      paired = true
      const pair = get().splitTabs[first]
      if (pair) {
        set({
          splitTabs: {
            ...get().splitTabs,
            [first]: {
              ...pair,
              ratio: clampSplitTabRatio(split.ratio),
              orientation: split.orientation,
            },
          },
        })
      }
    }
    if (paired) focusTab(active)
    // A tab group dragged here whole is a group here too: its tabs that are
    // new here (a session this window already showed stays where it was).
    let manualGroups = get().manualGroups
    for (const moved of transferGroups(transfer)) {
      const members = moved.tabs
        .map((index) => ids[index])
        .filter((id): id is string => id != null && addedIds.has(id))
      if (members.length === 0) continue
      manualGroups = withNewManualGroup(
        manualGroups,
        {
          id: newManualGroupId(),
          name: moved.name,
          color: moved.color,
          collapsed: moved.collapsed,
        },
        members
      )
    }
    if (manualGroups !== get().manualGroups) {
      set({ manualGroups })
      applyGroupInvariants()
    }
    runtime.activateConversationPane()
    return added > 0 || ids.length > 0
  },

  releaseTransferredTabs: (transfer) => {
    for (const moved of transfer.tabs) {
      const st = get()
      const folderId = canonicalConversationFolder(
        moved.folderId,
        moved.conversationId,
        moved.agentType
      )
      const index = findTabIndexForConversation(
        st.rawTabs,
        folderId,
        moved.agentType,
        moved.conversationId
      )
      if (index >= 0) {
        st.closeTab(st.rawTabs[index].id, { recordForReopen: false })
      }
    }
  },

  closeTabsOfDeletedConversation: (conversationId) => {
    const doomed = get().rawTabs.filter(
      (tab) =>
        tab.conversationId === conversationId ||
        (isSubagentTab(tab) &&
          tab.subagent.parentConversationId === conversationId)
    )
    for (const tab of doomed) {
      get().closeTab(tab.id, { recordForReopen: false })
    }
  },

  setLabels: (labels) => {
    runtime.labels = labels
    recomputeTabs()
  },

  setSideEffects: (deps) => {
    runtime.activateConversationPane = deps.activateConversationPane
    runtime.acpDisconnect = deps.acpDisconnect
  },

  setAgentAvailability: (sortedTypes, fresh) => {
    runtime.sortedAvailableAgents = sortedTypes
    runtime.agentsFresh = fresh
  },
}))

/**
 * A change of this window's own making — the startup passes recovering or
 * pruning the tab set, not anything the user did — that may move the focus.
 * Marked as a remote snapshot's focus is (`consumeRemoteActivation`): the
 * route-sync chokepoint takes it as no activation, so the window stays on the
 * view it opened on (the assistants page it was left on, say). Marked only
 * when the focus did move: a mark nothing consumes would swallow the user's
 * next activation.
 */
function moveFocusPassively(change: () => void) {
  const before = useTabStore.getState().activeTabId
  change()
  if (useTabStore.getState().activeTabId !== before) {
    remoteActivationPending = true
  }
}

/**
 * Correction / recovery are one-shot per session (module flags). `TabProvider`
 * calls these gate wrappers when their conditions flip, replacing the former
 * `correctionRanRef` / `recoveryRanRef`.
 */
export function runCorrectionOnce() {
  if (correctionRan) return
  correctionRan = true
  useTabStore.getState().correctDraftAgents()
}

export function runRecoveryOnce() {
  if (recoveryRan || useFolderTabsStore.getState().enabled) return
  recoveryRan = true
  moveFocusPassively(() => useTabStore.getState().recoverActiveContext())
}

/**
 * Drop restored drafts whose folder no longer exists (deleted while the app was
 * closed, so no `closeTabsByFolder` ever ran). Folder-blind at hydrate time by
 * design — hydration must not wait on the folder list — so this runs once the
 * folders land, and `applyGroupInvariants` collapses any group it empties.
 * Chat drafts are folderless (`folderId` 0) and always survive.
 */
export function pruneOrphanDraftsOnce() {
  if (orphanDraftPruneRan) return
  orphanDraftPruneRan = true
  const st = useTabStore.getState()
  const { allFolders } = useAppWorkspaceStore.getState()
  const orphaned = st.rawTabs.filter(
    (tab) =>
      (isDraftTab(tab) || isSubagentTab(tab)) &&
      tab.isChat !== true &&
      !allFolders.some((folder) => folder.id === tab.folderId)
  )
  if (orphaned.length === 0) return
  const orphanIds = new Set(orphaned.map((tab) => tab.id))
  const next = st.rawTabs.filter((tab) => !orphanIds.has(tab.id))
  moveFocusPassively(() => {
    useTabStore.setState({
      rawTabs: next,
      activeTabId:
        st.activeTabId != null && orphanIds.has(st.activeTabId)
          ? (next[0]?.id ?? null)
          : st.activeTabId,
    })
    for (const tab of orphaned) {
      clearMessageInputDraftV2(buildNewConversationDraftStorageKey(tab.id))
    }
    recomputeTabs()
  })
}

// Every change of the tab in front, for the composer focus: one this client
// made hands the new tab's composer the keyboard, one mirrored from another
// client's snapshot does not (see `noteTabActivation`).
useTabStore.subscribe((state, prev) => {
  if (state.activeTabId !== prev.activeTabId) {
    noteTabActivation(applyingRemoteFocus)
  }
})

// The tab selection lives with its anchor, the tab in front: selecting never
// switches tabs, so a new tab in front means a new start (a plain click, a
// shortcut, a session opened). A closed tab, or one that became a split tab's
// second pane, leaves it; one tab left is no selection.
useTabStore.subscribe((state, prev) => {
  const selected = state.selectedTabIds
  if (selected.length === 0) return
  if (state.activeTabId !== prev.activeTabId) {
    useTabStore.setState({ selectedTabIds: [] })
    return
  }
  if (state.rawTabs === prev.rawTabs && state.splitTabs === prev.splitTabs) {
    return
  }
  const open = new Set(state.rawTabs.map((tab) => tab.id))
  const kept = selected.filter(
    (id) => open.has(id) && (splitTabHostOf(state.splitTabs, id) ?? id) === id
  )
  if (kept.length === selected.length) return
  useTabStore.setState({ selectedTabIds: kept.length >= 2 ? kept : [] })
})

// Recompute `tabs` whenever the app-workspace `conversations` list changes (any
// agent's turn start/stop): titles/status decorate from it. Reference reuse in
// recomputeTabs keeps the array stable when no open tab is affected.
useAppWorkspaceStore.subscribe((next, previous) => {
  const c = next.conversations
  if (c !== lastConversations) {
    lastConversations = c
    recomputeTabs()
  } else if (previous.conversationsLoading && !next.conversationsLoading) {
    // A refetch just settled. Its rows landed while it still read as loading,
    // when `alignConversationTabFolders` holds off; run it now.
    recomputeTabs()
  }
})

/** All tab actions as a shallow-stable object. Actions never change identity, so
 *  this hook never triggers a re-render — consumers that only dispatch use it
 *  instead of subscribing to any state slice. */
export function useTabActions() {
  return useTabStore(
    useShallow((s) => ({
      openTab: s.openTab,
      replaceTabWithConversation: s.replaceTabWithConversation,
      closeTab: s.closeTab,
      closeConversationTab: s.closeConversationTab,
      closeOtherTabs: s.closeOtherTabs,
      closeTabs: s.closeTabs,
      closeSelectedTabs: s.closeSelectedTabs,
      setTabSelection: s.setTabSelection,
      clearTabSelection: s.clearTabSelection,
      setTabsAnchored: s.setTabsAnchored,
      closeTabsToRight: s.closeTabsToRight,
      closeAllTabs: s.closeAllTabs,
      closeTabsByFolder: s.closeTabsByFolder,
      switchTab: s.switchTab,
      pinTab: s.pinTab,
      setTabAnchored: s.setTabAnchored,
      toggleGroupTile: s.toggleGroupTile,
      splitTab: s.splitTab,
      moveTabToGroup: s.moveTabToGroup,
      toggleGroupOrientation: s.toggleGroupOrientation,
      dissolveGroup: s.dissolveGroup,
      unsplitAll: s.unsplitAll,
      reorderGroupTabs: s.reorderGroupTabs,
      resizeGroupSplit: s.resizeGroupSplit,
      updateTabDrag: s.updateTabDrag,
      endTabDrag: s.endTabDrag,
      openNewConversationTab: s.openNewConversationTab,
      openChatModeTab: s.openChatModeTab,
      setChatDraftWorkingDir: s.setChatDraftWorkingDir,
      confirmDraftAgent: s.confirmDraftAgent,
      setDraftAgentFromFallback: s.setDraftAgentFromFallback,
      bindConversationTab: s.bindConversationTab,
      setTabRuntimeConversationId: s.setTabRuntimeConversationId,
      reorderTabs: s.reorderTabs,
      splitTabWithConversation: s.splitTabWithConversation,
      splitTabWithTab: s.splitTabWithTab,
      unsplitTab: s.unsplitTab,
      closeSplitTab: s.closeSplitTab,
      resizeSplitTab: s.resizeSplitTab,
      toggleSplitTabOrientation: s.toggleSplitTabOrientation,
      focusOtherSplitPane: s.focusOtherSplitPane,
      createManualTabGroup: s.createManualTabGroup,
      addTabToManualGroup: s.addTabToManualGroup,
      removeTabFromManualGroup: s.removeTabFromManualGroup,
      updateManualTabGroup: s.updateManualTabGroup,
      ungroupManualTabGroup: s.ungroupManualTabGroup,
      closeManualTabGroup: s.closeManualTabGroup,
      moveManualTabGroup: s.moveManualTabGroup,
      commitTabStripDrop: s.commitTabStripDrop,
      openSubagentTab: s.openSubagentTab,
      updateSubagentTab: s.updateSubagentTab,
      consumeRemoteActivation: s.consumeRemoteActivation,
      onPreviewTabReplaced: s.onPreviewTabReplaced,
    }))
  )
}

/**
 * The tab to focus for a strip entry `tabId` (a tab, or a split tab's first
 * pane): for a split tab, the pane that had the focus last, so stepping onto
 * it lands where the user left it; else `tabId` itself.
 */
export function splitTabFocusTarget(tabId: string): string {
  const { splitTabs } = useTabStore.getState()
  const host = splitTabHostOf(splitTabs, tabId)
  if (host == null) return tabId
  const remembered = splitPaneFocus.get(host)
  return remembered === splitTabs[host].partner ? remembered : host
}

/**
 * Restore pristine state (store + module coordination vars + injected runtime).
 * Used by tests, and by the backend-scoped reset registry if a realm's backend
 * identity ever changes (an invariant-violating transition that does not occur
 * today — see `RemoteConnectionGate`). In normal operation the store lives for
 * the window's lifetime and is never reset.
 */
export function resetTabStore() {
  resetTabSetState()
  clearTabSetCache()
  resetParkedTabViews()
  seedEpoch = 0
  previewReplacedCallbacks.clear()
  runtime = defaultRuntime()
  lastConversations = useAppWorkspaceStore.getState().conversations
  // Merge (not replace) so the action methods are preserved; only the data
  // fields reset to their initial values.
  useTabStore.setState(initialTabState())
}

/**
 * Everything the store keeps about the tab set on screen, outside its state:
 * the compare-and-set bookkeeping, the records' no-op gates and parked
 * inputs, the one-shot passes that run once a set is in, and the timers.
 * What it keeps about the WINDOW (the injected runtime, the preview-replaced
 * subscribers, the conversation list it last derived from) is not touched.
 */
function resetTabSetState() {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  armedSave = null
  inFlightSave = null
  if (groupPersistTimer) {
    clearTimeout(groupPersistTimer)
    groupPersistTimer = null
  }
  version = 0
  seededEpoch = null
  applyingRemote = false
  remoteActivationPending = false
  applyingRemoteFocus = false
  pendingRemote = null
  lastSavedPayload = null
  serverKnownTabKeys = new Set()
  lastGroupBlob = null
  pendingStoredSplitTabs = null
  lastSplitTabsBlob = null
  pendingStoredManualGroups = null
  lastManualGroupsBlob = null
  pendingRestoreDrafts = []
  pendingRestoreActiveDraft = null
  pendingRestoreSubagents = []
  splitPaneFocus.clear()
  // Child summaries being fetched for the old set's tabs: their answers are
  // dropped (`seedEpoch`), and the new set fetches its own.
  seedEpoch += 1
  childSummaryInFlight.clear()
  childSeedBuffer.clear()
  lastReplacement = null
  correctionRan = false
  recoveryRan = false
  orphanDraftPruneRan = false
  tabsSnapshotLoaded = false
}

/** The origin this window stamps on its tab-set saves (echo suppression). */
export function tabSaveOrigin(): string {
  return TAB_ORIGIN
}

/** The generation of the tab set on screen (see `tabSetEpoch`). */
export function currentTabSetEpoch(): number {
  return tabSetEpoch
}

/**
 * Write what this window holds of its tab set now: the debounced save runs at
 * once, and a save already on its way is awaited (unless `wait` is false: a
 * move to another set does not wait for it, see `reloadTabSet`). The group,
 * split-tab and tab-group records are written too. Never throws.
 */
export async function flushTabSet({
  wait = true,
}: { wait?: boolean } = {}): Promise<void> {
  if (groupPersistTimer) {
    clearTimeout(groupPersistTimer)
    groupPersistTimer = null
  }
  persistGroupState()
  // A change the save effect has not seen yet (it runs after the render) is
  // armed here; one it has seen is waiting on its timer.
  useTabStore.getState().runSaveEffect()
  const armed = armedSave
  if (armed) {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    armed()
  }
  if (!wait) return
  const inFlight = inFlightSave
  if (inFlight) await inFlight.catch(() => {})
}

/**
 * Keep what the window shows of the set it is leaving in its copy
 * (`tab-set-cache.ts`), so coming back puts it on screen at once: the tabs as
 * they are, the server version they are based on and — when they hold changes
 * the server has not confirmed (a save still on its way) — what the server
 * had, which the next merge starts from.
 */
function rememberSetOnScreen() {
  const ref = currentTabSet()
  if (!isServerSyncedTabSet(ref)) return
  const st = useTabStore.getState()
  if (!st.tabsHydrated || !tabsSnapshotLoaded) return
  const items = buildPersistItems(st.rawTabs, st.activeTabId)
  const unsaved = JSON.stringify(items) !== lastSavedPayload
  rememberLeftTabSet(ref, {
    version,
    items,
    ...(unsaved ? { serverKeys: [...serverKnownTabKeys] } : {}),
  })
}

/**
 * Keep the views of the set the window is leaving mounted, hidden, each in
 * the group shell it renders in now (`parked-tab-views-store.ts`), so coming
 * back shows them as they are. The set arriving is not what makes room.
 */
function parkSetOnScreen(arriving: TabSetRef) {
  const st = useTabStore.getState()
  if (!st.tabsHydrated) return
  parkTabSet(
    tabSetKey(currentTabSet()),
    st.tabs,
    st.activeTabId,
    (tabId) => shellGroupOfTab(st, tabId),
    tabSetKey(arriving)
  )
}

/**
 * The set `ref` as this window can put it on screen without asking anyone: a
 * loose set from this device's record, a server's set from the window's copy
 * of it (null when it has none).
 */
function tabSetAtHand(ref: TabSetRef): {
  version: number
  items: OpenedTab[]
  serverKeys?: readonly string[]
} | null {
  if (ref.kind === "loose") return readLooseTabSet(ref)
  return cachedTabSet(ref)
}

/**
 * Show another tab set in this window, in place: the store starts over on
 * `ref` (its records read again), and nothing still on its way for the old
 * set can land in it. Flush the old set first (`flushTabSet`). The caller
 * remounts the tab runtime effects (`TabRuntimeEffects`, keyed by the set),
 * whose subscriptions belong to one set. Returns false, and changes nothing,
 * when `ref` is the set on screen.
 *
 * When the window has the arriving set at hand (a loose set, or a server set
 * it has a copy of), it is on screen in the same frame as the switch: no
 * empty strip, no wait on the server. The subscription's refetch then
 * reconciles it with the server like any snapshot. Otherwise `hydrate` reads
 * it. Either way the arriving set's hidden tabs mount their views a little
 * after the ones on screen (`tab-view-mount-gate.ts`).
 *
 * `remember` (default true) keeps the set left in the window's copy; false
 * for a set that is gone (a deleted space).
 */
export function reloadTabSet(
  ref: TabSetRef,
  { remember = true }: { remember?: boolean } = {}
): boolean {
  if (sameTabSet(currentTabSet(), ref)) return false
  perfMark("tabset:reload", { set: tabSetKey(ref) })
  if (remember) {
    rememberSetOnScreen()
    parkSetOnScreen(ref)
  }
  tabSetEpoch += 1
  resetTabSetState()
  const leaving = currentScope()
  setCurrentTabSet(ref)
  switchClosedTabStack(leaving, currentScope())
  deferHiddenTabViews()
  // Reads the new set's group record (`readPersistedGroupState`). Emptying the
  // strip also drops a pending ⌃Tab step (`tab-step-store` cancels one whose
  // tab is gone).
  useTabStore.setState(initialTabState())
  const atHand = tabSetAtHand(ref)
  if (atHand) {
    // A loose set is never the window's first (a handoff only meets a new
    // window's first hydration), so there is none to take here.
    readStoredRecordsForHydration()
    restoreTabSetSnapshot(atHand)
    seededEpoch = tabSetEpoch
    finishHydration(tabSetEpoch, true, null)
    perfMark("tabset:hydrated", {
      set: tabSetKey(ref),
      from: ref.kind === "loose" ? "device" : "copy",
    })
  }
  return true
}

// Reset this backend-scoped store on any (currently-unreachable) in-realm
// backend switch. See `backend-scoped-store-reset.ts`.
registerBackendScopedStoreReset(resetTabStore)

/**
 * A server snapshot of the tab set on screen (`tabs://changed` for the
 * Default space, `space-tabs://changed` for a named one), already checked to
 * be this window's set.
 */
function receiveServerTabs(change: TabsChanged) {
  if (change.origin === TAB_ORIGIN) {
    // Our own accepted save, echoed back: nothing to apply, but the snapshot
    // is authoritative — record it as the merge ancestor in case it beats the
    // save's own resolution (see `runSaveEffect`).
    if (change.version > version) {
      version = change.version
      serverKnownTabKeys = snapshotSyncKeys(change.tabs)
    }
    return
  }
  if (change.version <= version) return
  if (!useTabStore.getState().tabsHydrated) {
    const pending = pendingRemote
    if (!pending || change.version >= pending.version) {
      pendingRemote = change
    }
    return
  }
  applyRemoteSnapshot(change)
}

/**
 * Standalone `applyRemoteSnapshot` (not a store method: it is only called
 * internally by handleTabsChanged / refetchTabs / hydrate, and closing over the
 * module coordination vars keeps the semantics identical to the former
 * `applyRemoteSnapshot` callback).
 */
function applyRemoteSnapshot(change: TabsChanged, epoch: number = tabSetEpoch) {
  // A snapshot of a set this window has moved away from since it was asked
  // for (see `tabSetEpoch`).
  if (epoch !== tabSetEpoch) return
  // Stale-safe: a snapshot older than what we've applied must not move the UI or
  // version backwards. Equal versions still reconcile.
  if (change.version < version) return
  version = change.version
  // An authoritative tab set just landed: if hydration had failed, this is what
  // un-parks the invariant prune and the blob write (see `tabsSnapshotLoaded`).
  tabsSnapshotLoaded = true
  // A newer remote truth supersedes any debounced local save still waiting.
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  const snapshotItems = change.tabs.filter((it) => it.conversation_id != null)

  const prev = useTabStore.getState()
  // ── Three-way merge against `serverKnownTabKeys` (the common ancestor) ──────
  // A snapshot is the SERVER's set, not a newer truth about ours: the two can
  // have diverged in both directions since the last sync. Classify per tab
  // instead of adopting wholesale.
  const ancestorKeys = serverKnownTabKeys
  const snapshotKeys = snapshotSyncKeys(snapshotItems)
  serverKnownTabKeys = snapshotKeys
  const localKeys = new Set<string>()
  for (const tb of prev.rawTabs) {
    const key = tabSyncKey(tb)
    if (key) localKeys.add(key)
  }
  // Present on the server but gone here AND the server already had it at our
  // last sync → we closed it locally and our save hasn't landed (or was just
  // rejected). The local close is the newer intent: keep it closed. Anything
  // else on the server is adopted — including tabs opened on another client.
  const convItems = snapshotItems.filter((it) => {
    const key = conversationSyncKey(it.agent_type, it.conversation_id as number)
    return localKeys.has(key) || !ancestorKeys.has(key)
  })
  // Open here, absent from the snapshot, and never acknowledged by the server →
  // a local addition the snapshot simply predates (a draft that just bound to a
  // freshly-created conversation is the important one). Keep it and push it;
  // dropping it would strand a live, streaming conversation with no tab. A tab
  // the server DID know and no longer lists was closed elsewhere — that one
  // still goes away, which is the whole point of the ancestor set.
  const unsyncedLocal = prev.rawTabs.filter((tb) => {
    const key = tabSyncKey(tb)
    if (!key) return false
    return !snapshotKeys.has(key) && !ancestorKeys.has(key)
  })
  // Our set is ahead of the server's in at least one direction, so this apply
  // must NOT arm the echo guard or seed the no-op baseline — the save effect has
  // to push the merged set (against the version we just learned) or the
  // divergence never converges.
  const diverged =
    unsyncedLocal.length > 0 || convItems.length !== snapshotItems.length

  const remoteActive = convItems.find((it) => it.is_active)
  applyingRemote = !diverged

  const prevById = new Map(prev.rawTabs.map((tb) => [tb.id, tb]))
  const claimedIds = new Set<string>()
  const remoteTabs: TabItemInternal[] = convItems.map((it) => {
    const canonicalId = makeConversationTabId(
      it.folder_id,
      it.agent_type,
      it.conversation_id as number
    )
    // Prefer an already-open local tab for this conversation (including a draft
    // that just bound to it and still carries its `new-*` id) so we keep that
    // stable id and its live runtime session — in whichever folder it is open
    // here: the conversation may have been moved to another project, and the
    // snapshot's folder is then the newer one.
    const found =
      prevById.get(canonicalId) ??
      prev.rawTabs.find(
        (tb) =>
          tb.conversationId === it.conversation_id &&
          tb.agentType === it.agent_type
      )
    const existing = found && !claimedIds.has(found.id) ? found : undefined
    if (existing) claimedIds.add(existing.id)
    const sameFolder = existing?.folderId === it.folder_id
    return {
      id: existing?.id ?? canonicalId,
      kind: "conversation",
      folderId: it.folder_id,
      conversationId: it.conversation_id,
      agentType: it.agent_type,
      title: existing?.title ?? runtime.labels.loadingConversation,
      isPinned: it.is_pinned,
      ...anchoredFromItem(it),
      runtimeConversationId: existing?.runtimeConversationId,
      status: existing?.status,
      // Device-local per-tab fields the payload doesn't carry. Rebuilding the
      // tab from the snapshot must not blank them (a bound chat tab would lose
      // the scratch working dir it is connected in) — unless the folder
      // changed, when the working dir is re-derived from the new one.
      workingDir: sameFolder ? existing?.workingDir : undefined,
      isChat: existing?.isChat,
    }
  })

  const folders = useAppWorkspaceStore.getState().folders
  // Keep every device-local draft (one per split group) that's a folderless
  // chat draft or whose real folder still exists. Never yank the user off an
  // in-progress draft.
  const nextTabs = [...remoteTabs, ...unsyncedLocal]
  for (const localDraft of prev.rawTabs) {
    if (!isDraftTab(localDraft)) continue
    if (
      localDraft.isChat === true ||
      folders.some((f) => f.id === localDraft.folderId)
    ) {
      nextTabs.push(localDraft)
    }
  }
  // Sub-agent tabs are device-local too, and each goes back right after the
  // tab it followed (most often its parent), not to the end of the strip.
  prev.rawTabs.forEach((local, i) => {
    if (!isSubagentTab(local)) return
    let at = 0
    for (let j = i - 1; j >= 0; j--) {
      const k = nextTabs.findIndex((tb) => tb.id === prev.rawTabs[j].id)
      if (k >= 0) {
        at = k + 1
        break
      }
    }
    nextTabs.splice(at, 0, local)
  })

  // Never leave the workspace blank: synthesize a draft when empty.
  if (nextTabs.length === 0) {
    if (folders.length === 0 || useFolderTabsStore.getState().enabled) {
      lastSavedPayload = diverged ? null : JSON.stringify([])
      setRemoteTabState({ rawTabs: [], activeTabId: null })
      recomputeTabs()
      return
    }
    const replacement = makeReplacementDraftTab()
    lastSavedPayload = diverged
      ? null
      : JSON.stringify(buildPersistItems([replacement], replacement.id))
    setRemoteTabState({
      rawTabs: [replacement],
      activeTabId: replacement.id,
    })
    recomputeTabs()
    return
  }

  const remoteActiveId = remoteActive
    ? (nextTabs.find(
        (tb) =>
          tb.conversationId === remoteActive.conversation_id &&
          tb.folderId === remoteActive.folder_id &&
          tb.agentType === remoteActive.agent_type
      )?.id ?? null)
    : null

  // Focus resolution (focus is mirrored across clients):
  //   1. Never yank the user off local intent the snapshot predates — an
  //      in-progress draft, or a conversation tab the server has never seen
  //      (the just-sent conversation this client is watching stream).
  //   2. Otherwise mirror the remote's focused tab when present here.
  //   3. Else keep our focus if it survived, re-picking a neighbor only if it left.
  const activeTab = prev.activeTabId
    ? nextTabs.find((tb) => tb.id === prev.activeTabId)
    : undefined
  const activeStillExists = activeTab != null
  const activeKey = activeTab ? tabSyncKey(activeTab) : null
  const activeIsLocalOnly =
    activeStillExists &&
    (activeKey == null ||
      (!snapshotKeys.has(activeKey) && !ancestorKeys.has(activeKey)))

  let nextActiveId: string | null
  if (activeIsLocalOnly) {
    nextActiveId = prev.activeTabId
  } else if (remoteActiveId) {
    nextActiveId = remoteActiveId
  } else if (activeStillExists) {
    nextActiveId = prev.activeTabId
  } else {
    nextActiveId = nextTabs[0].id
  }

  if (useFolderTabsStore.getState().enabled) {
    // Remote clients synchronize open membership, but cannot move this client's
    // explicit folder scope or steal its current local selection.
    const visible = nextTabs.filter(isTabInScope)
    nextActiveId = visible.some((tab) => tab.id === prev.activeTabId)
      ? prev.activeTabId
      : (visible[0]?.id ?? null)
  }

  // A focus change driven by the remote snapshot must not trip the route-sync
  // chokepoint into the conversations route (nor must the startup passes':
  // `moveFocusPassively`).
  if (nextActiveId !== prev.activeTabId) {
    remoteActivationPending = true
  }
  // Seed the last-saved payload from the state we're about to commit so the
  // guarded save-effect run is a confirmed no-op AND a passive focus fallback
  // never propagates to yank another client. When the merge diverged from the
  // server there is nothing to seed — clearing the baseline is what lets the
  // save effect push the difference back.
  lastSavedPayload = diverged
    ? null
    : JSON.stringify(buildPersistItems(nextTabs, nextActiveId))
  setRemoteTabState({ rawTabs: nextTabs, activeTabId: nextActiveId })
  recomputeTabs()
}

// A scope change swaps the view on screen: the leaving view's group state is
// parked, the arriving one's loaded, and the selection repaired. Membership and
// server persistence always keep the complete tab set, including live
// background sessions.
useFolderTabsStore.subscribe((next, previous) => {
  if (next.scope === previous.scope && next.enabled === previous.enabled) return
  const st = useTabStore.getState()
  const leavingKey = groupViewKey(previous)
  const arrivingKey = groupViewKey(next)
  // Only a folder SWITCH offers the folder's last tab back. Turning the mode on
  // starts from the tab (and per-group picks) the user is looking at.
  let remembered: string | null = null
  if (leavingKey !== arrivingKey) {
    const leaving = groupViewOnScreen(st)
    let views: Record<string, GroupView>
    let arriving: GroupView
    if (next.enabled) {
      views = { ...st.groupViews, [leavingKey]: leaving }
      arriving =
        views[arrivingKey] ??
        projectGroupView(
          views[ALL_GROUP_VIEW] ?? leaving,
          st.rawTabs.filter(isTabInScope),
          st.tabsHydrated && tabsSnapshotLoaded
        )
      delete views[arrivingKey]
      if (previous.enabled) remembered = arriving.active
    } else {
      // One layout for every tab again: the normal-mode one as it was left.
      // Folder views go with the mode; next time each starts from that one.
      arriving = st.groupViews[ALL_GROUP_VIEW] ?? leaving
      views = {}
    }
    useTabStore.setState({
      groupLayout: arriving.layout,
      groupOf: arriving.groupOf,
      groupSelection: arriving.selection,
      tileByGroup: arriving.tileByGroup,
      groupViews: views,
      tabDrag: null,
    })
  }
  const after = useTabStore.getState()
  if (next.enabled) {
    const visible = after.rawTabs.filter(isTabInScope)
    const active = remembered ?? after.activeTabId
    useTabStore.setState({
      activeTabId: visible.some((t) => t.id === active)
        ? active
        : (visible[0]?.id ?? null),
    })
  } else if (!after.rawTabs.some((tab) => tab.id === after.activeTabId)) {
    useTabStore.setState({ activeTabId: after.rawTabs[0]?.id ?? null })
  }
  applyGroupInvariants()
  if (previous.enabled && !next.enabled) closeBlankDraftsPerGroup()
  useTabStore.getState().syncActiveFolderId()
})

/** The stored mode came back off at hydration: folder views parked from the
 *  last session's blob are stale by now, so they go (turning the mode on later
 *  starts every folder from the normal-mode layout). */
export function dropParkedFolderGroupViews() {
  const st = useTabStore.getState()
  if (useFolderTabsStore.getState().enabled) return
  if (Object.keys(st.groupViews).length === 0) return
  useTabStore.setState({ groupViews: {} })
  persistGroupState()
}

// A scope whose folder left the workspace (its worktree was deleted, or the
// folder was removed from the sidebar) would keep the folder chrome — file
// tree, terminal, search — pointed at it. `closeTabsByFolder` cannot catch
// this: it returns early for a folder with no tabs. Move to the parent repo
// when it is still open, else to a remaining tab's scope, else the first
// open folder.
useAppWorkspaceStore.subscribe((next, previous) => {
  if (
    next.folders === previous.folders &&
    next.foldersHydrated === previous.foldersHydrated
  ) {
    return
  }
  const folderTabs = useFolderTabsStore.getState()
  const scope = folderTabs.scope
  if (!folderTabs.enabled || scope === "global" || !next.foldersHydrated) return
  const isOpen = (id: number | null | undefined) =>
    id != null && next.folders.some((f) => f.id === id)
  if (isOpen(scope)) return
  const parentId = (
    previous.allFolders.find((f) => f.id === scope) ??
    next.allFolders.find((f) => f.id === scope)
  )?.parent_id
  const fromTabs = useTabStore
    .getState()
    .rawTabs.map((tab) => folderScope(tab.folderId))
    .find((s) => s !== scope && (s === "global" || isOpen(s)))
  const target: TabScope =
    parentId != null && isOpen(parentId)
      ? parentId
      : (fromTabs ?? next.folders[0]?.id ?? "global")
  folderTabs.activateScope(target)
})
