"use client"

/**
 * "Move to another computer ▸ <server>": review what a move of the session
 * would do — where its folder lands there (copied, or already there), the
 * agent history that goes, what happens here afterwards — then move it.
 * Large moves need a second confirmation; a session already there needs
 * "replace". The plan is a dry run on both sides; nothing changes until
 * Move. See `lib/session-transfer.ts`.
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
import {
  extractAppCommandError,
  toLocalizedErrorMessage,
  type AppErrorTranslator,
} from "@/lib/app-error"
import { formatConversationTitle } from "@/lib/conversation-title"
import { getAgentLabel } from "@/lib/custom-agents"
import {
  openMovedSession,
  planSessionTransfer,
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

/** The second line of an error: its detail, when it says more. */
function errorDetail(error: unknown, shown: string): string | null {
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
  const refusal = ready?.refusal
    ? toLocalizedErrorMessage(ready.refusal, tError)
    : null
  const refusalDetail = ready?.refusal
    ? errorDetail(ready.refusal, refusal ?? "")
    : null
  const folderChanged =
    ready != null &&
    folderInput.trim() !== "" &&
    folderInput.trim() !== (ready.targetFolder ?? "")
  const canMove =
    ready != null &&
    !moving &&
    !folderChanged &&
    ready.target != null &&
    ready.refusal == null &&
    (!ready.duplicate || replace) &&
    (!ready.needsConfirm || confirmed)

  const handleMove = useCallback(async () => {
    if (!ready || !canMove) return
    setMoving(true)
    setMoveError(null)
    try {
      const outcome = await runSessionTransfer(conversationId, connectionId, {
        targetFolder: plannedFolder,
        replace,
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
      setMoveError({ message, detail: errorDetail(err, message) })
    }
  }, [
    canMove,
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
              <FolderNote plan={ready} server={serverName} />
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

            {ready.needsConfirm && ready.refusal == null ? (
              <label className="flex items-start gap-2">
                <Checkbox
                  checked={confirmed}
                  onCheckedChange={(value) => setConfirmed(value === true)}
                  disabled={moving}
                  aria-label={t("confirmLarge", {
                    size: formatBytes(ready.totalBytes),
                    server: serverName,
                  })}
                  data-testid="move-confirm-large"
                />
                <span>
                  {t("confirmLarge", {
                    size: formatBytes(ready.totalBytes),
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
              ? t("moving", { size: formatBytes(ready?.totalBytes ?? 0) })
              : t("move")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** What happens to the folder there. */
function FolderNote({ plan, server }: { plan: TransferPlan; server: string }) {
  const t = useTranslations("MoveToServer")
  if (plan.target == null) return null
  if (plan.copiesFolder && plan.folder) {
    const scan = plan.folder
    const more = scan.excludedCount - scan.excluded.length
    return (
      <div className="flex flex-col gap-1" data-testid="move-folder-copy">
        <p className="text-muted-foreground">
          {t("folderCopy", {
            files: scan.files,
            size: formatBytes(scan.bytes),
          })}
        </p>
        {scan.excludedCount > 0 ? (
          <p className="text-xs text-muted-foreground">
            {more > 0
              ? t("folderExcludedMore", {
                  names: scan.excluded.join(", "),
                  count: more,
                })
              : t("folderExcluded", { names: scan.excluded.join(", ") })}
          </p>
        ) : null}
        {scan.skipped > 0 ? (
          <p className="text-xs text-amber-700 dark:text-amber-400">
            {t("folderSkipped", { count: scan.skipped })}
          </p>
        ) : null}
      </div>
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
