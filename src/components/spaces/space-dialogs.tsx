"use client"

/**
 * The space editor (new space, edit a space, save an untitled window as a
 * space) and the delete confirmation. One host per workspace window; the
 * space bar, the command palette and the menus open them through
 * `openSpaceEditor` / `confirmDeleteSpace`.
 */

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { create } from "zustand"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Input } from "@/components/ui/input"
import { useImeGuard } from "@/hooks/use-ime-guard"
import { cn } from "@/lib/utils"
import {
  THEME_COLOR_PREVIEW,
  THEME_COLORS,
  type ThemeColor,
} from "@/lib/theme-presets"
import { isThemeColor } from "@/lib/window-theme"
import { listSpaceTabs, type Space } from "@/lib/spaces-api"
import { useSpacesStore } from "@/stores/spaces-store"
import { useTabStore } from "@/stores/tab-store"
import {
  leaveDeletedSpace,
  saveWindowAsSpace,
  switchWindowToSpace,
} from "@/lib/space-switch"
import { useCurrentTabSet } from "@/hooks/use-current-tab-set"

export type SpaceEditorRequest =
  | { mode: "create" }
  | { mode: "edit"; space: Space }
  /** This window's untitled set becomes a space. */
  | { mode: "saveWindow" }

interface SpaceDialogsState {
  editor: SpaceEditorRequest | null
  /** Bumped on every open: the editor's fields start over each time. */
  editorOpenCount: number
  deleting: Space | null
}

const useSpaceDialogs = create<SpaceDialogsState>(() => ({
  editor: null,
  editorOpenCount: 0,
  deleting: null,
}))

export function openSpaceEditor(request: SpaceEditorRequest): void {
  useSpaceDialogs.setState((state) => ({
    editor: request,
    editorOpenCount: state.editorOpenCount + 1,
  }))
}

export function confirmDeleteSpace(space: Space): void {
  if (space.isDefault) return
  useSpaceDialogs.setState({ deleting: space })
}

/** A few to pick from; any emoji can be typed. */
const SUGGESTED_ICONS = [
  "🚀",
  "🧪",
  "🛠️",
  "📦",
  "💼",
  "🎨",
  "📚",
  "🔥",
  "🌱",
  "⭐",
  "🧭",
  "🏠",
]

/** The first grapheme of what was typed: one emoji (flags, skin tones and
 *  joined sequences included), or one letter. */
export function firstGrapheme(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ""
  const Segmenter = (
    Intl as unknown as {
      Segmenter?: new (
        locale?: string,
        options?: { granularity: "grapheme" }
      ) => { segment: (s: string) => Iterable<{ segment: string }> }
    }
  ).Segmenter
  if (Segmenter) {
    for (const part of new Segmenter(undefined, {
      granularity: "grapheme",
    }).segment(trimmed)) {
      return part.segment
    }
  }
  return Array.from(trimmed)[0] ?? ""
}

function SpaceEditorDialog() {
  const request = useSpaceDialogs((s) => s.editor)
  const openCount = useSpaceDialogs((s) => s.editorOpenCount)
  const close = () => useSpaceDialogs.setState({ editor: null })
  return (
    <Dialog
      open={request != null}
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      {request && (
        <SpaceEditorForm key={openCount} request={request} onClose={close} />
      )}
    </Dialog>
  )
}

