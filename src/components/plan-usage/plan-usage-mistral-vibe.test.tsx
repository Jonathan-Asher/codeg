import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { MistralVibeAllowance, MistralVibeUsageRead } from "@/lib/types"
import { MistralVibeCard, vibeLevel } from "./plan-usage-mistral-vibe"

const NOW = 1_796_000_000

function allowance(
  overrides: Partial<MistralVibeAllowance> = {}
): MistralVibeAllowance {
  return {
    account_status: "ready",
    plan_kind: "chat",
    plan_name: "PRO",
    plan_title: "Pro",
    used_percent: 12,
    resets_at: NOW + 86_400 * 9,
    payg_enabled: false,
    ...overrides,
  }
}

function read(
  overrides: Partial<MistralVibeUsageRead> = {}
): MistralVibeUsageRead {
  return {
    state: "ok",
    message: null,
    checked_at: NOW,
    allowance: allowance(),
    ...overrides,
  }
}

function renderCard(value: MistralVibeUsageRead) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages} timeZone="UTC">
      <MistralVibeCard read={value} now={NOW} />
    </NextIntlClientProvider>
  )
}

describe("MistralVibeCard", () => {
  it("shows the month's allowance, the plan and the reset", () => {
    renderCard(read())
    expect(screen.getByText("Pro")).toBeInTheDocument()
    expect(screen.getAllByText("12% used").length).toBeGreaterThan(0)
    expect(screen.getByText(/Resets in/)).toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("warns from 80% and says when the allowance is spent", () => {
    renderCard(read({ allowance: allowance({ used_percent: 100 }) }))
    expect(screen.getByText("Allowance used up")).toBeInTheDocument()
    expect(screen.getByRole("status")).toHaveTextContent("pauses")
  })

  it("tells how to sign in when Vibe isn't signed in", () => {
    renderCard(read({ state: "not_signed_in", allowance: null }))
    expect(screen.getByRole("status")).toHaveTextContent("vibe --setup")
  })

  it("explains an API-key sign-in has no Vibe allowance", () => {
    renderCard(
      read({
        state: "unsupported",
        allowance: allowance({ plan_kind: "api", used_percent: null }),
      })
    )
    expect(screen.getByRole("status")).toHaveTextContent("billed per use")
  })
})

describe("vibeLevel", () => {
  it("is critical only when spent without pay-as-you-go", () => {
    expect(vibeLevel(allowance({ used_percent: 50 }))).toBe("normal")
    expect(vibeLevel(allowance({ used_percent: 85 }))).toBe("high")
    expect(vibeLevel(allowance({ used_percent: 100 }))).toBe("critical")
    expect(
      vibeLevel(allowance({ used_percent: 120, payg_enabled: true }))
    ).toBe("high")
  })
})
