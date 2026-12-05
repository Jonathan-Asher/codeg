import { beforeEach, describe, expect, it, vi } from "vitest"

// The calls a window makes for spaces: the command names and argument shapes
// the desktop commands (`commands/spaces`) take, and the JSON bodies the web
// handlers read, which is how a remote window reaches its server.
const call = vi.hoisted(() => vi.fn())
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call }),
  getShellTransport: () => ({ call }),
  getServerBaseUrl: () => "http://localhost",
  isDesktop: () => true,
  isRemoteDesktopMode: () => false,
  getActiveRemoteConnectionId: () => null,
  notifyRemoteDesktopUnauthorized: vi.fn(),
}))

import {
  appendSpaceTabs,
  createSpace,
  deleteSpace,
  findConversationSpaces,
  listSpaceTabs,
  listSpaces,
  reorderSpaces,
  saveSpaceTabs,
  updateSpace,
} from "./api"
import type { OpenedTab } from "./types"

const tab: OpenedTab = {
  id: 0,
  folder_id: 1,
  conversation_id: 9,
  agent_type: "claude_code",
  position: 0,
  is_active: true,
  is_pinned: true,
  is_anchored: false,
}

beforeEach(() => {
  call.mockReset()
  call.mockResolvedValue(undefined)
})

describe("spaces API", () => {
  it("lists the spaces", async () => {
    const listed = [{ id: 1, name: "Default", isDefault: true }]
    call.mockResolvedValueOnce(listed)
    await expect(listSpaces()).resolves.toBe(listed)
    expect(call).toHaveBeenCalledWith("list_spaces", {})
  })

  it("finds the spaces a session is open in", async () => {
    call.mockResolvedValueOnce([4, 1])
    await expect(findConversationSpaces(9, "claude_code")).resolves.toEqual([
      4, 1,
    ])
    expect(call).toHaveBeenCalledWith("find_conversation_spaces", {
      conversationId: 9,
      agentType: "claude_code",
    })
  })

  it("creates, edits, reorders and deletes", async () => {
    await createSpace({ name: "Work", color: "blue", icon: "💼" })
    expect(call).toHaveBeenLastCalledWith("create_space", {
      name: "Work",
      color: "blue",
      icon: "💼",
    })
    await updateSpace({ id: 4, color: "" })
    expect(call).toHaveBeenLastCalledWith("update_space", { id: 4, color: "" })
    await reorderSpaces([4, 1])
    expect(call).toHaveBeenLastCalledWith("reorder_spaces", {
      orderedIds: [4, 1],
    })
    await deleteSpace(4)
    expect(call).toHaveBeenLastCalledWith("delete_space", { id: 4 })
  })

  it("reads, saves and appends a space's tabs", async () => {
    await listSpaceTabs(4)
    expect(call).toHaveBeenLastCalledWith("list_space_tabs", { spaceId: 4 })
    await saveSpaceTabs(4, [tab], 2, "win-a")
    expect(call).toHaveBeenLastCalledWith("save_space_tabs", {
      spaceId: 4,
      tabs: [tab],
      expectedVersion: 2,
      origin: "win-a",
    })
    await appendSpaceTabs(4, [tab])
    expect(call).toHaveBeenLastCalledWith("append_space_tabs", {
      spaceId: 4,
      tabs: [tab],
    })
  })
})
