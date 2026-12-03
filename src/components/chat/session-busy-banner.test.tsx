import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import { SessionBusyBanner } from "./session-busy-banner"

function renderBanner(agentType: string, connecting = false) {
  const onRetryNow = vi.fn()
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SessionBusyBanner
        agentType={agentType}
        agentLabel={agentType === "codex" ? "Codex" : "Kimi Code"}
        connecting={connecting}
        onRetryNow={onRetryNow}
      />
    </NextIntlClientProvider>
  )
  return onRetryNow
}

describe("SessionBusyBanner", () => {
  it("tells a Codex user to close the session in the ChatGPT app", () => {
    renderBanner("codex")
    expect(
      screen.getByText(
        "Open in the ChatGPT app (or another Codex client): close it there. codeg connects as soon as it's free."
      )
    ).toBeTruthy()
    // A notice, not an error: nothing about a new conversation.
    expect(screen.getByTestId("session-busy-banner").getAttribute("role")).toBe(
      "status"
    )
    expect(screen.queryByText(/new conversation/i)).toBeNull()
  })

  it("names the agent's own other client for anyone else", () => {
    renderBanner("kimi_code")
    expect(
      screen.getByText(
        "Open in another Kimi Code client: close it there. codeg connects as soon as it's free."
      )
    ).toBeTruthy()
  })

  it("tries at once on request", () => {
    const onRetryNow = renderBanner("codex")
    fireEvent.click(screen.getByRole("button", { name: "Try now" }))
    expect(onRetryNow).toHaveBeenCalledTimes(1)
  })

  it("holds the button while a try is under way", () => {
    const onRetryNow = renderBanner("codex", true)
    const button = screen.getByTestId("session-busy-retry") as HTMLButtonElement
    expect(button.textContent).toContain("Checking…")
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    expect(onRetryNow).not.toHaveBeenCalled()
  })
})
