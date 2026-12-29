"use client"

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"
import { MessageSquarePlus, SquareX, X } from "lucide-react"
import { toast } from "sonner"
import {
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/components/ui/context-menu"
import { useTabStore } from "@/contexts/tab-context"
import { emitAttachSessionsToSession } from "@/lib/session-attachment-events"
import { cn } from "@/lib/utils"
import {
  clearSidebarSelection,
  useSidebarSelectionStore,
} from "@/stores/sidebar-selection-store"
import { resolveAttachTabId } from "./session-actions-menu"

/** Mention the selected sessions in the chat in front, as dropping them on it
 *  does, and let the selection go. */
function useAddSelectionToChat(): () => void {
  const t = useTranslations("Folder.sidebar")
  return useCallback(() => {
    // Read at the click: the tab in front can change under an open menu.
    const tabId = resolveAttachTabId()
    if (!tabId) return
    const { sessions } = useSidebarSelectionStore.getState()
    if (sessions.length === 0) return
    if (emitAttachSessionsToSession({ tabId, conversations: sessions })) {
      clearSidebarSelection()
    } else {
      // A chat without a composer (its history is gone, say).
      toast.error(t("selectionNotAdded"))
    }
  }, [t])
}

/**
 * What the sidebar shows over the end of the list while several sessions are
 * selected: how many, "Add to chat", and a way to let them go. It floats over
 * the list, whose end keeps that much room free, so no row moves when it comes
 * or goes.
 */
export function SidebarSelectionBar() {
  const t = useTranslations("Folder.sidebar")
  const count = useSidebarSelectionStore((s) => s.sessions.length)
  const hasChat = useTabStore(
    (s) =>
      s.tabs.find((tab) => tab.id === s.activeTabId)?.kind === "conversation"
  )
  const addToChat = useAddSelectionToChat()
  if (count < 2) return null
  return (
    <div
      role="group"
      aria-label={t("selectedSessions", { count })}
      data-testid="sidebar-selection-bar"
      className={cn(
        "absolute inset-x-2 bottom-2 z-20 flex h-8 items-center gap-0.5 rounded-full ps-2.5 pe-1",
        "border border-border bg-popover text-[0.8125rem] text-popover-foreground shadow-md",
        "animate-in fade-in-0 slide-in-from-bottom-1 duration-150 motion-reduce:animate-none"
      )}
    >
      <span aria-live="polite" className="min-w-0 flex-1 truncate tabular-nums">
        {t("selectedSessions", { count })}
      </span>
      <button
        type="button"
        disabled={!hasChat}
        onClick={addToChat}
        title={hasChat ? undefined : t("selectionNoChat")}
        className={cn(
          "flex h-6 shrink-0 items-center rounded-full bg-primary px-2 text-xs font-medium text-primary-foreground outline-none",
          "transition-opacity duration-150 hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring",
          "disabled:opacity-50"
        )}
      >
        {t("selectionAddToChat")}
      </button>
      <button
        type="button"
        onClick={clearSidebarSelection}
        title={t("clearSelection")}
        aria-label={t("clearSelection")}
        className={cn(
          "flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none",
          "transition-colors duration-150 hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring"
        )}
      >
        <X className="size-3.5" />
      </button>
    </div>
  )
}

/**
 * The menu of a row that is selected together with others. It is about all of
 * them and offers only what is meant for all of them: the session menu's
 * Delete or Archive would leave open which sessions they take.
 */
export function SidebarSelectionMenuItems() {
  const t = useTranslations("Folder.sidebar")
  // As the menu opened: it says the same while it closes, the selection gone.
  const [count] = useState(
    () => useSidebarSelectionStore.getState().sessions.length
  )
  const [hasChat] = useState(() => resolveAttachTabId() !== null)
  const addToChat = useAddSelectionToChat()
  return (
    <>
      <ContextMenuItem disabled={!hasChat} onSelect={addToChat}>
        <MessageSquarePlus className="h-4 w-4" />
        {t("addSelectedSessionsToChat", { count })}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={clearSidebarSelection}>
        <SquareX className="h-4 w-4" />
        {t("clearSelection")}
      </ContextMenuItem>
    </>
  )
}
