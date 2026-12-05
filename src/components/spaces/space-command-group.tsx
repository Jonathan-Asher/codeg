"use client"

/**
 * ⌘K "Switch to space…": the server's spaces, in the palette's All tab, for a
 * query naming one of them (or asking for spaces at all). Picking one shows
 * it in this window, or brings forward the window that shows it.
 */

import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { Layers } from "lucide-react"
import { CommandGroup, CommandItem } from "@/components/ui/command"
import { useCurrentTabSet } from "@/hooks/use-current-tab-set"
import { spaceOfTabSet, useSpacesStore } from "@/stores/spaces-store"
import { THEME_COLOR_PREVIEW } from "@/lib/theme-presets"
import { isThemeColor } from "@/lib/window-theme"
import type { Space } from "@/lib/spaces-api"

/** The spaces a palette query asks for: by name, or all of them when it names
 *  spaces themselves (`keyword`, the localized word). */
export function spacesMatchingQuery(
  spaces: readonly Space[],
  query: string,
  keyword: string
): Space[] {
  const q = query.trim().toLocaleLowerCase()
  if (!q) return []
  const word = keyword.trim().toLocaleLowerCase()
  if (word && (word.startsWith(q) || q.startsWith(word))) return [...spaces]
  return spaces.filter((space) => space.name.toLocaleLowerCase().includes(q))
}

export function SpaceCommandGroup({
  query,
  onPicked,
}: {
  query: string
  onPicked: () => void
}) {
  const t = useTranslations("Spaces")
  const supported = useSpacesStore((s) => s.supported)
  const spaces = useSpacesStore((s) => s.spaces)
  const tabSet = useCurrentTabSet()
  if (supported !== true || spaces.length < 2) return null
  const shown = spaceOfTabSet(spaces, tabSet)
  const matches = spacesMatchingQuery(spaces, query, t("keyword")).filter(
    (space) => space.id !== shown?.id
  )
  if (matches.length === 0) return null
  return (
    <CommandGroup heading={t("paletteHeading")}>
      {matches.map((space) => (
        <CommandItem
          key={space.id}
          value={`space:${space.id}`}
          data-space-command={space.id}
          onSelect={() => {
            onPicked()
            // Loaded on use: the palette itself stays clear of the tab store.
            void import("@/lib/space-switch")
              .then(({ switchWindowToSpace }) => switchWindowToSpace(space))
              .then((outcome) => {
                if (outcome.kind === "elsewhere" && !outcome.focused) {
                  toast(t("openElsewhere", { name: space.name }))
                }
              })
          }}
        >
          {space.icon ? (
            <span aria-hidden="true" className="w-4 shrink-0 text-center">
              {space.icon}
            </span>
          ) : (
            <Layers
              className="size-4 shrink-0"
              style={
                isThemeColor(space.color)
                  ? { color: THEME_COLOR_PREVIEW[space.color] }
                  : undefined
              }
            />
          )}
          <span className="flex-1 truncate">
            {t("switchToSpace", { name: space.name })}
          </span>
        </CommandItem>
      ))}
    </CommandGroup>
  )
}
