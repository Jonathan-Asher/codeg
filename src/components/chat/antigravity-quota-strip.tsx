"use client"

import { useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { Gauge } from "lucide-react"

import { ComposerDockStrip } from "@/components/chat/composer-dock-strip"
import { useAntigravityWindowName } from "@/components/plan-usage/plan-usage-antigravity"
import { useNowSeconds } from "@/components/plan-usage/plan-usage-parts"
import { useAntigravityQuota } from "@/hooks/use-antigravity-quota"
import {
  lowGroupsForSession,
  sessionModelText,
  tightestBucket,
} from "@/lib/antigravity-quota"
import { formatAbsoluteTime, formatCompactDuration } from "@/lib/plan-usage"
import type { AgentType, SessionConfigOptionInfo } from "@/lib/types"

/**
 * A gentle note under an Antigravity session's composer when the model
 * group it draws on has 20% or less left of a limit window — from the quota
 * answer the backend already holds (asked at most every ten minutes), never
 * a new reading of its own. Dismissible for as long as the session is open.
 */
export function AntigravityQuotaStrip({
  agentType,
  configOptions,
}: {
  agentType?: AgentType | null
  configOptions?: SessionConfigOptionInfo[]
}) {
  const isAntigravity = agentType === "antigravity"
  const read = useAntigravityQuota(isAntigravity)
  const [dismissed, setDismissed] = useState(false)
  if (!isAntigravity || dismissed) return null
  const groups = lowGroupsForSession(read, sessionModelText(configOptions))
  const group = groups[0]
  const bucket = group ? tightestBucket(group) : null
  if (!group || !bucket || read == null) return null
  return (
    <LowQuotaLine
      groupName={group.name}
      bucket={bucket}
      more={groups.length - 1}
      checkedAt={read.checked_at}
      onDismiss={() => setDismissed(true)}
    />
  )
}

function LowQuotaLine({
  groupName,
  bucket,
  more,
  checkedAt,
  onDismiss,
}: {
  groupName: string
  bucket: NonNullable<ReturnType<typeof tightestBucket>>
  more: number
  checkedAt: number
  onDismiss: () => void
}) {
  const t = useTranslations("PlanUsage.antigravity")
  const locale = useLocale()
  const windowName = useAntigravityWindowName(bucket)
  // Re-read once a minute, so "resets in" keeps moving; no new ask.
  const now = useNowSeconds(60_000)
  const percent = Math.round(bucket.remaining_percent ?? 0)
  const title = t("composerLow", {
    group: groupName,
    percent,
    window: windowName,
  })
  const resets =
    bucket.resets_at != null && bucket.resets_at > now
      ? t("composerResets", {
          duration: formatCompactDuration(bucket.resets_at - now, locale),
          time: formatAbsoluteTime(bucket.resets_at, locale, now),
        })
      : null
  const checked = t("composerChecked", {
    duration: formatCompactDuration(Math.max(0, now - checkedAt), locale),
  })
  return (
    <ComposerDockStrip
      role="status"
      tone="warning"
      icon={Gauge}
      title={title}
      meta={
        more > 0 ? (
          <span className="shrink-0 opacity-80">
            {t("composerMore", { count: more })}
          </span>
        ) : undefined
      }
      details={[resets, checked].filter(Boolean).join("\n")}
      onDismiss={onDismiss}
    />
  )
}
