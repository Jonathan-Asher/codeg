/**
 * Moving a workspace window between tab sets in place — the server's spaces
 * and its own untitled ("loose") set — and the operations built on that:
 * saving a loose window as a space, moving tabs to another space, leaving a
 * space that was deleted.
 *
 * A space is shown in one window at a time. On the desktop the app keeps the
 * claims (`claim_space_window`): asking for a space another window shows
 * brings that window forward instead. In a browser the windows' presence on
 * the bus is the best there is: a space another tab shows is refused.
 */

import {
  flushTabSet,
  currentTabSetEpoch,
  reloadTabSet,
  tabSaveOrigin,
  useTabStore,
} from "@/stores/tab-store"
import { folderScope, useFolderTabsStore } from "@/stores/folder-tabs-store"
import {
  tabSetOfSpace,
  useSpacesStore,
  wasSpaceListed,
} from "@/stores/spaces-store"
import { appendSpaceTabs, saveSpaceTabs, type Space } from "@/lib/spaces-api"
import {
  forgetSpaceRecords,
  forgetWindowRecords,
  loadTabSet,
  windowRecordKeys,
  windowTabsKey,
} from "@/lib/tab-set-backend"
import { getShellTransport, isDesktop } from "@/lib/transport"
import { windowShowingTabSet } from "@/lib/window-registry"
import { focusWorkspaceWindow, moveTabsToWindow } from "@/lib/window-moves"
import {
  DEFAULT_SPACE_PARAM,
  SPACE_PARAM,
  currentServerKey,
  currentTabSet,
  currentWindowId,
  sameTabSet,
  spaceScope,
  tabSetKey,
  tabSetScope,
  windowHomeScope,
  type TabSetRef,
} from "@/lib/workspace-window"
import type { OpenedTab } from "@/lib/types"

export type SpaceSwitchOutcome =
  /** The window already shows it. */
  | { kind: "same" }
  | { kind: "switched" }
  /** Another window shows it: that one was brought forward (desktop), or,
   *  in a browser, nothing could be done about it. */
  | { kind: "elsewhere"; owner: string; focused: boolean }
  /** Not a set this window can show (another window's loose set). */
  | { kind: "unavailable" }

export interface SwitchOptions {
  /** Write the set being left first (default). False when it is gone. */
  flush?: boolean
  /** Bring forward the window that shows the space (default). */
  focusOwner?: boolean
  /** Show it even when another window does (two windows on one set stay
   *  consistent through the server's compare-and-set): a window that has to
   *  leave a deleted space and has nowhere else to go. */
  force?: boolean
}

interface ClaimAnswer {
  granted: boolean
  owner: string | null
}

/** The key a space is claimed under (null: a loose set, never claimed). */
function claimKeyOf(ref: TabSetRef): string | null {
  return ref.kind === "loose" ? null : tabSetKey(ref)
}

/** Ask the desktop app for `ref` (or let go of any space, for a loose set).
 *  A failure grants: the claim is a convenience, not a lock. */
async function claimOnDesktop(ref: TabSetRef): Promise<ClaimAnswer> {
  try {
    const answer = await getShellTransport().call<{
      granted?: boolean
      owner?: string | null
    }>("claim_space_window", {
      serverKey: currentServerKey(),
      spaceKey: claimKeyOf(ref),
    })
    return {
      granted: answer?.granted !== false,
      owner: answer?.owner ?? null,
    }
  } catch (err) {
    console.warn("[spaces] claiming the space failed:", err)
    return { granted: true, owner: null }
  }
}

/** Write `?space=` for the set on screen: absent for the window's natural set
 *  (primary: Default, extra: its loose set). */
function writeSpaceParam(ref: TabSetRef) {
  if (typeof window === "undefined") return
  try {
    const url = new URL(window.location.href)
    const natural: TabSetRef["kind"] =
      currentWindowId() != null ? "loose" : "default"
    if (ref.kind === natural) url.searchParams.delete(SPACE_PARAM)
    else
      url.searchParams.set(
        SPACE_PARAM,
        ref.kind === "space" ? String(ref.spaceId) : DEFAULT_SPACE_PARAM
      )
    if (url.toString() !== window.location.href) {
      window.history.replaceState(window.history.state, "", url.toString())
    }
  } catch {
    /* the window still shows the set; a reload starts from its natural one */
  }
}

