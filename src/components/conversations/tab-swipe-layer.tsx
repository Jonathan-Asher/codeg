"use client"

/**
 * The page a tab swipe brings in: the session the tab goes back (or
 * forward) to, as a placeholder with its title — its transcript loads only
 * once the swipe lands (`lib/tab-swipe/controller.ts`, which moves this
 * element frame by frame). Drawn over the tab view's box in its group's
 * content; renders only when a swipe starts or turns the other way.
 */

import { createPortal } from "react-dom"
import { ArrowLeft, ArrowRight } from "lucide-react"
import { useTranslations } from "next-intl"
import { AgentIcon } from "@/components/agent-icon"
import {
  registerTabSwipeLayer,
  useTabSwipeView,
} from "@/lib/tab-swipe/controller"

export function TabSwipeLayer() {
  const t = useTranslations("Folder.tabs")
  const view = useTabSwipeView()
  if (!view.active || !view.host || !view.rect) return null
  const { entry, direction } = view
  return createPortal(
    <div
      ref={registerTabSwipeLayer}
      aria-hidden
      data-tab-swipe-layer=""
      className="pointer-events-none absolute z-20 overflow-hidden"
      style={{
        left: view.rect.left,
        top: view.rect.top,
        width: view.rect.width,
        height: view.rect.height,
        // Out of sight until the first frame places it.
        opacity: 0,
      }}
    >
      {entry ? (
        <div className="flex h-full flex-col items-center justify-center gap-3 px-8 text-center">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            {direction === 1 ? (
              <ArrowRight className="h-3.5 w-3.5" />
            ) : (
              <ArrowLeft className="h-3.5 w-3.5" />
            )}
            {direction === 1 ? t("historyForward") : t("historyBack")}
          </div>
          <div className="flex max-w-full items-center gap-2">
            <AgentIcon
              agentType={entry.agentType}
              className="h-4 w-4 shrink-0"
            />
            <span className="min-w-0 truncate text-base font-medium text-foreground">
              {entry.title}
            </span>
          </div>
          <div className="mt-4 flex w-full max-w-md flex-col gap-2 opacity-60">
            <div className="h-3 w-3/4 self-end rounded-full bg-muted" />
            <div className="h-3 w-full rounded-full bg-muted" />
            <div className="h-3 w-5/6 rounded-full bg-muted" />
            <div className="h-3 w-2/3 rounded-full bg-muted" />
          </div>
        </div>
      ) : null}
    </div>,
    view.host
  )
}
