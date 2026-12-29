import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const invoke = vi.hoisted(() => vi.fn())
const save = vi.hoisted(() => vi.fn())
const connection = vi.hoisted(() => ({ id: null as number | null }))

vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string, protocol: string) =>
    `${protocol}://localhost/${encodeURIComponent(path)}`,
}))
vi.mock("@tauri-apps/plugin-dialog", () => ({ save }))
vi.mock("@/lib/transport", () => ({
  isDesktop: () => true,
  getActiveRemoteConnectionId: () => connection.id,
}))
vi.mock("@/lib/platform", () => ({
  isRemoteDesktopWindow: () => connection.id !== null,
  onTransportReady: () => null,
  onTransportReconnect: () => null,
}))
vi.mock("@/lib/api", () => ({
  WORKSPACE_DOWNLOAD_CANCELLED: "cancelled",
  downloadWorkspaceFile: vi.fn(),
  openWorkspaceMediaStream: vi.fn(),
  readFileBase64: vi.fn(),
  revokeWorkspaceMediaStream: vi.fn(async () => {}),
  statPaths: vi.fn(),
}))

import {
  downloadWorkspaceFile,
  openWorkspaceMediaStream,
  readFileBase64,
  revokeWorkspaceMediaStream,
  statPaths,
} from "@/lib/api"
import { keepsCopies, resetKeptSupportForTests } from "./kept"
import { resetKnownFilesForTests } from "./known"
import {
  downloadMedia,
  hasPicture,
  holdPicture,
  lookForDelivered,
  mediaFailure,
  openMediaStream,
  readMediaBase64,
} from "./source"

const away = { code: "network_error", message: "Remote HTTP request failed" }
const token = "0123456789abcdef0123456789abcdef"
const version = { size: 1000, modifiedMs: 7 }
const kept = "path=%2Fw%2Fout%2Fclip%20one.mp4&size=1000&modified=7"

/** What the Mac holds of the file: the answer of `kept_media_state`. */
let state: { whole: boolean; heldBytes: number } | null
let commands: Record<string, (args: Record<string, unknown>) => unknown>

const calls = (command: string) =>
  invoke.mock.calls.filter(([name]) => name === command)

beforeEach(() => {
  vi.clearAllMocks()
  resetKnownFilesForTests()
  resetKeptSupportForTests()
  connection.id = 7
  state = { whole: false, heldBytes: 0 }
  commands = {
    kept_media_state: (args) =>
      state && {
        size: args.size ?? version.size,
        modifiedMs: args.modifiedMs ?? version.modifiedMs,
        ...state,
      },
    kept_media_load: () => btoa("kept bytes"),
    kept_media_fill: async () => true,
    kept_media_find_delivered: () => true,
    kept_media_save: () => undefined,
  }
  invoke.mockImplementation(async (name: string, args) => commands[name](args))
  vi.mocked(openWorkspaceMediaStream).mockResolvedValue({
    token,
    url: `/api/workspace_media/${token}/clip.mp4`,
    filename: "clip one.mp4",
    size: version.size,
    contentType: "video/mp4",
    expiresInSecs: 900,
    src: `codeg-media://localhost/remote%2F7%2F${token}`,
  })
  vi.mocked(statPaths).mockImplementation(async (paths) =>
    paths.map((path) => ({
      path,
      allowed: true,
      exists: true,
      isFile: true,
      isDir: false,
      ...version,
    }))
  )
  let urls = 0
  URL.createObjectURL = vi.fn(() => `blob:${++urls}`)
  URL.revokeObjectURL = vi.fn()
})
afterEach(() => resetKnownFilesForTests())

describe("a video of a session on this Mac", () => {
  beforeEach(() => {
    connection.id = null
  })

  it("plays off the disk, and nothing is kept", async () => {
    const stream = await openMediaStream("/w/out/clip one.mp4", version)
    expect(openWorkspaceMediaStream).toHaveBeenCalledWith(
      "/w/out",
      "clip one.mp4"
    )
    expect(stream.src).toBe(`codeg-media://localhost/remote%2F7%2F${token}`)
    stream.keep({ ended: true })
    stream.close()
    expect(invoke).not.toHaveBeenCalled()
    expect(statPaths).not.toHaveBeenCalled()
    expect(revokeWorkspaceMediaStream).toHaveBeenCalledWith(token)
  })

  it("reads a picture off the disk", async () => {
    vi.mocked(readFileBase64).mockResolvedValue("AAAA")
    await expect(readMediaBase64("/w/a.png", 5000)).resolves.toBe("AAAA")
    expect(readFileBase64).toHaveBeenCalledWith("/w/a.png", 5000)
    expect(invoke).not.toHaveBeenCalled()
  })
})

