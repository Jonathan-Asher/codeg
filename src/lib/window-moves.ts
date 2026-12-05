/**
 * Moving a tab out of this workspace window: into a new window, or into
 * another open window of the same server. The sending half of the protocol in
 * `window-handoff.ts`; the receiving half lives in the workspace's window
 * bridge (`workspace-window-bridge.tsx`) and in the tab store's hydrate.
 */

import { toast } from "sonner"
import { useTabStore } from "@/stores/tab-store"
import { getShellTransport, isDesktop } from "@/lib/transport"
import {
  postWindowMessage,
  windowBusKey,
  type DropPoint,
} from "@/lib/window-bus"
import { parkWebHandoff, type TabTransfer } from "@/lib/window-handoff"
import {
  currentRemoteConnectionId,
  currentTabSet,
  drawWindowId,
  WINDOW_ID_PARAM,
} from "@/lib/workspace-window"
import { isDraftTab } from "@/stores/tab-store"
import {
  buildNewConversationDraftStorageKey,
  loadMessageInputDraftV2,
} from "@/lib/message-input-draft"

/** How long a move waits for the receiving window to say it has the tabs. */
export const TRANSFER_ACK_TIMEOUT_MS = 15_000

export interface MoveMessages {
  failed: string
}

let messages: MoveMessages = {
  failed: "The tab could not be moved",
}

/** Localized texts for the toasts (set by the window bridge). */
export function setMoveMessages(next: MoveMessages): void {
  messages = next
}

interface PendingMove {
  transfer: TabTransfer
  timer: ReturnType<typeof setTimeout>
  timedOut: boolean
}

const pending = new Map<string, PendingMove>()

function track(transfer: TabTransfer) {
  const entry: PendingMove = {
    transfer,
    timedOut: false,
    timer: setTimeout(() => {
      entry.timedOut = true
      toast.error(messages.failed)
    }, TRANSFER_ACK_TIMEOUT_MS),
  }
  pending.set(transfer.transferId, entry)
}

function untrack(transferId: string): PendingMove | null {
  const entry = pending.get(transferId)
  if (!entry) return null
  clearTimeout(entry.timer)
  pending.delete(transferId)
  return entry
}

/** Whether the tabs (with their split partners) can move to another window. */
export function canMoveTabsToWindow(tabIds: readonly string[]): boolean {
  return useTabStore.getState().exportTabsTransfer(tabIds) != null
}

export function canMoveTabToWindow(tabId: string): boolean {
  return canMoveTabsToWindow([tabId])
}

/**
 * Whether moving `transfer` leaves this window with nothing in it — no other
 * tab, or only drafts holding nothing. An extra window on its own untitled
 * set closes once the move lands, as a browser window does when its last tab
 * is dragged out.
 */
function leavesWindowEmpty(transfer: TabTransfer): boolean {
  const moving = new Set(
    transfer.tabs.map((t) => `${t.agentType}:${t.conversationId}`)
  )
  return useTabStore.getState().rawTabs.every((tab) => {
    if (tab.conversationId != null) {
      return moving.has(`${tab.agentType}:${tab.conversationId}`)
    }
    return (
      isDraftTab(tab) &&
      loadMessageInputDraftV2(buildNewConversationDraftStorageKey(tab.id)) ==
        null
    )
  })
}

async function closeThisWindow(): Promise<boolean> {
  if (!isDesktop()) {
    try {
      window.close()
      return true
    } catch {
      return false
    }
  }
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window")
    await getCurrentWindow().close()
    return true
  } catch (err) {
    console.warn("[window-moves] closing the emptied window failed:", err)
    return false
  }
}

/**
 * The receiving window has the tabs (`transfer-ack`): let them go here. A
 * refusal (another server's window) or a late duplicate changes nothing.
 */
export function handleTransferAck(transferId: string, accepted: boolean) {
  const entry = untrack(transferId)
  if (!entry) return
  if (!accepted) {
    if (!entry.timedOut) toast.error(messages.failed)
    return
  }
  const { transfer } = entry
  // A window holding only its own untitled set closes once that is empty, as
  // a browser window does; a space stays, empty, in its window.
  if (currentTabSet().kind === "loose" && leavesWindowEmpty(transfer)) {
    void closeThisWindow().then((closed) => {
      if (!closed) useTabStore.getState().releaseTransferredTabs(transfer)
    })
    return
  }
  useTabStore.getState().releaseTransferredTabs(transfer)
}

