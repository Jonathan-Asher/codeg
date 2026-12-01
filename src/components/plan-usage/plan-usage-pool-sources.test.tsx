import type { ReactNode } from "react"
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import { poolWindowSplit } from "@/lib/plan-usage"
import type {
  PlanUsagePool,
  PlanUsagePoolAccount,
  PlanUsagePoolWindowSources,
  PlanUsageWindow,
} from "@/lib/types"

vi.mock("@/lib/api", () => ({}))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { PoolAccountList } from "./plan-usage-pool"

const S = enMessages.PlanUsage.pool.sources
/** 2026-12-01T12:00:00Z. */
const NOW = 1_796_126_400
const HOUR = 3_600
const DAY = 86_400

afterEach(cleanup)

function wrap(children: ReactNode) {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages} timeZone="UTC">
      {children}
    </NextIntlClientProvider>
  )
}

function weekly(used: number, over: Partial<PlanUsageWindow> = {}) {
  return {
    id: "seven_day",
    kind: "weekly",
    label: "7d",
    used_percent: used,
    resets_at: NOW + 4 * DAY,
    window_minutes: 10080,
    observed_at: NOW - 60,
    ...over,
  } as PlanUsageWindow
}

function session(used: number, over: Partial<PlanUsageWindow> = {}) {
  return {
    id: "five_hour",
    kind: "session",
    label: "5h",
    used_percent: used,
    resets_at: NOW + 3 * HOUR,
    window_minutes: 300,
    observed_at: NOW - 60,
    ...over,
  } as PlanUsageWindow
}

function estimated(
  used: number,
  elsewhere: number,
  over: Partial<PlanUsagePoolWindowSources> = {}
): PlanUsagePoolWindowSources {
  return {
    state: "estimated",
    used_percent: used,
    pool_percent: used - elsewhere,
    elsewhere_percent: elsewhere,
    elsewhere_low: Math.max(0, elsewhere - 2),
    elsewhere_high: elsewhere + 2,
    evidence_percent: 0,
    confidence: "high",
    period_start: NOW - 3 * DAY,
    ...over,
  }
}

function learning(
  used: number,
  over: Partial<PlanUsagePoolWindowSources> = {}
): PlanUsagePoolWindowSources {
  return {
    state: "learning",
    used_percent: used,
    pool_percent: null,
    elsewhere_percent: null,
    elsewhere_low: 0,
    elsewhere_high: null,
    evidence_percent: 0,
    confidence: null,
    period_start: NOW - 2 * HOUR,
    ...over,
  }
}

function account(
  over: Partial<PlanUsagePoolAccount> = {}
): PlanUsagePoolAccount {
  return {
    name: "jasher",
    enabled: true,
    status: "active",
    state: "available",
    blocked_until: null,
    serving: true,
    preferred: false,
    windows: [session(63), weekly(50)],
    limit_status: "allowed",
    weekly_state: "normal",
    cooling_until: null,
    in_flight: 0,
    probe_failures: 0,
    probe_error_status: null,
    refresh_failed: false,
    observed_at: NOW - 60,
    ...over,
  }
}

function pool(accounts: PlanUsagePoolAccount[]): PlanUsagePool {
  return {
    kind: "maxpool",
    agent: "claude_code",
    version: "1.24.90",
    accounts,
    current_account: accounts[0]?.name ?? null,
    preferred_account: null,
    routing_mode: "automatic",
    switch_threshold: 90,
    exhausted: false,
    resumes_at: null,
    observed_at: NOW - 60,
    checked_at: NOW - 30,
    stale: false,
    error: null,
    error_status: null,
  }
}

function windowRow(name: string, id: string) {
  const row = document.querySelector(`[data-account="${name}"]`)
  expect(row).not.toBeNull()
  const win = row!.querySelector(`[data-window="${id}"]`)
  expect(win).not.toBeNull()
  return win as HTMLElement
}

