"use client"

import { useLocale, useTranslations } from "next-intl"
import { AgentIcon } from "@/components/agent-icon"
import { Badge } from "@/components/ui/badge"
import { Progress } from "@/components/ui/progress"
import { formatAbsoluteTime, formatCompactDuration } from "@/lib/plan-usage"
import type { MistralVibeAllowance, MistralVibeUsageRead } from "@/lib/types"
import { cn } from "@/lib/utils"
import { LEVEL_BAR, LEVEL_TEXT } from "./plan-usage-parts"

/** Warn from this share of the month's allowance used. */
const WARN_PERCENT = 80

export function vibeLevel(
  allowance: MistralVibeAllowance
): "normal" | "high" | "critical" {
  const used = allowance.used_percent ?? 0
  if (used >= 100 && !allowance.payg_enabled) return "critical"
  if (used >= WARN_PERCENT) return "high"
  return "normal"
}

/** The plan's name as Mistral gives it ("Pro"), else its raw name. */
function planLabel(allowance: MistralVibeAllowance | null): string | null {
  return allowance?.plan_title?.trim() || allowance?.plan_name?.trim() || null
}

/**
 * Mistral Vibe on the Subscription usage page: the month's Vibe allowance as
 * Vibe itself reads it (`vibe-acp`'s `_account/read`, the same numbers as
 * its `/usage` screen), asked through an empty session — no prompt, nothing
 * billed. Sits next to the Mistral (through Pi) card, whose figures are the
 * API credits; this one is the Vibe allowance codeg's Vibe sessions draw on.
 */
export function MistralVibeCard({
  read,
  now,
}: {
  read: MistralVibeUsageRead
  now: number
}) {
  const t = useTranslations("PlanUsage.mistralVibe")
  const locale = useLocale()
  const allowance = read.allowance
  const used = allowance?.used_percent ?? null
  const level = allowance && used != null ? vibeLevel(allowance) : "normal"
  const plan = planLabel(allowance)
  return (
    <section
      aria-label={t("title")}
      data-provider="mistral_vibe"
      data-state={read.state}
      className="flex flex-col rounded-xl border border-border bg-card p-4"
    >
      <header className="flex flex-wrap items-center gap-2">
        <AgentIcon agentType="mistral_vibe" className="size-4" />
        <h2 className="text-[0.8125rem] font-semibold">{t("title")}</h2>
        {plan && <Badge variant="secondary">{plan}</Badge>}
        {allowance?.payg_enabled && (
          <Badge variant="outline">{t("paygBadge")}</Badge>
        )}
        {level === "high" && (
          <Badge
            variant="outline"
            className="border-amber-500/40 text-amber-700 dark:text-amber-400"
          >
            {t("warningBadge")}
          </Badge>
        )}
        {level === "critical" && (
          <Badge variant="destructive">{t("limitedBadge")}</Badge>
        )}
      </header>
      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
        {t("source")}
      </p>

      {read.state === "ok" && used != null ? (
        <div className="mt-4">
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-sm font-medium">{t("thisMonth")}</span>
            <span
              data-slot="vibe-used"
              className={cn(
                "shrink-0 font-mono text-sm tabular-nums",
                LEVEL_TEXT[level],
                level !== "normal" && "font-medium"
              )}
            >
              {t("usedPercent", { percent: Math.round(used) })}
            </span>
          </div>
          <Progress
            value={Math.min(100, Math.max(0, used))}
            aria-label={t("thisMonth")}
            aria-valuenow={Math.round(Math.min(100, Math.max(0, used)))}
            aria-valuetext={t("usedPercent", { percent: Math.round(used) })}
            className={cn("mt-1.5 h-2", LEVEL_BAR[level])}
          />
          {allowance?.resets_at != null && (
            <p className="mt-1.5 text-end text-xs text-muted-foreground">
              <time
                dateTime={new Date(allowance.resets_at * 1000).toISOString()}
              >
                {t("resets", {
                  duration: formatCompactDuration(
                    Math.max(0, allowance.resets_at - now),
                    locale
                  ),
                  time: formatAbsoluteTime(allowance.resets_at, locale, now),
                })}
              </time>
            </p>
          )}
          {level !== "normal" && (
            <p
              role="status"
              data-slot="vibe-warning"
              className={cn(
                "mt-2 rounded-md border px-2 py-1 text-[0.6875rem] leading-relaxed",
                level === "critical"
                  ? "border-destructive/40 bg-destructive/5 text-destructive"
                  : "border-amber-500/40 bg-amber-500/5 text-amber-700 dark:text-amber-400"
              )}
            >
              {level === "critical" ? t("limitedNote") : t("warningNote")}
            </p>
          )}
        </div>
      ) : (
        <p
          role="status"
          data-slot="vibe-state"
          className="mt-3 text-xs leading-relaxed text-muted-foreground"
        >
          {read.state === "not_signed_in"
            ? t("notSignedIn")
            : read.state === "unsupported" && allowance?.plan_kind === "api"
              ? t("apiKeyPlan")
              : (read.message ?? t("failed"))}
        </p>
      )}

      <p className="mt-3 text-[0.6875rem] leading-relaxed text-muted-foreground/80">
        {t("hint")}
      </p>
    </section>
  )
}
