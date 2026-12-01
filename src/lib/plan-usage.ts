import type {
  PlanUsageAgent,
  PlanUsageBalance,
  PlanUsagePool,
  PlanUsagePoolAccount,
  PlanUsagePoolAccountState,
  PlanUsagePoolWindowSources,
  PlanUsageReport,
  PlanUsageSnapshot,
  PlanUsageWindow,
} from "@/lib/types"

/** A reading older than this is flagged stale: usage on other machines (or
 *  the provider's own apps) since then is not in it. */
export const PLAN_USAGE_STALE_AFTER_SECONDS = 60 * 60

/** The providers the screen shows, in card order. */
export const PLAN_USAGE_AGENTS = [
  "claude_code",
  "codex",
  "grok",
] as const satisfies readonly PlanUsageAgent[]

/** Providers whose numbers are asked for, not reported: a card only once an
 *  ask has answered (or said why it couldn't), and never an empty line in
 *  the status bar's preview. */
export const PLAN_USAGE_ASKED_AGENTS: readonly PlanUsageAgent[] = ["grok"]

/** The providers the status bar's preview lists: every reported one, and an
 *  asked one only once it has a reading. */
export function previewAgents(
  report: PlanUsageReport | null
): PlanUsageAgent[] {
  return PLAN_USAGE_AGENTS.filter(
    (agent) =>
      !PLAN_USAGE_ASKED_AGENTS.includes(agent) ||
      findSnapshot(report, agent) != null
  )
}

/** Snapshots pushed while a fetch was in flight, which the fetch's answer
 *  may predate: Claude Code's live readings and Grok's asked ones. */
const PUSHED_AGENTS: readonly PlanUsageAgent[] = ["claude_code", "grok"]

/** How far a window's own report time may trail the snapshot's before the
 *  window says so — a Claude update touches one window and leaves the rest. */
const WINDOW_LAG_NOTE_SECONDS = 60

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

export function findSnapshot(
  report: PlanUsageReport | null,
  agent: PlanUsageAgent
): PlanUsageSnapshot | null {
  return report?.snapshots.find((s) => s.agent === agent) ?? null
}

/** Fold a pushed snapshot into the report, replacing that agent's entry. */
export function replaceSnapshot(
  report: PlanUsageReport | null,
  snapshot: PlanUsageSnapshot
): PlanUsageReport {
  const base: PlanUsageReport = report ?? {
    snapshots: [],
    codex_sessions_dir: null,
    codex_rollouts_found: false,
  }
  return {
    ...base,
    snapshots: [
      ...base.snapshots.filter((s) => s.agent !== snapshot.agent),
      snapshot,
    ],
  }
}

/** Fold a pushed account-pool reading into the report; `null` means the
 *  pool went away. */
export function replacePool(
  report: PlanUsageReport | null,
  pool: PlanUsagePool | null
): PlanUsageReport {
  const base: PlanUsageReport = report ?? {
    snapshots: [],
    codex_sessions_dir: null,
    codex_rollouts_found: false,
  }
  return { ...base, pool }
}

/**
 * Take a fetched report without losing a live push that overtook it: a
 * Claude snapshot pushed while the request was in flight is newer than the
 * one the response carries (or the response has none yet), so it stays; so
 * does a pool reading taken after the response's. Everything else comes from
 * the response as-is.
 */
export function mergeFetchedReport(
  current: PlanUsageReport | null,
  fetched: PlanUsageReport
): PlanUsageReport {
  let merged = fetched
  for (const agent of PUSHED_AGENTS) {
    const pushed = findSnapshot(current, agent)
    if (!pushed || (pushed.source !== "live" && pushed.source !== "asked")) {
      continue
    }
    const answered = findSnapshot(fetched, agent)
    if (!answered || answered.observed_at < pushed.observed_at) {
      merged = replaceSnapshot(merged, pushed)
    }
  }
  const pushedPool = current?.pool
  if (
    pushedPool &&
    fetched.pool &&
    pushedPool.checked_at > fetched.pool.checked_at
  ) {
    merged = { ...merged, pool: pushedPool }
  }
  return merged
}

