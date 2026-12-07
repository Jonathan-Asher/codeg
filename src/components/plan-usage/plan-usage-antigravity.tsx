"use client"

import { useLocale, useTranslations } from "next-intl"
import { Gauge } from "lucide-react"
import { AgentIcon } from "@/components/agent-icon"
import { Badge } from "@/components/ui/badge"
import { getAgentLabel } from "@/lib/custom-agents"
import {
  ANTIGRAVITY_ASK_INTERVAL_SECONDS,
  bucketWindow,
  isLowBucket,
  isLowGroup,
} from "@/lib/antigravity-quota"
import { formatAbsoluteTime, formatCompactDuration } from "@/lib/plan-usage"
import type {
  AntigravityQuotaBucket,
  AntigravityQuotaGroup,
  AntigravityQuotaRead,
} from "@/lib/types"
import { cn } from "@/lib/utils"
import { WindowResetText, WindowUsageBar } from "./plan-usage-parts"

/** A bucket's window in words: "5-hour limit", "Weekly limit", or the CLI's
 *  own name for one codeg doesn't know. */
export function useAntigravityWindowName(
  bucket: AntigravityQuotaBucket
): string {
  const t = useTranslations("PlanUsage.antigravity")
  switch (bucket.kind) {
    case "five_hour":
      return t("window.fiveHour")
    case "weekly":
      return t("window.weekly")
    case "daily":
      return t("window.daily")
    case "monthly":
      return t("window.monthly")
    default:
      return bucket.label || bucket.window || bucket.id
  }
}

/** Words for an answer without numbers. */
function useStateCopy(read: AntigravityQuotaRead | null): {
  title: string
  hint: string
} {
  const t = useTranslations("PlanUsage.antigravity")
  switch (read?.state) {
    case undefined:
      return { title: t("asking"), hint: t("askingHint") }
    case "not_installed":
      return {
        title: t("notInstalledTitle"),
        hint: t("notInstalledHint"),
      }
    case "not_signed_in":
      return {
        title: t("notSignedInTitle"),
        hint: t("notSignedInHint"),
      }
    case "api_key":
      return { title: t("apiKeyTitle"), hint: t("apiKeyHint") }
    case "unparsed":
      return { title: t("unparsedTitle"), hint: t("unparsedHint") }
    case "ok":
      return { title: t("emptyTitle"), hint: t("emptyHint") }
    default:
      return {
        title: t("failedTitle"),
        hint: read?.message
          ? t("failedHint", { message: read.message })
          : t("failedHintBare"),
      }
  }
}

/**
 * Google Antigravity's plan quota on the Subscription usage page: one block
 * per model group with its five-hour and weekly windows, as the CLI's own
 * `usage` command states them. A window with 20% or less left is
 * highlighted, Google's own mark.
 */
export function AntigravityCard({
  read,
  now,
}: {
  read: AntigravityQuotaRead | null
  now: number
}) {
  const t = useTranslations("PlanUsage.antigravity")
  const label = getAgentLabel("antigravity")
  const groups = read?.state === "ok" ? read.groups : []
  const low = groups.some(isLowGroup)
  const copy = useStateCopy(read)
  return (
    <section
      aria-label={label}
      data-agent="antigravity"
      data-state={read?.state ?? "asking"}
      className="flex flex-col rounded-xl border border-border bg-card p-4"
    >
      <header className="flex flex-wrap items-center gap-2">
        <AgentIcon agentType="antigravity" className="size-4" />
        <h2 className="text-[0.8125rem] font-semibold">{label}</h2>
        {low && (
          <Badge
            variant="outline"
            className="border-amber-500/40 text-amber-700 dark:text-amber-400"
          >
            {t("lowBadge")}
          </Badge>
        )}
      </header>
      {read != null && <CheckedLine read={read} now={now} />}
      {groups.length > 0 ? (
        <ul className="mt-4 space-y-5">
          {groups.map((group, index) => (
            <GroupBlock
              key={`${group.name}:${index}`}
              group={group}
              observedAt={read?.checked_at ?? now}
              now={now}
            />
          ))}
        </ul>
      ) : (
        <div className="mt-3 flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border px-4 py-6 text-center">
          <Gauge
            className="size-8 text-muted-foreground/40"
            aria-hidden="true"
          />
          <p className="text-sm font-medium">{copy.title}</p>
          <p className="max-w-xs break-words text-xs leading-relaxed text-muted-foreground">
            {copy.hint}
          </p>
          {read != null && read.raw_lines.length > 0 && (
            <pre
              data-slot="raw-lines"
              className="mt-1 max-h-48 w-full overflow-auto rounded-md bg-muted/50 p-2 text-start font-mono text-[0.6875rem] leading-relaxed whitespace-pre-wrap"
            >
              {read.raw_lines.join("\n")}
            </pre>
          )}
        </div>
      )}
    </section>
  )
}