/** While tabs follow the folder, the folder view follows the arriving set:
 *  its active tab's folder, once it is in. */
function followArrivingFolder() {
  const epoch = currentTabSetEpoch()
  const apply = () => {
    const folderTabs = useFolderTabsStore.getState()
    if (!folderTabs.enabled) return
    const st = useTabStore.getState()
    const active = st.rawTabs.find((t) => t.id === st.activeTabId)
    if (active) folderTabs.activateScope(folderScope(active.folderId))
  }
  if (useTabStore.getState().tabsHydrated) {
    apply()
    return
  }
  const off = useTabStore.subscribe((state) => {
    if (currentTabSetEpoch() !== epoch) {
      off()
      return
    }
    if (!state.tabsHydrated) return
    off()
    apply()
  })
}

// One switch at a time, in the order asked.
let queue: Promise<unknown> = Promise.resolve()

/** Show the tab set `target` in this window (see the module comment). */
export function switchWindowToTabSet(
  target: TabSetRef,
  options?: SwitchOptions
): Promise<SpaceSwitchOutcome> {
  const run = queue.then(() => doSwitch(target, options ?? {}))
  queue = run.catch(() => {})
  return run
}

async function doSwitch(
  target: TabSetRef,
  { flush = true, focusOwner = true, force = false }: SwitchOptions
): Promise<SpaceSwitchOutcome> {
  if (sameTabSet(currentTabSet(), target)) return { kind: "same" }
  if (target.kind === "loose" && target.windowId !== currentWindowId()) {
    return { kind: "unavailable" }
  }
  if (isDesktop()) {
    const claim = await claimOnDesktop(target)
    if (!claim.granted && claim.owner && !force) {
      if (focusOwner) void focusWorkspaceWindow(claim.owner)
      return { kind: "elsewhere", owner: claim.owner, focused: focusOwner }
    }
  } else if (target.kind !== "loose" && !force) {
    const owner = windowShowingTabSet(currentServerKey(), tabSetKey(target))
    if (owner) return { kind: "elsewhere", owner: owner.key, focused: false }
  }
  if (flush) await flushTabSet()
  if (!reloadTabSet(target)) return { kind: "same" }
  writeSpaceParam(target)
  followArrivingFolder()
  return { kind: "switched" }
}

/** Show `space` in this window. */
export function switchWindowToSpace(
  space: Pick<Space, "id" | "isDefault">,
  options?: SwitchOptions
): Promise<SpaceSwitchOutcome> {
  return switchWindowToTabSet(tabSetOfSpace(space), options)
}

/**
 * The window opened on a space (its natural Default, or one its URL names):
 * claim it on the desktop. An extra window that finds it shown elsewhere goes
 * to its own loose set instead; a primary window keeps it (both stay
 * consistent through the server).
 */
export async function claimTabSetOnStartup(): Promise<void> {
  if (!isDesktop()) return
  const ref = currentTabSet()
  if (ref.kind === "loose") return
  const claim = await claimOnDesktop(ref)
  if (claim.granted || !claim.owner) return
  const windowId = currentWindowId()
  if (windowId == null) return
  await switchWindowToTabSet(
    { kind: "loose", windowId },
    { flush: false, focusOwner: false }
  )
}

/**
 * The space this window shows is gone (deleted here or elsewhere): go to the
 * Default space when no other window shows it, else to this window's loose
 * set (an extra window), else to the Default space anyway (a primary window
 * has no set of its own). This device's records of the space go too.
 *
 * A space that was never in a list this window had is one the window opened
 * on although it was gone already: restored onto it after a quit, or named
 * by a link. The window then goes back to its own set — the Default space for
 * a primary window, its loose set for an extra one — as if it had never
 * been on a space.
 */