export function isSnapshotStale(
  snapshot: PlanUsageSnapshot,
  now: number
): boolean {
  return now - snapshot.observed_at > PLAN_USAGE_STALE_AFTER_SECONDS
}

/** The window rolled over after its reading was taken, so the number no
 *  longer describes it. */
export function hasWindowReset(window: PlanUsageWindow, now: number): boolean {
  return window.resets_at != null && window.resets_at <= now
}

/** When this window was reported, if meaningfully earlier than the snapshot
 *  it sits in; `null` when it is as fresh as the rest. */
export function windowLagSince(
  window: PlanUsageWindow,
  snapshot: PlanUsageSnapshot
): number | null {
  const at = window.observed_at
  if (at == null) return null
  return snapshot.observed_at - at > WINDOW_LAG_NOTE_SECONDS ? at : null
}

/**
 * Whole-number used / left percentages that always add up to 100. A window
 * reads "100% used" only once it is actually full and "0% used" only while
 * nothing is used, so rounding never claims a limit was hit (or untouched)
 * when it wasn't.
 */
export function splitPercent(usedPercent: number): {
  used: number
  left: number
} {
  const raw = Number.isFinite(usedPercent)
    ? Math.min(100, Math.max(0, usedPercent))
    : 0
  let used = Math.round(raw)
  if (raw > 0 && used === 0) used = 1
  if (raw < 100 && used === 100) used = 99
  return { used, left: 100 - used }
}

export type PlanUsageLevel = "normal" | "high" | "critical"

/** A pool window's use split by where it came from, in whole percents that
 *  add up to the used percent shown (`splitPercent`). */
export type PoolWindowSplit =
  | {
      kind: "split"
      used: number
      pool: number
      elsewhere: number
      /** The band the pool puts elsewhere in; equal ends when it is sure. */
      low: number
      high: number
      /** Seen for certain (0 when none). */
      evidence: number
      /** `exact`: nothing went through the pool this period. `rough`: low
       *  confidence, or records that start after the period did. */
      quality: "exact" | "estimate" | "rough"
      partial: boolean
    }
  | { kind: "learning"; used: number; evidence: number }

/**
 * The pool's estimate of where a window's use came from, fitted to the
 * reading on screen: elsewhere is kept (never more than what is used) and the
 * pool's part is the rest, so the two always add up to the used percent
 * shown. `null` when the pool has no estimate for the window, nothing of it
 * is used, or the window rolled over since its reading.
 */
export function poolWindowSplit(
  limit: PlanUsageWindow,
  sources: PlanUsagePoolWindowSources | null | undefined,
  now: number
): PoolWindowSplit | null {
  if (!sources || hasWindowReset(limit, now)) return null
  const { used } = splitPercent(limit.used_percent)
  if (used === 0) return null
  const whole = (value: number | null | undefined, fallback: number) =>
    Number.isFinite(value)
      ? Math.min(used, Math.max(0, Math.round(value as number)))
      : fallback
  const evidence = whole(sources.evidence_percent, 0)
  if (sources.state === "learning") {
    return { kind: "learning", used, evidence }
  }
  if (!Number.isFinite(sources.elsewhere_percent)) return null
  const elsewhere = Math.max(whole(sources.elsewhere_percent, 0), evidence)
  const low = Math.min(whole(sources.elsewhere_low, elsewhere), elsewhere)
  const high = Math.max(whole(sources.elsewhere_high, elsewhere), elsewhere)
  const partial = sources.partial === true
  const quality =
    sources.no_pool_use && !partial
      ? "exact"
      : partial ||
          (sources.confidence !== "high" && sources.confidence !== "medium")
        ? "rough"
        : "estimate"
  return {
    kind: "split",
    used,
    pool: used - elsewhere,
    elsewhere,
    low,
    high,
    evidence,
    quality,
    partial,
  }
}

