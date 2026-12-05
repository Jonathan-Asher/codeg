/**
 * "Same on all my servers" in the settings sections themselves: a save with
 * the switch on reaches this machine and every other saved server, from this
 * Mac's own Settings and from a server's.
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
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import { RemoteConnectionContext } from "@/contexts/remote-connection-value"
import type {
  DictationRefineSettingsView,
  RemoteWorkspaceConnection,
  TalkSettings,
} from "@/lib/types"

const h = vi.hoisted(() => ({
  getTalkSettings: vi.fn(),
  updateTalkSettings: vi.fn(),
  getPromptSuggestionSettings: vi.fn(),
  updatePromptSuggestionSettings: vi.fn(),
  getPromptSuggestionStats: vi.fn(),
  getDictationRefineSettings: vi.fn(),
  updateDictationRefineSettings: vi.fn(),
  refineDictation: vi.fn(),
  listConnections: vi.fn(),
  applyLocally: vi.fn(),
  push: vi.fn(),
}))
vi.mock("@/lib/api", () => ({
  getTalkSettings: h.getTalkSettings,
  updateTalkSettings: h.updateTalkSettings,
  getPromptSuggestionSettings: h.getPromptSuggestionSettings,
  updatePromptSuggestionSettings: h.updatePromptSuggestionSettings,
  getPromptSuggestionStats: h.getPromptSuggestionStats,
  getDictationRefineSettings: h.getDictationRefineSettings,
  updateDictationRefineSettings: h.updateDictationRefineSettings,
  refineDictation: h.refineDictation,
}))
vi.mock("@/lib/transport", () => ({
  isDesktop: () => true,
  getActiveRemoteConnectionId: () => null,
}))
vi.mock("@/lib/remote-workspace", () => ({
  listRemoteWorkspaceConnections: h.listConnections,
}))
vi.mock("@/lib/settings-sync/api", () => ({
  applySyncedSettingsLocally: h.applyLocally,
  pushSyncedSettings: h.push,
}))
vi.mock("@/hooks/use-is-mac", () => ({ useIsMac: () => true }))
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { forgetSyncServers } from "@/hooks/use-settings-sync"
import { setGroupSynced } from "@/lib/settings-sync/store"
import { DictationRefineSettingsSection } from "./dictation-refine-settings"
import { PromptSuggestionSettingsSection } from "./prompt-suggestion-settings"
import { TalkSettingsSection } from "./talk-settings"

const S = enMessages.SettingsSync
const KEY = "gsk_typed_once"

function connection(id: number, name: string): RemoteWorkspaceConnection {
  return {
    id,
    name,
    base_url: `http://${name}.example`,
    token: "secret",
    headers: [],
    sort_order: id,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  }
}
const BOX = connection(7, "Box")
const LAB = connection(8, "Lab")

/** `remote`: the Settings window of that server (opened from its window). */
function renderIn(node: ReactNode, remote?: RemoteWorkspaceConnection) {
  const tree = remote ? (
    <RemoteConnectionContext.Provider
      value={{ connection: remote, expired: false, markExpired: () => {} }}
    >
      {node}
    </RemoteConnectionContext.Provider>
  ) : (
    node
  )
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {tree}
    </NextIntlClientProvider>
  )
}

const TALK: TalkSettings = { language: "auto", address: "auto" }

beforeEach(() => {
  forgetSyncServers()
  window.localStorage.clear()
  h.getTalkSettings.mockReset().mockResolvedValue(TALK)
  h.updateTalkSettings
    .mockReset()
    .mockImplementation(async (s: TalkSettings) => s)
  h.getPromptSuggestionSettings.mockReset().mockResolvedValue({ enabled: true })
  h.updatePromptSuggestionSettings
    .mockReset()
    .mockImplementation(async (s: unknown) => s)
  h.getPromptSuggestionStats.mockReset().mockReturnValue(new Promise(() => {}))
  h.listConnections.mockReset().mockResolvedValue([BOX, LAB])
  h.applyLocally.mockReset().mockImplementation(async (sections: object) => ({
    version: 1,
    applied: Object.keys(sections),
    unsupported: [],
    failed: [],
  }))
  h.push.mockReset().mockImplementation(async (id: number) =>
    id === 8
      ? {
          status: "unreachable",
          applied: [],
          unsupported: [],
          failed: [],
          legacy: false,
          message: "connection refused",
        }
      : {
          status: "ok",
          applied: ["talk"],
          unsupported: [],
          failed: [],
          legacy: false,
          message: null,
        }
  )
})

afterEach(() => cleanup())