export async function leaveDeletedSpace(spaceId: number): Promise<void> {
  forgetSpaceRecords(currentServerKey(), spaceId)
  const ref = currentTabSet()
  if (ref.kind !== "space" || ref.spaceId !== spaceId) return
  if (!wasSpaceListed(spaceId)) {
    const windowId = currentWindowId()
    await switchWindowToTabSet(
      windowId != null ? { kind: "loose", windowId } : { kind: "default" },
      { flush: false, focusOwner: false, force: true }
    )
    return
  }
  const outcome = await switchWindowToTabSet(
    { kind: "default" },
    { flush: false, focusOwner: false }
  )
  if (outcome.kind !== "elsewhere") return
  const windowId = currentWindowId()
  if (windowId != null) {
    await switchWindowToTabSet(
      { kind: "loose", windowId },
      { flush: false, focusOwner: false }
    )
  } else {
    await switchWindowToTabSet(
      { kind: "default" },
      { flush: false, force: true }
    )
  }
}

/** Copy a device-local record from one scope to another (a loose window
 *  saved as a space keeps its layout, drafts, split tabs and tab groups). */
function copyRecords(fromScope: string, toScope: string) {
  const from = windowRecordKeys(fromScope)
  const to = windowRecordKeys(toScope)
  for (let i = 0; i < from.length; i++) {
    try {
      const value = localStorage.getItem(from[i])
      if (value != null) localStorage.setItem(to[i], value)
    } catch {
      /* ignore: the space opens with the server's tabs and a fresh layout */
    }
  }
}

/**
 * "Save window as space…": this window's loose set becomes a new space of the
 * server — its tabs uploaded, its layout, drafts, split tabs and tab groups
 * carried over on this device — and the window shows it.
 */
export async function saveWindowAsSpace(input: {
  name: string
  color?: string | null
  icon?: string | null
}): Promise<Space> {
  const ref = currentTabSet()
  if (ref.kind !== "loose") {
    throw new Error("Only an untitled window can be saved as a space")
  }
  await flushTabSet()
  const space = await useSpacesStore.getState().create(input)
  const snapshot = await loadTabSet(ref)
  if (snapshot.items.length > 0) {
    const outcome = await saveSpaceTabs(
      space.id,
      snapshot.items,
      space.tabsVersion,
      tabSaveOrigin()
    ).catch(() => null)
    if (!outcome?.accepted) await appendSpaceTabs(space.id, snapshot.items)
  }
  const looseScope = tabSetScope(ref)
  copyRecords(looseScope, spaceScope(currentServerKey(), space.id))
  const switched = await switchWindowToSpace(space, { flush: false })
  if (switched.kind === "switched") forgetWindowRecords(looseScope)
  return space
}

export type MoveToSpaceOutcome =
  /** Handed to the window that shows the space (it acknowledges). */
  | "sent"
  /** Added to the space on the server, and let go here. */
  | "moved"
  /** Nothing to move: drafts, sub-agent tabs, or the space on screen. */
  | "refused"

/**
 * Move tabs (each with its split partner) to `space`. When a window of this
 * device shows it, the tabs go over the window bus as any move between
 * windows does (splits and groups kept); otherwise they are added to the
 * space on the server and let go here. At worst a tab ends up in both
 * places, never in neither.
 */
export async function moveTabsToSpace(
  tabIds: readonly string[],
  space: Pick<Space, "id" | "isDefault">
): Promise<MoveToSpaceOutcome> {
  const target = tabSetOfSpace(space)
  if (sameTabSet(target, currentTabSet())) return "refused"
  const transfer = useTabStore.getState().exportTabsTransfer(tabIds)
  if (!transfer) return "refused"
  const owner = windowShowingTabSet(currentServerKey(), tabSetKey(target))
  if (owner) {
    return moveTabsToWindow(tabIds, owner.key) ? "sent" : "refused"
  }
  const items: OpenedTab[] = transfer.tabs.map((tab, position) => ({
    id: 0,
    folder_id: tab.folderId,
    conversation_id: tab.conversationId,
    agent_type: tab.agentType,
    position,
    is_active: false,
    is_pinned: tab.isPinned,
    is_anchored: tab.isAnchored,
  }))
  await appendSpaceTabs(space.id, items)
  useTabStore.getState().releaseTransferredTabs(transfer)
  return "moved"
}

/** ⌃1–9: the space at `index` in the server's order. False when there is
 *  none (or the server has no spaces), so the key goes on. */
export function switchSpaceAtIndex(
  index: number,
  onElsewhere?: (space: Space) => void
): boolean {
  const { supported, spaces } = useSpacesStore.getState()
  if (!supported) return false
  const space = spaces[index]
  if (!space) return false
  void switchWindowToSpace(space).then((outcome) => {
    if (outcome.kind === "elsewhere" && !outcome.focused) onElsewhere?.(space)
  })
  return true
}

