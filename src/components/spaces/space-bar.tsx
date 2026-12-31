"use client"

/**
 * The space bar at the foot of the sidebar: one dot per space of the server
 * (its emoji, else its color), a dashed dot for this window's untitled set,
 * and "+". A click shows that space in this window — or brings forward the
 * window that already shows it; a right click edits, deletes or moves it,
 * and dragging a dot along the bar reorders the spaces. While a space
 * transition plays (a swipe, a step) its ring slides between the dots and
 * the names cross over above the bar. Hidden against a server without
 * spaces.
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { Plus } from "lucide-react"
import { toast } from "sonner"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { cn } from "@/lib/utils"
import { useIsMac } from "@/hooks/use-is-mac"
import { useShortcutSettings } from "@/hooks/use-shortcut-settings"
import { useCurrentTabSet } from "@/hooks/use-current-tab-set"
import {
  formatShortcutLabel,
  type ShortcutActionId,
} from "@/lib/keyboard-shortcuts"
import { spaceSwatchHex } from "@/lib/space-colors"
import type { Space } from "@/lib/spaces-api"
import {
  useSpacesStore,
  spaceOfTabSet,
  tabSetOfSpace,
} from "@/stores/spaces-store"
import { useTabStore } from "@/stores/tab-store"
import {
  looseSetHasTabs,
  prefetchTabSetSwitch,
  switchWindowToSpace,
  switchWindowToTabSet,
} from "@/lib/space-switch"
import { currentWindowId } from "@/lib/workspace-window"
import {
  confirmDeleteSpace,
  openSpaceEditor,
} from "@/components/spaces/space-dialogs"
import {
  SpaceSwipeIndicator,
  SpaceSwipeLabels,
} from "@/components/spaces/space-swipe-layers"
import { useSpaceReorder } from "@/components/spaces/use-space-reorder"
import {
  isSpaceTransitionLanding,
  registerSwipeLayer,
  useSpaceSwipeView,
} from "@/lib/space-swipe/controller"

const DOT =
  "relative flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-[0.8125rem] leading-none outline-none transition-[transform,box-shadow] duration-100 hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring"

function SpaceGlyph({ space }: { space: Space }) {
  const color = spaceSwatchHex(space.color)
  if (space.icon) {
    return (
      <span
        aria-hidden="true"
        className="flex size-full items-center justify-center rounded-full"
        style={color ? { boxShadow: `inset 0 0 0 1.5px ${color}` } : undefined}
      >
        {space.icon}
      </span>
    )
  }
  if (color) {
    return (
      <span
        aria-hidden="true"
        className="size-3 rounded-full"
        style={{ backgroundColor: color }}
      />
    )
  }
  return (
    <span
      aria-hidden="true"
      className="flex size-full items-center justify-center rounded-full bg-muted text-[0.625rem] font-semibold uppercase text-muted-foreground"
    >
      {Array.from(space.name.trim())[0] ?? "·"}
    </span>
  )
}

interface SpaceFlash {
  /** Bumped per switch: a new flash restarts the animation. */
  serial: number
  label: string
  icon: string | null
  /** 1: arrived from the left (a later space), -1: from the right. */
  direction: 1 | -1
}

/** A short-lived pill naming the space the window just moved to, sliding in
 *  from the side it came from (a swipe, ⌘⌥← / ⌘⌥→, ⌃1–9, a click). */
function SpaceFlashPill({
  flash,
  onDone,
}: {
  flash: SpaceFlash
  onDone: () => void
}) {
  useEffect(() => {
    const timer = window.setTimeout(onDone, 1200)
    return () => window.clearTimeout(timer)
  }, [flash.serial, onDone])
  return (
    <div
      key={flash.serial}
      aria-hidden="true"
      data-space-flash
      className="space-flash pointer-events-none absolute bottom-full left-2 z-10 mb-1.5 flex max-w-[calc(100%-1rem)] items-center gap-1.5 rounded-full bg-sidebar-primary px-2.5 py-1 text-xs font-medium text-sidebar-primary-foreground shadow-md"
      style={
        {
          "--space-flash-from": `${flash.direction * 14}px`,
        } as React.CSSProperties
      }
    >
      {flash.icon && <span>{flash.icon}</span>}
      <span className="truncate">{flash.label}</span>
    </div>
  )
}

