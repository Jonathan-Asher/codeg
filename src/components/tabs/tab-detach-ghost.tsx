"use client"

import {
  useLayoutEffect,
  useSyncExternalStore,
  type CSSProperties,
} from "react"
import { createPortal } from "react-dom"
import { useTranslations } from "next-intl"
import {
  AppWindow,
  BotIcon,
  Columns2,
  ExternalLink,
  LogOut,
  ServerOff,
} from "lucide-react"
import { AgentIcon } from "@/components/agent-icon"
import { ConversationStatusDot } from "@/components/conversations/conversation-status-dot"
import type { TabTearOffPreview } from "@/lib/tab-tear-off"
import type { AgentType, ConversationStatus } from "@/lib/types"
import { cn } from "@/lib/utils"

/**
 * A tab pulled off the conversation strip: a card of it that follows the
 * pointer anywhere in the window, the way a browser lifts a tab out of its
 * strip, while the strip closes up behind it (`use-strip-drag`). The card
 * looks like the tab (its status, its title) over a small preview of the
 * session (its agent, its folder), stacked when several tabs go together,
 * and says what a release would do once that is something the card has to
 * say itself: open a new window, move to another window. The other targets
 * (another split group's strip, a view to split) light up themselves.
 *
 * Driven outside React by the strip's drag: its content changes only when
 * the tab leaves or comes back, or what a release would do changes; its
 * position by a transform written straight to its element every frame
 * (`tabDetachGhost.move`), clamped to the window, so following the pointer
 * re-renders nothing. One for the whole window: one drag at a time.
 *
 * Also here: the insert marker on another split group's strip
 * (`tabInsertMarker`), driven the same way.
 */

/** The tab the card shows. */
export interface TabDetachGhostTab {
  title: string
  agentType: AgentType | null
  /** The agent's name, for the preview line (null: a sub-agent's thread). */
  agentLabel: string | null
  status?: ConversationStatus
  /** The session's folder (or chat). */
  folderName: string | null
  /** A sub-agent's read-only thread. */
  subagent?: boolean
  /** A split tab's second pane. */
  splitTitle?: string | null
  /** A preview tab (shown in italics on the strip). */
  preview?: boolean
}

export type TabDetachGhostContent =
  | {
      kind: "tab"
      tab: TabDetachGhostTab
      /** How many tabs go (the selected ones taken along included). */
      count: number
    }
  | {
      kind: "group"
      name: string
      /** The group's tint vars, for its color dot: a tab group's own
       *  (`manual`), or a folder's or status band's (`run`). */
      tint?: CSSProperties
      tintKind?: "manual" | "run"
      /** How many tabs the group has. */
      count: number
    }

/** What a release would do, said on the card. */
export type TabDetachGhostBadge = TabTearOffPreview

/** The card's width (`w-64`), and its height before it is measured. */
export const GHOST_WIDTH = 256
const GHOST_HEIGHT = 64
/** The card stays this far inside the window's edges. */
const EDGE_PX = 4
/** The pointer stays at least this far inside the card's right edge. */
const GRAB_INSET_PX = 24

interface GhostState {
  content: TabDetachGhostContent
  badge: TabDetachGhostBadge | null
}

let state: GhostState | null = null
let grab = { x: 0, y: 0 }
let pointer = { x: 0, y: 0 }
let view = { width: 0, height: 0 }
let size = { width: GHOST_WIDTH, height: GHOST_HEIGHT }
let placed = { x: Number.NaN, y: Number.NaN }
let element: HTMLDivElement | null = null
const listeners = new Set<() => void>()

function notify() {
  for (const listener of listeners) listener()
}

const clamp = (value: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(value, hi))

/** Where the card goes: the pointer holds it where it held the tab, and the
 *  card stays inside the window (out of it, it waits at the edge). */
export function ghostPlacement(
  at: { x: number; y: number },
  grabAt: { x: number; y: number },
  card: { width: number; height: number },
  viewport: { width: number; height: number }
): { x: number; y: number } {
  const gx = clamp(grabAt.x, 0, Math.max(0, card.width - GRAB_INSET_PX))
  const gy = clamp(grabAt.y, 0, Math.max(0, card.height - GRAB_INSET_PX))
  return {
    x: Math.round(
      clamp(at.x - gx, EDGE_PX, viewport.width - card.width - EDGE_PX)
    ),
    y: Math.round(
      clamp(at.y - gy, EDGE_PX, viewport.height - card.height - EDGE_PX)
    ),
  }
}

function place() {
  if (!element) return
  const next = ghostPlacement(pointer, grab, size, view)
  if (next.x === placed.x && next.y === placed.y) return
  placed = next
  element.style.transform = `translate3d(${next.x}px, ${next.y}px, 0)`
}

