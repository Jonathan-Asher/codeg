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
  currentTabSet,
  currentWindowId,
  drawWindowId,
  isExtraWorkspaceWindow,
  parseScope,
  parseWindowId,
  parseWorkspaceWindowLabel,
  scopeFor,
  setCurrentTabSet,
  spaceScope,
  subscribeTabSet,
  tabSetKey,
  tabSetScope,
  windowHomeScope,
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
      spaceId: null,
    })
    expect(parseScope("local")).toEqual({
      serverKey: "local",
      windowId: null,
      spaceId: null,
    })
    expect(spaceScope("local", 4)).toBe("local:s4")
    expect(parseScope("local:s4")).toEqual({
      serverKey: "local",
      windowId: null,
      spaceId: 4,
    })
    expect(parseScope("local:w0")).toBeNull()
    expect(parseScope("local:s0")).toBeNull()
    expect(parseScope("local:s4:w2")).toBeNull()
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

describe("the tab set a window shows", () => {
  it("starts on its natural set: Default for a primary window, its own for an extra one", () => {
    at("/workspace")
    expect(currentTabSet()).toEqual({ kind: "default" })
    at("/workspace?win=12")
    expect(currentTabSet()).toEqual({ kind: "loose", windowId: 12 })
    expect(currentScope()).toBe("local:w12")
  })

  it("starts on the space its URL names", () => {
    at("/workspace?space=7")
    expect(currentTabSet()).toEqual({ kind: "space", spaceId: 7 })
    expect(currentScope()).toBe("local:s7")
    at("/workspace?win=12&space=default")
    expect(currentTabSet()).toEqual({ kind: "default" })
    expect(currentScope()).toBe("local")
    // Its own set is still where it can go back to.
    expect(windowHomeScope()).toBe("local:w12")
    at("/workspace?remoteConnectionId=3&space=2")
    expect(currentScope()).toBe("remote-3:s2")
    at("/workspace?space=0")
    expect(currentTabSet()).toEqual({ kind: "default" })
  })

  it("moves in place, telling whoever listens, and only when it changes", () => {
    at("/workspace?win=12")
    const heard = vi.fn()
    const off = subscribeTabSet(heard)
    expect(setCurrentTabSet({ kind: "space", spaceId: 5 })).toBe(true)
    expect(currentScope()).toBe("local:s5")
    expect(setCurrentTabSet({ kind: "space", spaceId: 5 })).toBe(false)
    expect(heard).toHaveBeenCalledTimes(1)
    off()
    setCurrentTabSet({ kind: "loose", windowId: 12 })
    expect(heard).toHaveBeenCalledTimes(1)
    expect(currentScope()).toBe("local:w12")
  })

  it("names each kind of set", () => {
    expect(tabSetKey({ kind: "default" })).toBe("default")
    expect(tabSetKey({ kind: "space", spaceId: 3 })).toBe("s3")
    expect(tabSetKey({ kind: "loose", windowId: 9 })).toBe("w9")
    expect(tabSetScope({ kind: "default" }, "remote-1")).toBe("remote-1")
    expect(tabSetScope({ kind: "space", spaceId: 3 }, "remote-1")).toBe(
      "remote-1:s3"
    )
    expect(tabSetScope({ kind: "loose", windowId: 9 }, "local")).toBe(
      "local:w9"
    )
  })
})

describe("a workspace window's title", () => {
  it("leads with the space the window shows", () => {
    expect(
      workspaceWindowTitle({
        spaceName: "Clients",
        tabTitle: "Fix login",
        folderName: "app",
        serverName: "Box",
      })
    ).toBe("Clients — Fix login — app · Box")
    expect(workspaceWindowTitle({ spaceName: "Clients" })).toBe("Clients")
    expect(workspaceWindowTitle({ spaceName: " ", folderName: "app" })).toBe(
      "app"
    )
  })

  it("names the tab in front, its folder and a remote server", () => {
    expect(
      workspaceWindowTitle({
        tabTitle: "Fix login",
        folderName: "app",
        serverName: "Box",
      })
    ).toBe("Fix login — app · Box")
    expect(
      workspaceWindowTitle({ tabTitle: "Fix login", folderName: "app" })
    ).toBe("Fix login — app")
    expect(workspaceWindowTitle({ folderName: "app" })).toBe("app")
    expect(workspaceWindowTitle({ tabTitle: "  " })).toBe("codeg")
  })
})
