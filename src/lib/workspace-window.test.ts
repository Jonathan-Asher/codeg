import { afterEach, describe, expect, it, vi } from "vitest"

const remote = vi.hoisted(() => ({ id: null as number | null }))
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  getActiveRemoteConnectionId: () => remote.id,
}))

import {
  __resetWorkspaceWindowForTests,
  currentScope,
  currentServerKey,
  currentWindowId,
  drawWindowId,
  isExtraWorkspaceWindow,
  parseScope,
  parseWindowId,
  parseWorkspaceWindowLabel,
  scopeFor,
  workspaceWindowLabel,
} from "./workspace-window"
import { workspaceWindowTitle } from "./workspace-window-title"

function at(url: string) {
  window.history.replaceState({}, "", url)
  __resetWorkspaceWindowForTests()
}

afterEach(() => {
  remote.id = null
  at("/")
})

describe("which workspace window this is", () => {
  it("is a primary window without ?win, an extra one with it", () => {
    at("/workspace")
    expect(currentWindowId()).toBeNull()
    expect(isExtraWorkspaceWindow()).toBe(false)
    expect(currentScope()).toBe("local")

    at("/workspace?win=123")
    expect(currentWindowId()).toBe(123)
    expect(isExtraWorkspaceWindow()).toBe(true)
    expect(currentScope()).toBe("local:w123")
  })

  it("reads the server from the URL until the transport is bound", () => {
    at("/workspace?remoteConnectionId=4&remoteWindowId=rw-1&win=9")
    expect(currentServerKey()).toBe("remote-4")
    expect(currentScope()).toBe("remote-4:w9")
    remote.id = 5
    expect(currentServerKey()).toBe("remote-5")
  })

  it("keeps the id it was born with when the URL changes", () => {
    at("/workspace?win=123")
    expect(currentWindowId()).toBe(123)
    window.history.replaceState({}, "", "/workspace")
    expect(currentWindowId()).toBe(123)
  })

  it("accepts only canonical window ids", () => {
    expect(parseWindowId("42")).toBe(42)
    for (const raw of ["", "0", "042", "-1", "1.5", "x", "4294967296", null]) {
      expect(parseWindowId(raw)).toBeNull()
    }
    expect(parseWindowId("4294967295")).toBe(4294967295)
  })

  it("names scopes and labels the way the desktop app does", () => {
    expect(scopeFor("local", null)).toBe("local")
    expect(scopeFor("remote-3", 9)).toBe("remote-3:w9")
    expect(parseScope("remote-3:w9")).toEqual({
      serverKey: "remote-3",
      windowId: 9,
    })
    expect(parseScope("local")).toEqual({ serverKey: "local", windowId: null })
    expect(parseScope("local:w0")).toBeNull()
    expect(parseScope("elsewhere")).toBeNull()

    expect(workspaceWindowLabel(null, null)).toBe("main")
    expect(workspaceWindowLabel(null, 5)).toBe("workspace-5")
    expect(workspaceWindowLabel(3, null)).toBe("remote-workspace-3")
    expect(workspaceWindowLabel(3, 5)).toBe("remote-workspace-3-5")
    for (const [label, parsed] of [
      ["main", { remoteConnectionId: null, windowId: null }],
      ["workspace-5", { remoteConnectionId: null, windowId: 5 }],
      ["remote-workspace-3", { remoteConnectionId: 3, windowId: null }],
      ["remote-workspace-3-5", { remoteConnectionId: 3, windowId: 5 }],
    ] as const) {
      expect(parseWorkspaceWindowLabel(label)).toEqual(parsed)
    }
    for (const label of ["settings", "workspace-0", "remote-workspace-3-0"]) {
      expect(parseWorkspaceWindowLabel(label)).toBeNull()
    }
  })

  it("draws ids that are never 0", () => {
    for (let i = 0; i < 50; i++) expect(drawWindowId()).toBeGreaterThan(0)
  })
})

describe("a workspace window's title", () => {
  it("names the tab in front, its folder and a remote server", () => {
    expect(
      workspaceWindowTitle({
        tabTitle: "Fix login",
        folderName: "app",
        serverName: "Box",
      })
    ).toBe("Fix login — app · Box")
    expect(workspaceWindowTitle({ tabTitle: "Fix login", folderName: "app" })).toBe(
      "Fix login — app"
    )
    expect(workspaceWindowTitle({ folderName: "app" })).toBe("app")
    expect(workspaceWindowTitle({ tabTitle: "  " })).toBe("codeg")
  })
})
