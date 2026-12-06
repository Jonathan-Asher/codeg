"use client"

/**
 * The workspace window's side of the window bus (`window-bus.ts`): tells the
 * other windows which sessions this one shows and what it is called, takes the
 * tabs they move here, lets go of the ones they took, focuses a session
 * another window asked for, and keeps an extra window's device-local tab set
 * in step with what the server does to a primary window's (a deleted session,
 * a closed folder). Renders nothing.
 */

import { useEffect, useRef } from "react"
import { useTranslations } from "next-intl"
import { useTabStore, setCrossWindowOpenHandler } from "@/stores/tab-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { subscribe } from "@/lib/platform"
import { getShellTransport, isDesktop } from "@/lib/transport"
import {
  CONVERSATION_CHANGED_EVENT,
  type ConversationChange,
} from "@/lib/types"
import {
  postWindowMessage,
  subscribeWindowBus,
  windowBusKey,
  type DropPoint,
  type PresenceConversation,
  type WindowBusMessage,
} from "@/lib/window-bus"
import {
  forgetWindow,
  notePresence,
  windowShowingConversation,
} from "@/lib/window-registry"
import {
  focusWorkspaceWindow,
  handleTransferAck,
  setMoveMessages,
} from "@/lib/window-moves"
import { setDragOutMessages, windowTearOffHandler } from "@/lib/tab-drag-out"
import {
  currentWindowFrame,
  subscribeWindowFrame,
  trackWindowFrame,
  windowFocusedAt,
} from "@/lib/window-frame"
import { setTabTearOffHandler } from "@/lib/tab-tear-off"
import { ackWindowHandoff, isTabTransfer } from "@/lib/window-handoff"
import {
  forgetWindowRecords,
  pruneClosedWindowRecords,
} from "@/lib/tab-set-backend"
import {
  currentServerKey,
  parseWorkspaceWindowLabel,
  scopeFor,
  serverKeyFor,
  tabSetKey,
  tabSetScope,
  type TabSetRef,
} from "@/lib/workspace-window"
import { useCurrentTabSet } from "@/hooks/use-current-tab-set"
import { spaceOfTabSet, useSpacesStore } from "@/stores/spaces-store"
import { dropIndexFromMidpoints } from "@/lib/tab-drag-drop"
import { splitTabHostOf } from "@/lib/split-tabs"

/** Sent by the desktop app when a workspace window is destroyed. */
export const WINDOW_CLOSED_EVENT = "workspace://window-closed"

interface WindowClosedPayload {
  label: string
  /** True when the user closed it (its tabs go), false at quit. */
  closedByUser: boolean
}

/** An open extra window, as `list_workspace_windows` reports it. */
interface ListedWindow {
  label: string
  remoteConnectionId: number | null
  windowId: number | null
}

const PRESENCE_DEBOUNCE_MS = 150
/** A presence due while a tab is being dragged waits this long and asks
 *  again: a drag calls the app only on its drop. */
const PRESENCE_DRAG_RETRY_MS = 400

/** A tab is being dragged on a strip of this window. */
function stripDragging(): boolean {
  return (
    typeof document !== "undefined" &&
    document.querySelector("[data-strip-dragging]") != null
  )
}

/** What this window shows, for the other windows' registries. */
function presenceConversations(): PresenceConversation[] {
  const out: PresenceConversation[] = []
  for (const tab of useTabStore.getState().rawTabs) {
    if (tab.conversationId != null)
      out.push([tab.conversationId, tab.agentType])
  }
  return out
}

/**
 * Where tabs dropped at `point` (client coordinates) land: the strip under
 * the point gives the group and the slot before the strip entry right of the
 * point; anywhere else, the default (after the active tab, its group).
 */
