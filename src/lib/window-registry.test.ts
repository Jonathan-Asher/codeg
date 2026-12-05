import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  __resetWindowRegistryForTests,
  forgetWindow,
  notePresence,
  subscribeWindowRegistry,
  windowShowingConversation,
  windowShowingTabSet,
  windowsOfServer,
} from "./window-registry"

const presence = (
  from: string,
  serverKey: string,
  conversations: [number, "claude_code" | "codex"][],
  title = from
) => ({ from, serverKey, scope: serverKey, title, conversations })

beforeEach(() => __resetWindowRegistryForTests())

describe("what the other windows show", () => {
  it("finds the window of the same server that shows a session", () => {
    notePresence(presence("main", "local", [[1, "claude_code"]]))
    notePresence(presence("workspace-5", "local", [[2, "claude_code"]]))
    notePresence(presence("remote-workspace-3", "remote-3", [[2, "codex"]]))
    expect(windowShowingConversation("local", 2, "claude_code")?.key).toBe(
      "workspace-5"
    )
    // Same id, other agent or other server: not the same session.
    expect(windowShowingConversation("local", 2, "codex")).toBeNull()
    expect(windowShowingConversation("remote-3", 1, "claude_code")).toBeNull()
  })

  it("follows a window's later presence and its close", () => {
    notePresence(presence("workspace-5", "local", [[2, "claude_code"]]))
    notePresence(presence("workspace-5", "local", []))
    expect(windowShowingConversation("local", 2, "claude_code")).toBeNull()
    notePresence(presence("workspace-5", "local", [[3, "claude_code"]]))
    forgetWindow("workspace-5")
    expect(windowShowingConversation("local", 3, "claude_code")).toBeNull()
  })

  it("lists a server's windows by title and notifies only on change", () => {
    const listener = vi.fn()
    subscribeWindowRegistry(listener)
    notePresence(presence("w-b", "local", [], "Beta"))
    notePresence(presence("w-a", "local", [], "Alpha"))
    notePresence(presence("w-r", "remote-1", [], "Remote"))
    expect(windowsOfServer("local").map((w) => w.title)).toEqual([
      "Alpha",
      "Beta",
    ])
    expect(listener).toHaveBeenCalledTimes(3)
    notePresence(presence("w-a", "local", [], "Alpha"))
    expect(listener).toHaveBeenCalledTimes(3)
  })

  it("finds the window of the same server that shows a space", () => {
    notePresence({ ...presence("main", "local", []), tabSet: "default" })
    notePresence({
      ...presence("workspace-5", "local", []),
      tabSet: "s3",
      spaceId: 3,
    })
    notePresence({
      ...presence("remote-workspace-2", "remote-2", []),
      tabSet: "s4",
    })
    // A build without spaces says nothing about it.
    notePresence(presence("workspace-6", "local", []))
    expect(windowShowingTabSet("local", "s3")?.key).toBe("workspace-5")
    expect(windowShowingTabSet("local", "s3")?.spaceId).toBe(3)
    expect(windowShowingTabSet("local", "default")?.key).toBe("main")
    expect(windowShowingTabSet("local", "s4")).toBeNull()
    expect(windowShowingTabSet("remote-2", "s4")?.key).toBe(
      "remote-workspace-2"
    )
  })

  it("notices a window moving to another space", () => {
    const listener = vi.fn()
    subscribeWindowRegistry(listener)
    notePresence({ ...presence("main", "local", []), tabSet: "default" })
    notePresence({ ...presence("main", "local", []), tabSet: "s3", spaceId: 3 })
    expect(listener).toHaveBeenCalledTimes(2)
    expect(windowShowingTabSet("local", "default")).toBeNull()
  })
})
