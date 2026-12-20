"use client"

/**
 * "Move to another computer ▸ <server>": review what a move of the session
 * would do — where its folder lands there (copied, made empty with only the
 * history going, or already there), the agent history that goes, what
 * happens here afterwards — then move it. A folder missing there offers
 * both ways, with "only the history" suggested for a folder too large to
 * copy, a large one, or a parent of many projects. Large moves need a second
 * confirmation; a session already there needs "replace". The plan is a dry
 * run on both sides; nothing changes until Move. See
 * `lib/session-transfer.ts`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import {
  extractAppCommandError,
  toLocalizedErrorMessage,
  type AppErrorTranslator,
} from "@/lib/app-error"
import { formatConversationTitle } from "@/lib/conversation-title"
import { getAgentLabel } from "@/lib/custom-agents"
import {
  folderChoiceOutcome,
  openMovedSession,
  planSessionTransfer,
  refusalSizes,
  runSessionTransfer,
  type TransferPlan,
} from "@/lib/session-transfer"
import { formatBytes } from "@/lib/transfer-format"
import type { AgentType } from "@/lib/types"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useMoveToServerStore } from "@/stores/move-to-server-store"

type Phase =
  | { kind: "checking" }
  | { kind: "ready"; plan: TransferPlan }
  | { kind: "failed"; error: unknown }

interface MoveToServerDialogProps {
  conversationId: number
  title: string | null
  agentType: AgentType
  connectionId: number
  serverName: string
  open: boolean
  onOpenChange: (open: boolean) => void
}

type Translate = ReturnType<typeof useTranslations<"MoveToServer">>

/**
 * The sizes a "too large" refusal names, in the user's language ("30.5 GB
 * to write, 7.0 GB free there"), or null when it names none.
 */
function sizesLine(error: unknown, t: Translate): string | null {
  const sizes = refusalSizes(extractAppCommandError(error))
  if (!sizes) return null
  if (sizes.free != null) {
    return t("sizesFree", {
      needed: formatBytes(sizes.needed),
      free: formatBytes(sizes.free),
    })
  }
  return t("sizesLimit", {
    needed: formatBytes(sizes.needed),
    limit: formatBytes(sizes.limit ?? 0),
  })
}

/** The second line of an error: its sizes, or its detail when it says more. */
function errorDetail(
  error: unknown,
  shown: string,
  t: Translate
): string | null {
  const sizes = sizesLine(error, t)
  if (sizes) return sizes
  const detail = extractAppCommandError(error)?.detail?.trim()
  return detail && detail !== shown ? detail : null
}