export function dropTargetAt(point: DropPoint | null): {
  index?: number
  groupId?: string
} {
  if (!point || typeof document === "undefined") return {}
  // Logical pixels → CSS pixels: the page zoom is what `devicePixelRatio`
  // adds on top of the backing scale factor.
  const zoom =
    point.scale && window.devicePixelRatio
      ? window.devicePixelRatio / point.scale
      : 1
  const x = point.x / (zoom > 0 ? zoom : 1)
  const y = point.y / (zoom > 0 ? zoom : 1)
  const el = document.elementFromPoint(x, y)
  const strip = el?.closest("[data-conv-group-strip]")
  const groupId = strip?.getAttribute("data-conv-group-strip") ?? undefined
  if (!strip || !groupId) return {}
  const entries = Array.from(strip.querySelectorAll("[data-tab-id]"))
  const at = dropIndexFromMidpoints(
    x,
    entries.map((tabEl) => {
      const rect = tabEl.getBoundingClientRect()
      return rect.left + rect.width / 2
    })
  )
  const { rawTabs, splitTabs } = useTabStore.getState()
  const slotOf = (tabId: string | null) =>
    tabId != null ? rawTabs.findIndex((t) => t.id === tabId) : -1
  if (at < entries.length) {
    const slot = slotOf(entries[at].getAttribute("data-tab-id"))
    return slot >= 0 ? { index: slot, groupId } : { groupId }
  }
  const lastId =
    entries[entries.length - 1]?.getAttribute("data-tab-id") ?? null
  const last = slotOf(lastId)
  if (last < 0) return { groupId }
  // After the last entry, and after its second pane when it is a split tab.
  const partner =
    lastId != null && splitTabHostOf(splitTabs, lastId) === lastId
      ? splitTabs[lastId].partner
      : null
  const partnerSlot = slotOf(partner)
  return { index: Math.max(last, partnerSlot) + 1, groupId }
}

/** The space a window shows, for its presence: a named space's id, the
 *  Default space's once the list is in, null for a loose set. */
function presenceSpaceId(ref: TabSetRef): number | null {
  if (ref.kind === "space") return ref.spaceId
  return spaceOfTabSet(useSpacesStore.getState().spaces, ref)?.id ?? null
}

