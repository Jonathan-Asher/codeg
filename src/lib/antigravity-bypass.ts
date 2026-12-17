import type {
  AntigravityBypassInfo,
  SessionConfigOptionInfo,
  SessionConfigSelectOptionInfo,
} from "@/lib/types"

/**
 * Google Antigravity's Bypass permissions beside the composer's Mode selector
 * (see the backend's `acp::antigravity_bypass`). `agy` applies it only at
 * launch, so picking it, or leaving it, restarts the chat's agent — at once
 * between turns, else when the running turn ends (unless the user restarts
 * now). Meanwhile the backend answers the chat's permission prompts itself
 * when the switch goes into Bypass permissions.
 */

/** The Mode selector's id in `agy acp`. */
const MODE_OPTION_ID = "mode"

/** What the notice above the composer says about the state. */
export type AntigravityBypassNoticeState =
  | { kind: "afterTurn"; entering: boolean }
  | { kind: "restarting"; entering: boolean }
  | { kind: "askGuard" }

/**
 * The notice to show, if any: a switch that waits for the running turn (with
 * Restart now), one that is restarting the agent, or — with nothing waiting —
 * the ask guard. A waiting switch with no turn running restarts at once, so
 * it shows as restarting.
 */
export function antigravityBypassNotice(
  info: AntigravityBypassInfo | null | undefined,
  turnRunning: boolean
): AntigravityBypassNoticeState | null {
  const pending = info?.pending
  if (pending) {
    if (pending.restart_now || !turnRunning) {
      return { kind: "restarting", entering: pending.entering }
    }
    return { kind: "afterTurn", entering: pending.entering }
  }
  if (info?.ask_guard) return { kind: "askGuard" }
  return null
}

/**
 * The selector's rows with the Mode selector's current row marked — the
 * target of a switch the agent does not run yet — so the chip says
 * "… · after this turn". `note` is the localized marker; `null` returns the
 * options unchanged (identity included).
 */
export function markPendingMode(
  options: SessionConfigOptionInfo[],
  note: string | null | undefined
): SessionConfigOptionInfo[] {
  if (!note) return options
  let changed = false
  const next = options.map((option) => {
    if (option.id !== MODE_OPTION_ID || option.kind.type !== "select") {
      return option
    }
    const kind = option.kind
    const mark = (row: SessionConfigSelectOptionInfo) =>
      row.value === kind.current_value
        ? { ...row, name: `${row.name} · ${note}` }
        : row
    changed = true
    return {
      ...option,
      kind: {
        ...kind,
        options: kind.options.map(mark),
        groups: kind.groups.map((group) => ({
          ...group,
          options: group.options.map(mark),
        })),
      },
    }
  })
  return changed ? next : options
}

/**
 * The marker the Mode selector's current row gets for a notice: "after this
 * turn" while the switch waits for the running turn, "restarting" while the
 * agent restarts, nothing otherwise. `t` is the `antigravityBypass`
 * translator.
 */
export function pendingModeNote(
  notice: AntigravityBypassNoticeState | null,
  t: (key: "afterTurnMarker" | "restartingMarker") => string
): string | null {
  if (notice?.kind === "afterTurn") return t("afterTurnMarker")
  if (notice?.kind === "restarting") return t("restartingMarker")
  return null
}