export function usageLevel(usedPercent: number): PlanUsageLevel {
  if (usedPercent >= 90) return "critical"
  if (usedPercent >= 75) return "high"
  return "normal"
}

/**
 * The window closest to its limit — the one that stops the agent first.
 * Windows that rolled over since their reading are skipped: their number no
 * longer describes them. `null` when no window is left.
 */
export function tightestWindow(
  snapshot: PlanUsageSnapshot,
  now: number
): PlanUsageWindow | null {
  return tightestOf(snapshot.windows, now)
}

function tightestOf(
  windows: readonly PlanUsageWindow[],
  now: number
): PlanUsageWindow | null {
  let tightest: PlanUsageWindow | null = null
  for (const window of windows) {
    if (hasWindowReset(window, now)) continue
    if (tightest == null || window.used_percent > tightest.used_percent) {
      tightest = window
    }
  }
  return tightest
}

/** One provider's entry in the status-bar preview. */
export interface PlanUsagePreviewEntry {
  agent: PlanUsageAgent
  /** Its tightest window — or, behind an account pool, the serving
   *  account's 5-hour window. */
  window: PlanUsageWindow
  /** Whole-number percent used, as `splitPercent` shows it. */
  percent: number
  level: PlanUsageLevel
  stale: boolean
  /** Behind an account pool: the account serving now, and how many of the
   *  pool's accounts are exhausted. */
  pool?: { account: string; exhausted: number }
}

const LEVEL_RANK: Record<PlanUsageLevel, number> = {
  normal: 0,
  high: 1,
  critical: 2,
}

/**
 * One entry per provider with a current reading, in card order: its tightest
 * window, tinted by how close it is. A fresh reading that says the limit was
 * reached is critical whatever its percentage; a stale one keeps only its
 * numbers, the same way the page drops its status badge. Providers with no
 * reading, or whose every window has rolled over since, are left out.
 */
export function planUsagePreview(
  report: PlanUsageReport | null,
  now: number
): PlanUsagePreviewEntry[] {
  const entries: PlanUsagePreviewEntry[] = []
  const pool = activePool(report)
  for (const agent of PLAN_USAGE_AGENTS) {
    if (pool && pool.agent === agent) {
      const entry = poolPreviewEntry(pool, now)
      if (entry) {
        entries.push(entry)
        continue
      }
    }
    const snapshot = findSnapshot(report, agent)
    if (!snapshot) continue
    const window = tightestWindow(snapshot, now)
    if (!window) continue
    const stale = isSnapshotStale(snapshot, now)
    const limited = !stale && snapshot.status === "limited"
    entries.push({
      agent,
      window,
      percent: splitPercent(window.used_percent).used,
      level: limited ? "critical" : usageLevel(window.used_percent),
      stale,
    })
  }
  return entries
}

/** The single tightest entry, for the compact bar: highest percentage first,
 *  then the more severe level; ties keep card order. */
export function tightestPreviewEntry(
  entries: readonly PlanUsagePreviewEntry[]
): PlanUsagePreviewEntry | null {
  let tightest: PlanUsagePreviewEntry | null = null
  for (const entry of entries) {
    if (
      tightest == null ||
      entry.window.used_percent > tightest.window.used_percent ||
      (entry.window.used_percent === tightest.window.used_percent &&
        LEVEL_RANK[entry.level] > LEVEL_RANK[tightest.level])
    ) {
      tightest = entry
    }
  }
  return tightest
}

// ─── Account pool ───────────────────────────────────────────────────────

/** Pool numbers this old are no longer being refreshed: the pool's last ask
 *  (the backend asks every minute), and an account's newest reading (the
 *  pool probes each account about every minute and reads the serving one's
 *  response headers as well). */
export const PLAN_USAGE_POOL_STALE_AFTER_SECONDS = 10 * 60

