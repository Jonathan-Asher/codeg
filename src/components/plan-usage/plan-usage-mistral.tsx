"use client"

import { useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { ChevronDown, ChevronRight, ExternalLink } from "lucide-react"
import { AgentIcon } from "@/components/agent-icon"
import { Badge } from "@/components/ui/badge"
import { BrowserLink } from "@/components/ui/browser-link"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Progress } from "@/components/ui/progress"
import { setMistralPlanSettings } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { formatAbsoluteTime, formatCompactDuration } from "@/lib/plan-usage"
import { formatTokenCount } from "@/lib/token-format"
import type { MistralModelSpend, MistralPlanRead } from "@/lib/types"
import { cn } from "@/lib/utils"
import { LEVEL_BAR, LEVEL_TEXT } from "./plan-usage-parts"

function money(amount: number, locale: string): string {
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number.isFinite(amount) ? amount : 0)
}

function levelOf(read: MistralPlanRead): "normal" | "high" | "critical" {
  if (read.status === "limited") return "critical"
  if (read.status === "warning") return "high"
  return "normal"
}

/**
 * Mistral (Vibe plan) on the Subscription usage page: the billing month's
 * Mistral calls through Pi, priced at Mistral's list prices, against the
 * plan's monthly API credits. An estimate from Pi's own logs — Mistral has
 * no public reading of the plan's budget — with Mistral's console a click
 * away for the real figure. Warns from 80% used.
 */
export function MistralCard({
  read,
  now,
  onSettingsSaved,
}: {
  read: MistralPlanRead
  now: number
  /** The settings changed: read the report again. */
  onSettingsSaved?: (read: MistralPlanRead) => void
}) {
  const t = useTranslations("PlanUsage.mistral")
  const locale = useLocale()
  const level = levelOf(read)
  const used = read.used_percent
  const credits = read.settings.monthly_credits_usd
  return (
    <section
      aria-label={t("title")}
      data-provider="mistral"
      data-status={read.status}
      className="flex flex-col rounded-xl border border-border bg-card p-4"
    >
      <header className="flex flex-wrap items-center gap-2">
        <AgentIcon agentType="pi" className="size-4" />
        <h2 className="text-[0.8125rem] font-semibold">{t("title")}</h2>
        <Badge variant="secondary" title={t("planTitle")}>
          {t("planBadge")}
        </Badge>
        {read.status === "warning" && (
          <Badge
            variant="outline"
            className="border-amber-500/40 text-amber-700 dark:text-amber-400"
          >
            {t("warningBadge")}
          </Badge>
        )}
        {read.status === "limited" && (
          <Badge variant="destructive">{t("limitedBadge")}</Badge>
        )}
      </header>
      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
        {t("source")}
      </p>

      <div className="mt-4">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-sm font-medium">{t("thisMonth")}</span>
          <span
            data-slot="spent"
            className={cn(
              "shrink-0 font-mono text-sm tabular-nums",
              LEVEL_TEXT[level],
              level !== "normal" && "font-medium"
            )}
          >
            {t("spentOf", {
              spent: money(read.spent_usd, locale),
              credits: money(credits, locale),
            })}
          </span>
        </div>
        {used != null && (
          <Progress
            value={Math.min(100, Math.max(0, used))}
            aria-label={t("thisMonth")}
            aria-valuenow={Math.round(Math.min(100, Math.max(0, used)))}
            aria-valuetext={t("usedPercent", { percent: Math.round(used) })}
            className={cn("mt-1.5 h-2", LEVEL_BAR[level])}
          />
        )}
        <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <span className="tabular-nums">
            {used != null
              ? t("usedPercent", { percent: Math.round(used) })
              : t("noCredits")}
          </span>
          <span className="text-end">
            <time dateTime={new Date(read.resets_at * 1000).toISOString()}>
              {t("renews", {
                duration: formatCompactDuration(
                  Math.max(0, read.resets_at - now),
                  locale
                ),
                time: formatAbsoluteTime(read.resets_at, locale, now),
              })}
            </time>
          </span>
        </div>
        {read.status !== "ok" && (
          <p
            role="status"
            data-slot="mistral-warning"
            className={cn(
              "mt-2 rounded-md border px-2 py-1 text-[0.6875rem] leading-relaxed",
              read.status === "limited"
                ? "border-destructive/40 bg-destructive/5 text-destructive"
                : "border-amber-500/40 bg-amber-500/5 text-amber-700 dark:text-amber-400"
            )}
          >
            {read.status === "limited" ? t("limitedNote") : t("warningNote")}
          </p>
        )}
      </div>

      <p className="mt-3 text-xs text-muted-foreground tabular-nums">
        {read.calls > 0
          ? t("activity", { calls: read.calls, sessions: read.sessions })
          : t("noActivity")}
        {read.last_used_at != null && (
          <>
            {" · "}
            {t("lastUsed", {
              duration: formatCompactDuration(
                Math.max(0, now - read.last_used_at),
                locale
              ),
            })}
          </>
        )}
      </p>

      {read.models.length > 0 && (
        <dl
          data-slot="mistral-models"
          className="mt-3 space-y-1.5 border-t border-border pt-3 text-xs"
        >
          {read.models.map((row) => (
            <ModelRow key={row.model} row={row} />
          ))}
          {read.unpriced_tokens > 0 && (
            <p className="text-[0.6875rem] text-muted-foreground">
              {t("unpriced", {
                tokens: formatTokenCount(read.unpriced_tokens),
              })}
            </p>
          )}
        </dl>
      )}

      <p className="mt-3 text-[0.6875rem] leading-relaxed text-muted-foreground/80">
        {t("hint", { date: read.prices_as_of })}
      </p>
      <p className="mt-2 text-xs">
        <BrowserLink
          href={read.console_url}
          className="inline-flex items-center gap-1 text-primary hover:underline"
        >
          {t("console")}
          <ExternalLink className="size-3" aria-hidden="true" />
        </BrowserLink>
      </p>

      <MistralSettings read={read} onSaved={onSettingsSaved} />
    </section>
  )
}

