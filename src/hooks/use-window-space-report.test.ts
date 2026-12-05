import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"

const platform = vi.hoisted(() => ({
  desktop: true,
  calls: [] as Array<[string, unknown]>,
}))

vi.mock("@/lib/spaces-api", () => ({
  listSpaces: vi.fn(async () => []),
  createSpace: vi.fn(),
  updateSpace: vi.fn(),
  reorderSpaces: vi.fn(),
  deleteSpace: vi.fn(),
}))

vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  isDesktop: () => platform.desktop,
  getActiveRemoteConnectionId: () => null,
  getShellTransport: () => ({
    call: vi.fn(async (command: string, args: unknown) => {
      platform.calls.push([command, args])
      return null
    }),
  }),
}))

import type { Space } from "@/lib/spaces-api"
import { spaceSwatchHex } from "@/lib/space-colors"
import { resetSpacesStore, useSpacesStore } from "@/stores/spaces-store"
import {
  __resetWorkspaceWindowForTests,
  setCurrentTabSet,
} from "@/lib/workspace-window"
import {
  useWindowSpaceReport,
  windowSpaceReport,
} from "./use-window-space-report"

function space(id: number, over: Partial<Space> = {}): Space {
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

const DEFAULT = space(1, { name: "Main", isDefault: true, color: "green" })
const WORK = space(7, { name: "Work", color: "#3b82f6" })
const PLAIN = space(8, { name: "Plain" })
const LIST = [DEFAULT, WORK, PLAIN]

describe("windowSpaceReport", () => {
  it("names the space as the claims do, with its dot color", () => {
    const work = windowSpaceReport({ kind: "space", spaceId: 7 }, true, LIST)
    expect(work.spaceKey).toBe("s7")
    expect(work.color).toBe(spaceSwatchHex(WORK.color))
    expect(work.color).toMatch(/^#[0-9a-f]{6}$/i)

    const main = windowSpaceReport({ kind: "default" }, true, LIST)
    expect(main).toEqual({
      spaceKey: "default",
      color: spaceSwatchHex(DEFAULT.color),
    })
    expect(main.color).not.toBeNull()

    expect(
      windowSpaceReport({ kind: "space", spaceId: 8 }, true, LIST)
    ).toEqual({ spaceKey: "s8", color: null })
  })

  it("names the Default space by its id the way Default is named", () => {
    expect(
      windowSpaceReport({ kind: "space", spaceId: 1 }, true, LIST).spaceKey
    ).toBe("default")
  })

  it("reports no space for an untitled window", () => {
    expect(
      windowSpaceReport({ kind: "loose", windowId: 5 }, true, LIST)
    ).toEqual({ spaceKey: null, color: null })
  })

  it("keeps the space its URL names while the list is not in", () => {
    expect(windowSpaceReport({ kind: "space", spaceId: 7 }, null, [])).toEqual({
      spaceKey: "s7",
      color: null,
    })
    // Or a space that is gone: the window moves on, then reports again.
    expect(
      windowSpaceReport({ kind: "space", spaceId: 9 }, true, LIST)
    ).toEqual({ spaceKey: "s9", color: null })
  })
})

describe("useWindowSpaceReport", () => {
  beforeEach(() => {
    platform.desktop = true
    platform.calls = []
    resetSpacesStore()
    __resetWorkspaceWindowForTests(null, { kind: "space", spaceId: 7 })
  })

  afterEach(() => {
    __resetWorkspaceWindowForTests()
  })

  const reports = () =>
    platform.calls.filter(
      ([command]) => command === "set_workspace_window_space"
    )
  const lastReport = () => reports()[reports().length - 1]

  it("tells the app the window's space and color whenever either changes", () => {
    renderHook(() => useWindowSpaceReport())
    expect(reports()).toEqual([
      ["set_workspace_window_space", { spaceKey: "s7", color: null }],
    ])

    act(() => useSpacesStore.getState().applyList(LIST))
    expect(lastReport()).toEqual([
      "set_workspace_window_space",
      { spaceKey: "s7", color: spaceSwatchHex(WORK.color) },
    ])
    const count = reports().length

    // An unrelated change to the list says nothing new.
    act(() =>
      useSpacesStore
        .getState()
        .applyList([DEFAULT, { ...WORK, name: "Work 2" }, PLAIN])
    )
    expect(reports()).toHaveLength(count)

    act(() => {
      setCurrentTabSet({ kind: "default" })
    })
    expect(lastReport()).toEqual([
      "set_workspace_window_space",
      { spaceKey: "default", color: spaceSwatchHex(DEFAULT.color) },
    ])
  })

  it("says nothing in a browser", () => {
    platform.desktop = false
    renderHook(() => useWindowSpaceReport())
    expect(reports()).toEqual([])
  })
})
