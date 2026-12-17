import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { AntigravityBypassInfo } from "@/lib/types"

const h = vi.hoisted(() => ({
  restartNow: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  acpAntigravityBypassRestartNow: h.restartNow,
}))

vi.mock("sonner", () => ({
  toast: { error: h.toastError },
}))

import { AntigravityBypassNotice } from "./antigravity-bypass-notice"

function renderNotice(
  info: AntigravityBypassInfo | null,
  turnRunning = true,
  canRestart = true
) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AntigravityBypassNotice
        connectionId="conn-agy"
        info={info}
        turnRunning={turnRunning}
        canRestart={canRestart}
      />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  h.restartNow.mockReset()
  h.toastError.mockReset()
})
afterEach(() => cleanup())

describe("AntigravityBypassNotice", () => {
  it("renders nothing without a switch or the guard", () => {
    const { container } = renderNotice(null)
    expect(container.textContent).toBe("")
  })

  it("says Bypass permissions waits for the turn, and that prompts are answered meanwhile", () => {
    renderNotice({ pending: { entering: true } })
    expect(
      screen.getByText(
        "Bypass permissions starts when this turn ends: the agent has to restart for it. Until then codeg allows this chat's permission requests."
      )
    ).toBeTruthy()
    expect(screen.getByRole("button", { name: "Restart now" })).toBeTruthy()
  })

  it("restarts now on request", async () => {
    h.restartNow.mockResolvedValue(true)
    renderNotice({ pending: { entering: false } })
    expect(
      screen.getByText(
        "Bypass permissions stays on until this turn ends: the agent has to restart to leave it."
      )
    ).toBeTruthy()
    fireEvent.click(screen.getByTestId("antigravity-bypass-restart-now"))
    await waitFor(() => expect(h.restartNow).toHaveBeenCalledWith("conn-agy"))
    expect(h.toastError).not.toHaveBeenCalled()
  })

  it("says so when the restart cannot be asked for", async () => {
    h.restartNow.mockRejectedValue(new Error("gone"))
    renderNotice({ pending: { entering: true } })
    fireEvent.click(screen.getByTestId("antigravity-bypass-restart-now"))
    await waitFor(() =>
      expect(h.toastError).toHaveBeenCalledWith("Couldn't restart the agent")
    )
  })

  it("shows the restart under way, with nothing left to click", () => {
    renderNotice({ pending: { entering: true, restart_now: true } })
    expect(
      screen.getByText("Restarting the agent with Bypass permissions…")
    ).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Restart now" })).toBeNull()
  })

  it("leaves Restart now to the owner, as Stop is", () => {
    renderNotice({ pending: { entering: true } }, true, false)
    expect(screen.getByTestId("antigravity-bypass-notice")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Restart now" })).toBeNull()
  })

  it("explains the ask guard until dismissed", () => {
    renderNotice({ ask_guard: true })
    expect(screen.getByTestId("antigravity-ask-guard").textContent).toContain(
      "this chat asks before every command, edit, web and MCP call"
    )
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(screen.queryByTestId("antigravity-ask-guard")).toBeNull()
  })
})
