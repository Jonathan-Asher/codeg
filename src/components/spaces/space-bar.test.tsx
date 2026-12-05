import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"

const h = vi.hoisted(() => ({
  listSpaces: vi.fn(),
  switchWindowToSpace: vi.fn(async () => ({ kind: "switched" })),
  switchWindowToTabSet: vi.fn(async () => ({ kind: "switched" })),
}))

vi.mock("@/lib/spaces-api", () => ({
  listSpaces: h.listSpaces,
  createSpace: vi.fn(),
  updateSpace: vi.fn(),
  reorderSpaces: vi.fn(),
  deleteSpace: vi.fn(),
  listSpaceTabs: vi.fn(async () => ({ version: 0, items: [] })),
  saveSpaceTabs: vi.fn(),
  appendSpaceTabs: vi.fn(),
}))
vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(),
  saveOpenedTabs: vi.fn(),
  getFolderConversation: vi.fn(),
}))
vi.mock("@/lib/space-switch", () => ({
  switchWindowToSpace: h.switchWindowToSpace,
  switchWindowToTabSet: h.switchWindowToTabSet,
  saveWindowAsSpace: vi.fn(),
  leaveDeletedSpace: vi.fn(),
}))

import { SpaceBar } from "./space-bar"
import type { Space } from "@/lib/spaces-api"
import { resetSpacesStore, useSpacesStore } from "@/stores/spaces-store"
import { __resetWorkspaceWindowForTests } from "@/lib/workspace-window"

function spaceRow(id: number, over: Partial<Space> = {}): Space {
  return {
    id,
    name: `Space ${id}`,
    color: null,
    icon: null,
    sortOrder: id,
    isDefault: false,
    tabsVersion: 0,
    ...over,
  }
}

function renderBar() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SpaceBar />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  localStorage.clear()
  resetSpacesStore()
  h.listSpaces.mockReset()
  h.switchWindowToSpace.mockClear()
  h.switchWindowToTabSet.mockClear()
  __resetWorkspaceWindowForTests(null, { kind: "default" })
})

afterEach(() => {
  cleanup()
  __resetWorkspaceWindowForTests()
})

describe("against a server without spaces", () => {
  it("shows no Spaces UI at all", async () => {
    // What codeg-server answers for a command it does not have.
    h.listSpaces.mockRejectedValue({
      code: "not_implemented",
      message: "Unknown command list_spaces",
    })
    await useSpacesStore.getState().load()
    expect(useSpacesStore.getState().supported).toBe(false)
    renderBar()
    expect(document.querySelector("[data-space-bar]")).toBeNull()
  })

  it("stays unknown, not unsupported, when the server is out of reach", async () => {
    h.listSpaces.mockRejectedValue(new TypeError("Failed to fetch"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    await useSpacesStore.getState().load()
    warn.mockRestore()
    expect(useSpacesStore.getState().supported).toBeNull()
    renderBar()
    expect(document.querySelector("[data-space-bar]")).toBeNull()
    cleanup()
    // The next try (a reconnect) brings it.
    h.listSpaces.mockResolvedValue([spaceRow(1, { isDefault: true })])
    await useSpacesStore.getState().load()
    expect(useSpacesStore.getState().supported).toBe(true)
  })

  it("also when the desktop proxy reports the remote's 501", async () => {
    h.listSpaces.mockRejectedValue({
      code: "network_error",
      message: "Remote returned HTTP 501 Not Implemented",
    })
    await useSpacesStore.getState().load()
    expect(useSpacesStore.getState().supported).toBe(false)
  })
})

describe("the space bar", () => {
  beforeEach(() => {
    useSpacesStore
      .getState()
      .applyList([
        spaceRow(3, { name: "Clients", icon: "💼", sortOrder: 1 }),
        spaceRow(1, { name: "Default", isDefault: true, sortOrder: 0 }),
        spaceRow(5, { name: "Infra", color: "blue", sortOrder: 2 }),
      ])
  })

  it("lists the spaces in the server's order, the one on screen marked", () => {
    renderBar()
    const dots = Array.from(
      document.querySelectorAll<HTMLElement>("[data-space-dot]")
    )
    expect(dots.map((d) => d.getAttribute("data-space-dot"))).toEqual([
      "1",
      "3",
      "5",
    ])
    expect(dots[0].getAttribute("aria-pressed")).toBe("true")
    expect(dots[1].textContent).toBe("💼")
    expect(dots[1].getAttribute("title")).toContain("Clients")
    expect(screen.getByRole("button", { name: "New space" })).toBeTruthy()
    // A primary window has no untitled set.
    expect(document.querySelector('[data-space-dot="loose"]')).toBeNull()
  })

  it("switches the window on a click", () => {
    renderBar()
    fireEvent.click(
      document.querySelector('[data-space-dot="5"]') as HTMLElement
    )
    expect(h.switchWindowToSpace).toHaveBeenCalledWith(
      expect.objectContaining({ id: 5 })
    )
  })

  it("shows an extra window's untitled set as a dashed dot", () => {
    __resetWorkspaceWindowForTests(41)
    renderBar()
    const loose = document.querySelector(
      '[data-space-dot="loose"]'
    ) as HTMLElement
    expect(loose.getAttribute("aria-pressed")).toBe("true")
    expect(
      document
        .querySelector('[data-space-dot="1"]')
        ?.getAttribute("aria-pressed")
    ).toBe("false")
  })
})
