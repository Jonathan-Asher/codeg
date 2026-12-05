/**
 * The agent tools panel with "Same on all my servers" on: only Live Feedback,
 * Ask user question and Get session info travel; the browser, computer and
 * create-from-chat switches stay with this machine.
 */

import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"

const h = vi.hoisted(() => ({
  setFeedback: vi.fn(),
  setBrowser: vi.fn(),
  push: vi.fn(),
}))
vi.mock("@/lib/api", () => ({
  getFeedbackSettings: async () => ({ enabled: false }),
  setFeedbackSettings: h.setFeedback,
  getQuestionSettings: async () => ({ enabled: true }),
  setQuestionSettings: vi.fn(),
  getSessionInfoSettings: async () => ({ enabled: true }),
  setSessionInfoSettings: vi.fn(),
  getBrowserToolsSettings: async () => ({ enabled: false, eval: false }),
  setBrowserToolsSettings: h.setBrowser,
  getChatAuthoringSettings: async () => ({
    automations_enabled: false,
    work_tasks_enabled: false,
  }),
  setChatAuthoringSettings: vi.fn(),
}))
vi.mock("@/lib/computer/computer-api", () => ({
  getComputerToolsSettings: async () => ({ enabled: false }),
  setComputerToolsEnabled: vi.fn(),
  useComputerAvailable: () => false,
}))
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(async () => () => {}),
}))
vi.mock("@/hooks/use-feedback-enabled", () => ({
  primeFeedbackEnabled: vi.fn(),
}))
vi.mock("@/lib/transport", () => ({
  isDesktop: () => true,
  getActiveRemoteConnectionId: () => null,
}))
vi.mock("@/lib/remote-workspace", () => ({
  listRemoteWorkspaceConnections: async () => [
    {
      id: 7,
      name: "Box",
      base_url: "http://box.example",
      token: "secret",
      headers: [],
      sort_order: 0,
      created_at: "",
      updated_at: "",
    },
  ],
}))
vi.mock("@/lib/settings-sync/api", () => ({
  applySyncedSettingsLocally: vi.fn(),
  pushSyncedSettings: h.push,
}))
vi.mock("@/hooks/use-is-mac", () => ({ useIsMac: () => true }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { forgetSyncServers } from "@/hooks/use-settings-sync"
import { setGroupSynced } from "@/lib/settings-sync/store"
import { AgentToolsSettingsSection } from "./agent-tools-settings"

function renderPanel() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AgentToolsSettingsSection />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  forgetSyncServers()
  window.localStorage.clear()
  h.setFeedback
    .mockReset()
    .mockImplementation(async (s: { enabled: boolean }) => s)
  h.setBrowser
    .mockReset()
    .mockImplementation(async (s: { enabled: boolean; eval: boolean }) => s)
  h.push.mockReset().mockResolvedValue({
    status: "ok",
    applied: ["feedback"],
    unsupported: [],
    failed: [],
    legacy: false,
    message: null,
  })
})

afterEach(() => cleanup())

describe("AgentToolsSettingsSection with Same on all my servers", () => {
  it("copies Live Feedback to the other servers, and not the browser switch", async () => {
    setGroupSynced("agentTools", true)
    renderPanel()
    const card = await screen.findByTestId("settings-sync")
    expect(
      within(card).getByText(enMessages.SettingsSync.agentToolsNote)
    ).toBeInTheDocument()

    const user = userEvent.setup()
    const feedback = screen.getByRole("switch", { name: "Live Feedback" })
    await waitFor(() => expect(feedback).toBeEnabled())
    await user.click(feedback)
    await user.click(
      screen.getByRole("switch", {
        name: "Read and drive the built-in browser",
      })
    )
    await user.click(
      screen.getByRole("button", { name: enMessages.AgentToolsSettings.save })
    )

    await waitFor(() => expect(h.push).toHaveBeenCalled())
    expect(h.setBrowser).toHaveBeenCalled()
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.push).toHaveBeenCalledWith(7, ["feedback"], "copy")
  })

  it("leaves the other servers alone while the switch is off", async () => {
    renderPanel()
    const user = userEvent.setup()
    const feedback = await screen.findByRole("switch", {
      name: "Live Feedback",
    })
    await waitFor(() => expect(feedback).toBeEnabled())
    await user.click(feedback)
    await user.click(
      screen.getByRole("button", { name: enMessages.AgentToolsSettings.save })
    )
    await waitFor(() => expect(h.setFeedback).toHaveBeenCalled())
    expect(h.push).not.toHaveBeenCalled()
  })
})