export function WorkspaceWindowBridge() {
  const t = useTranslations("Folder.tabs")
  const self = windowBusKey()
  const serverKey = currentServerKey()
  // The tab set on screen, which a space switch changes in place: presence
  // follows it, and so does who cleans up after the server (below).
  const tabSet = useCurrentTabSet()
  const scope = tabSetScope(tabSet, serverKey)
  const tabSetName = tabSetKey(tabSet)
  const loose = tabSet.kind === "loose"

  useEffect(() => {
    setMoveMessages({ failed: t("moveTabFailed") })
    setDragOutMessages({ otherServer: t("moveTabOtherServer") })
  }, [t])

  // ── Presence: what this window shows, and what it is called ──────────────
  const lastPresence = useRef<string | null>(null)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const publish = (force = false) => {
      const conversations = presenceConversations()
      const title = document.title
      const spaceId = presenceSpaceId(tabSet)
      const frame = currentWindowFrame()
      const focusedAt = windowFocusedAt()
      const signature = JSON.stringify([
        title,
        conversations,
        spaceId,
        frame,
        focusedAt,
      ])
      if (!force && signature === lastPresence.current) return
      lastPresence.current = signature
      void postWindowMessage({
        type: "presence",
        from: self,
        serverKey,
        scope,
        tabSet: tabSetName,
        spaceId,
        title,
        conversations,
        frame,
        focusedAt,
      })
    }
    const schedule = (delay = PRESENCE_DEBOUNCE_MS) => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        // Not in the middle of a tab drag: it calls the app only on its
        // drop.
        if (stripDragging()) {
          schedule(PRESENCE_DRAG_RETRY_MS)
          return
        }
        publish()
      }, delay)
    }
    // Where this window is on screen, for a tab dragged out of another one
    // (desktop: a browser tab cannot take a tab dropped on it).
    const offFrame = isDesktop() ? subscribeWindowFrame(() => schedule()) : null
    const offTabs = useTabStore.subscribe((state, prev) => {
      if (
        state.rawTabs !== prev.rawTabs ||
        state.activeTabId !== prev.activeTabId
      ) {
        schedule()
      }
    })
    // The Default space's id arrives with the list.
    const offSpaces = useSpacesStore.subscribe((state, prev) => {
      if (state.spaces !== prev.spaces) schedule()
    })
    // The title follows the active tab (`WorkspaceDocumentTitle`); watched
    // on the head, which also sees a <title> element being created.
    const titleObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => schedule())
        : null
    if (titleObserver && document.head) {
      titleObserver.observe(document.head, {
        childList: true,
        characterData: true,
        subtree: true,
      })
    }

    let disposed = false
    let offBus: (() => void) | null = null
    void subscribeWindowBus((message: WindowBusMessage) => {
      switch (message.type) {
        case "hello":
          publish(true)
          return
        case "presence":
          notePresence(message)
          return
        case "gone":
          forgetWindow(message.from)
          return
        case "focus-conversation":
          useTabStore
            .getState()
            .openTab(
              message.folderId,
              message.conversationId,
              message.agentType,
              true,
              undefined,
              { here: true }
            )
          return
        case "transfer": {
          const { transfer } = message
          if (!isTabTransfer(transfer) || transfer.serverKey !== serverKey) {
            if (isTabTransfer(transfer)) ackWindowHandoff(transfer, false)
            return
          }
          const adopted = useTabStore
            .getState()
            .adoptTabTransfer(transfer, dropTargetAt(message.dropPoint))
          ackWindowHandoff(transfer, adopted)
          return
        }
        case "transfer-ack":
          handleTransferAck(message.transferId, message.accepted)
          return
      }
    }).then((off) => {
      if (disposed) off()
      else {
        offBus = off
        void postWindowMessage({ type: "hello", from: self })
        publish(true)
      }
    })

    const onPageHide = () => {
      void postWindowMessage({ type: "gone", from: self })
    }
    window.addEventListener("pagehide", onPageHide)
    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
      offFrame?.()
      offTabs()
      offSpaces()
      titleObserver?.disconnect()
      offBus?.()
      window.removeEventListener("pagehide", onPageHide)
    }
  }, [self, serverKey, scope, tabSet, tabSetName])

  // ── Where this window is on screen (its presence carries it) ────────────
  useEffect(() => {
    if (!isDesktop()) return
    return trackWindowFrame()
  }, [])

  // ── A tab (or a tab group) dragged out of the window moves to another ────
  useEffect(() => {
    // Desktop only: a browser tab cannot tell what is under the pointer
    // outside it, so a drop out there puts the tab back.
    if (!isDesktop()) return
    return setTabTearOffHandler(windowTearOffHandler)
  }, [])

  // ── A session another window of this server shows is focused there ───────
  useEffect(() => {
    // Desktop only: a browser tab cannot bring another tab forward, so there
    // a second copy is the better outcome than a request nobody sees.
    if (!isDesktop()) return
    setCrossWindowOpenHandler(({ folderId, conversationId, agentType }) => {
      const owner = windowShowingConversation(
        serverKey,
        conversationId,
        agentType
      )
      if (!owner) return false
      void postWindowMessage({
        type: "focus-conversation",
        from: self,
        to: owner.key,
        folderId,
        conversationId,
        agentType,
      })
      void focusWorkspaceWindow(owner.key)
      return true
    })
    return () => setCrossWindowOpenHandler(null)
  }, [self, serverKey])

  // ── Closed windows: out of the registry, and an extra window's records go ─
  useEffect(() => {
    if (!isDesktop()) return
    let disposed = false
    let off: (() => void) | null = null
    void getShellTransport()
      .subscribe<WindowClosedPayload>(WINDOW_CLOSED_EVENT, (payload) => {
        forgetWindow(payload.label)
        if (!payload.closedByUser) return
        const parsed = parseWorkspaceWindowLabel(payload.label)
        if (parsed?.windowId == null) return
        forgetWindowRecords(
          scopeFor(serverKeyFor(parsed.remoteConnectionId), parsed.windowId)
        )
      })
      .then((fn) => {
        if (disposed) fn()
        else off = fn
      })
      .catch(() => {})
    // Records of extra windows that are gone (closed while this build was
    // not running, or a missed close): whatever the app no longer lists.
    void getShellTransport()
      .call<ListedWindow[]>("list_workspace_windows")
      .then((listed) => {
        if (disposed) return
        pruneClosedWindowRecords(
          listed
            .filter((w) => w.windowId != null)
            .map((w) =>
              scopeFor(serverKeyFor(w.remoteConnectionId), w.windowId)
            )
        )
      })
      .catch(() => {})
    return () => {
      disposed = true
      off?.()
    }
  }, [])

  // ── A loose set does what the server does to a space's tab set ──────────
  useEffect(() => {
    if (!loose) return
    let disposed = false
    let off: (() => void) | null = null
    void subscribe<ConversationChange>(CONVERSATION_CHANGED_EVENT, (change) => {
      if (change.kind === "deleted") {
        useTabStore.getState().closeTabsOfDeletedConversation(change.id)
      }
    }).then((fn) => {
      if (disposed) fn()
      else off = fn
    })
    // A folder closed in the workspace takes its tabs with it.
    const offFolders = useAppWorkspaceStore.subscribe((next, prev) => {
      if (!next.foldersHydrated || !prev.foldersHydrated) return
      if (next.folders === prev.folders) return
      const open = new Set(next.folders.map((f) => f.id))
      for (const folder of prev.folders) {
        if (!open.has(folder.id)) {
          useTabStore.getState().closeTabsByFolder(folder.id)
        }
      }
    })
    return () => {
      disposed = true
      off?.()
      offFolders()
    }
  }, [loose])

  return null
}