export function SpaceBar() {
  const t = useTranslations("Spaces")
  const supported = useSpacesStore((s) => s.supported)
  const spaces = useSpacesStore((s) => s.spaces)
  const tabSet = useCurrentTabSet()
  const isMac = useIsMac()
  const { shortcuts } = useShortcutSettings()
  // Re-read while the window shows its untitled set (its tabs change there).
  const rawTabs = useTabStore((s) => s.rawTabs)
  const windowId = currentWindowId()
  const showLoose = useMemo(
    () =>
      windowId != null &&
      (tabSet.kind === "loose" || (rawTabs != null && looseSetHasTabs())),
    [windowId, tabSet, rawTabs]
  )

  // Where the window is in the bar's order, to slide the flash in from the
  // side it came from.
  const shownKey: number | "loose" | null =
    supported !== true
      ? null
      : tabSet.kind === "loose"
        ? "loose"
        : (spaceOfTabSet(spaces, tabSet)?.id ?? null)
  const order = useMemo(
    () => [
      ...(showLoose ? ["loose" as const] : []),
      ...spaces.map((s) => s.id),
    ],
    [showLoose, spaces]
  )
  const [lastKey, setLastKey] = useState(shownKey)
  const [flash, setFlash] = useState<SpaceFlash | null>(null)
  if (shownKey !== lastKey) {
    setLastKey(shownKey)
    // A transition shows the names itself.
    if (lastKey != null && shownKey != null && !isSpaceTransitionLanding()) {
      const space =
        shownKey === "loose" ? null : spaces.find((s) => s.id === shownKey)
      setFlash({
        serial: (flash?.serial ?? 0) + 1,
        label: space ? space.name : t("untitledWindow"),
        icon: space?.icon ?? null,
        direction: order.indexOf(shownKey) >= order.indexOf(lastKey) ? 1 : -1,
      })
    }
  }
  const clearFlash = useMemo(() => () => setFlash(null), [])

  // A space transition moves its own ring over the dots and names the
  // spaces itself.
  const transition = useSpaceSwipeView((s) => s.active)
  const transitionLabels = useSpaceSwipeView((s) => s.labels)
  // A flash still showing when one starts is over, not put off until after it:
  // it would name a space left since.
  if (transitionLabels && flash) setFlash(null)
  const [barEl, setBar] = useState<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!barEl) return
    return registerSwipeLayer("bar", barEl)
  }, [barEl])
  const spaceIds = useMemo(() => spaces.map((s) => s.id), [spaces])
  const reorder = useCallback(
    (orderedIds: number[]) => {
      void useSpacesStore
        .getState()
        .reorder(orderedIds)
        .catch(() => toast.error(t("saveFailed")))
    },
    [t]
  )
  useSpaceReorder(barEl, spaceIds, reorder)

  if (supported !== true) return null
  const shown = spaceOfTabSet(spaces, tabSet)

  const onElsewhere =
    (space: Space) => (outcome: { kind: string; focused?: boolean }) => {
      if (outcome.kind === "elsewhere" && !outcome.focused) {
        toast(t("openElsewhere", { name: space.name }))
      }
    }

  const move = (space: Space, delta: -1 | 1) => {
    const ids = spaces.map((s) => s.id)
    const from = ids.indexOf(space.id)
    const to = from + delta
    if (from < 0 || to < 0 || to >= ids.length) return
    ids.splice(from, 1)
    ids.splice(to, 0, space.id)
    void useSpacesStore
      .getState()
      .reorder(ids)
      .catch(() => toast.error(t("saveFailed")))
  }

  return (
    <div className="relative shrink-0">
      {transitionLabels ? (
        <SpaceSwipeLabels />
      ) : (
        flash && <SpaceFlashPill flash={flash} onDone={clearFlash} />
      )}
      <div
        ref={setBar}
        data-space-bar
        data-space-transition={transition || undefined}
        role="toolbar"
        aria-label={t("barLabel")}
        className="relative flex items-center gap-1 overflow-x-auto border-t border-sidebar-border px-2 py-1.5 [scrollbar-width:none]"
      >
        {transition && <SpaceSwipeIndicator />}
        {showLoose && windowId != null && (
          <ContextMenu>
            <ContextMenuTrigger asChild>
              <button
                type="button"
                data-space-dot="loose"
                data-active={tabSet.kind === "loose" || undefined}
                aria-pressed={tabSet.kind === "loose"}
                title={t("untitledWindow")}
                aria-label={t("untitledWindow")}
                onClick={() =>
                  void switchWindowToTabSet({ kind: "loose", windowId })
                }
                className={cn(
                  DOT,
                  "border border-dashed border-muted-foreground/60",
                  tabSet.kind === "loose" &&
                    !transition &&
                    "ring-2 ring-primary ring-offset-1 ring-offset-sidebar"
                )}
              />
            </ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem
                data-space-save-window
                disabled={tabSet.kind !== "loose"}
                onSelect={() => openSpaceEditor({ mode: "saveWindow" })}
              >
                {t("saveWindowAsSpace")}
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        )}
        {spaces.map((space, index) => {
          const active = shown?.id === space.id
          const shortcutId = `switch_space_${index + 1}` as ShortcutActionId
          const binding = index < 9 ? shortcuts[shortcutId] : undefined
          const label = binding
            ? `${space.name} (${formatShortcutLabel(binding, isMac)})`
            : space.name
          return (
            <ContextMenu key={space.id}>
              <ContextMenuTrigger asChild>
                <button
                  type="button"
                  data-space-dot={space.id}
                  data-active={active || undefined}
                  aria-pressed={active}
                  title={label}
                  aria-label={label}
                  onClick={() =>
                    void switchWindowToSpace(space).then(onElsewhere(space))
                  }
                  onPointerEnter={() =>
                    prefetchTabSetSwitch(tabSetOfSpace(space))
                  }
                  className={cn(
                    DOT,
                    "data-[space-dragging]:cursor-grabbing",
                    active &&
                      !transition &&
                      "ring-2 ring-primary ring-offset-1 ring-offset-sidebar"
                  )}
                >
                  <SpaceGlyph space={space} />
                </button>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuItem
                  data-space-edit
                  onSelect={() => openSpaceEditor({ mode: "edit", space })}
                >
                  {t("editSpace")}
                </ContextMenuItem>
                <ContextMenuItem
                  disabled={index === 0}
                  onSelect={() => move(space, -1)}
                >
                  {t("moveLeft")}
                </ContextMenuItem>
                <ContextMenuItem
                  disabled={index === spaces.length - 1}
                  onSelect={() => move(space, 1)}
                >
                  {t("moveRight")}
                </ContextMenuItem>
                {!space.isDefault && (
                  <>
                    <ContextMenuSeparator />
                    <ContextMenuItem
                      data-space-delete-item
                      variant="destructive"
                      onSelect={() => confirmDeleteSpace(space)}
                    >
                      {t("deleteSpace")}
                    </ContextMenuItem>
                  </>
                )}
              </ContextMenuContent>
            </ContextMenu>
          )
        })}
        <button
          type="button"
          data-space-new
          title={t("newSpace")}
          aria-label={t("newSpace")}
          onClick={() => openSpaceEditor({ mode: "create" })}
          className={cn(
            DOT,
            "text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground"
          )}
        >
          <Plus className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
