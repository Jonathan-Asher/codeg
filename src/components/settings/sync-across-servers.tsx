"use client"

/**
 * "Same on all my servers" for one settings group: which machine the group
 * is saved on, the switch that also saves it on the others, and how the last
 * save went on each of them (`hooks/use-settings-sync`).
 */

import { useId, type ReactNode } from "react"
import { useLocale, useTranslations } from "next-intl"
import { Loader2, RefreshCw, ServerCog } from "lucide-react"

import { SettingCard, SettingRow } from "@/components/shared/setting-card"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import type { SettingsSyncControl } from "@/hooks/use-settings-sync"
import type { SyncServerResult } from "@/lib/settings-sync/fan-out"
import { cn } from "@/lib/utils"

/** `Intl.ListFormat`, which the project's TypeScript lib does not declare. */
type ListFormatCtor = new (
  locale: string,
  options: { style: "long"; type: "conjunction" }
) => { format: (items: string[]) => string }

/** "Box", "Box and Lab", "Box, Lab and Studio" in the page's language. */
export function useListFormatter(): (names: string[]) => string {
  const locale = useLocale()
  return (names) => {
    const ListFormat = (Intl as unknown as { ListFormat?: ListFormatCtor })
      .ListFormat
    if (!ListFormat) return names.join(", ")
    try {
      return new ListFormat(locale, {
        style: "long",
        type: "conjunction",
      }).format(names)
    } catch {
      return names.join(", ")
    }
  }
}

function ResultLine({
  result,
  localName,
}: {
  result: SyncServerResult
  localName: string
}) {
  const t = useTranslations("SettingsSync")
  const name = result.name
  const message = result.message ?? ""
  const text = (() => {
    switch (result.status) {
      case "ok":
        return t("result.ok", { name })
      case "partial":
        return t("result.partial", { name })
      case "unreachable":
        return t("result.unreachable", { name })
      case "outdated":
        return t("result.outdated", { name })
      case "unauthorized":
        return t("result.unauthorized", { name })
      case "skipped":
        return t("result.skipped", { name, machine: localName })
      case "failed":
        return message
          ? t("result.failedWith", { name, message })
          : t("result.failed", { name })
    }
  })()
  const good = result.status === "ok"
  const bad = result.status === "failed" || result.status === "skipped"
  return (
    <li
      data-status={result.status}
      className={cn(
        "text-xs leading-5",
        good && "text-muted-foreground",
        bad && "text-destructive",
        !good && !bad && "text-amber-600 dark:text-amber-400"
      )}
    >
      {text}
    </li>
  )
}

interface SyncAcrossServersProps {
  sync: SettingsSyncControl
  /** Copy what this window's server has now to the others. */
  onCopyNow: () => void
  /** What the group covers, or how its key travels. */
  note?: ReactNode
  /** While the section itself is loading or saving. */
  disabled?: boolean
  className?: string
}

export function SyncAcrossServers({
  sync,
  onCopyNow,
  note,
  disabled,
  className,
}: SyncAcrossServersProps) {
  const t = useTranslations("SettingsSync")
  const formatList = useListFormatter()
  const id = useId()
  if (!sync.available) return null

  const machine = sync.target.name
  const others = formatList(sync.others)
  const pending = sync.pendingNames

  return (
    <SettingCard className={cn("mt-3", className)} data-testid="settings-sync">
      <SettingRow
        icon={ServerCog}
        title={t("title")}
        htmlFor={id}
        description={
          sync.synced
            ? t("descriptionOn", { machine, others })
            : t("descriptionOff", { machine, others })
        }
        control={
          <Switch
            id={id}
            checked={sync.synced}
            disabled={disabled}
            onCheckedChange={sync.setSynced}
          />
        }
      >
        {sync.synced ? (
          <div className="flex flex-col gap-2">
            {note ? (
              <p className="text-xs leading-5 text-muted-foreground">{note}</p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={disabled || sync.running}
                title={t("copyNowHint", { machine, others })}
                onClick={onCopyNow}
              >
                {sync.running ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden />
                ) : null}
                {t("copyNow")}
              </Button>
            </div>
            {sync.results && sync.results.length > 0 ? (
              <ul aria-live="polite" className="flex flex-col">
                {sync.results.map((result) => (
                  <ResultLine
                    key={String(result.serverId)}
                    result={result}
                    localName={sync.target.localName}
                  />
                ))}
              </ul>
            ) : null}
            {pending.length > 0 ? (
              <div
                role="status"
                className="flex flex-wrap items-center gap-2 text-xs leading-5 text-amber-600 dark:text-amber-400"
              >
                <span>{t("pending", { servers: formatList(pending) })}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={sync.running}
                  onClick={() => void sync.retry()}
                >
                  <RefreshCw className="size-3.5" aria-hidden />
                  {t("retry")}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </SettingRow>
    </SettingCard>
  )
}