describe("Same on all my servers", () => {
  it("says which machine a section is saved on, and stays off until asked", async () => {
    renderIn(<TalkSettingsSection />)
    const card = await screen.findByTestId("settings-sync")
    expect(
      within(card).getByText(
        "Saved on This Mac only. Turn this on to also save it on Box and Lab each time you save here."
      )
    ).toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(
      screen.getByRole("combobox", {
        name: enMessages.TalkSettings.languageTitle,
      })
    )
    await user.click(
      await screen.findByRole("option", {
        name: enMessages.TalkSettings.languageHebrew,
      })
    )
    await waitFor(() => expect(h.updateTalkSettings).toHaveBeenCalled())
    expect(h.push).not.toHaveBeenCalled()
  })

  it("from this Mac: a save goes to every server, and an offline one is queued", async () => {
    setGroupSynced("talk", true)
    renderIn(<TalkSettingsSection />)
    const card = await screen.findByTestId("settings-sync")
    expect(
      within(card).getByText(
        "Saved on This Mac, and each save here also goes to Box and Lab."
      )
    ).toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(
      screen.getByRole("combobox", {
        name: enMessages.TalkSettings.languageTitle,
      })
    )
    await user.click(
      await screen.findByRole("option", {
        name: enMessages.TalkSettings.languageHebrew,
      })
    )

    await waitFor(() => expect(h.push).toHaveBeenCalledTimes(2))
    expect(h.applyLocally).not.toHaveBeenCalled()
    expect(h.push).toHaveBeenCalledWith(7, ["talk"], "copy")
    expect(h.push).toHaveBeenCalledWith(8, ["talk"], "copy")
    expect(await within(card).findByText("Box: saved")).toBeInTheDocument()
    expect(
      within(card).getByText(
        "Lab: not reachable. It is copied when Lab connects again."
      )
    ).toBeInTheDocument()
    expect(within(card).getByText("Not yet copied to Lab.")).toBeInTheDocument()

    // Lab is back: "Try again" copies what it missed.
    h.push.mockResolvedValue({
      status: "ok",
      applied: ["talk"],
      unsupported: [],
      failed: [],
      legacy: false,
      message: null,
    })
    await user.click(within(card).getByRole("button", { name: S.retry }))
    await waitFor(() =>
      expect(within(card).queryByText("Not yet copied to Lab.")).toBeNull()
    )
    expect(h.push).toHaveBeenLastCalledWith(8, ["talk"], "skip")
  })

  it("from Box's Settings: saves on this Mac too, and on the servers other than Box", async () => {
    setGroupSynced("promptSuggestions", true)
    renderIn(<PromptSuggestionSettingsSection />, BOX)
    const card = await screen.findByTestId("settings-sync")
    expect(
      within(card).getByText(
        "Saved on Box, and each save here also goes to This Mac and Lab."
      )
    ).toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(
      screen.getByRole("switch", {
        name: enMessages.PromptSuggestionSettings.title,
      })
    )

    await waitFor(() => expect(h.push).toHaveBeenCalled())
    expect(h.applyLocally).toHaveBeenCalledWith({
      prompt_suggestions: { enabled: false },
    })
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(h.push).toHaveBeenCalledWith(8, ["prompt_suggestions"], "skip")
  })

  it("carries a key typed in Box's Settings to this Mac, and copies it on from there", async () => {
    setGroupSynced("dictation", true)
    const view: DictationRefineSettingsView = {
      provider: "groq",
      model: "",
      endpoint: "",
      targetLanguage: "English",
      refine: true,
      translate: true,
      instructions: "",
      configured: false,
      providers: [
        { id: "groq", label: "Groq", hasKey: false, defaultModel: "m" },
      ],
      keyError: null,
    }
    h.getDictationRefineSettings.mockReset().mockResolvedValue(view)
    h.updateDictationRefineSettings
      .mockReset()
      .mockImplementation(async () => ({ ...view, configured: true }))
    h.push.mockResolvedValue({
      status: "ok",
      applied: ["dictation"],
      unsupported: [],
      failed: [],
      legacy: false,
      message: null,
    })

    renderIn(<DictationRefineSettingsSection />, BOX)
    const card = await screen.findByTestId("settings-sync")
    expect(
      within(card).getByText(
        "The key saved on Box can’t be read back, so it is not copied by itself. To copy it, enter it again here and save."
      )
    ).toBeInTheDocument()

    const user = userEvent.setup()
    await user.type(screen.getByLabelText("API key"), KEY)
    await user.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() => expect(h.push).toHaveBeenCalled())
    expect(h.applyLocally).toHaveBeenCalledWith({
      dictation: {
        provider: "groq",
        model: "",
        endpoint: "",
        targetLanguage: "English",
        refine: true,
        translate: true,
        instructions: "",
        apiKey: KEY,
      },
    })
    // The push names the action only; the backend reads the key itself.
    expect(h.push).toHaveBeenCalledWith(8, ["dictation"], "copy")
    expect(JSON.stringify(h.push.mock.calls)).not.toContain(KEY)
  })

  it("copies what a machine has now when asked", async () => {
    setGroupSynced("talk", true)
    h.getTalkSettings.mockResolvedValue({ language: "en", address: "feminine" })
    renderIn(<TalkSettingsSection />)
    const card = await screen.findByTestId("settings-sync")

    await userEvent
      .setup()
      .click(within(card).getByRole("button", { name: S.copyNow }))

    await waitFor(() => expect(h.push).toHaveBeenCalledTimes(2))
    expect(h.push).toHaveBeenCalledWith(7, ["talk"], "copy")
    expect(h.updateTalkSettings).not.toHaveBeenCalled()
  })

  it("is not offered with no other machine to save on", async () => {
    h.listConnections.mockResolvedValue([])
    renderIn(<TalkSettingsSection />)
    await screen.findByText(enMessages.TalkSettings.title)
    await waitFor(() => expect(h.listConnections).toHaveBeenCalled())
    expect(screen.queryByTestId("settings-sync")).toBeNull()
  })
})