export function MoveToServerDialog({
  conversationId,
  title,
  agentType,
  connectionId,
  serverName,
  open,
  onOpenChange,
}: MoveToServerDialogProps) {
  const t = useTranslations("MoveToServer")
  // A refusal names its own key (`errors.<code>`), so the translator takes
  // keys the type system cannot list.
  const tError = t as unknown as AppErrorTranslator
  const [phase, setPhase] = useState<Phase>({ kind: "checking" })
  // The folder typed in the field, and the one the current plan was made
  // for (`null`: the same place under the home there).
  const [folderInput, setFolderInput] = useState("")
  const [plannedFolder, setPlannedFolder] = useState<string | null>(null)
  const [replace, setReplace] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  // A folder missing there: move only the history (made empty there)
  // rather than copy it. Each plan sets it to what it suggests.
  const [historyOnly, setHistoryOnly] = useState(false)
  const [moving, setMoving] = useState(false)
  const [moveError, setMoveError] = useState<{
    message: string
    detail: string | null
  } | null>(null)
  // Only the latest plan's answer may land.
  const requestRef = useRef(0)

  // Ask for a plan; the answer lands only if no later one was asked for.
  const fetchPlan = useCallback(
    (targetFolder: string | null) => {
      const request = ++requestRef.current
      planSessionTransfer(conversationId, connectionId, targetFolder)
        .then((result) => {
          if (requestRef.current !== request) return
          setPlannedFolder(targetFolder)
          setFolderInput(targetFolder ?? result.targetFolder ?? "")
          setReplace(false)
          setConfirmed(false)
          setHistoryOnly(result.historyOnly)
          setPhase({ kind: "ready", plan: result })
        })
        .catch((err: unknown) => {
          if (requestRef.current !== request) return
          setPhase({ kind: "failed", error: err })
        })
    },
    [connectionId, conversationId]
  )

  // The first plan, for the same place under the home there. The callers
  // mount the dialog only while it is open, so this is once per opening.
  useEffect(() => {
    fetchPlan(null)
  }, [fetchPlan])

  // Plan again for a folder the user typed.
  const replan = useCallback(
    (targetFolder: string) => {
      setPhase({ kind: "checking" })
      setMoveError(null)
      fetchPlan(targetFolder)
    },
    [fetchPlan]
  )

  const ready = phase.kind === "ready" ? phase.plan : null
  const choice = ready ? folderChoiceOutcome(ready, historyOnly) : null
  const refusal = choice?.refusal
    ? toLocalizedErrorMessage(choice.refusal, tError)
    : null
  const refusalDetail = choice?.refusal
    ? errorDetail(choice.refusal, refusal ?? "", t)
    : null
  const folderChanged =
    ready != null &&
    folderInput.trim() !== "" &&
    folderInput.trim() !== (ready.targetFolder ?? "")
  const canMove =
    ready != null &&
    choice != null &&
    !moving &&
    !folderChanged &&
    ready.target != null &&
    choice.refusal == null &&
    (!ready.duplicate || replace) &&
    (!choice.needsConfirm || confirmed)

  const chooseHistoryOnly = useCallback((next: boolean) => {
    setHistoryOnly(next)
    // A confirmation was for the other size.
    setConfirmed(false)
  }, [])

  const handleMove = useCallback(async () => {
    if (!ready || !choice || !canMove) return
    setMoving(true)
    setMoveError(null)
    try {
      const outcome = await runSessionTransfer(conversationId, connectionId, {
        targetFolder: plannedFolder,
        replace,
        historyOnly: choice.historyOnly,
      })
      toast.success(t("moved", { server: serverName }), {
        action: {
          label: t("openThere"),
          onClick: () => {
            void openMovedSession(outcome.link).catch(() => {})
          },
        },
      })
      onOpenChange(false)
      // The copy opens in that server's window.
      openMovedSession(outcome.link).catch((err: unknown) => {
        console.warn("[move-to-server] could not open the copy:", err)
      })
    } catch (err) {
      setMoving(false)
      const message = toLocalizedErrorMessage(err, tError)
      setMoveError({ message, detail: errorDetail(err, message, t) })
    }
  }, [
    canMove,
    choice,
    connectionId,
    conversationId,
    onOpenChange,
    plannedFolder,
    ready,
    replace,
    serverName,
    t,
    tError,
  ])

  const sessionTitle = formatConversationTitle(title ?? "") || t("untitled")
  const agent = getAgentLabel(agentType)

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // A move under way finishes on its own; closing would hide it.
        if (!next && moving) return
        onOpenChange(next)
      }}
    >
      <DialogContent data-testid="move-to-server-dialog">
        <DialogHeader>
          <DialogTitle>{t("title", { server: serverName })}</DialogTitle>
          <DialogDescription>
            {t("description", {
              title: sessionTitle,
              agent,
              server: serverName,
            })}
          </DialogDescription>
        </DialogHeader>

        {phase.kind === "checking" ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t("checking", { server: serverName })}
          </p>
        ) : null}

        {phase.kind === "failed" ? (
          <p
            className="text-sm text-destructive"
            role="alert"
            data-testid="move-server-error"
          >
            {toLocalizedErrorMessage(phase.error, tError)}
          </p>
        ) : null}

        {ready ? (
          <div className="flex flex-col gap-4 text-sm" data-testid="move-plan">
            <section className="flex flex-col gap-1.5">
              <label
                className="font-medium"
                htmlFor="move-to-server-target-folder"
              >
                {t("targetFolderLabel", { server: serverName })}
              </label>
              <div className="flex gap-2">
                <Input
                  id="move-to-server-target-folder"
                  value={folderInput}
                  placeholder={t("targetFolderPlaceholder")}
                  disabled={moving}
                  onChange={(e) => setFolderInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && folderChanged) {
                      e.preventDefault()
                      replan(folderInput.trim())
                    }
                  }}
                />
                {folderChanged ? (
                  <Button
                    variant="outline"
                    onClick={() => replan(folderInput.trim())}
                    disabled={moving}
                  >
                    {t("targetFolderCheck")}
                  </Button>
                ) : null}
              </div>
              <FolderNote
                plan={ready}
                server={serverName}
                historyOnly={choice?.historyOnly ?? false}
                onHistoryOnlyChange={chooseHistoryOnly}
                disabled={moving}
              />
            </section>

            <section className="flex flex-col gap-1">
              <span className="font-medium">{t("historyLabel")}</span>
              <p className="text-muted-foreground" data-testid="move-history">
                {t("historyFiles", {
                  agent: getAgentLabel(ready.agentType),
                  count: ready.history.length,
                  size: formatBytes(ready.historyBytes),
                })}
              </p>
            </section>

            <section className="flex flex-col gap-1">
              <span className="font-medium">{t("outcomeLabel")}</span>
              <p className="text-muted-foreground">
                {t("outcome", { server: serverName })}
              </p>
              {ready.agentType === "codex" ? (
                <p className="text-muted-foreground">{t("outcomeCodex")}</p>
              ) : null}
            </section>

            {ready.duplicate &&
            ready.replaceAllowed &&
            ready.refusal == null ? (
              <label className="flex items-start gap-2">
                <Checkbox
                  checked={replace}
                  onCheckedChange={(value) => setReplace(value === true)}
                  disabled={moving}
                  aria-label={t("replace", { server: serverName })}
                  data-testid="move-replace"
                />
                <span>
                  <span className="block text-amber-700 dark:text-amber-400">
                    {t("duplicate", { server: serverName })}
                  </span>
                  {t("replace", { server: serverName })}
                </span>
              </label>
            ) : null}

            {choice?.needsConfirm && choice.refusal == null ? (
              <label className="flex items-start gap-2">
                <Checkbox
                  checked={confirmed}
                  onCheckedChange={(value) => setConfirmed(value === true)}
                  disabled={moving}
                  aria-label={t("confirmLarge", {
                    size: formatBytes(choice.totalBytes),
                    server: serverName,
                  })}
                  data-testid="move-confirm-large"
                />
                <span>
                  {t("confirmLarge", {
                    size: formatBytes(choice.totalBytes),
                    server: serverName,
                  })}
                </span>
              </label>
            ) : null}

            {refusal ? (
              <div role="alert" data-testid="move-refusal">
                <p className="text-destructive">{refusal}</p>
                {refusalDetail ? (
                  <p className="mt-1 break-all text-xs text-muted-foreground">
                    {refusalDetail}
                  </p>
                ) : null}
              </div>
            ) : null}

            {moveError ? (
              <div role="alert" data-testid="move-failed">
                <p className="text-destructive">
                  {t("failed", { message: moveError.message })}
                </p>
                {moveError.detail ? (
                  <p className="mt-1 break-all text-xs text-muted-foreground">
                    {moveError.detail}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={moving}
          >
            {t("cancel")}
          </Button>
          <Button onClick={handleMove} disabled={!canMove}>
            {moving
              ? t("moving", { size: formatBytes(choice?.totalBytes ?? 0) })
              : t("move")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** What happens to the folder there. */
function FolderNote({
  plan,
  server,
  historyOnly,
  onHistoryOnlyChange,
  disabled,
}: {
  plan: TransferPlan
  server: string
  historyOnly: boolean
  onHistoryOnlyChange: (historyOnly: boolean) => void
  disabled: boolean
}) {
  const t = useTranslations("MoveToServer")
  if (plan.target == null) return null
  if (plan.folderMissing) {
    return (
      <FolderChoice
        plan={plan}
        server={server}
        historyOnly={historyOnly}
        onHistoryOnlyChange={onHistoryOnlyChange}
        disabled={disabled}
      />
    )
  }
  if (plan.target.folderState === "exists") {
    return (
      <p className="text-muted-foreground" data-testid="move-folder-exists">
        {t("folderExists", { server })}
      </p>
    )
  }
  return null
}

/** Why only the history is suggested, in a line. */
function SuggestionLine({ plan }: { plan: TransferPlan }) {
  const t = useTranslations("MoveToServer")
  let text: string | null = null
  switch (plan.historyOnlyReason) {
    case "too_large":
      text = t("suggestTooLarge")
      break
    case "many_projects":
      text = t("suggestManyProjects", {
        count: plan.folderShape?.projects ?? 0,
      })
      break
    case "large":
      text = t("suggestLarge", { size: formatBytes(plan.folder?.bytes ?? 0) })
      break
  }
  if (!text) return null
  return (
    <p
      className="text-xs text-amber-700 dark:text-amber-400"
      data-testid="move-history-only-reason"
    >
      {text}
    </p>
  )
}

/**
 * A folder missing there: copy it, or move only the history and make it
 * empty there.
 */
function FolderChoice({
  plan,
  server,
  historyOnly,
  onHistoryOnlyChange,
  disabled,
}: {
  plan: TransferPlan
  server: string
  historyOnly: boolean
  onHistoryOnlyChange: (historyOnly: boolean) => void
  disabled: boolean
}) {
  const t = useTranslations("MoveToServer")
  const scan = plan.folder
  const more = scan ? scan.excludedCount - scan.excluded.length : 0
  const copySizes = plan.copyRefusal ? sizesLine(plan.copyRefusal, t) : null
  return (
    <div className="flex flex-col gap-2" data-testid="move-folder-choice">
      <p className="text-muted-foreground">{t("folderMissing", { server })}</p>
      <RadioGroup
        value={historyOnly ? "history" : "copy"}
        onValueChange={(value) => onHistoryOnlyChange(value === "history")}
        disabled={disabled}
        className="gap-2"
      >
        <label
          className="flex items-start gap-2"
          htmlFor="move-to-server-folder-copy"
          data-testid="move-folder-copy"
        >
          <RadioGroupItem
            id="move-to-server-folder-copy"
            value="copy"
            className="mt-0.5"
          />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span>
              {scan
                ? t("choiceCopy", {
                    files: scan.files,
                    size: formatBytes(scan.bytes),
                  })
                : t("choiceCopyPlain")}
            </span>
            {scan && scan.excludedCount > 0 ? (
              <span className="text-xs text-muted-foreground">
                {more > 0
                  ? t("folderExcludedMore", {
                      names: scan.excluded.join(", "),
                      count: more,
                    })
                  : t("folderExcluded", { names: scan.excluded.join(", ") })}
              </span>
            ) : null}
            {scan && scan.skipped > 0 ? (
              <span className="text-xs text-amber-700 dark:text-amber-400">
                {t("folderSkipped", { count: scan.skipped })}
              </span>
            ) : null}
            {plan.copyRefusal ? (
              <span
                className="text-xs text-destructive"
                data-testid="move-copy-refusal"
              >
                {copySizes
                  ? t("copyTooLarge", { server, sizes: copySizes })
                  : t("copyTooLargePlain", { server })}
              </span>
            ) : null}
          </span>
        </label>
        <label
          className="flex items-start gap-2"
          htmlFor="move-to-server-folder-history-only"
          data-testid="move-folder-history-only"
        >
          <RadioGroupItem
            id="move-to-server-folder-history-only"
            value="history"
            className="mt-0.5"
            disabled={disabled || !plan.historyOnlyAvailable}
          />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span>{t("choiceHistoryOnly")}</span>
            <span className="text-xs text-muted-foreground">
              {t("choiceHistoryOnlyHint", { server })}
            </span>
            {plan.historyOnlyAvailable ? (
              <SuggestionLine plan={plan} />
            ) : (
              <span className="text-xs text-muted-foreground">
                {t("historyOnlyUnavailable", { server })}
              </span>
            )}
          </span>
        </label>
      </RadioGroup>
    </div>
  )
}

/**
 * The window's one "Move to another computer" dialog, opened from any
 * session menu through `openMoveToServer`.
 */
export function MoveToServerHost() {
  const request = useMoveToServerStore((s) => s.request)
  const close = useMoveToServerStore((s) => s.close)
  const conversation = useAppWorkspaceStore((s) =>
    request == null
      ? null
      : (s.conversations.find((c) => c.id === request.conversationId) ?? null)
  )
  const key = useMemo(
    () =>
      request ? `${request.conversationId}:${request.connectionId}` : "none",
    [request]
  )
  if (!request || !conversation) return null
  return (
    <MoveToServerDialog
      key={key}
      conversationId={request.conversationId}
      title={conversation.title}
      agentType={conversation.agent_type}
      connectionId={request.connectionId}
      serverName={request.serverName}
      open
      onOpenChange={(next) => {
        if (!next) close()
      }}
    />
  )
}
