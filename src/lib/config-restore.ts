/**
 * Pending config restores (see `ConfigRestoreInfo`): a model, effort or mode
 * the conversation chose that the backend could not put back when it
 * reconnected the session, for a reason that may pass. The backend keeps the
 * conversation's choice stored and retries on its own for about a minute;
 * only then does the composer say the session runs something else.
 */

import { isModelConfigOption } from "@/lib/model-config-groups"
import type { ConfigRestoreInfo, SessionConfigOptionInfo } from "@/lib/types"

function currentValue(option: SessionConfigOptionInfo): string {
  return option.kind.type === "select"
    ? option.kind.current_value
    : String(option.kind.current_value)
}

/**
 * The restores to tell the user about, model first: the backend has stopped
 * retrying them on its own, and the session does not hold the wanted value
 * (a list that already does is followed by the backend's own update).
 */
export function shownConfigRestores(
  restores: readonly ConfigRestoreInfo[] | null | undefined,
  configOptions: readonly SessionConfigOptionInfo[] | null | undefined
): ConfigRestoreInfo[] {
  if (!restores || restores.length === 0) return []
  const shown = restores.filter((restore) => {
    if (restore.retrying) return false
    const option = configOptions?.find((o) => o.id === restore.config_id)
    return !option || currentValue(option) !== restore.wanted_value
  })
  const isModel = (restore: ConfigRestoreInfo) =>
    Number(isModelRestore(restore, configOptions))
  return shown.sort((a, b) => isModel(b) - isModel(a))
}

/** Whether a restore is for the session's model, which the notice words as a
 *  model switch rather than an option change. */
export function isModelRestore(
  restore: ConfigRestoreInfo,
  configOptions: readonly SessionConfigOptionInfo[] | null | undefined
): boolean {
  const option = configOptions?.find((o) => o.id === restore.config_id)
  return option ? isModelConfigOption(option) : restore.config_id === "model"
}

/**
 * The name the option lists `value` under right now, else the label the
 * backend recorded with the restore.
 */
export function restoreValueLabel(
  configOptions: readonly SessionConfigOptionInfo[] | null | undefined,
  configId: string,
  value: string,
  fallback: string
): string {
  const option = configOptions?.find((o) => o.id === configId)
  if (!option || option.kind.type !== "select") return fallback
  const rows = [
    ...option.kind.options,
    ...option.kind.groups.flatMap((group) => group.options),
  ]
  return rows.find((row) => row.value === value)?.name || fallback
}
