"use client"

/**
 * The space bar at the foot of the sidebar: one dot per space of the server
 * (its emoji, else its color), a dashed dot for this window's untitled set,
 * and "+". A click shows that space in this window — or brings forward the
 * window that already shows it; a right click edits, deletes or moves it.
 * Hidden against a server without spaces.
 */

import { useMemo } from "react"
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
import { THEME_COLOR_PREVIEW } from "@/lib/theme-presets"
import { isThemeColor } from "@/lib/window-theme"
import type { Space } from "@/lib/spaces-api"
import { useSpacesStore, spaceOfTabSet } from "@/stores/spaces-store"
import { useTabStore } from "@/stores/tab-store"
import { switchWindowToSpace, switchWindowToTabSet } from "@/lib/space-switch"
import { currentWindowId, windowHomeScope } from "@/lib/workspace-window"
import {
  confirmDeleteSpace,
  openSpaceEditor,
} from "@/components/spaces/space-dialogs"
import { windowTabsKey } from "@/lib/tab-set-backend"

/** Whether this window's untitled set holds tabs (stored on this device). */
function looseSetHasTabs(): boolean {
  try {
    const raw = localStorage.getItem(windowTabsKey(windowHomeScope()))
    if (!raw) return false
    const parsed = JSON.parse(raw) as { items?: unknown }
    return Array.isArray(parsed?.items) && parsed.items.length > 0
  } catch {
    return false
  }
}

const DOT =
  "relative flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-[0.8125rem] leading-none outline-none transition-[transform,box-shadow] duration-100 hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring"

function SpaceGlyph({ space }: { space: Space }) {
  const color = isThemeColor(space.color)
    ? THEME_COLOR_PREVIEW[space.color]
    : null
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
    <div
      data-space-bar
      role="toolbar"
      aria-label={t("barLabel")}
      className="flex shrink-0 items-center gap-1 overflow-x-auto border-t border-sidebar-border px-2 py-1.5 [scrollbar-width:none]"
    >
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
                className={cn(
                  DOT,
                  active &&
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
  )
}