/** The report's account pool when it has accounts to show. A configured pool
 *  that never answered has none: the agent's own reading stands in for it. */
export function activePool(
  report: PlanUsageReport | null
): PlanUsagePool | null {
  const pool = report?.pool
  return pool && pool.accounts.length > 0 ? pool : null
}

/** A configured pool that never answered, for the notice beside the agent's
 *  own reading. */
export function unansweredPool(
  report: PlanUsageReport | null
): PlanUsagePool | null {
  const pool = report?.pool
  return pool && pool.accounts.length === 0 && pool.error != null ? pool : null
}

export function isPoolStale(pool: PlanUsagePool, now: number): boolean {
  return (
    pool.stale || now - pool.checked_at > PLAN_USAGE_POOL_STALE_AFTER_SECONDS
  )
}

/**
 * Whether an account's failing usage check is worth a word, and how old its
 * numbers are then (`age` in seconds; `null` when it has no reading at all).
 * The pool's probe endpoint is rate-limited and the pool backs off on it, so
 * a failure or two is routine; it only matters once the newest reading is
 * older than {@link PLAN_USAGE_POOL_STALE_AFTER_SECONDS}. `null` otherwise.
 */
export function poolAccountProbeWarning(
  account: PlanUsagePoolAccount,
  now: number
): { age: number | null } | null {
  if (account.probe_failures <= 0) return null
  const at = account.observed_at
  if (at == null || at <= 0) return { age: null }
  const age = Math.max(0, now - at)
  return age > PLAN_USAGE_POOL_STALE_AFTER_SECONDS ? { age } : null
}

/** Tint for a pool account's window: amber from the pool's switch threshold,
 *  where it moves requests elsewhere; red once the window is full. */
export function poolUsageLevel(
  usedPercent: number,
  switchThreshold: number
): PlanUsageLevel {
  if (usedPercent >= 100) return "critical"
  if (usedPercent >= switchThreshold) return "high"
  return "normal"
}

const HELD_STATES: readonly PlanUsagePoolAccountState[] = [
  "exhausted",
  "reserved",
  "at_threshold",
  "cooling_down",
]

/** The account's state now: a hold that has run out since the reading
 *  counts as over. */
export function poolAccountState(
  account: PlanUsagePoolAccount,
  now: number
): PlanUsagePoolAccountState {
  if (
    HELD_STATES.includes(account.state) &&
    account.blocked_until != null &&
    account.blocked_until <= now
  ) {
    return "available"
  }
  return account.state
}

/** The pool's accounts in the order new requests take them, and whether
 *  the pool has an order at all (else it balances across them). The order is
 *  the accounts' configured priorities; a pool that only prefers one account
 *  starts from that account, then the rest as listed. API providers follow
 *  the Claude accounts and are not part of the order. */
export function poolOrder(pool: PlanUsagePool): {
  accounts: PlanUsagePoolAccount[]
  ordered: boolean
} {
  const claude = pool.accounts.filter((a) => !a.provider)
  const providers = pool.accounts.filter((a) => a.provider)
  const rank = (a: PlanUsagePoolAccount) =>
    typeof a.priority === "number" ? a.priority : Number.POSITIVE_INFINITY
  if (claude.some((a) => typeof a.priority === "number")) {
    const sorted = claude
      .map((account, index) => ({ account, index }))
      .sort((x, y) => rank(x.account) - rank(y.account) || x.index - y.index)
      .map(({ account }) => account)
    return { accounts: [...sorted, ...providers], ordered: true }
  }
  const preferred = claude.find((a) => a.preferred)
  if (preferred) {
    return {
      accounts: [
        preferred,
        ...claude.filter((a) => a !== preferred),
        ...providers,
      ],
      ordered: true,
    }
  }
  return { accounts: [...claude, ...providers], ordered: false }
}

