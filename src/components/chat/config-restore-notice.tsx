"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { AlertTriangle, Loader2, RefreshCw } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  localizeConfigOptionLabel,
  localizeConfigValueLabel,
} from "@/lib/agent-label-vocabulary"
import { acpResolveConfigRestore } from "@/lib/api"
import { isModelRestore, restoreValueLabel } from "@/lib/config-restore"
import type {
  AgentType,
  ConfigRestoreInfo,
  SessionConfigOptionInfo,
} from "@/lib/types"

/**
 * Docked above the composer of a session that runs another model (or effort,
 * or mode) than the conversation chose, because the backend could not switch
 * it back after reconnecting and has stopped retrying on its own (see
 * `ConfigRestoreInfo`). The conversation keeps its choice meanwhile.
 *
 * - Try again: one more try now. Should it land, the notice goes away.
 * - Keep <current>: the session's value becomes the conversation's choice.
 *
 * The caller decides which restores to show (`shownConfigRestores`).
 */
export function ConfigRestoreNotice({
  connectionId,
  agentType,
  restores,
  configOptions,
}: {
  connectionId: string
  agentType: AgentType | null | undefined
  restores: ConfigRestoreInfo[]
  configOptions: SessionConfigOptionInfo[] | null | undefined
}) {
  return (
    <div className="flex w-full flex-col gap-2">
      {restores.map((restore) => (
        <ConfigRestoreRow
          key={restore.config_id}
          connectionId={connectionId}
          agentType={agentType}
          restore={restore}
          configOptions={configOptions}
        />
      ))}
    </div>
  )
}

function ConfigRestoreRow({
  connectionId,
  agentType,
  restore,
  configOptions,
}: {
  connectionId: string
  agentType: AgentType | null | undefined
  restore: ConfigRestoreInfo
  configOptions: SessionConfigOptionInfo[] | null | undefined
}) {
  const t = useTranslations("Folder.chat.configRestore")
  const vocabularyT = useTranslations("AgentVocabulary")
  const [busy, setBusy] = useState<"retry" | "keep" | null>(null)

  const label = (value: string, fallback: string) =>
    localizeConfigValueLabel(
      agentType,
      restore.config_id,
      value,
      restoreValueLabel(configOptions, restore.config_id, value, fallback),
      vocabularyT
    )
  const wanted = label(restore.wanted_value, restore.wanted)
  const actual = label(restore.actual_value, restore.actual)
  const text = isModelRestore(restore, configOptions)
    ? t("model", { wanted, actual })
    : t("option", {
        option: localizeConfigOptionLabel(
          agentType,
          restore.config_id,
          restore.option_name,
          vocabularyT
        ),
        wanted,
        actual,
      })

  const resolve = async (keep: boolean) => {
    if (busy) return
    setBusy(keep ? "keep" : "retry")
    try {
      const settled = await acpResolveConfigRestore(
        connectionId,
        restore.config_id,
        keep
      )
      if (!keep && !settled) toast.warning(t("stillFailing", { wanted }))
    } catch {
      toast.error(t("unavailable"))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div
      role="status"
      data-testid="config-restore-notice"
      title={restore.error ?? undefined}
      className="flex w-full flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
    >
      <AlertTriangle aria-hidden className="h-4 w-4 shrink-0" />
      <span className="min-w-40 flex-1 leading-snug">{text}</span>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          size="xs"
          variant="outline"
          className="border-amber-500/40 bg-transparent"
          disabled={busy !== null}
          onClick={() => void resolve(false)}
        >
          {busy === "retry" ? (
            <Loader2 aria-hidden className="h-3 w-3 animate-spin" />
          ) : (
            <RefreshCw aria-hidden className="h-3 w-3" />
          )}
          {busy === "retry" ? t("trying") : t("tryAgain")}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          className="hover:bg-amber-500/15"
          disabled={busy !== null}
          onClick={() => void resolve(true)}
        >
          {t("keep", { actual })}
        </Button>
      </div>
    </div>
  )
}
