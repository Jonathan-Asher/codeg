"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Loader2, RotateCw, ShieldAlert, ShieldCheck, X } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { antigravityBypassNotice } from "@/lib/antigravity-bypass"
import { acpAntigravityBypassRestartNow } from "@/lib/api"
import type { AntigravityBypassInfo } from "@/lib/types"

/**
 * Docked above a Google Antigravity composer while Bypass permissions is
 * switching (see `lib/antigravity-bypass`): `agy` takes it only at launch, so
 * a pick made during a turn applies when the turn ends. Says so — and that
 * the chat's prompts are answered meanwhile when the switch goes into Bypass
 * permissions — and offers Restart now: stop the turn, restart the agent,
 * continue the chat. While the agent restarts it says that instead.
 *
 * With nothing switching it may still say, once per view, that the chat asks
 * before what its agents do: sub-agents made under Bypass permissions would
 * otherwise go on skipping their prompts.
 */
export function AntigravityBypassNotice({
  connectionId,
  info,
  turnRunning,
  canRestart = true,
}: {
  connectionId: string
  info: AntigravityBypassInfo | null | undefined
  /** A turn runs on the connection. */
  turnRunning: boolean
  /** Whether this client may stop the turn (a viewer may not, as with Stop). */
  canRestart?: boolean
}) {
  const t = useTranslations("Folder.chat.antigravityBypass")
  const [requesting, setRequesting] = useState(false)
  const [guardDismissed, setGuardDismissed] = useState(false)
  const notice = antigravityBypassNotice(info, turnRunning)
  if (!notice) return null

  if (notice.kind === "askGuard") {
    if (guardDismissed) return null
    return (
      <div
        role="status"
        data-testid="antigravity-ask-guard"
        className="flex w-full items-start gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-1.5 text-xs text-muted-foreground"
      >
        <ShieldAlert aria-hidden className="mt-px h-3.5 w-3.5 shrink-0" />
        <span className="min-w-40 flex-1 leading-snug">{t("askGuard")}</span>
        <button
          type="button"
          className="shrink-0 rounded p-0.5 hover:bg-muted hover:text-foreground"
          aria-label={t("dismiss")}
          onClick={() => setGuardDismissed(true)}
        >
          <X aria-hidden className="h-3 w-3" />
        </button>
      </div>
    )
  }

  const restartNow = async () => {
    if (requesting) return
    setRequesting(true)
    try {
      await acpAntigravityBypassRestartNow(connectionId)
    } catch {
      toast.error(t("restartFailed"))
    } finally {
      setRequesting(false)
    }
  }

  const restarting = notice.kind === "restarting"
  const text = restarting
    ? notice.entering
      ? t("restartingInto")
      : t("restartingOut")
    : notice.entering
      ? t("enteringAfterTurn")
      : t("leavingAfterTurn")

  return (
    <div
      role="status"
      data-testid="antigravity-bypass-notice"
      className="flex w-full flex-wrap items-center gap-2 rounded-lg border border-sky-500/30 bg-sky-500/5 px-3 py-2 text-xs text-sky-800 dark:text-sky-200"
    >
      {restarting ? (
        <Loader2 aria-hidden className="h-4 w-4 shrink-0 animate-spin" />
      ) : (
        <ShieldCheck aria-hidden className="h-4 w-4 shrink-0" />
      )}
      <span className="min-w-40 flex-1 leading-snug">{text}</span>
      {!restarting && canRestart && (
        <Button
          size="xs"
          variant="outline"
          className="shrink-0 border-sky-500/40 bg-transparent"
          disabled={requesting}
          title={t("restartNowHint")}
          onClick={() => void restartNow()}
          data-testid="antigravity-bypass-restart-now"
        >
          {requesting ? (
            <Loader2 aria-hidden className="h-3 w-3 animate-spin" />
          ) : (
            <RotateCw aria-hidden className="h-3 w-3" />
          )}
          {t("restartNow")}
        </Button>
      )}
    </div>
  )
}
