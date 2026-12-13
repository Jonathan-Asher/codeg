"use client"

import { memo, useCallback, useState } from "react"
import {
  Archive,
  ArchiveRestore,
  AudioLines,
  ChevronRight,
  Circle,
  EllipsisVertical,
  FolderInput,
  Info,
  MicOff,
  MoveHorizontal,
  Pencil,
  PhoneOff,
  Pin,
  PinOff,
  Split,
  SquarePen,
  Trash2,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { useImeGuard } from "@/hooks/use-ime-guard"
import {
  useForkBlockLabel,
  useForkConversation,
} from "@/hooks/use-fork-conversation"
import {
  conversationForkBlock,
  type ConversationForkBlock,
} from "@/lib/fork-conversation"
import {
  deleteConversation,
  updateConversationPinned,
  updateConversationStatus,
  updateConversationTitle,
} from "@/lib/api"
import { formatConversationTitle } from "@/lib/conversation-title"
import { toErrorMessage } from "@/lib/app-error"
import { setTalkMode } from "@/lib/talk-mode"
import { ConversationHeaderFolderPicker } from "@/components/chat/conversation-context-bar"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabActions } from "@/contexts/tab-context"
import { getRuntimeSession } from "@/stores/conversation-runtime-store"
import type { ConversationStatus, DbConversationSummary } from "@/lib/types"
import { STATUS_ORDER } from "@/lib/types"
import { ConversationStatusDot } from "@/components/conversations/conversation-status-dot"
import { TalkBadge } from "@/components/conversations/talk-badge"
import { ArchivedBadge } from "@/components/conversations/archived-badge"
import { useSessionActionHandlers } from "@/hooks/use-session-action-handlers"
import { useSessionColumnWidth } from "@/hooks/use-appearance"
import { useSessionColumnWidthLabel } from "@/hooks/use-session-column-width-label"
import {
  SESSION_COLUMN_WIDTH_PRESETS,
  isSessionColumnWidthPreset,
} from "@/lib/session-column-width"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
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
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  resolveActiveSessionDetails,
  type ActiveSessionDetails,
} from "./active-session-details"
import { LimitPauseHeaderBadge } from "./limit-pause"
import { HistoryRefreshingIndicator } from "./history-refreshing-indicator"
import { SessionDetailsDialog } from "./session-details-dialog"
import { useOptionalConnectionStore } from "@/contexts/acp-connection-contexts"
import { readLiveSessionModel } from "@/hooks/use-connection-status"
import {
  MoveToProjectDialog,
  canMoveToProject,
  type MoveToProjectTarget,
} from "./move-to-project-dialog"
import { useTalkMenu } from "@/components/talk-voice/use-talk-menu"
import { ConversationHeaderTags } from "./conversation-tag-picker"
import { useIsMobile } from "@/hooks/use-mobile"
import { ContinueInAgentMenuItem } from "./continue-in-agent-menu-item"

interface ConversationDetailHeaderProps {
  tabId: string
  /** Persisted DB id — null for an unsaved draft (rename / pin / status /
   *  details / delete disabled until the first send persists the row). */
  conversationId: number | null
  /** Virtual runtime key a new conversation streams under before it reconciles
   *  to `conversationId`; used to resolve live session details. */
  runtimeConversationId: number | null
  folderId: number
  folderPath: string | undefined
  title: string
  status: ConversationStatus | undefined
}

/**
 * Conversation detail header (desktop only): the owning folder name + the
 * conversation title on the left; an overflow (⋯) menu on the right. A single
 * instance renders fixed above the tile scroll area, scoped to the ACTIVE
 * conversation, so it never scrolls horizontally when many conversations are
 * tiled.
 *
 * The ⋯ menu mirrors the sidebar conversation card's right-click menu (new /
 * rename / fork / pin / Talk mode / details / status / delete) so the two
 * entry points stay consistent, wired to the same APIs. It also carries
 * Session width, the device-wide column width from Settings → Appearance, so
 * it can be switched from the conversation it is seen in. Subscriptions are
 * kept narrow — a primitive `pinned_at != null` boolean — so the header never
 * re-renders on streaming tokens; details data is read on demand at click time
 * via `getRuntimeSession` / store `getState`.
 */
