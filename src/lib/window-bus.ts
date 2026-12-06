/**
 * The channel the workspace windows of this app talk over: which sessions
 * each one shows (so a session open in one window is focused there instead of
 * opened twice), and the tab moves between them.
 *
 * Desktop: an app event (`workspace://window-bus`) every webview hears —
 * remote-workspace windows included, they are local webviews. Web: a
 * `BroadcastChannel`, which reaches the other tabs of the same browser on the
 * same origin.
 *
 * Every message names its sender (`from`); one meant for a single window names
 * it in `to`, and the others drop it.
 */

import type { AgentType } from "@/lib/types"
import { getCurrentWindowLabel } from "@/lib/browser/window-label"
import { getShellTransport, isDesktop } from "@/lib/transport"
import type { TabTransfer } from "@/lib/window-handoff"

export const WINDOW_BUS_EVENT = "workspace://window-bus"
const WEB_CHANNEL = "codeg-window-bus"

/** A window's open sessions, as `[conversationId, agentType]`. */
export type PresenceConversation = [number, AgentType]

/** Where a window's page is on screen, as its own pointer events report it
 *  (`screenX - clientX`): the same space every window of the app measures
 *  in, so another window can tell whether a pointer is over it. */
export interface ScreenFrame {
  x: number
  y: number
  width: number
  height: number
}

export interface DropPoint {
  /** Client coordinates in the RECEIVING window, in logical pixels. */
  x: number
  y: number
  /** The receiving window's backing scale factor, when the desktop app
   *  measured the point: with its `devicePixelRatio` it gives the page zoom
   *  that turns logical pixels into CSS pixels. */
  scale?: number
}

export type WindowBusMessage =
  | { type: "hello"; from: string }
  | {
      type: "presence"
      from: string
      serverKey: string
      scope: string
      /** The tab set on screen (`tabSetKey`: `default`, `s{id}`, `w{n}`).
       *  Absent from a build that predates spaces. */
      tabSet?: string
      /** The space on screen: a named space's id, the Default space's id once
       *  this window knows it, null for a loose set. */
      spaceId?: number | null
      title: string
      conversations: PresenceConversation[]
      /** Where its page is on screen (null: not known, or hidden). Absent
       *  from a build that predates dragging a tab over another window. */
      frame?: ScreenFrame | null
      /** When it last took focus (epoch ms): of two windows under a
       *  pointer, the later one is in front. */
      focusedAt?: number
    }
  | { type: "gone"; from: string }
  | {
      type: "focus-conversation"
      from: string
      to: string
      folderId: number
      conversationId: number
      agentType: AgentType
    }
  | {
      type: "transfer"
      from: string
      to: string
      transfer: TabTransfer
      dropPoint: DropPoint | null
    }
  | {
      type: "transfer-ack"
      from: string
      to: string
      transferId: string
      accepted: boolean
    }

type Handler = (message: WindowBusMessage) => void

let webWindowKey: string | null = null

/**
 * This window's address on the bus: its Tauri label on the desktop, a key
 * drawn per page in a browser (two tabs of one URL are two windows).
 */
export function windowBusKey(): string {
  if (isDesktop()) return getCurrentWindowLabel()
  if (webWindowKey == null) {
    const rand =
      typeof globalThis.crypto?.randomUUID === "function"
        ? globalThis.crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    webWindowKey = `web-${rand}`
  }
  return webWindowKey
}

let channel: BroadcastChannel | null = null
function webChannel(): BroadcastChannel | null {
  if (channel) return channel
  if (typeof BroadcastChannel === "undefined") return null
  channel = new BroadcastChannel(WEB_CHANNEL)
  return channel
}

const localHandlers = new Set<Handler>()

/** Send a message to every other window (and the ones it names). */
export async function postWindowMessage(
  message: WindowBusMessage
): Promise<void> {
  if (isDesktop()) {
    try {
      const { emit } = await import("@tauri-apps/api/event")
      await emit(WINDOW_BUS_EVENT, message)
    } catch (err) {
      console.warn("[window-bus] post failed:", err)
    }
    return
  }
  try {
    webChannel()?.postMessage(message)
  } catch (err) {
    console.warn("[window-bus] post failed:", err)
  }
}

/**
 * Listen to what the other windows say. A window hears its own posts on the
 * desktop (an app event reaches every webview); those are dropped here.
 */
export async function subscribeWindowBus(
  handler: Handler
): Promise<() => void> {
  const self = windowBusKey()
  const filtered: Handler = (message) => {
    if (!message || typeof message !== "object") return
    if (message.from === self) return
    if ("to" in message && message.to !== self) return
    handler(message)
  }
  localHandlers.add(filtered)
  if (isDesktop()) {
    let unlisten: (() => void) | null = null
    try {
      unlisten = await getShellTransport().subscribe<WindowBusMessage>(
        WINDOW_BUS_EVENT,
        filtered
      )
    } catch (err) {
      console.warn("[window-bus] subscribe failed:", err)
    }
    return () => {
      localHandlers.delete(filtered)
      unlisten?.()
    }
  }
  const ch = webChannel()
  const onMessage = (event: MessageEvent) =>
    filtered(event.data as WindowBusMessage)
  ch?.addEventListener("message", onMessage)
  return () => {
    localHandlers.delete(filtered)
    ch?.removeEventListener("message", onMessage)
  }
}

/** Test-only: deliver a message as if another window had sent it. */
export function __deliverWindowMessageForTests(message: WindowBusMessage) {
  for (const handler of localHandlers) handler(message)
}

/** Test-only. */
export function __resetWindowBusForTests() {
  localHandlers.clear()
  webWindowKey = null
  channel?.close()
  channel = null
}