/**
 * Move the tab (with its split partner) into a new workspace window of this
 * server. `at`: where the new window's top-left corner goes, in logical
 * screen coordinates (a tab dropped outside every window); the new window
 * cascades from this one otherwise. Returns false when the tab cannot move.
 */
export function moveTabToNewWindow(
  tabId: string,
  at?: { x: number; y: number } | null
): boolean {
  return moveTabsToNewWindow([tabId], at)
}

/** What moves along with the tabs. */
export interface MoveOptions {
  /** The tabs' tab groups go too (a group's chip dragged out): they arrive
   *  as a group. Otherwise they arrive as loose tabs. */
  withGroups?: boolean
}

/** `moveTabToNewWindow` for several strip entries (a tab group dragged out). */
export function moveTabsToNewWindow(
  tabIds: readonly string[],
  at?: { x: number; y: number } | null,
  opts?: MoveOptions
): boolean {
  const transfer = useTabStore.getState().exportTabsTransfer(tabIds, opts)
  if (!transfer) return false
  if (!isDesktop()) {
    // Synchronously, inside the click: an `open` after an await is a popup.
    const windowId = drawWindowId()
    parkWebHandoff(windowId, transfer)
    const url = new URL(window.location.href)
    url.search = ""
    url.hash = ""
    url.searchParams.set(WINDOW_ID_PARAM, String(windowId))
    track(transfer)
    const opened = window.open(url.toString(), "_blank")
    if (!opened) {
      untrack(transfer.transferId)
      toast.error(messages.failed)
      return false
    }
    return true
  }
  track(transfer)
  getShellTransport()
    .call("open_workspace_window", {
      remoteConnectionId: currentRemoteConnectionId(),
      handoff: transfer,
      at: at ?? null,
    })
    .catch((err) => {
      console.error("[window-moves] opening a window failed:", err)
      if (untrack(transfer.transferId)) toast.error(messages.failed)
    })
  return true
}

/**
 * Move the tab (with its split partner) into the open window `target` (a bus
 * key) of this server. `dropPoint`: where it was dropped, in the target's
 * client coordinates, so it lands at that spot of its strip.
 */
export function moveTabToWindow(
  tabId: string,
  target: string,
  dropPoint?: DropPoint | null
): boolean {
  return moveTabsToWindow([tabId], target, dropPoint)
}

/** `moveTabToWindow` for several strip entries. */
export function moveTabsToWindow(
  tabIds: readonly string[],
  target: string,
  dropPoint?: DropPoint | null,
  opts?: MoveOptions
): boolean {
  const transfer = useTabStore.getState().exportTabsTransfer(tabIds, opts)
  if (!transfer) return false
  track(transfer)
  void postWindowMessage({
    type: "transfer",
    from: windowBusKey(),
    to: target,
    transfer,
    dropPoint: dropPoint ?? null,
  })
  if (isDesktop()) {
    void focusWorkspaceWindow(target)
  }
  return true
}

/** Bring another workspace window forward (desktop). */
export async function focusWorkspaceWindow(label: string): Promise<void> {
  if (!isDesktop()) return
  try {
    await getShellTransport().call("focus_workspace_window", { label })
  } catch (err) {
    console.warn("[window-moves] focusing a window failed:", err)
  }
}

/** Open an empty workspace window of this server (desktop). */
export async function openNewWorkspaceWindow(): Promise<void> {
  if (!isDesktop()) {
    const url = new URL(window.location.href)
    url.search = ""
    url.hash = ""
    url.searchParams.set(WINDOW_ID_PARAM, String(drawWindowId()))
    window.open(url.toString(), "_blank")
    return
  }
  await getShellTransport().call("open_workspace_window", {
    remoteConnectionId: currentRemoteConnectionId(),
    handoff: null,
    at: null,
  })
}

/** Test-only. */
export function __resetWindowMovesForTests(): void {
  for (const entry of pending.values()) clearTimeout(entry.timer)
  pending.clear()
}
