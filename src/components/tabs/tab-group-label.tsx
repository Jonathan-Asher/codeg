"use client"

import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import { useTranslations } from "next-intl"
import { cn } from "@/lib/utils"
import {
  MANUAL_GROUP_COLORS,
  manualGroupTintVars,
  type ManualGroupColor,
} from "@/lib/manual-tab-groups"
import { AttentionCountBadge } from "@/components/conversations/attention-count-badge"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"

interface TabGroupLabelProps {
  /** Its slot on the strip (`data-strip-slot`). */
  slotKey: string
  runKey: string
  label: string
  count: number
  /** Tabs of the group waiting on the user: a chip, so a folded group still
   *  says so. Zero shows nothing. */
  attentionCount?: number
  collapsed: boolean
  /** Tint vars for the group color; undefined = neutral chip. Stable. */
  accentStyle: CSSProperties | undefined
  adjacentActive?: "before" | "after"
  /** More than one group is shown, so moving this one means something. */
  movable: boolean
  /** The keyboard enters the strip here (roving tab index). */
  focusable?: boolean
  onToggle: (runKey: string) => void
}

/**
 * An automatic group's label in the tab strip (by work folder or status). A
 * click folds the group to its label (and back); dragging the label moves the
 * whole group (the strip's drag, `use-strip-drag`).
 */
export const TabGroupLabel = memo(function TabGroupLabel({
  slotKey,
  runKey,
  label,
  count,
  attentionCount = 0,
  collapsed,
  accentStyle,
  adjacentActive,
  movable,
  focusable = false,
  onToggle,
}: TabGroupLabelProps) {
  const t = useTranslations("Folder.tabs")
  const tSidebar = useTranslations("Folder.sidebar")
  const name = t(collapsed ? "expandGroup" : "collapseGroup", {
    name: label,
    count,
  })
  const title = movable
    ? `${label} · ${count}\n${t("dragGroupHint")}`
    : `${label} · ${count}`

  return (
    <div
      data-strip-slot={slotKey}
      data-tab-group-label={runKey}
      data-adjacent-active={adjacentActive}
      // Sits in the tabs' flex line and carries the strip's bottom hairline
      // like they do; `relative` anchors the inset-baseline pseudo-element
      // used next to the active tab.
      className={cn(
        "relative flex h-full shrink-0 items-center pl-1.5 pr-1 pb-1.5 select-none ws-strip-line",
        movable && "cursor-grab active:cursor-grabbing"
      )}
    >
      <button
        type="button"
        data-tab-group-toggle={runKey}
        aria-expanded={!collapsed}
        aria-label={name}
        tabIndex={focusable ? 0 : -1}
        onClick={() => onToggle(runKey)}
        className={cn(
          "flex max-w-[9rem] items-center gap-1 rounded-md px-1.5 py-0.5 text-[0.6875rem] leading-none font-medium transition-opacity outline-none hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring/60",
          movable && "cursor-[inherit]",
          accentStyle
            ? "folder-title-tint bg-current/10"
            : "bg-muted text-muted-foreground"
        )}
        style={accentStyle}
        title={title}
      >
        {collapsed ? (
          <ChevronRight aria-hidden className="h-3 w-3 shrink-0" />
        ) : (
          <ChevronDown aria-hidden className="h-3 w-3 shrink-0" />
        )}
        <span className="truncate">{label}</span>
        <span className="tabular-nums opacity-60">{count}</span>
        <AttentionCountBadge
          count={attentionCount}
          label={tSidebar("attentionCountBadge", { count: attentionCount })}
        />
      </button>
    </div>
  )
})

/** What a user's group chip does, shared by every chip of a strip (stable). */
export interface ManualGroupChipActions {
  onToggle: (groupId: string) => void
  onStartRename: (groupId: string) => void
  onRename: (groupId: string, name: string) => void
  onEndRename: () => void
  onColor: (groupId: string, color: ManualGroupColor) => void
  onMove: (groupId: string, direction: -1 | 1) => void
  onUngroup: (groupId: string) => void
  onClose: (groupId: string) => void
}

interface ManualGroupChipProps {
  slotKey: string
  runKey: string
  groupId: string
  name: string
  color: ManualGroupColor
  count: number
  attentionCount?: number
  collapsed: boolean
  adjacentActive?: "before" | "after"
  focusable?: boolean
  /** The name is being edited in place (a new group, or "Rename"). */
  editing: boolean
  canMoveLeft: boolean
  canMoveRight: boolean
  actions: ManualGroupChipActions
}

/**
 * One of the user's tab groups on the strip, as in a browser: a chip in the
 * group's color ahead of its tabs (with its name, or just the color when it
 * has none). A click folds the group (and back); its menu (right click, or
 * the menu key / Shift+F10 on the focused chip) renames, recolors, moves,
 * ungroups or closes it; dragging it moves the whole group.
 */
