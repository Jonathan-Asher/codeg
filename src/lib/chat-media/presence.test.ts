import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { PathStat } from "@/lib/api"
import { knownFile, noteKnownFile, resetKnownFilesForTests } from "./known"
import { createFilePresence, isAwayError, statBatches } from "./presence"

const there = (path: string, size = 10, modifiedMs = 1): PathStat => ({
  path,
  allowed: true,
  exists: true,
  isFile: true,
  isDir: false,
  size,
  modifiedMs,
})
const gone = (path: string): PathStat => ({
  ...there(path),
  exists: false,
  isFile: null,
  isDir: null,
  size: null,
  modifiedMs: null,
})
const denied = (path: string): PathStat => ({
  ...gone(path),
  allowed: false,
  exists: null,
})

const unreachable = {
  code: "network_error",
  message: "Remote HTTP request failed",
}

function setup(answer: (path: string) => PathStat = there) {
  let now = 1_000_000
  const reconnects: (() => void)[] = []
  const stat = vi.fn(async (paths: string[], roots: string[]) => {
    void roots
    return paths.map((path) => answer(path))
  })
  const kept = vi.fn(
    async (
      path: string
    ): Promise<{ size: number; modifiedMs: number } | null> => {
      void path
      return null
    }
  )
  const presence = createFilePresence({
    stat,
    kept,
    measure: async () => {},
    now: () => now,
    onReconnect: (callback) => reconnects.push(callback),
  })
  return {
    presence,
    stat,
    kept,
    pass: (ms: number) => (now += ms),
    reconnect: () => reconnects.forEach((callback) => callback()),
  }
}

const settle = () => vi.advanceTimersByTimeAsync(50)

beforeEach(() => {
  vi.useFakeTimers()
  resetKnownFilesForTests()
})
afterEach(() => {
  resetKnownFilesForTests()
  vi.useRealTimers()
})

describe("file presence", () => {
  it("asks once for all the rows that mount together", async () => {
    const { presence, stat } = setup((path) =>
      path.endsWith("b.png") ? gone(path) : there(path, 640, 7)
    )
    const seen = vi.fn()
    presence.subscribe(["/w/a.png", "/w/b.png"], seen)
    presence.want("/w/a.png", { folder: "/w", home: "/home/j" })
    presence.want("/w/b.png", { folder: "/w" })
    presence.want("/w/a.png", { folder: "/w" })
    expect(presence.get("/w/a.png")).toBeNull()
    await settle()

    expect(stat).toHaveBeenCalledExactlyOnceWith(
      ["/w/a.png", "/w/b.png"],
      ["/w"]
    )
    expect(presence.get("/w/a.png")).toEqual({
      state: "present",
      size: 640,
      modifiedMs: 7,
    })
    expect(presence.get("/w/b.png")).toEqual({ state: "missing" })
    expect(seen).toHaveBeenCalledTimes(2)
  })

  it("looks under the folder and home a file is in, not others", async () => {
    const { presence, stat } = setup()
    presence.want("/home/j/out/a.png", { folder: "/home/j/w", home: "/home/j" })
    await settle()
    expect(stat).toHaveBeenLastCalledWith(
      ["/home/j/out/a.png"],
      ["/home/j/out", "/home/j"]
    )
    presence.want("/home/j/w2/a.png", { folder: "/home/j/w" })
    await settle()
    expect(stat).toHaveBeenLastCalledWith(["/home/j/w2/a.png"], ["/home/j/w2"])
  })

  it("asks again only once an answer has gone stale, keeping it meanwhile", async () => {
    let answer = gone
    const { presence, stat, pass } = setup((path) => answer(path))
    presence.want("/w/a.png")
    await settle()
    presence.want("/w/a.png")
    await settle()
    expect(stat).toHaveBeenCalledTimes(1)

    // Made after all.
    answer = there
    pass(31_000)
    presence.want("/w/a.png")
    expect(presence.get("/w/a.png")).toEqual({ state: "missing" })
    await settle()
    expect(presence.get("/w/a.png")?.state).toBe("present")
    // One that is there is trusted for longer.
    pass(5 * 60_000)
    presence.want("/w/a.png")
    await settle()
    expect(stat).toHaveBeenCalledTimes(2)
  })

  it("does not tell listeners what they know", async () => {
    const { presence } = setup()
    presence.want("/w/a.png")
    await settle()
    const before = presence.get("/w/a.png")
    const seen = vi.fn()
    presence.subscribe(["/w/a.png"], seen)
    await Promise.all([presence.refresh("/w/a.png"), settle()])
    expect(seen).not.toHaveBeenCalled()
    expect(presence.get("/w/a.png")).toBe(before)
  })

  it("shows nothing for a path the rules refuse, or for a folder", async () => {
    const { presence } = setup((path) =>
      path.endsWith("dir.png")
        ? { ...there(path), isFile: false }
        : denied(path)
    )
    presence.want("/w/link.png")
    presence.want("/w/dir.png")
    await settle()
    expect(presence.get("/w/link.png")).toEqual({ state: "unsure" })
    expect(presence.get("/w/dir.png")).toEqual({ state: "missing" })
  })

  it("waits for the connection instead of asking on", async () => {
    const { presence, stat, reconnect } = setup()
    stat.mockRejectedValueOnce(unreachable)
    const seen = vi.fn()
    presence.subscribe(["/w/a.png"], seen)
    presence.want("/w/a.png")
    presence.want("/w/unmounted.png")
    await settle()
    expect(presence.get("/w/a.png")).toEqual({ state: "away" })
    expect(presence.isAway()).toBe(true)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(stat).toHaveBeenCalledTimes(1)

    reconnect()
    await settle()
    expect(stat).toHaveBeenCalledTimes(2)
    // Only for what is still drawn; the rest asks when it is drawn again.
    expect(stat).toHaveBeenLastCalledWith(["/w/a.png"], ["/w"])
    expect(presence.get("/w/a.png")?.state).toBe("present")
    expect(presence.get("/w/unmounted.png")).toBeNull()
    expect(presence.isAway()).toBe(false)
  })

  it("keeps a file that was there when its computer goes away", async () => {
    const { presence, stat, pass } = setup()
    presence.want("/w/a.png")
    await settle()
    stat.mockRejectedValue(unreachable)
    pass(11 * 60_000)
    presence.want("/w/a.png")
    await settle()
    expect(presence.get("/w/a.png")?.state).toBe("present")
  })

  it("shows a file kept on this Mac that it knows nothing else about", async () => {
    const { presence, stat, kept } = setup()
    stat.mockRejectedValue(unreachable)
    kept.mockImplementation(async (path) =>
      path.endsWith("a.mp4") ? { size: 99, modifiedMs: 5 } : null
    )
    presence.want("/w/a.mp4")
    presence.want("/w/b.mp4")
    presence.want("/w/notes.md")
    await settle()
    expect(presence.get("/w/a.mp4")).toEqual({
      state: "present",
      size: 99,
      modifiedMs: 5,
    })
    expect(presence.get("/w/b.mp4")).toEqual({ state: "away" })
    expect(kept).not.toHaveBeenCalledWith("/w/notes.md")
  })

  it("stops asking a server that has no such call", async () => {
    const { presence, stat } = setup()
    stat.mockRejectedValue({ code: "network_error", message: "HTTP 501" })
    presence.want("/w/a.png")
    await settle()
    expect(presence.get("/w/a.png")).toEqual({ state: "unsure" })
    presence.want("/w/b.png")
    await settle()
    expect(stat).toHaveBeenCalledTimes(1)
  })

  it("starts from what was known before the app was restarted", async () => {
    noteKnownFile("/w/a.png", { size: 640, modifiedMs: 7, width: 800 })
    noteKnownFile("/w/b.png", { gone: true })
    resetKnownFilesForTests({ stored: false })

    const { presence, stat } = setup((path) => there(path, 700, 9))
    expect(presence.get("/w/a.png")).toEqual({
      state: "present",
      size: 640,
      modifiedMs: 7,
    })
    expect(presence.get("/w/b.png")).toEqual({ state: "missing" })
    presence.want("/w/a.png")
    presence.want("/w/b.png")
    await settle()
    expect(stat).toHaveBeenCalledTimes(1)
    expect(presence.get("/w/a.png")).toMatchObject({ size: 700 })
    expect(knownFile("/w/a.png")).toMatchObject({ size: 700, width: 800 })
    expect(knownFile("/w/b.png")).toMatchObject({ gone: false })
  })

  it("remembers media only", async () => {
    const { presence } = setup()
    presence.want("/w/notes.md")
    await settle()
    expect(presence.get("/w/notes.md")?.state).toBe("present")
    expect(knownFile("/w/notes.md")).toBeNull()
  })
})