/** When the CLI was asked, with which command, and when it may be again. */
function CheckedLine({
  read,
  now,
}: {
  read: AntigravityQuotaRead
  now: number
}) {
  const t = useTranslations("PlanUsage.antigravity")
  const locale = useLocale()
  const age = Math.max(0, now - read.checked_at)
  return (
    <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
      <time
        dateTime={new Date(read.checked_at * 1000).toISOString()}
        title={formatAbsoluteTime(read.checked_at, locale, now)}
      >
        {age < 60
          ? t("checkedJustNow")
          : t("checkedAgo", {
              duration: formatCompactDuration(age, locale),
            })}
      </time>
      {" · "}
      {t("source", { minutes: ANTIGRAVITY_ASK_INTERVAL_SECONDS / 60 })}
      <br />
      <code className="font-mono text-[0.6875rem]">{read.command}</code>
    </p>
  )
}

function GroupBlock({
  group,
  observedAt,
  now,
}: {
  group: AntigravityQuotaGroup
  observedAt: number
  now: number
}) {
  return (
    <li data-group={group.name}>
      <p className="text-sm font-medium">{group.name}</p>
      {group.models.length > 0 && (
        <p className="text-[0.6875rem] leading-relaxed text-muted-foreground">
          {group.models.join(", ")}
        </p>
      )}
      <ul className="mt-2 space-y-3">
        {group.buckets.map((bucket, index) => (
          <BucketRow
            key={`${bucket.id}:${index}`}
            bucket={bucket}
            observedAt={observedAt}
            now={now}
          />
        ))}
      </ul>
    </li>
  )
}

function BucketRow({
  bucket,
  observedAt,
  now,
}: {
  bucket: AntigravityQuotaBucket
  observedAt: number
  now: number
}) {
  const t = useTranslations("PlanUsage.antigravity")
  const name = useAntigravityWindowName(bucket)
  const low = isLowBucket(bucket)
  if (bucket.disabled || bucket.remaining_percent == null) {
    return (
      <li
        data-bucket={bucket.id}
        data-disabled="true"
        className="flex items-baseline justify-between gap-3 text-muted-foreground"
      >
        <span className="text-xs">{name}</span>
        <span className="text-xs">{t("disabled")}</span>
      </li>
    )
  }
  const limit = bucketWindow(bucket, observedAt)
  const left = Math.round(bucket.remaining_percent)
  return (
    <li data-bucket={bucket.id} data-low={low ? "true" : undefined}>
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-xs font-medium">{name}</span>
        <span
          className={cn(
            "shrink-0 font-mono text-xs tabular-nums",
            low && "font-semibold text-amber-600 dark:text-amber-400"
          )}
        >
          {t("left", { percent: left })}
        </span>
      </div>
      <WindowUsageBar
        limit={limit}
        title={name}
        now={now}
        level={low ? (left <= 5 ? "critical" : "high") : "normal"}
        className="mt-1.5"
      />
      {/* An untouched window has no reset time to show. */}
      {!(limit.resets_at == null && left >= 100) && (
        <p className="mt-1 text-end text-[0.6875rem] text-muted-foreground">
          <WindowResetText limit={limit} now={now} withAbsolute />
        </p>
      )}
    </li>
  )
}
