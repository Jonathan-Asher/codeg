"use client"

import { useEffect, useRef, useState } from "react"
import Image from "next/image"
import { Loader2 } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { useImeGuard } from "@/hooks/use-ime-guard"
import { detectPlatform } from "@/hooks/use-platform"
import type { UserImageDisplay } from "@/lib/adapters/ai-elements-adapter"
import { useKeepOriginalOnEdit } from "@/lib/edit-message-prefs"
import { parseSideQuestionCommand } from "@/lib/side-question"
import { detectTextDirection } from "@/lib/text-direction"

/**
 * Why an edit can't run (the button greys out and says so): right now —
 * `busy`, `queued`, `notReady` — or here at all, where the agent's session
 * doesn't hold the history the message belongs to — `forkedHistory` (a message
 * a forked Codex conversation inherited), `firstAfterFork` (its first message
 * after the fork point).
 */
export type UserEditBlock =
  | "busy"
  | "queued"
  | "notReady"
  | "forkedHistory"
  | "firstAfterFork"

export interface UserMessageEditorProps {
  /** Identifies the message being edited in `recallDraft` / `rememberDraft`. */
  draftKey: string
  /** The message's text as it was sent — where an edit starts. */
  initialText: string
  /**
   * Text typed into an earlier mount of this editor. The transcript is
   * virtualized, so scrolling the editor away unmounts it; the host keeps the
   * draft and hands it back here rather than starting over.
   */
  recallDraft: (key: string) => string | undefined
  rememberDraft: (key: string, text: string) => void
  /**
   * Whether this mount should take focus: true once per opening, so a mount
   * that only brings the editor back into view (the user scrolled away and
   * back) doesn't pull focus out of wherever they went meanwhile. Absent →
   * every mount takes it.
   */
  takeFocus?: (key: string) => boolean
  /** The message's images: shown, not editable, and sent again with it. */
  images: UserImageDisplay[]
  /** The message opens the conversation, so saving starts a new one instead
   *  of a branch of this one. Only the wording changes. */
  startsNewConversation: boolean
  /** Saving rewrites this conversation in place (the agent rewinds its
   *  session): the wording says so. */
  inPlace?: boolean
  /**
   * "Save as a fork": the second choice beside an in-place edit, which forks
   * at the reply before the message and keeps the original conversation in
   * the sidebar. Absent, there is no such button.
   */
  onSaveAsFork?: (text: string) => void
  /** The fork can't run yet (the reply before the message is still being
   *  written): its button greys out. */
  forkBlocked?: boolean
  /** The in-place edit was declined: say so, and put the fork forward. */
  forkOffered?: boolean
  /**
   * The agent rewrites conversations in place, but keeps this one's history
   * in a form it can't rewind (`MessageTurn.rewind_block`): saving forks, and
   * the editor says why.
   */
  notRewindable?: boolean
  /** The save is under way: the text locks and the button says so. */
  saving: boolean
  /**
   * The save was taken before the session was ready and waits for it (see
   * `lib/pending-actions`): the button spins and says so, and a second click
   * on it, or Esc, takes the save back — the text stays for another try.
   * Only read while `saving`.
   */
  waiting?: boolean
  /** Take back a save that is {@link waiting}. */
  onCancelWaiting?: () => void
  /** Saving can't run right now, and why. The text stays editable. */
  blocked: UserEditBlock | null
  onCancel: () => void
  onSave: (text: string) => void
}

/** What each {@link UserEditBlock} says, under `Folder.chat.messageList`. */
export const USER_EDIT_BLOCKED_LABEL = {
  busy: "editBusy",
  queued: "editQueued",
  notReady: "editNotReady",
  forkedHistory: "editBlockedInherited",
  firstAfterFork: "editBlockedFirstOwnTurn",
} as const satisfies Record<UserEditBlock, string>

