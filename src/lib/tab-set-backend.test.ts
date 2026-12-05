import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(async () => ({ version: 5, items: [] })),
  saveOpenedTabs: vi.fn(async () => ({
    accepted: false,
    version: 6,
    tabs: [],
  })),
}))

vi.mock("@/lib/spaces-api", () => ({
  listSpaceTabs: vi.fn(async () => ({ version: 3, items: [] })),
  saveSpaceTabs: vi.fn(async () => ({ accepted: true, version: 4, tabs: [] })),
}))

import * as api from "@/lib/api"
import * as spacesApi from "@/lib/spaces-api"
import type { OpenedTab } from "@/lib/types"
import { __resetWorkspaceWindowForTests } from "./workspace-window"
import {
  LEGACY_TAB_GROUPS_KEY,
  LEGACY_TAB_GROUPS_MIGRATED_AT_KEY,
  LEGACY_TAB_GROUPS_MIGRATION_WINDOW_MS,
  draftIdsInStoredRecords,
  forgetSpaceRecords,
  forgetWindowRecords,
  isServerSyncedTabSet,
  loadTabSet,
  normalizeTabSet,
  pruneClosedWindowRecords,
  readTabGroupsRecord,
  saveTabSet,
  splitTabsKey,
  storedExtraScopes,
  tabGroupsKey,
  windowTabsKey,
} from "./tab-set-backend"

const tab = (conversationId: number | null, over: Partial<OpenedTab> = {}) =>
  ({
    id: 0,
    folder_id: 1,
    conversation_id: conversationId,
    agent_type: "claude_code",
    position: 0,
    is_active: false,
    is_pinned: true,
    ...over,
  }) as OpenedTab

beforeEach(() => {
  localStorage.clear()
  vi.mocked(api.listOpenedTabs).mockClear()
  vi.mocked(api.saveOpenedTabs).mockClear()
  vi.mocked(spacesApi.listSpaceTabs).mockClear()
  vi.mocked(spacesApi.saveSpaceTabs).mockClear()
})

afterEach(() => __resetWorkspaceWindowForTests())

describe("the primary window's tab set", () => {
  it("is the server's", async () => {
    __resetWorkspaceWindowForTests(null)
    expect(await loadTabSet()).toEqual({ version: 5, items: [] })
    const outcome = await saveTabSet([tab(1)], 5, "origin")
    expect(api.saveOpenedTabs).toHaveBeenCalledWith([tab(1)], 5, "origin")
    expect(outcome.accepted).toBe(false)
  })
})

describe("a named space's tab set", () => {
  beforeEach(() =>
    __resetWorkspaceWindowForTests(12, { kind: "space", spaceId: 4 })
  )

  it("is the server's, through the space commands", async () => {
    expect(isServerSyncedTabSet()).toBe(true)
    expect(await loadTabSet()).toEqual({ version: 3, items: [] })
    expect(spacesApi.listSpaceTabs).toHaveBeenCalledWith(4)
    await saveTabSet([tab(1)], 3, "origin")
    expect(spacesApi.saveSpaceTabs).toHaveBeenCalledWith(
      4,
      [tab(1)],
      3,
      "origin"
    )
    expect(api.listOpenedTabs).not.toHaveBeenCalled()
    expect(api.saveOpenedTabs).not.toHaveBeenCalled()
  })

  it("loads and saves the set it was asked for, not the one on screen", async () => {
    await loadTabSet({ kind: "default" })
    expect(api.listOpenedTabs).toHaveBeenCalledTimes(1)
    await saveTabSet([tab(1)], 3, "origin", { kind: "space", spaceId: 9 })
    expect(spacesApi.saveSpaceTabs).toHaveBeenCalledWith(
      9,
      [tab(1)],
      3,
      "origin"
    )
  })

  it("never starts from the old shared group record", () => {
    localStorage.setItem(LEGACY_TAB_GROUPS_KEY, "legacy")
    expect(readTabGroupsRecord()).toBeNull()
    localStorage.setItem(tabGroupsKey("local:s4"), "own")
    expect(readTabGroupsRecord()).toBe("own")
  })

  it("has its records dropped when it is deleted, and only its own", () => {
    for (const scope of ["local:s4", "local:s5", "remote-1:s4"]) {
      localStorage.setItem(tabGroupsKey(scope), "{}")
      localStorage.setItem(splitTabsKey(scope), "{}")
    }
    forgetSpaceRecords("local", 4)
    expect(localStorage.getItem(tabGroupsKey("local:s4"))).toBeNull()
    expect(localStorage.getItem(splitTabsKey("local:s4"))).toBeNull()
    expect(localStorage.getItem(tabGroupsKey("local:s5"))).toBe("{}")
    expect(localStorage.getItem(tabGroupsKey("remote-1:s4"))).toBe("{}")
  })

  it("keeps the window's own loose records from being pruned while it shows a space", () => {
    localStorage.setItem(windowTabsKey("local:w12"), "{}")
    localStorage.setItem(windowTabsKey("local:w5"), "{}")
    expect(pruneClosedWindowRecords([])).toEqual(["local:w5"])
    expect(storedExtraScopes()).toEqual(["local:w12"])
  })
})