describe("a video of a remote session", () => {
  const path = "/w/out/clip one.mp4"

  it("streams, naming the version its bytes are kept as", async () => {
    const stream = await openMediaStream(path, version)
    expect(stream.src).toBe(
      `codeg-media://localhost/remote%2F7%2F${token}?${kept}`
    )
    expect(statPaths).not.toHaveBeenCalled()
  })

  it("asks which version it is when that is not known", async () => {
    const stream = await openMediaStream(path)
    expect(statPaths).toHaveBeenCalledTimes(1)
    expect(stream.src).toContain(kept)
  })

  it("plays the kept copy without the server", async () => {
    state = { whole: true, heldBytes: 1000 }
    vi.mocked(openWorkspaceMediaStream).mockRejectedValue(away)
    const stream = await openMediaStream(path, version)
    expect(stream.src).toBe(
      `codeg-media://localhost/${encodeURIComponent("kept/7/clip one.mp4")}?${kept}`
    )
    expect(openWorkspaceMediaStream).not.toHaveBeenCalled()
  })

  it("plays what there is of it with the server away", async () => {
    state = { whole: false, heldBytes: 400 }
    vi.mocked(openWorkspaceMediaStream).mockRejectedValue(away)
    const stream = await openMediaStream(path, version)
    expect(stream.src).toContain("kept%2F7%2F")
  })

  it("says the computer is away when nothing is kept", async () => {
    vi.mocked(openWorkspaceMediaStream).mockRejectedValue(away)
    const error = await openMediaStream(path, version).catch((e) => e)
    expect(mediaFailure(error)).toBe("away")
    expect(mediaFailure({ code: "not_found", message: "gone" })).toBe("failed")
  })

  it("finishes a small one once it was played, then lets go of the link", async () => {
    let done = () => {}
    commands.kept_media_fill = () =>
      new Promise<boolean>((resolve) => (done = () => resolve(true)))
    const stream = await openMediaStream(path, version)
    stream.keep({ ended: false })
    stream.keep({ ended: true })
    expect(calls("kept_media_fill")).toEqual([])
    await vi.waitFor(() => expect(calls("kept_media_fill")).toHaveLength(1))
    expect(calls("kept_media_fill")[0][1]).toEqual({
      token,
      file: { connectionId: 7, path, ...version },
    })
    stream.close()
    await Promise.resolve()
    // The link it is being fetched through is still needed.
    expect(revokeWorkspaceMediaStream).not.toHaveBeenCalled()
    done()
    await vi.waitFor(() =>
      expect(revokeWorkspaceMediaStream).toHaveBeenCalledWith(token)
    )
  })

  it("finishes a large one only if it was watched to the end", async () => {
    const large = { size: 80 * 1024 * 1024, modifiedMs: 7 }
    const minted = await openWorkspaceMediaStream("", "")
    vi.mocked(openWorkspaceMediaStream).mockResolvedValue({
      ...minted,
      size: large.size,
    })
    const stream = await openMediaStream(path, large)
    stream.keep({ ended: false })
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(calls("kept_media_fill")).toHaveLength(0)
    stream.keep({ ended: true })
    await vi.waitFor(() => expect(calls("kept_media_fill")).toHaveLength(1))
  })

  it("plays a file written again meanwhile, without mixing the two", async () => {
    const stream = await openMediaStream(path, { size: 900, modifiedMs: 3 })
    expect(stream.src).not.toContain("size=")
    expect(stream.size).toBe(1000)
  })
})

describe("a picture of a remote session", () => {
  it("comes through its copy, by version", async () => {
    await expect(readMediaBase64("/w/a.png", 5000, version)).resolves.toBe(
      btoa("kept bytes")
    )
    expect(calls("kept_media_load")[0][1]).toEqual({
      file: { connectionId: 7, path: "/w/a.png", ...version },
      maxBytes: 5000,
    })
    expect(readFileBase64).not.toHaveBeenCalled()
  })

  it("is read in its new version when it changed on the way", async () => {
    commands.kept_media_load = (args) => {
      const { size } = args.file as { size: number }
      if (size === 900) throw { code: "io_error", message: "changed" }
      return btoa("new")
    }
    await expect(
      readMediaBase64("/w/b.png", 5000, { size: 900, modifiedMs: 3 })
    ).resolves.toBe(btoa("new"))
  })

  it("falls back to the newest copy of a file it can't ask about", async () => {
    vi.mocked(statPaths).mockRejectedValue(away)
    state = { whole: true, heldBytes: 1000 }
    await expect(readMediaBase64("/w/never.png")).resolves.toBe(
      btoa("kept bytes")
    )
    state = null
    const error = await readMediaBase64("/w/nowhere.png").catch((e) => e)
    expect(mediaFailure(error)).toBe("away")
  })

  it("is read once however often it is drawn, and let go of later", async () => {
    const first = holdPicture("/w/c.png", version)
    const second = holdPicture("/w/c.png", version)
    const { url, blob } = await first.picture
    expect((await second.picture).url).toBe(url)
    expect(blob.type).toBe("image/png")
    expect(calls("kept_media_load")).toHaveLength(1)
    first.release()
    first.release()
    second.release()
    // Still there for a card scrolled back to.
    expect(hasPicture("/w/c.png", version)).toBe(true)
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
  })

  it("is asked for again after it failed", async () => {
    commands.kept_media_load = () => {
      throw away
    }
    const held = holdPicture("/w/d.png", version)
    await expect(held.picture).rejects.toEqual(away)
    held.release()
    commands.kept_media_load = () => btoa("ok")
    await expect(holdPicture("/w/d.png", version).picture).resolves.toBeTruthy()
  })
})

