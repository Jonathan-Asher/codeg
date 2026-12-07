import type { ReactNode } from "react"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type {
  AntigravityQuotaRead,
  MistralPlanRead,
  MistralPlanSettings,
} from "@/lib/types"

const setMistralPlanSettings =
  vi.fn<(settings: MistralPlanSettings) => Promise<MistralPlanRead>>()

vi.mock("@/lib/api", () => ({
  setMistralPlanSettings: (settings: MistralPlanSettings) =>
    setMistralPlanSettings(settings),
}))

const openUrl = vi.hoisted(() => vi.fn())
vi.mock("@/lib/platform", () => ({ openUrl }))

import enMessages from "@/i18n/messages/en.json"
import { AntigravityCard } from "./plan-usage-antigravity"
import { MistralCard } from "./plan-usage-mistral"

const NOW = 1_796_000_000

function renderWith(node: ReactNode) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages} timeZone="UTC">
      {node}
    </NextIntlClientProvider>
  )
}

function antigravity(
  overrides: Partial<AntigravityQuotaRead> = {}
): AntigravityQuotaRead {
  return {
    state: "ok",
    message: null,
    checked_at: NOW - 4 * 60,
    command: "agy usage --output-format json",
    raw_lines: [],
    agent_enabled: true,
    groups: [
      {
        name: "Gemini Models",
        description: "Models within this group: Gemini 3.1 Pro, Gemini 3 Flash",
        models: ["Gemini 3.1 Pro", "Gemini 3 Flash"],
        buckets: [
          {
            id: "gemini-5h",
            kind: "five_hour",
            window: "five_hour",
            label: null,
            remaining_percent: 62,
            resets_at: NOW + 2 * 3600,
            disabled: false,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            window: "weekly",
            label: null,
            remaining_percent: 86.2,
            resets_at: NOW + 4 * 86_400,
            disabled: false,
          },
        ],
      },
      {
        name: "Claude and GPT Models",
        description: null,
        models: [],
        buckets: [
          {
            id: "third-5h",
            kind: "five_hour",
            window: "five_hour",
            label: null,
            remaining_percent: 15,
            resets_at: NOW + 30 * 60,
            disabled: false,
          },
          {
            id: "third-weekly",
            kind: "weekly",
            window: "weekly",
            label: null,
            remaining_percent: null,
            resets_at: null,
            disabled: true,
          },
        ],
      },
    ],
    ...overrides,
  }
}

function mistral(overrides: Partial<MistralPlanRead> = {}): MistralPlanRead {
  return {
    settings: { monthly_credits_usd: 25.5, billing_day: 1 },
    configured: false,
    period_start: NOW - 6 * 86_400,
    resets_at: NOW + 25 * 86_400,
    spent_usd: 21.42,
    used_percent: 84,
    status: "warning",
    models: [
      {
        model: "zai-glm-5-3",
        calls: 373,
        input_tokens: 2_345_332,
        output_tokens: 190_788,
        cache_read_tokens: 41_463_616,
        cache_write_tokens: 0,
        cost_usd: 21.42,
      },
      {
        model: "brand-new-model",
        calls: 2,
        input_tokens: 1_000,
        output_tokens: 10,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd: null,
      },
    ],
    unpriced_tokens: 1_010,
    calls: 375,
    sessions: 12,
    last_used_at: NOW - 3600,
    previous_period_calls: 0,
    prices_as_of: "2026-12-07",
    console_url: "https://console.mistral.ai/usage",
    checked_at: NOW,
    ...overrides,
  }
}

beforeEach(() => {
  setMistralPlanSettings.mockReset()
  openUrl.mockReset()
})

describe("AntigravityCard", () => {
  it("shows each model group's windows, what is left, and highlights a low one", () => {
    renderWith(<AntigravityCard read={antigravity()} now={NOW} />)
    const card = screen.getByRole("region", { name: "Google Antigravity" })
    expect(within(card).getByText("Running low")).toBeInTheDocument()
    expect(within(card).getByText(/Checked 4m ago/)).toBeInTheDocument()
    expect(
      within(card).getByText("agy usage --output-format json")
    ).toBeInTheDocument()

    const gemini = card.querySelector<HTMLElement>(
      '[data-group="Gemini Models"]'
    )!
    expect(
      within(gemini).getByText("Gemini 3.1 Pro, Gemini 3 Flash")
    ).toBeInTheDocument()
    expect(within(gemini).getByText("5-hour limit")).toBeInTheDocument()
    expect(within(gemini).getByText("62% left")).toBeInTheDocument()
    expect(within(gemini).getByText("Weekly limit")).toBeInTheDocument()
    expect(within(gemini).getByText("86% left")).toBeInTheDocument()
    expect(within(gemini).getAllByText(/^Resets in /)).toHaveLength(2)
    expect(gemini.querySelector('[data-low="true"]')).toBeNull()

    const low = card.querySelector<HTMLElement>('[data-bucket="third-5h"]')!
    expect(low).toHaveAttribute("data-low", "true")
    expect(within(low).getByText("15% left")).toBeInTheDocument()
    expect(
      within(low).getByRole("progressbar", { name: "5-hour limit" })
    ).toHaveAttribute("aria-valuenow", "85")
    const off = card.querySelector<HTMLElement>('[data-bucket="third-weekly"]')!
    expect(within(off).getByText("Disabled")).toBeInTheDocument()
  })

  it.each([
    [
      "not_installed",
      "The Antigravity CLI isn't installed",
      /Settings, Agents/,
    ],
    [
      "not_signed_in",
      "Antigravity isn't signed in",
      /Sign in to Google Antigravity/,
    ],
    ["api_key", "Signed in with an API key", /Google AI Studio/],
  ] as const)("says why there are no numbers: %s", (state, title, hint) => {
    renderWith(
      <AntigravityCard
        read={antigravity({ state, groups: [], message: "x" })}
        now={NOW}
      />
    )
    const card = screen.getByRole("region", { name: "Google Antigravity" })
    expect(card).toHaveAttribute("data-state", state)
    expect(within(card).getByText(title)).toBeInTheDocument()
    expect(within(card).getByText(hint)).toBeInTheDocument()
    expect(within(card).queryByRole("progressbar")).toBeNull()
  })

  it("shows the CLI's own lines when its answer can't be read", () => {
    renderWith(
      <AntigravityCard
        read={antigravity({
          state: "unparsed",
          groups: [],
          raw_lines: ["Models & Quota", "Gemini Models weekly 86%"],
        })}
        now={NOW}
      />
    )
    expect(
      screen.getByText("Couldn't read Antigravity's answer")
    ).toBeInTheDocument()
    const raw = document.querySelector('[data-slot="raw-lines"]')!
    expect(raw.textContent).toBe("Models & Quota\nGemini Models weekly 86%")
  })

  it("says the CLI's words when the ask failed", () => {
    renderWith(
      <AntigravityCard
        read={antigravity({
          state: "failed",
          groups: [],
          message: "The Antigravity CLI didn't answer within 30 s.",
        })}
        now={NOW}
      />
    )
    expect(screen.getByText("Couldn't ask Antigravity")).toBeInTheDocument()
    expect(
      screen.getByText(
        "The CLI said: The Antigravity CLI didn't answer within 30 s."
      )
    ).toBeInTheDocument()
  })
})