function sameBadge(
  a: TabDetachGhostBadge | null,
  b: TabDetachGhostBadge | null
): boolean {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind) return false
  const an = "name" in a ? a.name : null
  const bn = "name" in b ? b.name : null
  return an === bn
}

export const tabDetachGhost = {
  /** The tab left the strip: show its card. `grabAt`: where the pointer
   *  holds the tab, from its top left corner. */
  show(content: TabDetachGhostContent, grabAt: { x: number; y: number }) {
    state = { content, badge: null }
    grab = { x: grabAt.x, y: grabAt.y }
    placed = { x: Number.NaN, y: Number.NaN }
    notify()
  },
  /** Back on the strip, or the drag is over. */
  hide() {
    if (!state) return
    state = null
    notify()
  },
  /** The pointer, in client coordinates, and the window's viewport: one
   *  transform, nothing rendered. */
  move(x: number, y: number, viewWidth: number, viewHeight: number) {
    pointer = { x, y }
    view = { width: viewWidth, height: viewHeight }
    place()
  },
  /** What a release would do; rendered only when it changes. */
  badge(next: TabDetachGhostBadge | null) {
    if (!state || sameBadge(state.badge, next)) return
    state = { ...state, badge: next }
    notify()
  },
  get shown(): boolean {
    return state != null
  },
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function attachGhost(node: HTMLDivElement | null) {
  element = node
  placed = { x: Number.NaN, y: Number.NaN }
  place()
}

export function TabDetachGhost() {
  const shown = useSyncExternalStore(
    subscribe,
    () => state,
    () => null
  )
  // Measured once per content (the tab left, what a release does changed),
  // never while it follows the pointer.
  useLayoutEffect(() => {
    if (!shown || !element) return
    size = {
      width: element.offsetWidth || GHOST_WIDTH,
      height: element.offsetHeight || GHOST_HEIGHT,
    }
    placed = { x: Number.NaN, y: Number.NaN }
    place()
  }, [shown])
  if (!shown || typeof document === "undefined") return null
  const { content, badge } = shown
  return createPortal(
    <div
      ref={attachGhost}
      aria-hidden
      data-tab-detach-ghost={content.kind}
      data-tab-detach-count={content.count}
      className="pointer-events-none fixed top-0 left-0 z-[100] w-64"
    >
      <div className="relative animate-in fade-in-0 zoom-in-95 duration-150 motion-reduce:animate-none">
        {content.count > 1 && <GhostStack count={content.count} />}
        <div className="relative overflow-hidden rounded-lg border border-border bg-background text-foreground shadow-xl ring-1 ring-black/5 dark:ring-white/5">
          {content.kind === "tab" ? (
            <GhostTab tab={content.tab} count={content.count} />
          ) : (
            <GhostGroup
              name={content.name}
              tint={content.tint}
              tintKind={content.tintKind}
              count={content.count}
            />
          )}
          {badge && <GhostBadge badge={badge} />}
        </div>
      </div>
    </div>,
    document.body
  )
}

/** The cards behind the first, for several tabs going together. */
function GhostStack({ count }: { count: number }) {
  return (
    <>
      {count > 2 && (
        <div
          aria-hidden
          data-tab-detach-stack
          className="absolute inset-0 translate-x-2 translate-y-2 rounded-lg border border-border bg-muted shadow-md"
        />
      )}
      <div
        aria-hidden
        data-tab-detach-stack
        className="absolute inset-0 translate-x-1 translate-y-1 rounded-lg border border-border bg-background shadow-md"
      />
    </>
  )
}

function CountPill({ count }: { count: number }) {
  const t = useTranslations("Folder.tabs")
  return (
    <span
      data-tab-detach-count-pill
      className="shrink-0 rounded-full bg-primary px-1.5 text-[0.625rem] leading-4 font-medium text-primary-foreground tabular-nums"
    >
      {t("draggedTabs", { count })}
    </span>
  )
}

function GhostTab({ tab, count }: { tab: TabDetachGhostTab; count: number }) {
  const preview = [tab.agentLabel, tab.folderName].filter(Boolean).join(" · ")
  return (
    <>
      {/* The tab as it sits on the strip: its status, its agent, its title. */}
      <div className="flex h-9 items-center gap-1.5 px-2.5 text-xs">
        <ConversationStatusDot status={tab.status} />
        {tab.subagent ? (
          <BotIcon className="size-3.5 shrink-0 text-muted-foreground" />
        ) : tab.agentType ? (
          <AgentIcon agentType={tab.agentType} className="size-3.5 shrink-0" />
        ) : null}
        <span
          data-tab-detach-title
          className={cn(
            "min-w-0 flex-1 truncate font-medium",
            tab.preview && "[font-style:oblique]"
          )}
        >
          {tab.title}
        </span>
        {count > 1 && <CountPill count={count} />}
      </div>
      {/* The session behind it: who runs it, where; a split tab's other
          pane. */}
      {(preview || tab.splitTitle) && (
        <div className="flex flex-col gap-1 border-t border-border/60 bg-muted/40 px-2.5 py-1.5 text-[0.6875rem] text-muted-foreground">
          {preview && (
            <span data-tab-detach-preview className="truncate">
              {preview}
            </span>
          )}
          {tab.splitTitle && (
            <div className="flex min-w-0 items-center gap-1.5">
              <Columns2 className="size-3.5 shrink-0" />
              <span className="truncate">{tab.splitTitle}</span>
            </div>
          )}
        </div>
      )}
    </>
  )
}

function GhostGroup({
  name,
  tint,
  tintKind = "manual",
  count,
}: {
  name: string
  tint?: CSSProperties
  tintKind?: "manual" | "run"
  count: number
}) {
  return (
    <div className="flex h-9 items-center gap-1.5 px-2.5 text-xs">
      <span
        className={cn(
          "size-2.5 shrink-0 rounded-full",
          tintKind === "manual"
            ? "manual-group-chip"
            : "folder-title-tint bg-current"
        )}
        style={tint}
      />
      <span
        data-tab-detach-title
        className="min-w-0 flex-1 truncate font-medium"
      >
        {name}
      </span>
      <CountPill count={count} />
    </div>
  )
}

function GhostBadge({ badge }: { badge: TabDetachGhostBadge }) {
  const t = useTranslations("Folder.tabs")
  const stays = badge.kind === "other-server"
  const Icon =
    badge.kind === "new-window"
      ? ExternalLink
      : badge.kind === "window"
        ? AppWindow
        : badge.kind === "other-server"
          ? ServerOff
          : LogOut
  const text =
    badge.kind === "new-window"
      ? t("detachNewWindow")
      : badge.kind === "window"
        ? t("detachToWindow", { name: badge.name })
        : badge.kind === "other-server"
          ? t("detachOtherServer", { name: badge.name })
          : t("detachOut")
  return (
    <div
      data-tab-detach-badge={badge.kind}
      className={cn(
        "flex items-center gap-1.5 border-t px-2.5 py-1.5 text-xs font-medium",
        stays
          ? "border-border bg-muted text-muted-foreground"
          : "border-primary/20 bg-primary/10 text-primary"
      )}
    >
      <Icon className="size-3.5 shrink-0" />
      <span className="truncate">{text}</span>
    </div>
  )
}

// ── The insert marker on another split group's strip ───────────────────────

interface MarkerBox {
  x: number
  top: number
  height: number
}

let markerShown = false
let markerBox: MarkerBox = { x: 0, top: 0, height: 0 }
let markerPlaced = ""
let markerElement: HTMLDivElement | null = null
const markerListeners = new Set<() => void>()

function placeMarker() {
  if (!markerElement) return
  const transform = `translate3d(${Math.round(markerBox.x) - 1}px, ${Math.round(
    markerBox.top
  )}px, 0)`
  if (transform !== markerPlaced) {
    markerPlaced = transform
    markerElement.style.transform = transform
  }
  const height = `${Math.round(markerBox.height)}px`
  if (markerElement.style.height !== height) markerElement.style.height = height
}

export const tabInsertMarker = {
  /** Where a drop would land on another strip: a bar at `x` (client
   *  coordinates), `top`..`top + height`. Cheap enough every frame. */
  show(box: MarkerBox) {
    markerBox = box
    if (!markerShown) {
      markerShown = true
      markerPlaced = ""
      for (const listener of markerListeners) listener()
    }
    placeMarker()
  },
  hide() {
    if (!markerShown) return
    markerShown = false
    for (const listener of markerListeners) listener()
  },
}

function subscribeMarker(listener: () => void) {
  markerListeners.add(listener)
  return () => {
    markerListeners.delete(listener)
  }
}

function attachMarker(node: HTMLDivElement | null) {
  markerElement = node
  markerPlaced = ""
  placeMarker()
}

export function TabInsertMarker() {
  const shown = useSyncExternalStore(
    subscribeMarker,
    () => markerShown,
    () => false
  )
  if (!shown || typeof document === "undefined") return null
  return createPortal(
    <div
      ref={attachMarker}
      aria-hidden
      data-tab-insert-marker=""
      className="pointer-events-none fixed top-0 left-0 z-[99] w-0.5 rounded-full bg-primary shadow-[0_0_0_1px_var(--background)]"
    />,
    document.body
  )
}
