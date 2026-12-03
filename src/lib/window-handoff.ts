/**
 * Tabs on their way from one workspace window to another — the payload of
 * "Move tab to new window", "Move tab to window ▸" and a tab dragged out.
 *
 * A move is a hand-over with an acknowledgement: the receiving window adopts
 * the tabs and says so (`transfer-ack` on the window bus); only then does the
 * sending window let them go. A move that is never acknowledged leaves the
 * tabs where they were — a duplicate at worst, never a loss.
 *
 * A NEW window gets its tabs parked for it before it exists: in the desktop
 * app's memory, under the new window's label (`open_workspace_window` /
 * `take_workspace_window_handoff`), or in a browser's localStorage under the
 * new window's id.
 */

import type { AgentType } from "@/lib/types"
import type { SplitTabOrientation } from "@/lib/split-tabs"
import { getShellTransport, isDesktop } from "@/lib/transport"
import { postWindowMessage, windowBusKey } from "@/lib/window-bus"
import { currentWindowId } from "@/lib/workspace-window"

/** One tab of a move, in the form a restart would bring it back. */
export interface TransferTab {
  folderId: number
  conversationId: number
  agentType: AgentType
  title: string
  isPinned: boolean
  isAnchored: boolean
}

/** A split tab among the moved tabs. */
export interface TransferSplit {
  /** Index of its first pane in `TabTransfer.tabs`. */
  first: number
  /** Index of its second pane. */
  second: number
  ratio: number
  orientation: SplitTabOrientation
}

export interface TabTransfer {
  transferId: string
  /** The sending window's bus key (`windowBusKey`). */
  source: string
  /** The server the tabs belong to (`currentServerKey`): only a window of the
   *  same server can take them. */
  serverKey: string
  /** In strip order. A split tab moves as its two panes, first pane first. */
  tabs: TransferTab[]
  /** The split tabs among `tabs`, by index: both panes always move. */
  splits: TransferSplit[]
  /** The tab to show once they are in (an index into `tabs`). */
  activeIndex: number
}

const WEB_HANDOFF_PREFIX = "workspace:window-handoff"

export function newTransferId(): string {
  return typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

export function isTabTransfer(value: unknown): value is TabTransfer {
  if (typeof value !== "object" || value === null) return false
  const t = value as Partial<TabTransfer>
  return (
    typeof t.transferId === "string" &&
    typeof t.source === "string" &&
    typeof t.serverKey === "string" &&
    Array.isArray(t.tabs) &&
    t.tabs.length > 0 &&
    t.tabs.every(
      (tab) =>
        typeof tab?.folderId === "number" &&
        typeof tab.conversationId === "number" &&
        typeof tab.agentType === "string"
    ) &&
    typeof t.activeIndex === "number" &&
    Array.isArray(t.splits) &&
    t.splits.every(
      (split) =>
        typeof split?.first === "number" &&
        typeof split.second === "number" &&
        split.first !== split.second &&
        t.tabs![split.first] != null &&
        t.tabs![split.second] != null
    )
  )
}

/** Park the tabs a browser window is about to be opened with. */
export function parkWebHandoff(windowId: number, transfer: TabTransfer): void {
  try {
    localStorage.setItem(
      `${WEB_HANDOFF_PREFIX}:${windowId}`,
      JSON.stringify(transfer)
    )
  } catch {
    /* ignore: the window opens empty and the tab stays where it was */
  }
}

/**
 * The tabs this window was opened with, taken once (null for a window that
 * was not opened by a move, or one reopened at launch).
 */
export async function takeWindowHandoff(): Promise<TabTransfer | null> {
  let raw: unknown = null
  if (isDesktop()) {
    raw = await getShellTransport().call<unknown>(
      "take_workspace_window_handoff"
    )
  } else {
    const id = currentWindowId()
    if (id == null) return null
    const key = `${WEB_HANDOFF_PREFIX}:${id}`
    try {
      const stored = localStorage.getItem(key)
      localStorage.removeItem(key)
      raw = stored ? JSON.parse(stored) : null
    } catch {
      raw = null
    }
  }
  return isTabTransfer(raw) ? raw : null
}

/** Tell the window the tabs came from that they arrived. */
export function ackWindowHandoff(transfer: TabTransfer, accepted = true): void {
  void postWindowMessage({
    type: "transfer-ack",
    from: windowBusKey(),
    to: transfer.source,
    transferId: transfer.transferId,
    accepted,
  })
}
