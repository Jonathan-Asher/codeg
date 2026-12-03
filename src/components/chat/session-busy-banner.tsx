"use client"

import { Hourglass, Loader2, RefreshCw } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"

/**
 * Docked above the composer of a session another client holds open (see
 * `stores/session-busy-store`): who has it, that closing it there frees it,
 * and that codeg connects on its own once it is free — never a new session in
 * its place. "Try now" checks at once instead of waiting for the next quiet
 * try. The caller owns what that does and when the banner shows.
 */
export function SessionBusyBanner({
  agentType,
  agentLabel,
  connecting,
  onRetryNow,
}: {
  agentType: string
  agentLabel: string
  /** A try is under way. */
  connecting: boolean
  onRetryNow: () => void
}) {
  const t = useTranslations("Folder.chat.sessionBusy")
  return (
    <div
      role="status"
      data-testid="session-busy-banner"
      className="flex w-full flex-wrap items-center gap-2 rounded-lg border border-sky-500/30 bg-sky-500/5 px-3 py-2 text-xs text-sky-800 dark:text-sky-200"
    >
      <Hourglass aria-hidden className="h-4 w-4 shrink-0" />
      <span className="min-w-40 flex-1 leading-snug">
        {agentType === "codex" ? t("codex") : t("other", { agent: agentLabel })}
      </span>
      <Button
        size="xs"
        variant="outline"
        className="shrink-0 border-sky-500/40 bg-transparent"
        disabled={connecting}
        onClick={onRetryNow}
        data-testid="session-busy-retry"
      >
        {connecting ? (
          <Loader2 aria-hidden className="h-3 w-3 animate-spin" />
        ) : (
          <RefreshCw aria-hidden className="h-3 w-3" />
        )}
        {connecting ? t("checking") : t("retryNow")}
      </Button>
    </div>
  )
}