function SpaceEditorForm({
  request,
  onClose: close,
}: {
  request: SpaceEditorRequest
  onClose: () => void
}) {
  const t = useTranslations("Spaces")
  const ime = useImeGuard()
  const editing = request.mode === "edit" ? request.space : null
  const [name, setName] = useState(editing?.name ?? "")
  const editingColor = editing?.color
  const [color, setColor] = useState<ThemeColor | null>(
    isThemeColor(editingColor) ? editingColor : null
  )
  const [icon, setIcon] = useState(editing?.icon ?? "")
  const [busy, setBusy] = useState(false)
  const trimmed = name.trim()

  const submit = async () => {
    if (!trimmed || busy) return
    setBusy(true)
    const emoji = firstGrapheme(icon)
    try {
      if (request.mode === "edit") {
        await useSpacesStore.getState().update({
          id: request.space.id,
          name: trimmed,
          color: color ?? "",
          icon: emoji,
        })
      } else if (request.mode === "saveWindow") {
        await saveWindowAsSpace({
          name: trimmed,
          color,
          icon: emoji || null,
        })
      } else {
        const space = await useSpacesStore.getState().create({
          name: trimmed,
          color,
          icon: emoji || null,
        })
        await switchWindowToSpace(space)
      }
      close()
    } catch (err) {
      console.error("[spaces] saving the space failed:", err)
      toast.error(t("saveFailed"))
      setBusy(false)
    }
  }

  const title =
    request.mode === "edit"
      ? t("editTitle")
      : request.mode === "saveWindow"
        ? t("saveWindowTitle")
        : t("createTitle")

  return (
    <DialogContent className="sm:max-w-[26rem]" data-space-editor>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
      </DialogHeader>
      <div className="flex flex-col gap-4">
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="text-muted-foreground">{t("nameLabel")}</span>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            {...ime.props}
            onKeyDown={(e) => {
              if (ime.isComposing(e)) return
              if (e.key === "Enter") void submit()
            }}
            placeholder={t("namePlaceholder")}
            maxLength={60}
            autoFocus
            data-space-name-input
          />
        </label>
        <div className="flex flex-col gap-1.5 text-sm">
          <span className="text-muted-foreground">{t("colorLabel")}</span>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-label={t("noColor")}
              title={t("noColor")}
              aria-pressed={color == null}
              onClick={() => setColor(null)}
              className={cn(
                "flex size-6 items-center justify-center rounded-full border border-dashed border-muted-foreground/50 text-[0.625rem] text-muted-foreground",
                "outline-none ring-offset-2 ring-offset-background",
                color == null && "ring-2 ring-foreground/60"
              )}
            >
              ∅
            </button>
            {THEME_COLORS.map((option) => (
              <button
                key={option}
                type="button"
                aria-label={option}
                title={option}
                aria-pressed={color === option}
                data-space-color={option}
                onClick={() => setColor(option)}
                className={cn(
                  "size-6 rounded-full outline-none ring-offset-2 ring-offset-background",
                  "transition-transform duration-100 hover:scale-110",
                  color === option && "ring-2 ring-foreground/60"
                )}
                style={{ backgroundColor: THEME_COLOR_PREVIEW[option] }}
              />
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-1.5 text-sm">
          <span className="text-muted-foreground">{t("iconLabel")}</span>
          <div className="flex flex-wrap items-center gap-1">
            <Input
              value={icon}
              onChange={(e) => setIcon(e.target.value)}
              {...ime.props}
              placeholder={t("iconPlaceholder")}
              className="h-8 w-20 text-center"
              maxLength={16}
              aria-label={t("iconLabel")}
            />
            {SUGGESTED_ICONS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                onClick={() => setIcon(emoji)}
                aria-pressed={firstGrapheme(icon) === emoji}
                className={cn(
                  "flex size-7 items-center justify-center rounded-md text-base hover:bg-accent",
                  firstGrapheme(icon) === emoji && "bg-accent"
                )}
              >
                {emoji}
              </button>
            ))}
            {icon && (
              <button
                type="button"
                onClick={() => setIcon("")}
                className="h-7 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent"
              >
                {t("noIcon")}
              </button>
            )}
          </div>
        </div>
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={close}>
          {t("cancel")}
        </Button>
        <Button
          onClick={() => void submit()}
          disabled={!trimmed || busy}
          data-space-editor-submit
        >
          {request.mode === "edit" ? t("save") : t("create")}
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}

function SpaceDeleteDialog() {
  const t = useTranslations("Spaces")
  const space = useSpaceDialogs((s) => s.deleting)
  // A space on screen counts its tabs here; another is asked for its set.
  const tabSet = useCurrentTabSet()
  const shownHere =
    space != null && tabSet.kind === "space" && tabSet.spaceId === space.id
  const localCount = useTabStore((s) =>
    shownHere ? s.rawTabs.filter((tab) => tab.conversationId != null).length : 0
  )
  const [fetched, setFetched] = useState<{
    spaceId: number
    count: number
  } | null>(null)

  useEffect(() => {
    if (!space || shownHere) return
    let live = true
    listSpaceTabs(space.id)
      .then((snapshot) => {
        if (live)
          setFetched({ spaceId: space.id, count: snapshot.items.length })
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [space, shownHere])

  const count = shownHere
    ? localCount
    : fetched != null && fetched.spaceId === space?.id
      ? fetched.count
      : null

  const close = () => useSpaceDialogs.setState({ deleting: null })

  const confirm = async () => {
    if (!space) return
    close()
    try {
      await useSpacesStore.getState().remove(space.id)
      await leaveDeletedSpace(space.id)
    } catch (err) {
      console.error("[spaces] deleting the space failed:", err)
      toast.error(t("deleteFailed"))
    }
  }

  return (
    <AlertDialog
      open={space != null}
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <AlertDialogContent data-space-delete>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t("deleteTitle", { name: space?.name ?? "" })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {count == null
              ? t("deleteDescriptionUnknown")
              : t("deleteDescription", { count })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => void confirm()}
            data-space-delete-confirm
          >
            {t("delete")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export function SpaceDialogsHost() {
  return (
    <>
      <SpaceEditorDialog />
      <SpaceDeleteDialog />
    </>
  )
}

/** Test-only. */
export function __resetSpaceDialogsForTests(): void {
  useSpaceDialogs.setState({ editor: null, editorOpenCount: 0, deleting: null })
}
