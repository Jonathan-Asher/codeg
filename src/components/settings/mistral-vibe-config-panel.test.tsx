import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it } from "vitest"

import messages from "@/i18n/messages/en.json"
import { MistralVibeConfigPanel } from "./mistral-vibe-config-panel"

it("explains Vibe's own sign-in without collecting or saving a key", () => {
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <MistralVibeConfigPanel />
    </NextIntlClientProvider>
  )
  expect(screen.getByText("vibe --setup")).toBeInTheDocument()
  expect(screen.getByText("uv tool install mistral-vibe")).toBeInTheDocument()
  expect(screen.getByText(/~\/\.vibe\/config\.toml/)).toBeInTheDocument()
  expect(screen.getByText(/MISTRAL_API_KEY/)).toBeInTheDocument()
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument()
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
})

describe("Mistral Vibe translations", () => {
  const locales = import.meta.glob<{ default: typeof messages }>(
    "../../i18n/messages/*.json",
    { eager: true }
  )

  it("provides the setup text in every supported locale", () => {
    expect(Object.keys(locales)).toHaveLength(10)
    for (const locale of Object.values(locales)) {
      expect(Object.keys(locale.default.AcpAgentSettings.mistralVibe)).toEqual(
        Object.keys(messages.AcpAgentSettings.mistralVibe)
      )
      expect(Object.keys(locale.default.PlanUsage.mistralVibe)).toEqual(
        Object.keys(messages.PlanUsage.mistralVibe)
      )
      for (const key of [
        "belowMinimum",
        "systemInstalledUv",
        "uvToolMissing",
        "uvToolNeedsUv",
      ] as const) {
        expect(locale.default.AcpAgentSettings.version[key]).toBeTruthy()
      }
    }
  })
})
