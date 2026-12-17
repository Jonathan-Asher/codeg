import type {
  AntigravityQuotaBucket,
  AntigravityQuotaGroup,
  AntigravityQuotaRead,
  PlanUsageWindow,
  ProviderUsageReport,
  SessionConfigOptionInfo,
} from "@/lib/types"

/**
 * Reading the Antigravity CLI's quota answer (`agy usage --output-format
 * json`, asked by the backend at most every ten minutes): which groups run
 * low, which group a session's model draws on, and the window shape the
 * shared usage bars draw.
 */

/** Google's own "running low" mark: this much or less left of a window. */
export const ANTIGRAVITY_LOW_PERCENT = 20

/** How long the backend keeps an answer before it may ask the CLI again. */
export const ANTIGRAVITY_ASK_INTERVAL_SECONDS = 10 * 60

export function isLowBucket(bucket: AntigravityQuotaBucket): boolean {
  return (
    !bucket.disabled &&
    bucket.remaining_percent != null &&
    bucket.remaining_percent <= ANTIGRAVITY_LOW_PERCENT
  )
}

/** The window with the least left; disabled ones don't count. */
export function tightestBucket(
  group: AntigravityQuotaGroup
): AntigravityQuotaBucket | null {
  let best: AntigravityQuotaBucket | null = null
  for (const bucket of group.buckets) {
    if (bucket.disabled || bucket.remaining_percent == null) continue
    if (
      best == null ||
      bucket.remaining_percent < (best.remaining_percent ?? 100)
    ) {
      best = bucket
    }
  }
  return best
}

export function isLowGroup(group: AntigravityQuotaGroup): boolean {
  return group.buckets.some(isLowBucket)
}

/** A bucket in the shape the shared usage bar and reset text draw. */
/** A reset time, or null for the epoch-like placeholder an unused window
 *  reports (anything before 2020). Seconds since the epoch. */
export function realResetTime(
  resetsAt: number | null | undefined
): number | null {
  if (resetsAt == null || !Number.isFinite(resetsAt)) return null
  return resetsAt < 1_577_836_800 ? null : resetsAt
}

export function bucketWindow(
  bucket: AntigravityQuotaBucket,
  observedAt: number
): PlanUsageWindow {
  const left = bucket.remaining_percent ?? 100
  return {
    id: bucket.id,
    kind:
      bucket.kind === "five_hour"
        ? "session"
        : bucket.kind === "weekly"
          ? "weekly"
          : "other",
    label: bucket.label ?? bucket.window,
    used_percent: Math.min(100, Math.max(0, 100 - left)),
    // A window that was never used comes back with an empty reset time
    // (the Unix epoch), which read as "reset 20,794 days ago".
    resets_at: realResetTime(bucket.resets_at),
    window_minutes:
      bucket.kind === "five_hour"
        ? 300
        : bucket.kind === "weekly"
          ? 10_080
          : null,
    observed_at: observedAt,
  }
}

/** Lowercase letters and digits only, for loose name matching. */
function squash(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "")
}

/** The base of a model name: "Gemini 3.1 Pro (High)" → "gemini31pro". */
function modelBase(name: string): string {
  return squash(name.replace(/\([^)]*\)/g, " "))
}

/**
 * The group a session's model draws on: one whose description names the
 * model, else by maker — a Gemini model in the Gemini group, any other in
 * the one group that isn't Gemini's. `null` when it can't be told.
 */
export function groupForModel(
  groups: readonly AntigravityQuotaGroup[],
  modelText: string | null
): AntigravityQuotaGroup | null {
  if (!modelText) return null
  const model = squash(modelText)
  if (!model) return null
  for (const group of groups) {
    for (const name of group.models) {
      const base = modelBase(name)
      if (base.length >= 3 && (model.includes(base) || base.includes(model))) {
        return group
      }
    }
  }
  const isGemini = model.includes("gemini")
  const byMaker = groups.filter(
    (group) => squash(group.name).includes("gemini") === isGemini
  )
  return byMaker.length === 1 ? byMaker[0] : null
}

/** The current model of a session, as text to match against the groups. */
export function sessionModelText(
  configOptions: readonly SessionConfigOptionInfo[] | null | undefined
): string | null {
  const option = configOptions?.find(
    (o) => o.category === "model" || o.id === "model"
  )
  if (!option || option.kind.type !== "select") return null
  const kind = option.kind
  const value = kind.current_value
  const entry =
    kind.options.find((o) => o.value === value) ??
    kind.groups.flatMap((g) => g.options).find((o) => o.value === value)
  return [entry?.name, value].filter(Boolean).join(" ") || null
}

/**
 * The low groups a session should hear about: its own model's group when
 * that can be told (and only if low), else every low group.
 */
export function lowGroupsForSession(
  read: AntigravityQuotaRead | null,
  modelText: string | null
): AntigravityQuotaGroup[] {
  if (!read || read.state !== "ok") return []
  const own = groupForModel(read.groups, modelText)
  if (own) return isLowGroup(own) ? [own] : []
  return read.groups.filter(isLowGroup)
}

/** Whether the Subscription usage page shows an Antigravity card: once the
 *  CLI is here, or while Antigravity is on in codeg or was used lately. */
export function showsAntigravityCard(
  report: ProviderUsageReport | null
): boolean {
  const read = report?.antigravity
  if (!read) return false
  if (read.state !== "not_installed") return true
  return (
    read.agent_enabled === true ||
    report.unreported.some((row) => row.agent_type === "antigravity")
  )
}

/** Whether the page shows the Mistral Vibe card: once `vibe-acp` is
 *  installed on the server. */
export function showsMistralVibeCard(
  report: ProviderUsageReport | null
): boolean {
  const read = report?.mistral_vibe
  return read != null && read.state !== "not_installed"
}

/** Whether the page shows the Mistral card: Pi used Mistral this month or
 *  the month before, or the plan was set up. */
export function showsMistralCard(report: ProviderUsageReport | null): boolean {
  const read = report?.mistral
  if (!read) return false
  return read.configured || read.calls > 0 || read.previous_period_calls > 0
}