describe("stat batches", () => {
  it("keeps to the server's caps", () => {
    const many = new Map(
      Array.from({ length: 450 }, (_, i) => [`/w/${i}.png`, ["/w"]])
    )
    expect(statBatches(many).map((b) => b.paths.length)).toEqual([200, 200, 50])
    const spread = new Map(
      Array.from({ length: 40 }, (_, i) => [`/d${i}/a.png`, [`/d${i}`]])
    )
    const batches = statBatches(spread)
    expect(batches.map((b) => b.roots.length)).toEqual([32, 8])
    for (const { paths, roots } of batches) {
      for (const path of paths) {
        expect(roots).toContain(path.slice(0, path.lastIndexOf("/")))
      }
    }
  })

  it("asks about another volume apart", () => {
    expect(
      statBatches(
        new Map([
          ["/w/a.png", ["/w"]],
          ["/Volumes/Share/b.png", ["/Volumes/Share"]],
          ["/w/c.png", ["/w"]],
        ])
      )
    ).toEqual([
      { paths: ["/w/a.png", "/w/c.png"], roots: ["/w"] },
      { paths: ["/Volumes/Share/b.png"], roots: ["/Volumes/Share"] },
    ])
  })
})

describe("isAwayError", () => {
  it("tells a computer that is away from one that says no", () => {
    expect(isAwayError(unreachable)).toBe(true)
    expect(isAwayError(new TypeError("Load failed"))).toBe(true)
    expect(isAwayError(new Error("Request timed out"))).toBe(true)
    expect(
      isAwayError({
        code: "network_error",
        message: "Remote returned HTTP 502",
      })
    ).toBe(true)
    expect(
      isAwayError({
        code: "network_error",
        message: "Remote returned HTTP 404 Not Found",
      })
    ).toBe(false)
    expect(
      isAwayError({ code: "not_found", message: "File does not exist" })
    ).toBe(false)
  })
})