describe("an extra window's tab set", () => {
  beforeEach(() => __resetWorkspaceWindowForTests(12))

  it("round-trips on this device and always lands", async () => {
    expect(await loadTabSet()).toEqual({ version: 0, items: [] })
    const outcome = await saveTabSet(
      [tab(2, { position: 1, is_active: true }), tab(1), tab(null)],
      0,
      "origin"
    )
    expect(outcome.accepted).toBe(true)
    expect(outcome.version).toBe(1)
    expect(api.saveOpenedTabs).not.toHaveBeenCalled()
    const loaded = await loadTabSet()
    expect(loaded.version).toBe(1)
    expect(loaded.items.map((t) => t.conversation_id)).toEqual([1, 2])
    expect(loaded.items.map((t) => t.is_active)).toEqual([false, true])
    expect(api.listOpenedTabs).not.toHaveBeenCalled()
  })

  it("survives an unreadable record", async () => {
    localStorage.setItem(windowTabsKey("local:w12"), "{not json")
    expect(await loadTabSet()).toEqual({ version: 0, items: [] })
  })
})

describe("normalizing a tab set", () => {
  it("keeps conversations, one active, in position order", () => {
    const out = normalizeTabSet([
      tab(3, { position: 2, is_active: true }),
      tab(null, { position: 0 }),
      tab(1, { position: 0, is_active: true }),
    ])
    expect(out.map((t) => [t.conversation_id, t.is_active, t.id])).toEqual([
      [1, true, 1],
      [3, false, 2],
    ])
  })
})

describe("records of closed windows", () => {
  it("forgets every record of an extra window, never a primary one", () => {
    for (const key of [
      windowTabsKey("local:w5"),
      tabGroupsKey("local:w5"),
      splitTabsKey("local:w5"),
      tabGroupsKey("local"),
    ]) {
      localStorage.setItem(key, "{}")
    }
    forgetWindowRecords("local")
    expect(localStorage.getItem(tabGroupsKey("local"))).toBe("{}")
    forgetWindowRecords("local:w5")
    expect(storedExtraScopes()).toEqual([])
    expect(localStorage.getItem(tabGroupsKey("local"))).toBe("{}")
  })

  it("prunes the windows the app no longer lists, keeping its own", () => {
    __resetWorkspaceWindowForTests(8)
    for (const scope of ["local:w5", "local:w6", "local:w8", "remote-2:w9"]) {
      localStorage.setItem(windowTabsKey(scope), "{}")
    }
    const dropped = pruneClosedWindowRecords(["local:w6"])
    expect(dropped.sort()).toEqual(["local:w5", "remote-2:w9"])
    expect(storedExtraScopes().sort()).toEqual(["local:w6", "local:w8"])
    expect(storedExtraScopes("remote-2")).toEqual([])
  })
})

describe("draft ids kept alive by other windows", () => {
  it("collects the drafts every window's record lists", () => {
    localStorage.setItem(
      tabGroupsKey("local"),
      JSON.stringify({ drafts: [{ id: "new-a" }] })
    )
    localStorage.setItem(
      tabGroupsKey("remote-1:w4"),
      JSON.stringify({ drafts: [{ id: "new-b" }, { nope: 1 }] })
    )
    localStorage.setItem(
      LEGACY_TAB_GROUPS_KEY,
      JSON.stringify({ drafts: [{ id: "new-c" }] })
    )
    localStorage.setItem(tabGroupsKey("local:w9"), "garbage")
    expect([...draftIdsInStoredRecords()].sort()).toEqual([
      "new-a",
      "new-b",
      "new-c",
    ])
  })
})

describe("the record a window's groups start from", () => {
  it("is its own when it has one", () => {
    __resetWorkspaceWindowForTests(null)
    localStorage.setItem(tabGroupsKey("local"), "own")
    localStorage.setItem(LEGACY_TAB_GROUPS_KEY, "legacy")
    expect(readTabGroupsRecord()).toBe("own")
  })

  it("is the old shared one for a primary window, for a day", () => {
    __resetWorkspaceWindowForTests(null)
    localStorage.setItem(LEGACY_TAB_GROUPS_KEY, "legacy")
    expect(readTabGroupsRecord(1_000)).toBe("legacy")
    expect(localStorage.getItem(LEGACY_TAB_GROUPS_MIGRATED_AT_KEY)).toBe("1000")
    expect(
      readTabGroupsRecord(1_000 + LEGACY_TAB_GROUPS_MIGRATION_WINDOW_MS)
    ).toBe("legacy")
    expect(
      readTabGroupsRecord(2_000 + LEGACY_TAB_GROUPS_MIGRATION_WINDOW_MS)
    ).toBeNull()
    expect(localStorage.getItem(LEGACY_TAB_GROUPS_KEY)).toBeNull()
  })

  it("is never the old shared one for an extra window", () => {
    __resetWorkspaceWindowForTests(3)
    localStorage.setItem(LEGACY_TAB_GROUPS_KEY, "legacy")
    expect(readTabGroupsRecord()).toBeNull()
    expect(localStorage.getItem(LEGACY_TAB_GROUPS_MIGRATED_AT_KEY)).toBeNull()
  })
})
