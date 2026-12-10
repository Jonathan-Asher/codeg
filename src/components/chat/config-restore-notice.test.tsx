import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { ConfigRestoreInfo, SessionConfigOptionInfo } from "@/lib/types"

const h = vi.hoisted(() => ({
  acpResolveConfigRestore: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  acpResolveConfigRestore: h.acpResolveConfigRestore,
}))

vi.mock("sonner", () => ({
  toast: { warning: h.toastWarning, error: h.toastError },
}))

import { ConfigRestoreNotice } from "./config-restore-notice"

const options: SessionConfigOptionInfo[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    kind: {
      type: "select",
      current_value: "sonnet",
      options: [
        { value: "default", name: "Opus 5.5" },
        { value: "sonnet", name: "Sonnet 5.5" },
        { value: "claude-fable-5-2", name: "Fable 5.2" },
      ],
      groups: [],
    },
  },
  {
    id: "effort",
    name: "Effort",
    category: "thought_level",
    kind: {
      type: "select",
      current_value: "medium",
      options: [
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
      groups: [],
    },
  },
]

const modelRestore: ConfigRestoreInfo = {
  config_id: "model",
  option_name: "Model",
  wanted_value: "claude-fable-5-2",
  wanted: "claude-fable-5-2",
  actual_value: "sonnet",
  actual: "sonnet",
  retrying: false,
  error: 'Couldn\'t confirm model "claude-fable-5-2" with the API',
}

function renderNotice(restores: ConfigRestoreInfo[] = [modelRestore]) {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ConfigRestoreNotice
        connectionId="conn-1"
        agentType="claude_code"
        restores={restores}
        configOptions={options}
      />
    </NextIntlClientProvider>
  )
}

describe("ConfigRestoreNotice", () => {
  beforeEach(() => {
    h.acpResolveConfigRestore.mockReset()
    h.toastWarning.mockReset()
    h.toastError.mockReset()
  })

  it("says which model the session runs instead, by its display names", () => {
    renderNotice()
    expect(
      screen.getByText(
        "Couldn't switch back to Fable 5.2 after reconnecting, so this session is on Sonnet 5.5 for now."
      )
    ).toBeTruthy()
    // The agent's own words are a hover away.
    expect(
      screen.getByTestId("config-restore-notice").getAttribute("title")
    ).toContain("Couldn't confirm model")
  })

  it("words another option as that option", () => {
    renderNotice([
      {
        config_id: "effort",
        option_name: "Effort",
        wanted_value: "high",
        wanted: "high",
        actual_value: "medium",
        actual: "medium",
        retrying: false,
      },
    ])
    expect(
      screen.getByText(
        "Couldn't set Effort back to High after reconnecting, so this session uses Medium for now."
      )
    ).toBeTruthy()
  })

  it("tries again on request, and says so when it still fails", async () => {
    h.acpResolveConfigRestore.mockResolvedValue(false)
    renderNotice()
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(h.acpResolveConfigRestore).toHaveBeenCalledWith(
      "conn-1",
      "model",
      false
    )
    await waitFor(() => expect(h.toastWarning).toHaveBeenCalledTimes(1))
    expect(h.toastWarning.mock.calls[0][0]).toContain("Fable 5.2")
  })

  it("says nothing more when the retry lands", async () => {
    h.acpResolveConfigRestore.mockResolvedValue(true)
    renderNotice()
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    await waitFor(() =>
      expect(h.acpResolveConfigRestore).toHaveBeenCalledTimes(1)
    )
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Try again" })
          .hasAttribute("disabled")
      ).toBe(false)
    )
    expect(h.toastWarning).not.toHaveBeenCalled()
    expect(h.toastError).not.toHaveBeenCalled()
  })

  it("keeps the session's model as the conversation's choice", async () => {
    h.acpResolveConfigRestore.mockResolvedValue(true)
    renderNotice()
    fireEvent.click(screen.getByRole("button", { name: "Keep Sonnet 5.5" }))
    expect(h.acpResolveConfigRestore).toHaveBeenCalledWith(
      "conn-1",
      "model",
      true
    )
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Keep Sonnet 5.5" })
          .hasAttribute("disabled")
      ).toBe(false)
    )
    expect(h.toastWarning).not.toHaveBeenCalled()
  })

  it("holds both buttons while one runs, and reports a lost session", async () => {
    let fail: (e: Error) => void = () => {}
    h.acpResolveConfigRestore.mockReturnValue(
      new Promise((_, reject) => {
        fail = reject
      })
    )
    renderNotice()
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    const keep = screen.getByRole("button", { name: "Keep Sonnet 5.5" })
    expect(keep.hasAttribute("disabled")).toBe(true)
    expect(screen.getByText("Trying…")).toBeTruthy()
    fireEvent.click(keep)
    expect(h.acpResolveConfigRestore).toHaveBeenCalledTimes(1)
    fail(new Error("gone"))
    await waitFor(() =>
      expect(h.toastError).toHaveBeenCalledWith(
        "This session is no longer connected."
      )
    )
  })
})
