"use client"

import {
  useCallback,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react"
import { Columns2, Rows2, X } from "lucide-react"
import { useTranslations } from "next-intl"
import { cn } from "@/lib/utils"
import type { SplitTabOrientation } from "@/lib/split-tabs"

/** Height of a pane's title bar: the conversation header's `h-10`. */
export const SPLIT_PANE_HEADER_CLASS = "h-10"

/**
 * The title bar of one pane of a split tab: the session's own header (its
 * breadcrumb and ⋯ menu), then the pane's controls — side by side ↔ stacked
 * on the first pane, and closing this pane (the other one stays as the tab).
 * A line along its top marks the pane with the focus.
 */
export function SplitPaneHeader({
  tabId,
  slot,
  focused,
  orientation,
  onClosePane,
  onToggleOrientation,
  children,
}: {
  tabId: string
  slot: "first" | "second"
  focused: boolean
  orientation: SplitTabOrientation
  onClosePane: (tabId: string) => void
  onToggleOrientation: (tabId: string) => void
  children: ReactNode
}) {
  const t = useTranslations("Folder.tabs")
  return (
    <div
      data-split-pane-header={slot}
      data-focused={focused ? "true" : undefined}
      className={cn(
        "absolute inset-x-0 top-0 z-10 flex items-stretch",
        SPLIT_PANE_HEADER_CLASS
      )}
    >
      {focused && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 bg-primary/60"
        />
      )}
      <div className="min-w-0 flex-1">{children}</div>
      <div className="flex shrink-0 items-center gap-0.5 border-b border-border/50 pr-2">
        {slot === "first" && (
          <button
            type="button"
            data-split-pane-orientation
            onClick={() => onToggleOrientation(tabId)}
            className="flex h-7 w-7 items-center justify-center rounded text-muted-foreground/60 transition-colors hover:text-foreground"
            aria-label={
              orientation === "column" ? t("panesSideBySide") : t("stackPanes")
            }
            title={
              orientation === "column" ? t("panesSideBySide") : t("stackPanes")
            }
          >
            {orientation === "column" ? (
              <Columns2 className="h-3.5 w-3.5" />
            ) : (
              <Rows2 className="h-3.5 w-3.5" />
            )}
          </button>
        )}
        <button
          type="button"
          data-split-pane-close
          onClick={() => onClosePane(tabId)}
          className="flex h-7 w-7 items-center justify-center rounded text-muted-foreground/60 transition-colors hover:text-foreground"
          aria-label={t("closePane")}
          title={t("closePane")}
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  )
}

/**
 * The divider between a split tab's panes: a 1px line with a 9px grab area,
 * like the split groups' (`GroupSplitHandle`). Dragging sets the first pane's
 * share of the content area it sits in (its offset parent).
 */
export function SplitTabDivider({
  tabId,
  ratio,
  orientation,
  onResize,
}: {
  tabId: string
  ratio: number
  orientation: SplitTabOrientation
  onResize: (tabId: string, ratio: number) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [dragging, setDragging] = useState(false)
  const draggingRef = useRef(false)
  const row = orientation === "row"

  const resizeToPointer = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const area = ref.current?.parentElement
      if (!area) return
      const bounds = area.getBoundingClientRect()
      const extent = row ? bounds.width : bounds.height
      if (!(extent > 0)) return
      const fraction = row
        ? (event.clientX - bounds.left) / extent
        : (event.clientY - bounds.top) / extent
      if (Number.isFinite(fraction)) onResize(tabId, fraction)
    },
    [onResize, row, tabId]
  )

  const at = `${ratio * 100}%`
  return (
    <div
      ref={ref}
      role="separator"
      aria-orientation={row ? "vertical" : "horizontal"}
      data-split-tab-divider
      onPointerDown={(event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
        draggingRef.current = true
        setDragging(true)
      }}
      onPointerMove={(event) => {
        if (draggingRef.current) resizeToPointer(event)
      }}
      onPointerUp={(event) => {
        if (!draggingRef.current) return
        draggingRef.current = false
        setDragging(false)
        event.currentTarget.releasePointerCapture(event.pointerId)
      }}
      onPointerCancel={() => {
        draggingRef.current = false
        setDragging(false)
      }}
      className={cn(
        "group/split-pane-divider absolute z-20 flex touch-none select-none items-center justify-center",
        row ? "cursor-col-resize" : "cursor-row-resize"
      )}
      style={
        row
          ? { left: `calc(${at} - 4px)`, top: 0, width: "9px", height: "100%" }
          : { top: `calc(${at} - 4px)`, left: 0, height: "9px", width: "100%" }
      }
    >
      <div
        className={cn(
          "bg-border transition-[width,height,background-color] duration-150 ease-out",
          row
            ? cn(
                "h-full",
                dragging
                  ? "w-[3px]"
                  : "w-px group-hover/split-pane-divider:w-[3px]"
              )
            : cn(
                "w-full",
                dragging
                  ? "h-[3px]"
                  : "h-px group-hover/split-pane-divider:h-[3px]"
              ),
          dragging
            ? "bg-foreground/60"
            : "group-hover/split-pane-divider:bg-foreground/40"
        )}
      />
    </div>
  )
}

/** Where a dragged tab would land as a second pane: the right half of the
 *  view, while the tab is held over it (see the strip's drag). */
export function SplitTabDropZone() {
  const t = useTranslations("Folder.tabs")
  return (
    <div
      aria-hidden
      data-split-tab-drop-zone
      className="pointer-events-none absolute inset-y-0 right-0 z-30 flex w-1/2 items-center justify-center bg-primary/5 ring-2 ring-inset ring-primary/30"
    >
      <span className="flex items-center gap-1.5 rounded-md border border-border bg-background/95 px-2.5 py-1 text-xs text-foreground shadow-sm">
        <Columns2 className="h-3.5 w-3.5 text-primary" />
        {t("splitDropHint")}
      </span>
    </div>
  )
}