function ModelRow({ row }: { row: MistralModelSpend }) {
  const t = useTranslations("PlanUsage.mistral")
  const locale = useLocale()
  const tokens =
    row.input_tokens +
    row.output_tokens +
    row.cache_read_tokens +
    row.cache_write_tokens
  return (
    <div
      data-model={row.model}
      className="flex items-baseline justify-between gap-3"
    >
      <dt className="min-w-0 truncate font-mono text-muted-foreground">
        {row.model}
      </dt>
      <dd className="shrink-0 font-mono tabular-nums">
        {t("modelLine", {
          tokens: formatTokenCount(tokens),
          cost:
            row.cost_usd != null ? money(row.cost_usd, locale) : t("noPrice"),
        })}
      </dd>
    </div>
  )
}

/** The plan's monthly credits and billing day, folded away. */
function MistralSettings({
  read,
  onSaved,
}: {
  read: MistralPlanRead
  onSaved?: (read: MistralPlanRead) => void
}) {
  const t = useTranslations("PlanUsage.mistral")
  const [open, setOpen] = useState(false)
  const [credits, setCredits] = useState(
    String(read.settings.monthly_credits_usd)
  )
  const [day, setDay] = useState(String(read.settings.billing_day))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const creditsValue = Number(credits)
  const dayValue = Number(day)
  const valid =
    credits.trim() !== "" &&
    Number.isFinite(creditsValue) &&
    creditsValue >= 0 &&
    creditsValue <= 100_000 &&
    Number.isInteger(dayValue) &&
    dayValue >= 1 &&
    dayValue <= 31
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <div
      data-slot="mistral-settings"
      className="mt-3 border-t border-border pt-2"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        <Chevron className="size-3.5 rtl:-scale-x-100" aria-hidden="true" />
        {t("settings")}
      </button>
      {open && (
        <form
          className="mt-2 space-y-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (!valid || saving) return
            setSaving(true)
            setError(null)
            setMistralPlanSettings({
              monthly_credits_usd: creditsValue,
              billing_day: dayValue,
            })
              .then((next) => {
                onSaved?.(next)
                setOpen(false)
              })
              .catch((e: unknown) => setError(toErrorMessage(e)))
              .finally(() => setSaving(false))
          }}
        >
          <label className="flex items-center justify-between gap-3 text-xs">
            <span>{t("creditsLabel")}</span>
            <Input
              type="number"
              inputMode="decimal"
              min={0}
              max={100000}
              step="0.01"
              value={credits}
              onChange={(e) => setCredits(e.target.value)}
              className="h-7 w-24 text-end text-xs"
            />
          </label>
          <label className="flex items-center justify-between gap-3 text-xs">
            <span>{t("dayLabel")}</span>
            <Input
              type="number"
              inputMode="numeric"
              min={1}
              max={31}
              step={1}
              value={day}
              onChange={(e) => setDay(e.target.value)}
              className="h-7 w-24 text-end text-xs"
            />
          </label>
          <p className="text-[0.6875rem] leading-relaxed text-muted-foreground">
            {t("settingsHint")}
          </p>
          {error && (
            <p role="alert" className="text-[0.6875rem] text-destructive">
              {error}
            </p>
          )}
          <div className="flex justify-end">
            <Button type="submit" size="sm" disabled={!valid || saving}>
              {t("save")}
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}