/** `list` with the item at `from` moved to `to`. */
export function moveInList<T>(
  list: readonly T[],
  from: number,
  to: number
): T[] {
  const next = [...list]
  const [item] = next.splice(from, 1)
  next.splice(Math.max(0, Math.min(to, next.length)), 0, item)
  return next
}

/** A time a hold ends: the clock time when it is within a day, else the
 *  weekday and time. */
export function formatHoldEnd(
  epochSeconds: number,
  locale: string,
  now: number
): string {
  const soon = epochSeconds - now < 20 * 3600
  return new Intl.DateTimeFormat(locale, {
    ...(soon ? {} : { weekday: "short" }),
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(epochSeconds * 1000))
}

/** The account the pool serves from now: the one it names, else the first
 *  enabled account. */
export function servingAccount(
  pool: PlanUsagePool
): PlanUsagePoolAccount | null {
  return (
    pool.accounts.find((a) => a.serving) ??
    pool.accounts.find((a) => a.enabled) ??
    null
  )
}

/** How many enabled accounts are exhausted now. */
export function exhaustedAccountCount(
  pool: PlanUsagePool,
  now: number
): number {
  return pool.accounts.filter(
    (a) => a.enabled && poolAccountState(a, now) === "exhausted"
  ).length
}

/** The next reset of any enabled account's window still ahead, in epoch
 *  seconds; `null` when none is known. */
export function poolNextReset(pool: PlanUsagePool, now: number): number | null {
  let next: number | null = null
  for (const account of pool.accounts) {
    if (!account.enabled) continue
    for (const window of account.windows) {
      const at = window.resets_at
      if (at != null && at > now && (next == null || at < next)) next = at
    }
  }
  return next
}

/** Every enabled account is held back right now; `resumesAt` is when the
 *  first frees up, if known. */
export function poolExhaustion(
  pool: PlanUsagePool,
  now: number
): { exhausted: boolean; resumesAt: number | null } {
  if (!pool.exhausted) return { exhausted: false, resumesAt: null }
  if (pool.resumes_at != null && pool.resumes_at <= now) {
    return { exhausted: false, resumesAt: null }
  }
  return { exhausted: true, resumesAt: pool.resumes_at }
}

/** The status-bar entry behind a pool: the serving account's 5-hour window
 *  (or its tightest, without one), red when every account is held back. */
function poolPreviewEntry(
  pool: PlanUsagePool,
  now: number
): PlanUsagePreviewEntry | null {
  const account = servingAccount(pool)
  if (!account) return null
  const fiveHour = account.windows.find(
    (w) => w.id === "five_hour" && !hasWindowReset(w, now)
  )
  const window = fiveHour ?? tightestOf(account.windows, now)
  if (!window) return null
  return {
    agent: pool.agent,
    window,
    percent: splitPercent(window.used_percent).used,
    level: poolExhaustion(pool, now).exhausted
      ? "critical"
      : poolUsageLevel(window.used_percent, pool.switch_threshold),
    stale: isPoolStale(pool, now),
    pool: {
      account: account.name,
      exhausted: exhaustedAccountCount(pool, now),
    },
  }
}

/** A window's display name as a message key (under `PlanUsage.window`) plus
 *  its values. Keys are literal so next-intl can type-check them. */
export type PlanUsageWindowName =
  | { key: "session5h" }
  | { key: "sessionSpan"; values: { span: string } }
  | { key: "weekly" }
  | { key: "weeklyModel"; values: { model: string } }
  | { key: "weeklyWithExtra" }
  | { key: "extraUsage" }
  | { key: "monthly" }
  | { key: "daily" }
  | { key: "creditPeriod" }
  | { key: "other"; values: { label: string } }

export function windowName(window: PlanUsageWindow): PlanUsageWindowName {
  switch (window.kind) {
    case "session":
      return window.window_minutes === 300
        ? { key: "session5h" }
        : { key: "sessionSpan", values: { span: window.label } }
    case "weekly":
      return { key: "weekly" }
    case "weekly_model":
      return { key: "weeklyModel", values: { model: window.label } }
    default:
      if (window.id === "overage") return { key: "extraUsage" }
      // Grok's credit windows, named by the period its billing states.
      if (window.id === "monthly") return { key: "monthly" }
      if (window.id === "daily") return { key: "daily" }
      if (window.id === "period") return { key: "creditPeriod" }
      if (window.id === "seven_day_overage_included") {
        return { key: "weeklyWithExtra" }
      }
      return { key: "other", values: { label: window.label } }
  }
}

function unitFormatter(
  locale: string,
  unit: "day" | "hour" | "minute"
): Intl.NumberFormat {
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit,
    unitDisplay: "narrow",
  })
}