/**
 * A user message turned into an editor in place: its text in a field, its
 * images alongside as fixed chips, Cancel (Esc) and Save & send (⌘/Ctrl+Enter).
 */
export function UserMessageEditor({
  draftKey,
  initialText,
  recallDraft,
  rememberDraft,
  takeFocus,
  images,
  startsNewConversation,
  inPlace = false,
  onSaveAsFork,
  forkBlocked = false,
  forkOffered = false,
  notRewindable = false,
  saving,
  waiting = false,
  onCancelWaiting,
  blocked,
  onCancel,
  onSave,
}: UserMessageEditorProps) {
  const t = useTranslations("Folder.chat.messageList")
  // Only the wording depends on it: the host reads the setting itself when
  // the edit is saved.
  const [keepOriginal] = useKeepOriginalOnEdit()
  const [text, setText] = useState(() => recallDraft(draftKey) ?? initialText)
  const [shortcut] = useState(() =>
    detectPlatform() === "macos" ? "⌘↵" : "Ctrl+↵"
  )
  const ime = useImeGuard()
  const fieldRef = useRef<HTMLTextAreaElement | null>(null)
  // Which button the save under way came from, for its label.
  const [savingAsFork, setSavingAsFork] = useState(false)

  // Open with the caret at the end, the way the message was left. Both
  // dependencies hold still for a mount, so this is the mount itself.
  useEffect(() => {
    const field = fieldRef.current
    if (!field || (takeFocus && !takeFocus(draftKey))) return
    field.focus()
    field.setSelectionRange(field.value.length, field.value.length)
  }, [draftKey, takeFocus])

  const hasContent = text.trim().length > 0 || images.length > 0
  // A `/btw` is a side question, never a message (see `lib/side-question`):
  // saving would send it to the agent as the edited prompt.
  const isSideQuestion = parseSideQuestionCommand(text) !== null
  const blockedLabel = isSideQuestion
    ? "editSideQuestion"
    : blocked !== null
      ? USER_EDIT_BLOCKED_LABEL[blocked]
      : null
  const canSave = !saving && blocked === null && !isSideQuestion && hasContent
  const canSaveAsFork = canSave && !forkBlocked
  const isWaiting = saving && waiting
  const save = () => {
    if (isWaiting) {
      onCancelWaiting?.()
      return
    }
    if (!canSave) return
    setSavingAsFork(false)
    onSave(text)
  }
  const saveAsFork = () => {
    if (!onSaveAsFork || !canSaveAsFork) return
    setSavingAsFork(true)
    onSaveAsFork(text)
  }
  // The save under way shows on the button it came from; the other one only
  // greys out.
  const forkSaving = saving && savingAsFork && onSaveAsFork !== undefined
  const primarySaving = saving && !forkSaving
  const savingLabel = startsNewConversation
    ? t("editSavingNewConversation")
    : inPlace
      ? t("editSavingRewind")
      : keepOriginal
        ? t("editSaving")
        : t("editSavingInPlace")

  return (
    <div
      role="group"
      aria-label={t("editMessage")}
      data-user-message-editor=""
      className="ms-auto flex w-full max-w-[min(88%,60rem)] flex-col gap-2 rounded-lg bg-secondary px-3 py-3"
    >
      {images.length > 0 && (
        <ul
          className="flex flex-wrap gap-1.5"
          aria-label={t("editImagesKept")}
          title={t("editImagesKept")}
        >
          {images.map((image, index) => (
            <li
              key={`${image.uri ?? image.name}-${index}`}
              className="flex items-center gap-1.5 rounded-md border border-border/70 bg-background/60 py-0.5 ps-0.5 pe-2 text-xs text-muted-foreground"
            >
              <Image
                src={`data:${image.mime_type};base64,${image.data}`}
                alt=""
                width={20}
                height={20}
                unoptimized
                className="h-5 w-5 rounded object-cover"
              />
              <span className="max-w-40 truncate">{image.name}</span>
            </li>
          ))}
        </ul>
      )}
      <Textarea
        ref={fieldRef}
        value={text}
        readOnly={saving}
        aria-label={t("editMessage")}
        rows={Math.min(12, Math.max(3, text.split("\n").length))}
        // Follows the text as it is typed: a Hebrew message edits right to
        // left whatever the UI language (see detectTextDirection).
        dir={detectTextDirection(text)}
        className="max-h-80 min-h-20 overflow-y-auto bg-background"
        onChange={(event) => {
          setText(event.target.value)
          rememberDraft(draftKey, event.target.value)
        }}
        {...ime.props}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            // Swallow it: find-in-chat and the surrounding panes treat Escape
            // as their own dismissal.
            event.preventDefault()
            event.stopPropagation()
            // A save waiting for the session goes back first; the editor
            // closes on the next Esc.
            if (isWaiting) onCancelWaiting?.()
            else if (!saving) onCancel()
            return
          }
          if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) {
            return
          }
          // A candidate being confirmed belongs to the IME, not to Save.
          if (ime.isComposing(event)) return
          event.preventDefault()
          event.stopPropagation()
          save()
        }}
      />
      <p className="text-xs text-muted-foreground">
        {startsNewConversation
          ? t("editHintNewConversation")
          : inPlace
            ? t("editHintRewind")
            : keepOriginal
              ? t("editHint")
              : t("editHintInPlace")}
      </p>
      {notRewindable && (
        <p data-edit-fork-only="" className="text-xs text-muted-foreground">
          {t("editForkOnlyHistoryFormat")}
        </p>
      )}
      {forkOffered && onSaveAsFork && (
        <p
          role="status"
          data-edit-fork-offered=""
          className="text-xs text-amber-700 dark:text-amber-400"
        >
          {t("editForkOffered")}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {blockedLabel !== null && !saving && (
          <span className="me-auto text-xs text-muted-foreground">
            {t(blockedLabel)}
          </span>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onCancel}
          disabled={saving && !isWaiting}
        >
          {t("editCancel")}
        </Button>
        {onSaveAsFork && (
          <Button
            type="button"
            // Put forward once the in-place edit was declined.
            variant={forkOffered ? "default" : "outline"}
            size="sm"
            onClick={forkSaving ? save : saveAsFork}
            disabled={forkSaving ? !isWaiting : !canSaveAsFork}
            aria-busy={forkSaving || undefined}
            title={
              forkSaving && isWaiting
                ? t("waitingForConnection")
                : t("editSaveAsForkHint")
            }
            data-edit-save-as-fork=""
            data-waiting={forkSaving && isWaiting ? "true" : undefined}
          >
            {forkSaving && (
              <Loader2 aria-hidden="true" className="animate-spin" />
            )}
            {forkSaving
              ? isWaiting
                ? t("editWaiting")
                : t("editSaving")
              : t("editSaveAsFork")}
          </Button>
        )}
        <Button
          type="button"
          variant={forkOffered && onSaveAsFork ? "outline" : "default"}
          size="sm"
          onClick={save}
          disabled={primarySaving ? !isWaiting : !canSave}
          aria-busy={primarySaving || undefined}
          aria-keyshortcuts="Meta+Enter Control+Enter"
          title={
            primarySaving && isWaiting ? t("waitingForConnection") : undefined
          }
          data-waiting={primarySaving && isWaiting ? "true" : undefined}
        >
          {primarySaving && (
            <Loader2 aria-hidden="true" className="animate-spin" />
          )}
          {primarySaving
            ? isWaiting
              ? t("editWaiting")
              : savingLabel
            : t("editSave")}
          {!saving && (
            <kbd
              aria-hidden="true"
              className="ms-1 font-sans text-[0.6875rem] opacity-70"
            >
              {shortcut}
            </kbd>
          )}
        </Button>
      </div>
    </div>
  )
}
