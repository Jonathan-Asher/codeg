"use client"

import { useTranslations } from "next-intl"
import { Info } from "lucide-react"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import type { PoolWindowSplit } from "@/lib/plan-usage"
import { cn } from "@/lib/utils"
import { ELSEWHERE_HATCH } from "./plan-usage-parts"

/**
 * Where a pool account's window use came from: "38% from the pool · 12%
 * elsewhere (estimate)", or plainly that the pool can't say yet. A window's
 * meter counts every use of the subscription; the pool knows only its own
 * requests, so the split is the pool's estimate, and the info button says
 * what "elsewhere" covers and how sure the pool is.
 */
export function PoolSourcesLine({
  split,
  className,
}: {
  split: PoolWindowSplit
  className?: string
}) {
  const t = useTranslations("PlanUsage.pool.sources")
  const text =
    split.kind === "learning"
      ? split.evidence > 0
        ? t("learningEvidence", { evidence: split.evidence })
        : t("learning")
      : t("split", {
          pool: split.pool,
          elsewhere: split.elsewhere,
          quality: split.quality,
        })
  return (
    <p
      data-slot="pool-sources"
      data-kind={split.kind}
      data-quality={split.kind === "split" ? split.quality : undefined}
      className={cn(
        "flex items-center gap-1 text-[0.6875rem] text-muted-foreground",
        className
      )}
    >
      <span className="min-w-0 tabular-nums">{text}</span>
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-slot="pool-sources-info"
            aria-label={t("infoLabel")}
            title={t("elsewhereMeans")}
            className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <Info className="size-3" aria-hidden="true" />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          data-slot="pool-sources-details"
          className="w-80 gap-2 p-3 text-xs leading-relaxed"
        >
          <p className="font-medium">{t("infoTitle")}</p>
          <p className="flex items-start gap-2">
            <Swatch />
            <span>{t("poolMeans")}</span>
          </p>
          <p className="flex items-start gap-2">
            <Swatch elsewhere />
            <span>{t("elsewhereMeans")}</span>
          </p>
          <p className="text-muted-foreground">{t("how")}</p>
          <SourcesDetails split={split} />
        </PopoverContent>
      </Popover>
    </p>
  )
}

/** What the pool knows beyond the two numbers: its band, what it saw for
 *  certain, and why it may be rough. */
function SourcesDetails({ split }: { split: PoolWindowSplit }) {
  const t = useTranslations("PlanUsage.pool.sources")
  const lines: string[] = []
  if (split.kind === "learning") {
    lines.push(t("learningNote"))
  } else if (split.quality === "exact") {
    lines.push(t("exactNote"))
  } else if (split.high > split.low) {
    lines.push(t("range", { low: split.low, high: split.high }))
  }
  if (
    split.evidence > 0 &&
    !(split.kind === "split" && split.quality === "exact")
  ) {
    lines.push(t("evidence", { evidence: split.evidence }))
  }
  if (split.kind === "split" && split.partial) lines.push(t("partialNote"))
  if (lines.length === 0) return null
  return (
    <div data-slot="pool-sources-notes" className="space-y-1">
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
    </div>
  )
}

/** A bit of bar, as the pool's part or the part from elsewhere is drawn. */
function Swatch({ elsewhere = false }: { elsewhere?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className="relative mt-1 h-2 w-4 shrink-0 overflow-hidden rounded-full bg-primary"
    >
      {elsewhere && (
        <span
          className="absolute inset-0"
          style={{ backgroundImage: ELSEWHERE_HATCH }}
        />
      )}
    </span>
  )
}