export const ConversationDetailHeader = memo(function ConversationDetailHeader({
  tabId,
  conversationId,
  runtimeConversationId,
  folderId,
  folderPath,
  title,
  status,
}: ConversationDetailHeaderProps) {
  const t = useTranslations("Folder.conversationCard")
  const ime = useImeGuard()
  const tConv = useTranslations("Folder.conversation")
  const tStatus = useTranslations("Folder.statusLabels")
  const tDetails = useTranslations("Folder.sessionDetails")
  const tWidth = useTranslations("AppearanceSettings.sessionWidth")
  const tMove = useTranslations("Folder.moveSession")
  // Device-wide, not per conversation: the same width as Settings → Appearance.
  const { sessionColumnWidth, setSessionColumnWidth } = useSessionColumnWidth()
  const sessionWidthLabel = useSessionColumnWidthLabel()
  const { closeTab, openNewConversationTab } = useTabActions()
  const updateConversationLocal = useAppWorkspaceStore(
    (s) => s.updateConversationLocal
  )
  const refreshConversations = useAppWorkspaceStore(
    (s) => s.refreshConversations
  )
  // A brand-new (draft-origin) conversation keeps streaming under its virtual
  // runtime key even after it persists — its DB row exists, but the live
  // session (detail/turns) stays keyed by `runtimeConversationId`. So details
  // must target that key; the runtime store resolves the fetchable DB id from
  // it. Rename/pin/status/delete act on `conversationId` (the DB row).
  const runtimeId = runtimeConversationId ?? conversationId
  // Narrow reactive read: a primitive-derived boolean that doesn't change on
  // streaming tokens, so the header stays inert mid-turn.
  const isPinned = useAppWorkspaceStore(
    (s) =>
      conversationId != null &&
      (s.conversations.find((c) => c.id === conversationId)?.pinned_at ??
        null) != null
  )
  // Archived (opened from search or a link): a badge by the title, and the
  // menu offers Unarchive.
  const isArchived = useAppWorkspaceStore(
    (s) =>
      conversationId != null &&
      (s.conversations.find((c) => c.id === conversationId)?.archived_at ??
        null) != null
  )
  const { onToggleArchive } = useSessionActionHandlers()
  // Talk mode, held from the phone: a badge by the title while it is on.
  const isTalk = useAppWorkspaceStore(
    (s) =>
      conversationId != null &&
      s.conversations.find((c) => c.id === conversationId)?.talk_mode === true
  )
  // A delegation sub-session is driven by its parent: no "turn on" there
  // (only "turn off", should one be on), as in the sidebar's menu.
  const isSubsession = useAppWorkspaceStore(
    (s) =>
      conversationId != null &&
      s.conversations.find((c) => c.id === conversationId)?.parent_id != null
  )
  const talkMenu = useTalkMenu(conversationId, isTalk)
  const tTalk = useTranslations("TalkVoice")
  // Tags: offered only on a ROOT conversation of the sidebar list — the same
  // rows the sidebar lets you tag (a sub-session opened in a tab is not one).
  // Both reads are narrow: a boolean, and the row's own `tag_ids` array, whose
  // reference only changes when its tags do.
  const taggable = useAppWorkspaceStore(
    (s) =>
      conversationId != null &&
      s.conversations.some((c) => c.id === conversationId)
  )
  const tagIds = useAppWorkspaceStore((s) =>
    conversationId == null
      ? undefined
      : s.conversations.find((c) => c.id === conversationId)?.tag_ids
  )
  const gitBranch = useAppWorkspaceStore((s) =>
    conversationId == null
      ? null
      : (s.conversations.find((c) => c.id === conversationId)?.git_branch ??
        null)
  )
  const isMobile = useIsMobile()

  const [details, setDetails] = useState<ActiveSessionDetails | null>(null)
  // Snapshot the action target when a dialog OPENS. The header is a SINGLE
  // instance reused across active tabs (see conversation-detail-panel), and the
  // global tab-switch / close-tab shortcuts still fire while a dialog is open —
  // so a rename/delete confirm must act on the conversation the dialog was
  // opened for, not whatever happens to be active at confirm time.
  const [renameTarget, setRenameTarget] = useState<{
    id: number
    title: string
  } | null>(null)
  const [renameValue, setRenameValue] = useState("")
  const [deleteTarget, setDeleteTarget] = useState<{
    id: number
    tabId: string
    title: string
  } | null>(null)

  // "Fork": its target and why it can't run, snapshotted when the menu opens
  // (the header follows the active tab; see the dialog targets above).
  const forkConversation = useForkConversation()
  const forkBlockLabel = useForkBlockLabel()
  const [forkTarget, setForkTarget] = useState<DbConversationSummary | null>(
    null
  )
  const forkBlock: ConversationForkBlock | null = forkTarget
    ? conversationForkBlock(forkTarget)
    : "no_reply"

  const handleMenuOpenChange = useCallback(
    (open: boolean) => {
      if (!open) return
      setForkTarget(
        conversationId == null
          ? null
          : (useAppWorkspaceStore
              .getState()
              .conversations.find((c) => c.id === conversationId) ?? null)
      )
    },
    [conversationId]
  )

  const handleFork = useCallback(() => {
    if (forkTarget) forkConversation(forkTarget)
  }, [forkTarget, forkConversation])

  // "Move to project…": its target is the row snapshotted when the menu
  // opened (`forkTarget`), kept while the dialog is up so a tab switch under
  // it cannot change which session moves.
  const [moveTarget, setMoveTarget] = useState<MoveToProjectTarget | null>(null)

  const persisted = conversationId != null
  const displayTitle =
    formatConversationTitle(title) || t("untitledConversation")

  const handleTogglePin = useCallback(() => {
    if (conversationId == null) return
    const next = !isPinned
    // Optimistic: instantly reorder the sidebar row; the upsert echo reconciles
    // the server `pinned_at` (mirrors sidebar card handleTogglePin).
    updateConversationLocal(conversationId, {
      pinned_at: next ? new Date().toISOString() : null,
      pin_order: null,
    })
    updateConversationPinned(conversationId, next).catch((err) => {
      console.error("[ConversationDetailHeader] toggle pin:", err)
    })
  }, [conversationId, isPinned, updateConversationLocal])

  const handleToggleTalk = useCallback(() => {
    if (conversationId == null) return
    // Optimistic, and put back if the backend refuses (see `lib/talk-mode`).
    setTalkMode(conversationId, !isTalk).catch((err) => {
      toast.error(t("talkToggleFailed", { message: toErrorMessage(err) }))
    })
  }, [conversationId, isTalk, t])

  const handleNewConversation = useCallback(() => {
    if (!folderPath) return
    // Keep the active agent when the folder has no pinned default (matches the
    // panel's right-click "new conversation").
    openNewConversationTab(folderId, folderPath, { inheritFromActive: true })
  }, [folderId, folderPath, openNewConversationTab])

  const handleRenameOpen = useCallback(() => {
    if (conversationId == null) return
    setRenameValue(title || "")
    setRenameTarget({ id: conversationId, title })
  }, [conversationId, title])

  const handleRenameConfirm = useCallback(async () => {
    if (renameTarget == null) return
    const trimmed = renameValue.trim()
    if (trimmed && trimmed !== renameTarget.title) {
      try {
        await updateConversationTitle(renameTarget.id, trimmed)
        refreshConversations()
      } catch (err) {
        console.error("[ConversationDetailHeader] rename:", err)
      }
    }
    setRenameTarget(null)
  }, [renameTarget, renameValue, refreshConversations])

  const handleStatusChange = useCallback(
    (next: ConversationStatus) => {
      if (conversationId == null) return
      // Optimistic local patch, then persist (mirrors sidebar handleStatusChange).
      updateConversationLocal(conversationId, { status: next })
      updateConversationStatus(conversationId, next).catch((err) => {
        console.error("[ConversationDetailHeader] status change:", err)
      })
    },
    [conversationId, updateConversationLocal]
  )

  const handleDeleteOpen = useCallback(() => {
    if (conversationId == null) return
    setDeleteTarget({ id: conversationId, tabId, title: displayTitle })
  }, [conversationId, tabId, displayTitle])

  const handleDeleteConfirm = useCallback(async () => {
    if (deleteTarget == null) return
    try {
      await deleteConversation(deleteTarget.id)
      // The deleted conversation is gone — close its tab and refresh the list.
      // Not recorded for reopen: there is no longer a conversation to reopen.
      closeTab(deleteTarget.tabId, { recordForReopen: false })
      refreshConversations()
    } catch (err) {
      console.error("[ConversationDetailHeader] delete:", err)
    }
    setDeleteTarget(null)
  }, [deleteTarget, closeTab, refreshConversations])

  const connectionStore = useOptionalConnectionStore()
  const handleOpenDetails = useCallback(() => {
    // Resolve on demand (no reactive whole-session subscription) via the same
    // helper the panel uses; `runtimeId` covers the virtual-key case.
    if (runtimeId == null) return
    const session = getRuntimeSession(runtimeId)
    const conversations = useAppWorkspaceStore.getState().conversations
    const resolved = resolveActiveSessionDetails(
      {
        conversationId,
        runtimeConversationId: runtimeConversationId ?? undefined,
      },
      (id) => (id === runtimeId ? session : null),
      conversations,
      connectionStore ? readLiveSessionModel(connectionStore, tabId) : null
    )
    if (!resolved.summary) return
    setDetails(resolved)
  }, [conversationId, runtimeConversationId, runtimeId, connectionStore, tabId])

  return (
    // Transparent (no surface class): the title header reads as part of the
    // message canvas below it rather than as a frosted chrome band. With a
    // workspace background image on, the tab strip above it is transparent too,
    // so the whole top of the column reveals the canvas.
    <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border/50 px-3">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        {/* Folder selector — replaces the old folder-name breadcrumb. Switches
            folders for a draft; a static chip for a bound conversation. */}
        <ConversationHeaderFolderPicker tabId={tabId} />
        <ChevronRight
          className="h-3.5 w-3.5 shrink-0 text-muted-foreground/50"
          aria-hidden
        />
        {/* The title takes the ellipsis, so the folder crumb on the left stays
            fully visible — but grows only as far as its own text
            (`max-w-max`), so the tags follow it instead of the far edge. */}
        <span
          className="min-w-0 max-w-max flex-1 truncate text-sm text-foreground/90"
          title={title}
        >
          {displayTitle}
        </span>
        {isArchived ? <ArchivedBadge /> : null}
        {isTalk ? <TalkBadge /> : null}
        {/* Paused (or stopped) on a usage limit: said here too, so the
            state shows whichever surface the user looks at. */}
        <LimitPauseHeaderBadge conversationId={conversationId} />
        {runtimeId != null && (
          <HistoryRefreshingIndicator conversationId={runtimeId} />
        )}
        {/* Capped at half the row so a long tag list squeezes its own chips
            (they truncate) before it squeezes the title. */}
        {taggable && conversationId != null ? (
          <div className="flex max-w-[50%] min-w-0 shrink items-center">
            <ConversationHeaderTags
              conversationId={conversationId}
              folderId={folderId}
              tagIds={tagIds}
              gitBranch={gitBranch}
              max={isMobile ? 1 : 3}
            />
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center">
        <DropdownMenu onOpenChange={handleMenuOpenChange}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground/60 transition-colors hover:text-foreground"
              aria-label={tConv("moreActions")}
              title={tConv("moreActions")}
            >
              <EllipsisVertical className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              disabled={!folderPath}
              onSelect={handleNewConversation}
            >
              <SquarePen className="h-4 w-4" />
              {t("newConversation")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={!persisted} onSelect={handleRenameOpen}>
              <Pencil className="h-4 w-4" />
              {t("rename")}
            </DropdownMenuItem>
            {/* As in the sidebar's menu: a disabled item takes no pointer,
                so its wrapper carries the reason. */}
            {forkBlock ? (
              <div title={forkBlockLabel(forkBlock)}>
                <DropdownMenuItem disabled>
                  <Split className="h-4 w-4" />
                  {t("fork")}
                </DropdownMenuItem>
              </div>
            ) : (
              <DropdownMenuItem onSelect={handleFork}>
                <Split className="h-4 w-4" />
                {t("fork")}
              </DropdownMenuItem>
            )}
            {/* Another project, with the agent's files where it keys them
                by folder (as in the sidebar's menu). */}
            {forkTarget && canMoveToProject(forkTarget) && (
              <DropdownMenuItem onSelect={() => setMoveTarget(forkTarget)}>
                <FolderInput className="h-4 w-4" />
                {tMove("menuLabel")}
              </DropdownMenuItem>
            )}
            {/* Hand the work to a new session on another agent (a
                sub-session goes on with its parent). */}
            {forkTarget && forkTarget.parent_id == null && (
              <ContinueInAgentMenuItem
                conversationId={forkTarget.id}
                item={DropdownMenuItem}
              />
            )}
            <DropdownMenuItem disabled={!persisted} onSelect={handleTogglePin}>
              {isPinned ? (
                <PinOff className="h-4 w-4" />
              ) : (
                <Pin className="h-4 w-4" />
              )}
              {isPinned ? t("unpin") : t("pin")}
            </DropdownMenuItem>
            {/* As in the sidebar's menu; archiving closes this tab. */}
            {!isSubsession && (
              <DropdownMenuItem
                disabled={!persisted || conversationId == null}
                onSelect={() => {
                  if (conversationId != null) {
                    void onToggleArchive(conversationId, !isArchived)
                  }
                }}
              >
                {isArchived ? (
                  <ArchiveRestore className="h-4 w-4" />
                ) : (
                  <Archive className="h-4 w-4" />
                )}
                {isArchived ? t("unarchive") : t("archive")}
              </DropdownMenuItem>
            )}
            {/* Talk on this Mac, or its end in the window that holds it. */}
            {talkMenu.showEndTalk && (
              <DropdownMenuItem onSelect={talkMenu.endTalk}>
                <PhoneOff className="h-4 w-4" />
                {tTalk("menuEndTalk")}
              </DropdownMenuItem>
            )}
            {!isSubsession && talkMenu.showTalkOnMac && (
              <DropdownMenuItem
                disabled={!persisted}
                onSelect={talkMenu.startTalk}
              >
                <AudioLines className="h-4 w-4" />
                {tTalk("menuTalkOnMac")}
              </DropdownMenuItem>
            )}
            {/* Talk mode held from the phone: turned off here too, for one a
                phone left on. Turned on (reply style only) where Talk on
                this Mac can't run. */}
            {(!isSubsession || isTalk) &&
              (talkMenu.showTurnOff || talkMenu.showTurnOn) && (
                <DropdownMenuItem
                  disabled={!persisted}
                  onSelect={handleToggleTalk}
                >
                  {isTalk ? (
                    <MicOff className="h-4 w-4" />
                  ) : (
                    <AudioLines className="h-4 w-4" />
                  )}
                  {isTalk ? t("talkOff") : t("talkOn")}
                </DropdownMenuItem>
              )}
            <DropdownMenuItem
              disabled={!persisted}
              onSelect={handleOpenDetails}
            >
              <Info className="h-4 w-4" />
              {tDetails("menuLabel")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <MoveHorizontal className="h-4 w-4" />
                {tWidth("sectionTitle")}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup
                  value={
                    typeof sessionColumnWidth === "number"
                      ? "custom"
                      : sessionColumnWidth
                  }
                  onValueChange={(value) => {
                    if (isSessionColumnWidthPreset(value)) {
                      setSessionColumnWidth(value)
                    }
                  }}
                >
                  {SESSION_COLUMN_WIDTH_PRESETS.map((preset) => (
                    <DropdownMenuRadioItem key={preset} value={preset}>
                      {sessionWidthLabel(preset)}
                    </DropdownMenuRadioItem>
                  ))}
                  {/* A custom width is set in Settings; shown so the current
                      choice is still marked. */}
                  {typeof sessionColumnWidth === "number" && (
                    <DropdownMenuRadioItem value="custom" disabled>
                      {sessionWidthLabel(sessionColumnWidth)}
                    </DropdownMenuRadioItem>
                  )}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSeparator />
            <DropdownMenuSub>
              <DropdownMenuSubTrigger disabled={!persisted}>
                <Circle className="h-4 w-4" />
                {t("status")}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                {STATUS_ORDER.filter((s) => s !== status).map((s) => (
                  <DropdownMenuItem
                    key={s}
                    onSelect={() => handleStatusChange(s)}
                  >
                    <ConversationStatusDot status={s} />
                    {tStatus(s)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              disabled={!persisted}
              onSelect={handleDeleteOpen}
            >
              <Trash2 className="h-4 w-4" />
              {t("delete")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <Dialog
        open={renameTarget != null}
        onOpenChange={(o) => {
          if (!o) setRenameTarget(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("renameConversation")}</DialogTitle>
          </DialogHeader>
          <Input
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            {...ime.props}
            onKeyDown={(e) => {
              if (ime.isComposing(e)) return
              if (e.key === "Enter") handleRenameConfirm()
            }}
            autoFocus
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenameTarget(null)}>
              {t("cancel")}
            </Button>
            <Button onClick={handleRenameConfirm}>{t("save")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={deleteTarget != null}
        onOpenChange={(o) => {
          if (!o) setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteConversationTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("deleteConversationDescription", {
                title: deleteTarget?.title ?? "",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={handleDeleteConfirm}>
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {moveTarget && (
        <MoveToProjectDialog
          open
          onOpenChange={(o) => {
            if (!o) setMoveTarget(null)
          }}
          conversation={moveTarget}
        />
      )}

      {details?.summary && (
        <SessionDetailsDialog
          open
          onOpenChange={(o) => {
            if (!o) setDetails(null)
          }}
          summary={details.summary}
          stats={details.stats}
          model={details.model}
        />
      )}
    </div>
  )
})
