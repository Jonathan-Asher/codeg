import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type {
  AgentType,
  AntigravityQuotaRead,
  SessionConfigOptionInfo,
} from "@/lib/types"

const getAntigravityQuota =
  vi.fn<(ask?: boolean) => Promise<AntigravityQuotaRead | null>>()

vi.mock("@/lib/api", () => ({
  getAntigravityQuota: (ask?: boolean) => getAntigravityQuota(ask),
}))

import enMessages from "@/i18n/messages/en.json"
import { resetAntigravityQuotaForTests } from "@/hooks/use-antigravity-quota"
import { AntigravityQuotaStrip } from "./antigravity-quota-strip"

const now = () => Math.floor(Date.now() / 1000)

function quota(thirdPartyLeft: number): AntigravityQuotaRead {
  return {
    state: "ok",
    message: null,
    checked_at: now() - 120,
    command: "agy usage --output-format json",
    raw_lines: [],
    groups: [
      {
        name: "Gemini Models",
        description: null,
        models: ["Gemini 3.1 Pro"],
        buckets: [
          {
            id: "g-week",
            kind: "weekly",
            window: "weekly",
            label: null,
            remaining_percent: 70,
            resets_at: now() + 86_400,
            disabled: false,
          },
        ],
      },
      {
        name: "Claude and GPT Models",
        description: null,
        models: ["Claude Opus 4.6 (Thinking)"],
        buckets: [
          {
            id: "o-5h",
            kind: "five_hour",
            window: "five_hour",
            label: null,
            remaining_percent: thirdPartyLeft,
            resets_at: now() + 3_600,
            disabled: false,
          },
        ],
      },
    ],
  }
}

function modelOptions(name: string): SessionConfigOptionInfo[] {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      kind: {
        type: "select",
        current_value: "m",
        options: [{ value: "m", name }],
        groups: [],
      },
    },
  ]
}

async function mount(agentType: AgentType, model: string) {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AntigravityQuotaStrip
        agentType={agentType}
        configOptions={modelOptions(model)}
      />
    </NextIntlClientProvider>
  )
  await act(async () => {
    await Promise.resolve()
  })
}

beforeEach(() => {
  resetAntigravityQuotaForTests()
  getAntigravityQuota.mockReset()
})

describe("AntigravityQuotaStrip", () => {
  it("warns an Antigravity session whose model's group has 20% or less left", async () => {
    getAntigravityQuota.mockResolvedValue(quota(12))
    await mount("antigravity", "Claude Opus 4.6 (Thinking)")
    expect(getAntigravityQuota).toHaveBeenCalledWith(true)
    const strip = await screen.findByRole("status")
    expect(strip).toHaveTextContent(
      "Antigravity quota low: Claude and GPT Models · 5-hour limit 12% left"
    )
    fireEvent.click(screen.getByRole("button", { name: /dismiss/i }))
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("says nothing while the session's own group has room", async () => {
    getAntigravityQuota.mockResolvedValue(quota(12))
    await mount("antigravity", "Gemini 3.1 Pro (High)")
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("says nothing above 20%", async () => {
    getAntigravityQuota.mockResolvedValue(quota(21))
    await mount("antigravity", "Claude Opus 4.6 (Thinking)")
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("never asks for another agent's session", async () => {
    await mount("claude_code", "Claude Opus 4.6 (Thinking)")
    expect(getAntigravityQuota).not.toHaveBeenCalled()
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("reuses an answer younger than ten minutes instead of asking again", async () => {
    getAntigravityQuota.mockResolvedValue(quota(12))
    await mount("antigravity", "Claude Opus 4.6 (Thinking)")
    await mount("antigravity", "Claude Opus 4.6 (Thinking)")
    expect(getAntigravityQuota).toHaveBeenCalledTimes(1)
  })
})
