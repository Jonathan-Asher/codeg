"use client"

/**
 * The parts of the space transition that live in the workspace's own tree
 * (`lib/space-swipe/controller.ts` moves them): a surface's wash, the tab
 * strip's host with the next space's picture, the space bar's ring and the
 * names. Each registers its element; the controller writes the frames
 * straight to it, so a moving frame renders nothing.
 */

import { useLayoutEffect, useRef, type ReactNode } from "react"
import { ArrowDownWideNarrow, BotIcon, Pin, SquarePen, X } from "lucide-react"
import { useTranslations } from "next-intl"
import { cn } from "@/lib/utils"
import type { ConversationStatus } from "@/lib/types"
import { formatConversationTitle } from "@/lib/conversation-title"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { AgentIcon } from "@/components/agent-icon"
import { CriticalFlag } from "@/components/conversations/critical-flag"
import { TalkBadge } from "@/components/conversations/talk-badge"
import { TabStatusMark } from "@/components/tabs/tab-status-mark"
import { STRIP_ICON_BTN } from "@/components/tabs/strip-icon-button"
import { useTabArrangeStore } from "@/stores/tab-arrangement-store"
import { effectiveSort } from "@/lib/tab-arrangement"
import {
  registerSwipeLayer,
  useSpaceSwipeView,
  type SpaceIdentity,
} from "@/lib/space-swipe/controller"
import type { PreviewTab } from "@/lib/space-swipe/tab-preview"

/**
 * The next space's color on a surface of the window's frame, under its
 * content (the surface is `isolate`d, so the wash sits between its background
 * and everything on it). Invisible until a transition fades it in. Its base,
 * under it, is the color a chained transition starts from.
 */
export function SpaceSwipeWash({ surface }: { surface: "sidebar" | "strip" }) {
  const ref = useRef<HTMLDivElement>(null)
  const baseRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    const base = baseRef.current
    if (!el || !base) return
    const offBase = registerSwipeLayer("wash-base", base, surface)
    const off = registerSwipeLayer("wash", el, surface)
    return () => {
      off()
      offBase()
    }
  }, [surface])
  return (
    <>
      <div
        ref={baseRef}
        aria-hidden="true"
        data-space-swipe-wash-base={surface}
        className="pointer-events-none absolute inset-0 -z-10"
        style={{ opacity: 0 }}
      />
      <div
        ref={ref}
        aria-hidden="true"
        data-space-swipe-wash={surface}
        className="pointer-events-none absolute inset-0 -z-10"
        style={{ opacity: 0 }}
      />
    </>
  )
}

/**
 * Where a tab strip sits: it clips the strip as it slides out and holds the
 * picture of the next space's strip sliding in — and, in a chained
 * transition, the picture of the one it starts from.
 */
export function SpaceSwipeStripHost({
  className,
  children,
}: {
  className?: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const active = useSpaceSwipeView((s) => s.active)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    return registerSwipeLayer("strip-host", el)
  }, [])
  return (
    <div
      ref={ref}
      data-space-swipe-strip-host
      className={cn("relative overflow-hidden", className)}
    >
      {children}
      {active && <SpaceSwipePictures />}
    </div>
  )
}

/** The strips' pictures, each kept with its space: the one a transition slid
 *  in is the one the next in a row slides out. */
function SpaceSwipePictures() {
  const from = useSpaceSwipeView((s) => s.from)
  const to = useSpaceSwipeView((s) => s.to)
  const pictured = useSpaceSwipeView((s) => s.pictured)
  return (
    <>
      {pictured && from && <SpaceSwipePicture key={from.key} kind="origin" />}
      <SpaceSwipePicture key={to?.key ?? ""} kind="preview" />
    </>
  )
}

/** A space's strip as it was last seen, each tab drawn as the strip draws
 *  it — its status mark as it is now included — so the real strip replacing
 *  it changes nothing on screen. */
function SpaceSwipePicture({ kind }: { kind: "origin" | "preview" }) {
  const ref = useRef<HTMLDivElement>(null)
  const tabs = useSpaceSwipeView((s) => s[kind])
  const background = useSpaceSwipeView((s) =>
    kind === "origin" ? s.originBackground : s.previewBackground
  )
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    return registerSwipeLayer(kind, el)
  }, [kind])
  return (
    <div
      ref={ref}
      aria-hidden="true"
      data-space-swipe-preview={kind}
      className="pointer-events-none absolute inset-0 z-10 flex items-stretch overflow-hidden pt-1.5 pl-2"
      style={{ background: background ?? undefined, opacity: 0 }}
    >
      {(tabs ?? []).map((tab, index) => (
        <PreviewTabEntry key={index} tab={tab} />
      ))}
      {tabs && <PreviewStripTail />}
    </div>
  )
}

/** The strip's trailing buttons (new conversation, the strip's view), as
 *  `TabBar` draws them after the last tab: the same in every space, so they
 *  stay put while the picture slides in. */
function PreviewStripTail() {
  const arranged = useTabArrangeStore(
    (s) =>
      s.groupBy !== "none" ||
      effectiveSort({ groupBy: s.groupBy, sort: s.sort }) !== "manual"
  )
  return (
    <div className="tab-strip-tail relative flex h-full flex-1 items-stretch ws-strip-line">
      <span className={cn(STRIP_ICON_BTN, "ml-1.5 mr-0.5")}>
        <SquarePen className="h-3.5 w-3.5" />
      </span>
      <span
        className={cn(STRIP_ICON_BTN, "mr-0.5", arranged && "text-primary")}
      >
        <ArrowDownWideNarrow className="h-3.5 w-3.5" />
      </span>
    </div>
  )
}

