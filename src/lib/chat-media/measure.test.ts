import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const invoke = vi.hoisted(() => vi.fn())
const local = vi.hoisted(() => ({ value: true }))
vi.mock("@tauri-apps/api/core", () => ({ invoke }))
vi.mock("@/lib/platform", () => ({ isLocalDesktop: () => local.value }))
vi.mock("@/lib/transport", () => ({
  isDesktop: () => true,
  getActiveRemoteConnectionId: () => null,
}))

import { knownFile, noteKnownFile, resetKnownFilesForTests } from "./known"
import { measurePictures } from "./measure"

const file = (path: string, size = 5) => ({
  path,
  allowed: true,
  exists: true,
  isFile: true,
  isDir: false,
  size,
  modifiedMs: 1,
})

beforeEach(() => {
  resetKnownFilesForTests()
  invoke.mockReset()
  local.value = true
})
afterEach(() => resetKnownFilesForTests())

describe("measurePictures", () => {
  it("measures the pictures of this Mac it has not measured yet", async () => {
    invoke.mockResolvedValue([[640, 480], null])
    noteKnownFile("/w/known.png", {
      size: 5,
      modifiedMs: 1,
      width: 10,
      height: 20,
    })
    await measurePictures(
      ["/w/a.png", "/w/b.jpg", "/w/known.png", "/w/c.svg", "/w/d.mp4"].map(
        (path) => file(path)
      )
    )
    expect(invoke).toHaveBeenCalledExactlyOnceWith("picture_sizes", {
      paths: ["/w/a.png", "/w/b.jpg"],
    })
    expect(knownFile("/w/a.png")).toMatchObject({ width: 640, height: 480 })
    expect(knownFile("/w/b.jpg")).toBeNull()
  })

  it("measures one written again, and none of another computer", async () => {
    invoke.mockResolvedValue([[1, 1]])
    noteKnownFile("/w/a.png", { size: 5, modifiedMs: 1, width: 10, height: 20 })
    await measurePictures([file("/w/a.png", 6)])
    expect(invoke).toHaveBeenCalledTimes(1)
    local.value = false
    await measurePictures([file("/w/b.png")])
    expect(invoke).toHaveBeenCalledTimes(1)
  })
})