describe("poolWindowSplit", () => {
  it("splits the used percent shown, the pool's part being the rest", () => {
    expect(poolWindowSplit(weekly(50), estimated(50, 12), NOW)).toEqual({
      kind: "split",
      used: 50,
      pool: 38,
      elsewhere: 12,
      low: 10,
      high: 14,
      evidence: 0,
      quality: "estimate",
      partial: false,
    })
  })

  it("never puts more elsewhere than is used, and follows a newer reading", () => {
    // The estimate was made at 50 %; the reading has since moved to 53 %.
    const split = poolWindowSplit(weekly(53), estimated(50, 12), NOW)
    expect(split).toMatchObject({ used: 53, pool: 41, elsewhere: 12 })
    const over = poolWindowSplit(weekly(8), estimated(10, 9.6), NOW)
    expect(over).toMatchObject({ used: 8, pool: 0, elsewhere: 8 })
  })

  it("keeps what was seen for certain as the floor", () => {
    const split = poolWindowSplit(
      weekly(30),
      estimated(30, 2, { evidence_percent: 5 }),
      NOW
    )
    expect(split).toMatchObject({ pool: 25, elsewhere: 5, evidence: 5 })
  })

  it("grades the estimate: exact without pool use, rough when unsure or partial", () => {
    expect(
      poolWindowSplit(weekly(18), estimated(18, 18, { no_pool_use: true }), NOW)
    ).toMatchObject({ quality: "exact", pool: 0, elsewhere: 18 })
    expect(
      poolWindowSplit(weekly(40), estimated(40, 10, { confidence: "low" }), NOW)
    ).toMatchObject({ quality: "rough" })
    expect(
      poolWindowSplit(weekly(40), estimated(40, 10, { partial: true }), NOW)
    ).toMatchObject({ quality: "rough", partial: true })
    expect(
      poolWindowSplit(
        weekly(40),
        estimated(40, 10, { confidence: "medium" }),
        NOW
      )
    ).toMatchObject({ quality: "estimate" })
  })

  it("says learning plainly, and nothing for a missing estimate, an unused or a rolled-over window", () => {
    expect(poolWindowSplit(session(63), learning(63), NOW)).toEqual({
      kind: "learning",
      used: 63,
      evidence: 0,
    })
    expect(poolWindowSplit(weekly(50), null, NOW)).toBeNull()
    expect(poolWindowSplit(weekly(0), estimated(0, 0), NOW)).toBeNull()
    expect(
      poolWindowSplit(
        weekly(50, { resets_at: NOW - 60 }),
        estimated(50, 12),
        NOW
      )
    ).toBeNull()
  })
})

