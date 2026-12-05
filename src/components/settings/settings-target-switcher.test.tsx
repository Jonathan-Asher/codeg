import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import { RemoteConnectionContext } from "@/contexts/remote-connection-value"
import type { RemoteWorkspaceConnection } from "@/lib/types"

const h = vi.hoisted(() => ({
  desktop: true,
  listConnections: vi.fn(),
  openOn: vi.fn(),
  retry: vi.fn(),
  pending: {} as Record<string, { sections: string[] }>,
}))
vi.mock("@/lib/transport", () => ({
  isDesktop: () => h.desktop,
  getActiveRemoteConnectionId: () => null,
}))
vi.mock("@/lib/remote-workspace", () => ({
  listRemoteWorkspaceConnections: h.listConnections,
}))
vi.mock("@/lib/api", () => ({ openSettingsWindowOn: h.openOn }))
vi.mock("@/lib/settings-sync/fan-out", () => ({
  retryPendingSyncs: h.retry,
  fanOutSave: vi.fn(),
}))
vi.mock("@/lib/settings-sync/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings-sync/store")>()),
  readSyncState: () => ({ synced: {}, pending: h.pending }),
}))
vi.mock("@/hooks/use-is-mac", () => ({ useIsMac: () => true }))
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }))

import { forgetSyncServers } from "@/hooks/use-settings-sync"
import {
  SettingsTargetSwitcher,
  settingsSectionOf,
} from "./settings-target-switcher"
import { SettingsSyncGate } from "./settings-sync-gate"

const S = enMessages.SettingsSync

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

function renderIn(node: ReactNode, remote?: RemoteWorkspaceConnection) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <RemoteConnectionContext.Provider
        value={
          remote
            ? { connection: remote, expired: false, markExpired: () => {} }
            : null
        }
      >
        {node}
      </RemoteConnectionContext.Provider>
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  forgetSyncServers()
  h.desktop = true
  h.pending = {}
  h.listConnections.mockReset().mockResolvedValue([BOX])
  h.openOn.mockReset().mockResolvedValue(undefined)
  h.retry.mockReset().mockResolvedValue([])
})

afterEach(() => cleanup())

describe("settingsSectionOf", () => {
  it("names the page the window is on", () => {
    expect(settingsSectionOf("/settings/general")).toBe("general")
    expect(settingsSectionOf("/settings/model-providers")).toBe(
      "model-providers"
    )
    expect(settingsSectionOf("/settings/logs")).toBe("logs")
    expect(settingsSectionOf("/settings")).toBeUndefined()
    expect(settingsSectionOf("/settings/nope")).toBeUndefined()
  })
})

describe("SettingsTargetSwitcher", () => {
  it("names this Mac in its own Settings", async () => {
    renderIn(<SettingsTargetSwitcher pathname="/settings/general" />)
    const chip = await screen.findByTestId("settings-target")
    expect(chip).toHaveTextContent("This Mac")
    expect(chip).toHaveAttribute(
      "title",
      "These settings are saved on This Mac"
    )
  })

  it("names the server in a server's Settings", async () => {
    renderIn(<SettingsTargetSwitcher pathname="/settings/general" />, BOX)
    const chip = await screen.findByTestId("settings-target")
    expect(chip).toHaveTextContent("Box")
  })

  it("opens another machine's Settings on the same page", async () => {
    renderIn(<SettingsTargetSwitcher pathname="/settings/collaboration" />)
    await waitFor(() => expect(h.listConnections).toHaveBeenCalled())
    const user = userEvent.setup()
    await user.click(
      await screen.findByRole("button", {
        name: "These settings are saved on This Mac",
      })
    )
    expect(await screen.findByText(S.switchLabel)).toBeInTheDocument()
    await user.click(screen.getByRole("menuitem", { name: "Box" }))
    expect(h.openOn).toHaveBeenCalledWith(7, "collaboration")
  })

  it("goes back to this Mac's Settings from a server's", async () => {
    renderIn(<SettingsTargetSwitcher pathname="/settings/logs" />, BOX)
    const user = userEvent.setup()
    await user.click(
      await screen.findByRole("button", {
        name: "These settings are saved on Box",
      })
    )
    await user.click(await screen.findByRole("menuitem", { name: "This Mac" }))
    expect(h.openOn).toHaveBeenCalledWith(null, "logs")
  })

  it("has nothing to show in a browser", () => {
    h.desktop = false
    renderIn(<SettingsTargetSwitcher pathname="/settings/general" />)
    expect(screen.queryByTestId("settings-target")).toBeNull()
  })
})

describe("SettingsSyncGate", () => {
  it("copies what its own server missed before showing the pages", async () => {
    h.pending = { "7": { sections: ["talk"] } }
    let finish: () => void = () => {}
    h.retry.mockImplementation(
      (options: { only?: number }) =>
        new Promise((resolve) => {
          if (options.only === 7) finish = () => resolve([])
          else resolve([])
        })
    )

    renderIn(
      <SettingsSyncGate>
        <p>pages</p>
      </SettingsSyncGate>,
      BOX
    )

    expect(
      screen.getByText("Copying settings that did not reach Box yet…")
    ).toBeInTheDocument()
    expect(h.retry).toHaveBeenCalledWith({ exclude: 7 })
    expect(h.retry).toHaveBeenCalledWith({ only: 7 })
    finish()
    expect(await screen.findByText("pages")).toBeInTheDocument()
  })

  it("shows the pages at once when nothing is owed, retrying the rest quietly", async () => {
    renderIn(
      <SettingsSyncGate>
        <p>pages</p>
      </SettingsSyncGate>
    )
    expect(screen.getByText("pages")).toBeInTheDocument()
    await waitFor(() => expect(h.retry).toHaveBeenCalledWith({}))
  })
})