/** Whether this window's untitled set holds tabs (stored on this device). */
export function looseSetHasTabs(): boolean {
  try {
    const raw = localStorage.getItem(windowTabsKey(windowHomeScope()))
    if (!raw) return false
    const parsed = JSON.parse(raw) as { items?: unknown }
    return Array.isArray(parsed?.items) && parsed.items.length > 0
  } catch {
    return false
  }
}

/** The sets the space bar shows, in its order: this window's untitled set
 *  when it is on screen or holds tabs (an extra window), then the server's
 *  spaces. Empty against a server without spaces. */
export function spaceBarTabSets(): TabSetRef[] {
  const { supported, spaces } = useSpacesStore.getState()
  if (!supported) return []
  const refs: TabSetRef[] = []
  const windowId = currentWindowId()
  if (
    windowId != null &&
    (currentTabSet().kind === "loose" || looseSetHasTabs())
  ) {
    refs.push({ kind: "loose", windowId })
  }
  for (const space of spaces) refs.push(tabSetOfSpace(space))
  return refs
}

/** Where the last step is heading while its switch is under way, so steps
 *  pressed in quick succession walk on from there. */
let stepping: TabSetRef | null = null
/** The last step's switch, settled once it is done (or gave up). */
let lastStep: Promise<void> = Promise.resolve()

/** Settles once the switch of the last step is done. */
export function spaceStepSettled(): Promise<void> {
  return lastStep
}

/**
 * The sets a step of `delta` (1: the next, -1: the previous) from `from` can
 * land on, nearest first: the next ones along the space bar — round from the
 * last to the first with `wrap` — passing over every space another window
 * shows (a step never moves you to another window). Empty when there is
 * nowhere to go.
 */
export function spaceStepCandidates(
  delta: 1 | -1,
  {
    wrap,
    from = stepping ?? currentTabSet(),
  }: { wrap: boolean; from?: TabSetRef }
): TabSetRef[] {
  const refs = spaceBarTabSets()
  const n = refs.length
  if (n < 2) return []
  const at = refs.findIndex((ref) => sameTabSet(ref, from))
  if (at < 0) return []
  const serverKey = currentServerKey()
  const candidates: TabSetRef[] = []
  for (let i = 1; i < n; i++) {
    let index = at + delta * i
    if (wrap) index = ((index % n) + n) % n
    else if (index < 0 || index >= n) break
    const ref = refs[index]
    if (
      ref.kind === "loose" ||
      !windowShowingTabSet(serverKey, tabSetKey(ref))
    ) {
      candidates.push(ref)
    }
  }
  return candidates
}

/**
 * Show the first of `candidates` this window can have: the desktop's claims
 * can know of a window the bus has not heard from yet, and then it is on to
 * the next one. The outcome of the last one tried (null: none to try).
 */
export async function switchToFirstAvailable(
  candidates: readonly TabSetRef[]
): Promise<SpaceSwitchOutcome | null> {
  let outcome: SpaceSwitchOutcome | null = null
  for (const ref of candidates) {
    outcome = await switchWindowToTabSet(ref, { focusOwner: false })
    if (outcome.kind !== "elsewhere" && outcome.kind !== "unavailable") break
  }
  return outcome
}

/**
 * Show the next (1) or previous (-1) set of the space bar at once, with no
 * transition (the animated steps are `space-swipe/controller.ts`'s): see
 * `spaceStepCandidates`. False when there is nowhere to go.
 */
export function stepWindowSpace(
  delta: 1 | -1,
  { wrap }: { wrap: boolean }
): boolean {
  const candidates = spaceStepCandidates(delta, { wrap })
  if (candidates.length === 0) return false
  const target = candidates[0]
  stepping = target
  lastStep = switchToFirstAvailable(candidates)
    .then(() => {})
    .catch(() => {})
    .finally(() => {
      if (stepping === target) stepping = null
    })
  return true
}

/** Test-only. */
export function __resetSpaceSwitchForTests(): void {
  queue = Promise.resolve()
  stepping = null
  lastStep = Promise.resolve()
}