describe("MistralCard", () => {
  it("sets the month's spend against the plan's credits and warns from 80%", () => {
    renderWith(<MistralCard read={mistral()} now={NOW} />)
    const card = screen.getByRole("region", { name: "Mistral" })
    expect(within(card).getByText("Vibe Pro")).toBeInTheDocument()
    expect(within(card).getByText("Over 80% used")).toBeInTheDocument()
    expect(within(card).getByText("$21.42 of $25.50")).toBeInTheDocument()
    expect(within(card).getByText("84% used")).toBeInTheDocument()
    expect(
      within(card).getByRole("progressbar", { name: "This billing month" })
    ).toHaveAttribute("aria-valuenow", "84")
    expect(
      card.querySelector('[data-slot="mistral-warning"]')
    ).toHaveTextContent(/Over 80% of this month's included credits are used/)
    expect(within(card).getByText(/^Renews in 25d/)).toBeInTheDocument()
    expect(
      within(card).getByText(/375 calls in 12 sessions this month/)
    ).toBeInTheDocument()

    const glm = card.querySelector<HTMLElement>('[data-model="zai-glm-5-3"]')!
    expect(within(glm).getByText(/· \$21\.42$/)).toBeInTheDocument()
    const unknown = card.querySelector<HTMLElement>(
      '[data-model="brand-new-model"]'
    )!
    expect(within(unknown).getByText(/· no price$/)).toBeInTheDocument()
    expect(
      within(card).getByText(/without a known price aren't in the total/)
    ).toBeInTheDocument()
    expect(
      within(card).getByText(/priced as of 2026-12-07/)
    ).toBeInTheDocument()

    const link = within(card).getByRole("link", {
      name: "Open Mistral's usage page",
    })
    expect(link).toHaveAttribute("href", "https://console.mistral.ai/usage")
    fireEvent.click(link)
    expect(openUrl).toHaveBeenCalledWith("https://console.mistral.ai/usage")
  })

  it("says when the credits look used up, and stays calm below 80%", () => {
    const { unmount } = renderWith(
      <MistralCard
        read={mistral({ status: "limited", used_percent: 104 })}
        now={NOW}
      />
    )
    expect(screen.getByText("Credits used up")).toBeInTheDocument()
    expect(
      document.querySelector('[data-slot="mistral-warning"]')
    ).toHaveTextContent(/look used up/)
    unmount()
    renderWith(
      <MistralCard
        read={mistral({ status: "ok", used_percent: 12, spent_usd: 3.06 })}
        now={NOW}
      />
    )
    expect(document.querySelector('[data-slot="mistral-warning"]')).toBeNull()
    expect(screen.queryByText("Over 80% used")).toBeNull()
  })

  it("saves the plan's credits and billing day", async () => {
    const saved = mistral({
      configured: true,
      settings: { monthly_credits_usd: 30, billing_day: 15 },
    })
    setMistralPlanSettings.mockResolvedValue(saved)
    const onSaved = vi.fn()
    renderWith(
      <MistralCard read={mistral()} now={NOW} onSettingsSaved={onSaved} />
    )
    fireEvent.click(screen.getByRole("button", { name: "Plan settings" }))
    const credits = screen.getByLabelText("Included credits per month (USD)")
    const day = screen.getByLabelText("Billing day of the month")
    expect(credits).toHaveValue(25.5)
    fireEvent.change(credits, { target: { value: "30" } })
    fireEvent.change(day, { target: { value: "32" } })
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
    fireEvent.change(day, { target: { value: "15" } })
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }))
    })
    expect(setMistralPlanSettings).toHaveBeenCalledWith({
      monthly_credits_usd: 30,
      billing_day: 15,
    })
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved))
  })
})