/**
 * One tab of the picture, in the real tab's box (`TabItem`: the same item and
 * content classes, so the same widths, separators, padding and label fade)
 * with what the real one shows before its title — the status mark, the
 * critical and Talk flags, a pinned tab's agent — and its close button or pin
 * mark. The mark, flags and title come from the session's summary and the
 * server-wide stores as they are now, as the real tab's do; what the picture
 * kept stands in for a session the conversation list does not hold.
 */
function PreviewTabEntry({ tab }: { tab: PreviewTab }) {
  const id = tab.conversationId
  const summary = useAppWorkspaceStore((s) =>
    id != null ? s.conversations.find((c) => c.id === id) : undefined
  )
  const title = (summary && formatConversationTitle(summary.title)) || tab.title
  const status = (summary?.status ?? tab.status ?? undefined) as
    | ConversationStatus
    | undefined
  return (
    <div
      data-space-swipe-preview-tab=""
      data-active={tab.active ? "true" : undefined}
      data-anchored={tab.anchored ? "true" : undefined}
      className={cn(
        "browser-tab-item",
        tab.anchored
          ? "w-30 shrink-0 grow-0"
          : "min-w-28 shrink grow-0 basis-48"
      )}
    >
      <span aria-hidden className="browser-tab-seat" />
      <div
        className={cn(
          "browser-tab-content relative flex h-full w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-t-lg px-2 pb-1.5 text-xs",
          tab.active
            ? "bg-background ws-transparent-bg text-foreground"
            : "isolate text-muted-foreground ws-strip-line"
        )}
      >
        <TabStatusMark
          conversationId={id}
          status={status}
          testId="space-swipe-preview-attention"
        />
        {tab.subagent ? (
          <BotIcon
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground"
          />
        ) : tab.anchored && tab.agentType ? (
          <AgentIcon agentType={tab.agentType} className="size-3.5 shrink-0" />
        ) : null}
        {summary?.critical === true ? <CriticalFlag /> : null}
        {summary?.talk_mode === true ? <TalkBadge /> : null}
        <span
          className={cn(
            "browser-tab-label min-w-0 flex-1 overflow-hidden whitespace-nowrap",
            tab.transient && "[font-style:oblique]"
          )}
        >
          {title || " "}
        </span>
        {tab.anchored ? (
          <span className="absolute right-2 top-0 bottom-1.5 my-auto flex h-4 w-4 items-center justify-center text-muted-foreground">
            <Pin className="h-3 w-3" />
          </span>
        ) : tab.active ? (
          <span className="absolute right-2 top-0 bottom-1.5 my-auto flex h-4 w-4 items-center justify-center">
            <X className="h-3 w-3" />
          </span>
        ) : null}
      </div>
    </div>
  )
}

/** The ring over the space bar's dots while a transition moves it. */
export function SpaceSwipeIndicator() {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    return registerSwipeLayer("indicator", el)
  }, [])
  return (
    <div
      ref={ref}
      aria-hidden="true"
      data-space-swipe-indicator
      className="pointer-events-none absolute top-1/2 left-0 -mt-3 -ml-3 size-6 rounded-full ring-2 ring-primary ring-offset-1 ring-offset-sidebar"
      style={{ opacity: 0 }}
    />
  )
}

function SpaceName({ identity }: { identity: SpaceIdentity }) {
  const t = useTranslations("Spaces")
  return (
    <>
      {identity.icon && <span>{identity.icon}</span>}
      {!identity.icon && identity.swatch && (
        <span
          aria-hidden="true"
          className="size-2 shrink-0 rounded-full"
          style={{ backgroundColor: identity.swatch }}
        />
      )}
      <span className="truncate">{identity.name ?? t("untitledWindow")}</span>
    </>
  )
}

function LabelPill({
  kind,
  identity,
}: {
  kind: "label-from" | "label-to"
  identity: SpaceIdentity
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    return registerSwipeLayer(kind, el)
  }, [kind])
  return (
    <div
      ref={ref}
      data-space-swipe-label={kind}
      className="absolute bottom-0 left-0 flex max-w-full items-center gap-1.5 rounded-full bg-sidebar-primary px-2.5 py-1 text-xs font-medium text-sidebar-primary-foreground shadow-md"
      style={{ opacity: kind === "label-from" ? 1 : 0 }}
    >
      <SpaceName identity={identity} />
    </div>
  )
}

/** The names of the space shown and the next one, crossing over above the
 *  space bar. */
export function SpaceSwipeLabels() {
  const shown = useSpaceSwipeView((s) => s.labels)
  const from = useSpaceSwipeView((s) => s.from)
  const to = useSpaceSwipeView((s) => s.to)
  if (!shown || !from) return null
  return (
    <div
      aria-hidden="true"
      data-space-swipe-labels
      className="space-swipe-labels pointer-events-none absolute bottom-full left-2 z-10 mb-1.5 h-6 w-[calc(100%-1rem)]"
    >
      <LabelPill key={`from-${from.key}`} kind="label-from" identity={from} />
      {to && <LabelPill key={`to-${to.key}`} kind="label-to" identity={to} />}
    </div>
  )
}
