"use client"

/**
 * The parts of the space transition that live in the workspace's own tree
 * (`lib/space-swipe/controller.ts` moves them): a surface's wash, the tab
 * strip's host with the next space's picture, the space bar's ring and the
 * names. Each registers its element; the controller writes the frames
 * straight to it, so a moving frame renders nothing.
 */

import { useLayoutEffect, useRef, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { cn } from "@/lib/utils"
import {
  registerSwipeLayer,
  useSpaceSwipeView,
  type SpaceIdentity,
} from "@/lib/space-swipe/controller"

/**
 * The next space's color on a surface of the window's frame, under its
 * content (the surface is `isolate`d, so the wash sits between its background
 * and everything on it). Invisible until a transition fades it in.
 */
export function SpaceSwipeWash({ surface }: { surface: "sidebar" | "strip" }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    return registerSwipeLayer("wash", el, surface)
  }, [surface])
  return (
    <div
      ref={ref}
      aria-hidden="true"
      data-space-swipe-wash={surface}
      className="pointer-events-none absolute inset-0 -z-10"
      style={{ opacity: 0 }}
    />
  )
}

/**
 * Where a tab strip sits: it clips the strip as it slides out and holds the
 * picture of the next space's strip sliding in.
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
      {active && <SpaceSwipePreview />}
    </div>
  )
}

/** The next space's strip as it was last seen: titles only. */
function SpaceSwipePreview() {
  const ref = useRef<HTMLDivElement>(null)
  const tabs = useSpaceSwipeView((s) => s.preview)
  const background = useSpaceSwipeView((s) => s.previewBackground)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    return registerSwipeLayer("preview", el)
  }, [])
  return (
    <div
      ref={ref}
      aria-hidden="true"
      data-space-swipe-preview
      className="pointer-events-none absolute inset-0 z-10 flex items-stretch overflow-hidden pt-1.5 pl-2"
      style={{ background: background ?? undefined, opacity: 0 }}
    >
      {(tabs ?? []).map((tab, index) => (
        <div
          key={index}
          className={cn(
            "flex h-full min-w-0 items-center px-3 text-xs",
            tab.anchored
              ? "w-30 shrink-0 grow-0"
              : "min-w-28 shrink grow-0 basis-48",
            tab.active
              ? "rounded-t-lg bg-background text-foreground"
              : "text-muted-foreground",
            index > 0 &&
              !tab.active &&
              !tabs?.[index - 1]?.active &&
              "border-l border-border/60",
            tab.transient && "italic"
          )}
        >
          <span className="truncate">{tab.title || " "}</span>
        </div>
      ))}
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