describe("PoolAccountList: where each window's use came from", () => {
  it("draws two segments on the bar and says the split under it", () => {
    render(
      wrap(
        <PoolAccountList
          pool={pool([account({ sources: { seven_day: estimated(50, 12) } })])}
          now={NOW}
        />
      )
    )
    const row = windowRow("jasher", "seven_day")
    expect(row.dataset.sources).toBe("split")
    const bar = row.querySelector('[data-slot="progress"]') as HTMLElement
    const indicator = bar.querySelector(
      '[data-slot="progress-indicator"]'
    ) as HTMLElement
    expect(indicator.style.transform).toBe("translateX(-50%)")
    const elsewhere = bar.querySelector(
      '[data-slot="progress-elsewhere"]'
    ) as HTMLElement
    expect(elsewhere).not.toBeNull()
    expect(elsewhere.dataset.from).toBe("38")
    expect(elsewhere.dataset.to).toBe("50")
    expect(elsewhere.style.left).toBe("38%")
    expect(elsewhere.style.width).toBe("12%")
    const line = within(row).getByText(
      "38% from the pool · 12% elsewhere (estimate)"
    )
    expect(line.closest('[data-slot="pool-sources"]')).toHaveAttribute(
      "data-quality",
      "estimate"
    )
    // The 5-hour window has no estimate: its bar is as before.
    const five = windowRow("jasher", "five_hour")
    expect(five.dataset.sources).toBeUndefined()
    expect(five.querySelector('[data-slot="progress-elsewhere"]')).toBeNull()
    expect(five.querySelector('[data-slot="pool-sources"]')).toBeNull()
  })

  it("explains what elsewhere means, the band and what was seen for certain", () => {
    render(
      wrap(
        <PoolAccountList
          pool={pool([
            account({
              sources: {
                seven_day: estimated(50, 12, {
                  elsewhere_low: 9,
                  elsewhere_high: 15,
                  evidence_percent: 6,
                }),
              },
            }),
          ])}
          now={NOW}
        />
      )
    )
    const row = windowRow("jasher", "seven_day")
    const info = within(row).getByRole("button", { name: S.infoLabel })
    expect(info).toHaveAttribute("title", S.elsewhereMeans)
    fireEvent.click(info)
    const details = document.querySelector(
      '[data-slot="pool-sources-details"]'
    ) as HTMLElement
    expect(details).not.toBeNull()
    expect(within(details).getByText(S.elsewhereMeans)).toBeInTheDocument()
    expect(within(details).getByText(S.poolMeans)).toBeInTheDocument()
    expect(
      within(details).getByText("Likely between 9% and 15% elsewhere.")
    ).toBeInTheDocument()
    expect(
      within(details).getByText(
        "At least 6% is certain: the meter rose while the pool sent nothing on this account."
      )
    ).toBeInTheDocument()
  })

  it("shows all of it elsewhere when nothing went through the pool", () => {
    render(
      wrap(
        <PoolAccountList
          pool={pool([
            account({
              name: "office",
              serving: false,
              windows: [weekly(18)],
              sources: {
                seven_day: estimated(18, 18, {
                  no_pool_use: true,
                  elsewhere_low: 18,
                  elsewhere_high: 18,
                  evidence_percent: 17,
                }),
              },
            }),
          ])}
          now={NOW}
        />
      )
    )
    const row = windowRow("office", "seven_day")
    expect(
      within(row).getByText(
        "0% from the pool · 18% elsewhere (no pool requests this period)"
      )
    ).toBeInTheDocument()
    const elsewhere = row.querySelector(
      '[data-slot="progress-elsewhere"]'
    ) as HTMLElement
    expect(elsewhere.style.left).toBe("0%")
    expect(elsewhere.style.width).toBe("18%")
    fireEvent.click(within(row).getByRole("button", { name: S.infoLabel }))
    const details = document.querySelector(
      '[data-slot="pool-sources-details"]'
    ) as HTMLElement
    expect(within(details).getByText(S.exactNote)).toBeInTheDocument()
  })

  it("marks a low-confidence or partial estimate as rough, and says why", () => {
    render(
      wrap(
        <PoolAccountList
          pool={pool([
            account({
              windows: [session(63), weekly(40)],
              sources: {
                seven_day: estimated(40, 10, {
                  confidence: "low",
                  partial: true,
                  elsewhere_low: 0,
                }),
              },
            }),
          ])}
          now={NOW}
        />
      )
    )
    const row = windowRow("jasher", "seven_day")
    expect(
      within(row).getByText(
        "30% from the pool · 10% elsewhere (rough estimate)"
      )
    ).toBeInTheDocument()
    fireEvent.click(within(row).getByRole("button", { name: S.infoLabel }))
    const details = document.querySelector(
      '[data-slot="pool-sources-details"]'
    ) as HTMLElement
    expect(within(details).getByText(S.partialNote)).toBeInTheDocument()
  })

  it("says plainly when the pool doesn't know yet, and leaves the bar whole", () => {
    render(
      wrap(
        <PoolAccountList
          pool={pool([
            account({
              sources: {
                five_hour: learning(63),
                seven_day: learning(50, { evidence_percent: 4 }),
              },
            }),
          ])}
          now={NOW}
        />
      )
    )
    const five = windowRow("jasher", "five_hour")
    expect(five.dataset.sources).toBe("learning")
    expect(within(five).getByText(S.learning)).toBeInTheDocument()
    expect(five.querySelector('[data-slot="progress-elsewhere"]')).toBeNull()
    const week = windowRow("jasher", "seven_day")
    expect(
      within(week).getByText(
        "From the pool vs. elsewhere: not enough data yet · at least 4% elsewhere"
      )
    ).toBeInTheDocument()
    fireEvent.click(within(five).getByRole("button", { name: S.infoLabel }))
    const details = document.querySelector(
      '[data-slot="pool-sources-details"]'
    ) as HTMLElement
    expect(within(details).getByText(S.learningNote)).toBeInTheDocument()
  })

  it("draws no elsewhere segment when it is all the pool's, and no caption in the compact preview", () => {
    const { unmount } = render(
      wrap(
        <PoolAccountList
          pool={pool([account({ sources: { seven_day: estimated(50, 0) } })])}
          now={NOW}
        />
      )
    )
    const row = windowRow("jasher", "seven_day")
    expect(row.querySelector('[data-slot="progress-elsewhere"]')).toBeNull()
    expect(
      within(row).getByText("50% from the pool · 0% elsewhere (estimate)")
    ).toBeInTheDocument()
    unmount()

    render(
      wrap(
        <PoolAccountList
          pool={pool([account({ sources: { seven_day: estimated(50, 12) } })])}
          now={NOW}
          compact
        />
      )
    )
    const compact = windowRow("jasher", "seven_day")
    expect(
      compact.querySelector('[data-slot="progress-elsewhere"]')
    ).not.toBeNull()
    expect(compact.querySelector('[data-slot="pool-sources"]')).toBeNull()
    expect(screen.queryByRole("button", { name: S.infoLabel })).toBeNull()
  })
})