describe("loads that take turns", () => {
  it("runs two at a time over a line, and one the user asked for at once", async () => {
    const started: string[] = []
    const finish = new Map<string, () => void>()
    commands.kept_media_load = (args) => {
      const { path } = args.file as { path: string }
      started.push(path)
      return new Promise((resolve) =>
        finish.set(path, () => resolve(btoa(path)))
      )
    }
    const hold = (name: string, urgent = false) =>
      holdPicture(`/turns/${name}`, version, { urgent })
    // One after the other: the runner hands two imports of a mocked module at
    // once the real one.
    const all = [hold("1.png")]
    await vi.waitFor(() => expect(started).toHaveLength(1))
    all.push(hold("2.png"), hold("3.png"), hold("4.png"), hold("5.png"))
    await vi.waitFor(() => expect(started).toHaveLength(2))
    // Opened in the viewer while it still waits.
    hold("4.png", true)
    await vi.waitFor(() =>
      expect(started).toEqual(["/turns/1.png", "/turns/2.png", "/turns/4.png"])
    )
    finish.get("/turns/1.png")!()
    await all[0].picture
    expect(started).toHaveLength(3)
    finish.get("/turns/2.png")!()
    await vi.waitFor(() => expect(started).toContain("/turns/3.png"))
    expect(started).not.toContain("/turns/5.png")
    finish.get("/turns/3.png")!()
    finish.get("/turns/4.png")!()
    await vi.waitFor(() => expect(started).toContain("/turns/5.png"))
    finish.get("/turns/5.png")!()
    await Promise.all(all.map((held) => held.picture))
  })
})

describe("saving and finding a remote file", () => {
  it("saves the kept copy, with the server away too", async () => {
    state = { whole: true, heldBytes: 1000 }
    save.mockResolvedValue("/Users/j/Desktop/a.png")
    await expect(downloadMedia("/w/a.png", version)).resolves.toMatchObject({
      status: "done",
      savedPath: "/Users/j/Desktop/a.png",
    })
    expect(downloadWorkspaceFile).not.toHaveBeenCalled()
  })

  it("downloads one that isn't kept", async () => {
    vi.mocked(downloadWorkspaceFile).mockResolvedValue({ status: "started" })
    await downloadMedia("/w/out/a.png", version)
    expect(downloadWorkspaceFile).toHaveBeenCalledWith(
      "/w/out",
      "a.png",
      "a.png"
    )
  })

  it("looks in Downloads only for a file whose size is known", async () => {
    await expect(lookForDelivered("/w/a.png", version)).resolves.toBe(true)
    await expect(
      lookForDelivered("/w/a.png", { size: null, modifiedMs: null })
    ).resolves.toBe(false)
    connection.id = null
    await expect(lookForDelivered("/w/a.png", version)).resolves.toBe(false)
    expect(calls("kept_media_find_delivered")).toHaveLength(1)
  })
})

describe("an app older than its interface, without the store", () => {
  beforeEach(() => {
    invoke.mockImplementation(async (name: string) => {
      throw `Command ${name} not found`
    })
  })

  it("plays a remote video from the server, and keeps nothing", async () => {
    vi.mocked(openWorkspaceMediaStream).mockResolvedValue({
      token,
      src: "codeg-media://localhost/remote",
      size: 1000,
    } as Awaited<ReturnType<typeof openWorkspaceMediaStream>>)
    const stream = await openMediaStream("/w/out/clip one.mp4", version)
    expect(stream.src).toBe("codeg-media://localhost/remote")
    stream.keep({ ended: true })
    stream.close()
    expect(calls("kept_media_fill")).toHaveLength(0)
    expect(revokeWorkspaceMediaStream).toHaveBeenCalledWith(token)
  })

  it("reads a remote picture from the server", async () => {
    vi.mocked(readFileBase64).mockResolvedValue(btoa("server bytes"))
    await expect(readMediaBase64("/w/out/a.png", 50, version)).resolves.toBe(
      btoa("server bytes")
    )
    expect(calls("kept_media_load")).toHaveLength(0)
  })

  it("asks the app once, and stops offering what it can't do", async () => {
    expect(keepsCopies()).toBe(true)
    await expect(lookForDelivered("/w/out/a.png", version)).resolves.toBe(false)
    await expect(lookForDelivered("/w/out/b.png", version)).resolves.toBe(false)
    expect(keepsCopies()).toBe(false)
    expect(calls("kept_media_state")).toHaveLength(1)
  })
})

it("an error of the store's own is not a missing store", async () => {
  invoke.mockRejectedValueOnce({ code: "not_found", message: "gone" })
  await lookForDelivered("/w/out/a.png", version)
  expect(keepsCopies()).toBe(true)
  expect(calls("kept_media_find_delivered")).toHaveLength(1)
})