export const ManualGroupChip = memo(function ManualGroupChip({
  slotKey,
  runKey,
  groupId,
  name,
  color,
  count,
  attentionCount = 0,
  collapsed,
  adjacentActive,
  focusable = false,
  editing,
  canMoveLeft,
  canMoveRight,
  actions,
}: ManualGroupChipProps) {
  const t = useTranslations("Folder.tabs")
  const tSidebar = useTranslations("Folder.sidebar")
  const tint = manualGroupTintVars(color)
  const renamingRef = useRef(false)
  const shownName = name || t("unnamedGroup")
  const ariaName = t(collapsed ? "expandGroup" : "collapseGroup", {
    name: shownName,
    count,
  })

  return (
    <div
      data-strip-slot={slotKey}
      data-tab-group-label={runKey}
      data-manual-group-chip={groupId}
      data-adjacent-active={adjacentActive}
      className="relative flex h-full shrink-0 cursor-grab items-center pr-1 pl-1.5 pb-1.5 select-none ws-strip-line active:cursor-grabbing"
    >
      {editing ? (
        <GroupNameInput
          initial={name}
          tint={tint}
          onDone={(next) => {
            if (next != null) actions.onRename(groupId, next)
            actions.onEndRename()
          }}
        />
      ) : (
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button
              type="button"
              data-tab-group-toggle={runKey}
              aria-expanded={!collapsed}
              aria-label={ariaName}
              tabIndex={focusable ? 0 : -1}
              onClick={() => actions.onToggle(groupId)}
              onDoubleClick={() => actions.onStartRename(groupId)}
              title={`${shownName} · ${count}\n${t("groupChipHint")}`}
              className={cn(
                "manual-group-chip flex h-5 max-w-[10rem] cursor-[inherit] items-center gap-1 rounded-md px-1.5 text-[0.6875rem] leading-none font-semibold outline-none transition-opacity hover:opacity-85 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-offset-1",
                // No name: a dot of the color (a count beside it while
                // folded).
                !name &&
                  !collapsed &&
                  "size-3 min-w-3 justify-center rounded-full px-0"
              )}
              style={tint}
            >
              {name ? <span className="truncate">{name}</span> : null}
              {collapsed ? (
                <span className="tabular-nums opacity-80">{count}</span>
              ) : null}
              <AttentionCountBadge
                count={collapsed ? attentionCount : 0}
                label={tSidebar("attentionCountBadge", {
                  count: attentionCount,
                })}
              />
            </button>
          </ContextMenuTrigger>
          <ContextMenuContent
            data-manual-group-menu={groupId}
            // Renaming happens in place of the chip: focus goes to the name
            // field, not back to the chip the menu came from.
            onCloseAutoFocus={(event) => {
              if (!renamingRef.current) return
              renamingRef.current = false
              event.preventDefault()
            }}
          >
            <ContextMenuItem
              data-group-rename
              onSelect={() => {
                renamingRef.current = true
                actions.onStartRename(groupId)
              }}
            >
              {t("groupRename")}
            </ContextMenuItem>
            <ContextMenuSub>
              <ContextMenuSubTrigger data-group-color-menu>
                {t("groupColor")}
              </ContextMenuSubTrigger>
              <ContextMenuSubContent>
                <ContextMenuRadioGroup
                  value={color}
                  onValueChange={(value) =>
                    actions.onColor(groupId, value as ManualGroupColor)
                  }
                >
                  {MANUAL_GROUP_COLORS.map((option) => (
                    <ContextMenuRadioItem
                      key={option}
                      value={option}
                      data-group-color={option}
                    >
                      <span
                        aria-hidden
                        className="manual-group-chip size-3 shrink-0 rounded-full"
                        style={manualGroupTintVars(option)}
                      />
                      {t(`groupColors.${option}`)}
                    </ContextMenuRadioItem>
                  ))}
                </ContextMenuRadioGroup>
              </ContextMenuSubContent>
            </ContextMenuSub>
            <ContextMenuItem
              data-group-collapse
              onSelect={() => actions.onToggle(groupId)}
            >
              {collapsed ? t("groupExpand") : t("groupCollapse")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
              data-group-move-left
              disabled={!canMoveLeft}
              onSelect={() => actions.onMove(groupId, -1)}
            >
              {t("groupMoveLeft")}
            </ContextMenuItem>
            <ContextMenuItem
              data-group-move-right
              disabled={!canMoveRight}
              onSelect={() => actions.onMove(groupId, 1)}
            >
              {t("groupMoveRight")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
              data-group-ungroup
              onSelect={() => actions.onUngroup(groupId)}
            >
              {t("groupUngroup")}
            </ContextMenuItem>
            <ContextMenuItem
              data-group-close
              onSelect={() => actions.onClose(groupId)}
            >
              {t("groupClose")}
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )}
    </div>
  )
})

/** The group's name, edited in place of its chip: Enter or leaving the field
 *  keeps it, Escape puts the old one back. */
function GroupNameInput({
  initial,
  tint,
  onDone,
}: {
  initial: string
  tint: CSSProperties
  onDone: (name: string | null) => void
}) {
  const t = useTranslations("Folder.tabs")
  const [value, setValue] = useState(initial)
  const doneRef = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)
  // When the field took the focus: a blur right after is the menu that asked
  // for it settling, not the user leaving.
  const focusedAtRef = useRef(0)
  useEffect(() => {
    const id = window.setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
      focusedAtRef.current = performance.now()
    }, 0)
    return () => window.clearTimeout(id)
  }, [])
  const finish = useCallback(
    (name: string | null) => {
      if (doneRef.current) return
      doneRef.current = true
      onDone(name)
    },
    [onDone]
  )
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation()
    if (event.key === "Enter") {
      event.preventDefault()
      finish(value)
    } else if (event.key === "Escape") {
      event.preventDefault()
      finish(null)
    }
  }
  return (
    <span
      className="manual-group-chip flex h-5 items-center rounded-md px-1"
      style={tint}
    >
      <input
        ref={inputRef}
        data-group-name-input
        aria-label={t("groupNameLabel")}
        placeholder={t("groupNamePlaceholder")}
        value={value}
        maxLength={60}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => {
          if (performance.now() - focusedAtRef.current < 250) {
            window.setTimeout(() => inputRef.current?.focus(), 0)
            return
          }
          finish(value)
        }}
        className="w-28 bg-transparent text-[0.6875rem] font-semibold leading-none text-inherit outline-none placeholder:text-current placeholder:opacity-60"
      />
    </span>
  )
}