/**
 * A short span of time — `2d 4h`, `2h 14m`, `14m`, `<1m` — with the unit
 * names localized. Two units at most: reset times are read at a glance.
 */
export function formatCompactDuration(seconds: number, locale: string): string {
  const total = Math.max(0, Math.floor(seconds))
  const minute = unitFormatter(locale, "minute")
  if (total < 60) return `<${minute.format(1)}`
  const days = Math.floor(total / 86_400)
  const hours = Math.floor((total % 86_400) / 3_600)
  const minutes = Math.floor((total % 3_600) / 60)
  const parts: string[] = []
  if (days > 0) {
    parts.push(unitFormatter(locale, "day").format(days))
    if (hours > 0) parts.push(unitFormatter(locale, "hour").format(hours))
  } else if (hours > 0) {
    parts.push(unitFormatter(locale, "hour").format(hours))
    if (minutes > 0) parts.push(minute.format(minutes))
  } else {
    parts.push(minute.format(minutes))
  }
  return parts.join(" ")
}

/** A wall-clock time with its day, e.g. `Fri, Sep 26, 6:00 PM`; the year only
 *  when it isn't this one. */
export function formatAbsoluteTime(
  epochSeconds: number,
  locale: string,
  now: number
): string {
  const date = new Date(epochSeconds * 1000)
  const sameYear = date.getFullYear() === new Date(now * 1000).getFullYear()
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  }).format(date)
}

/** A balance amount: dollars as currency, credits as a plain number. */
export function formatBalanceAmount(
  amount: number,
  unit: PlanUsageBalance["unit"],
  locale: string
): string {
  const value = Number.isFinite(amount) ? amount : 0
  if (unit === "usd") {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value)
  }
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(
    value
  )
}

/** What a balance row says, as a message key and its values — formatted
 *  by the caller, which knows the locale. `null` when the balance states
 *  nothing showable. */
export type BalanceLine =
  | { key: "paygOff" }
  | { key: "paygUsed"; used: number; limit: number }
  | { key: "paygLeft"; remaining: number }
  | { key: "prepaidNone" }
  | { key: "prepaidLeft"; remaining: number }
  | { key: "creditsUnlimited" }
  | { key: "creditsLeft"; remaining: number }

export function balanceLine(balance: PlanUsageBalance): BalanceLine | null {
  switch (balance.id) {
    case "pay_as_you_go":
      // A cap of zero allows no pay-as-you-go use at all.
      if (balance.limit != null && balance.limit <= 0) return { key: "paygOff" }
      if (balance.limit != null && balance.used != null) {
        return { key: "paygUsed", used: balance.used, limit: balance.limit }
      }
      if (balance.remaining != null) {
        return { key: "paygLeft", remaining: balance.remaining }
      }
      return null
    case "prepaid":
      if (balance.remaining == null) return null
      return balance.remaining > 0
        ? { key: "prepaidLeft", remaining: balance.remaining }
        : { key: "prepaidNone" }
    case "credits":
      if (balance.unlimited) return { key: "creditsUnlimited" }
      if (balance.remaining == null) return null
      return { key: "creditsLeft", remaining: balance.remaining }
    default:
      return null
  }
}
