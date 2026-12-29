import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  connection: null as number | null,
  openFilePreview: vi.fn(async () => {}),
  reveal: vi.fn(async () => {}),
  invoke: vi.fn(),
  reconnect: [] as (() => void)[],
  hidden: false,
}))

vi.mock("next-intl", () => ({
  useTranslations: () => {
    const t = (key: string, values?: Record<string, unknown>) =>
      values ? `${key} ${Object.values(values).join(" ")}` : key
    return t
  },
}))
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}))
vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  convertFileSrc: (path: string, protocol: string) =>
    `${protocol}://localhost/${encodeURIComponent(path)}`,
}))
vi.mock("@/lib/transport", () => ({
  isDesktop: () => true,
  getActiveRemoteConnectionId: () => mocks.connection,
}))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => true,
  isLocalDesktop: () => mocks.connection === null,
  isRemoteDesktopWindow: () => mocks.connection !== null,
  onTransportReady: () => null,
  onTransportReconnect: (callback: () => void) => {
    mocks.reconnect.push(callback)
    return () => {
      mocks.reconnect = mocks.reconnect.filter((c) => c !== callback)
    }
  },
  openLocalFile: vi.fn(async () => {}),
  revealItemInDir: mocks.reveal,
}))
vi.mock("@/lib/api", () => ({
  WORKSPACE_DOWNLOAD_CANCELLED: "cancelled",
  isWorkspaceFileApiAvailable: () => mocks.connection !== null,
  downloadWorkspaceFile: vi.fn(),
  getHomeDirectory: vi.fn(async () => "/home/j"),
  openWorkspaceMediaStream: vi.fn(),
  readFileBase64: vi.fn(),
  readWorkspaceFileBase64: vi.fn(),
  revokeWorkspaceMediaStream: vi.fn(async () => {}),
  statPaths: vi.fn(),
}))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: { path: "/w" } }),
}))
vi.mock("@/contexts/workspace-context", () => ({
  useOptionalWorkspaceActions: () => null,
  useWorkspaceActions: () => ({ openFilePreview: mocks.openFilePreview }),
}))
vi.mock("@/components/ui/overlay-host-hidden", () => ({
  useOverlayHostHidden: () => mocks.hidden,
}))

import { MarkdownImageProvider } from "@/components/ai-elements/markdown-local-image"
import { JsonRenderScope } from "@/components/ai-elements/json-render-pre"
import { MessageResponse } from "@/components/ai-elements/message"
import { downloadImage } from "@/lib/image-download"
import {
  downloadWorkspaceFile,
  openWorkspaceMediaStream,
  readFileBase64,
  revokeWorkspaceMediaStream,
  statPaths,
  type PathStat,
} from "@/lib/api"
import { resetKnownFilesForTests } from "@/lib/chat-media/known"
import type { MessageTurn } from "@/lib/types"
import { clockTime, ReplyMedia } from "./reply-media"
import { ReplyMediaProvider } from "./reply-media-context"

vi.mock("@/lib/image-download", () => ({ downloadImage: vi.fn() }))

let files: Record<string, Partial<PathStat> | null>
let folder = 0
let root = ""

/** A folder of its own for each test: what is known of a file outlives it. */
const at = (name: string) => `${root}/${name}`

const turn = (
  text: string,
  extra: MessageTurn["blocks"] = []
): MessageTurn => ({
  id: "t1",
  role: "assistant",
  timestamp: "2026-10-18T10:00:00Z",
  blocks: [{ type: "text", text }, ...extra],
})

function Reply({
  turns,
  complete = true,
}: {
  turns: MessageTurn[]
  complete?: boolean
}) {
  return (
    <MarkdownImageProvider rootPath={root}>
      <ReplyMediaProvider turns={turns} complete={complete}>
        {turns.map((t, i) => (
          <JsonRenderScope key={i}>
            <MessageResponse>
              {t.blocks.map((b) => (b.type === "text" ? b.text : "")).join("")}
            </MessageResponse>
          </JsonRenderScope>
        ))}
        <ReplyMedia isResponseComplete={complete} />
      </ReplyMediaProvider>
    </MarkdownImageProvider>
  )
}

const show = (text: string, extra?: MessageTurn["blocks"]) =>
  render(<Reply turns={[turn(text, extra)]} />)

const card = () => screen.findByTestId("reply-media")

beforeEach(() => {
  vi.clearAllMocks()
  resetKnownFilesForTests()
  root = `/w${++folder}`
  files = {}
  mocks.connection = null
  mocks.hidden = false
  mocks.reconnect = []
  vi.mocked(statPaths).mockImplementation(async (paths) =>
    paths.map((path) => {
      const file = files[path.slice(root.length + 1)]
      return {
        path,
        allowed: true,
        exists: Boolean(file),
        isFile: file ? true : null,
        isDir: file ? false : null,
        size: file ? 640 * 1024 : null,
        modifiedMs: file ? 7 : null,
        ...file,
      }
    })
  )
  vi.mocked(readFileBase64).mockResolvedValue(btoa("picture"))
  vi.mocked(openWorkspaceMediaStream).mockImplementation(
    async (_dir, name) => ({
      token: "t0",
      url: "",
      filename: name,
      size: 640 * 1024,
      contentType: "video/mp4",
      expiresInSecs: 900,
      src: `codeg-media://localhost/${name}`,
    })
  )
  let urls = 0
  URL.createObjectURL = vi.fn(() => `blob:${++urls}`)
  URL.revokeObjectURL = vi.fn()
  HTMLMediaElement.prototype.play = vi.fn(async () => {})
  HTMLMediaElement.prototype.pause = vi.fn()
  HTMLMediaElement.prototype.load = vi.fn()
})
afterEach(() => {
  cleanup()
  resetKnownFilesForTests()
})

describe("the files under a reply", () => {
  it("shows one picture large, and opens it", async () => {
    files["out/view.png"] = {}
    show(`Rendered:\n\n- \`${at("out/view.png")}\``)
    const section = await card()
    const picture = await within(section).findByAltText("view.png")
    expect(picture.getAttribute("src")).toMatch(/^blob:/)
    expect(within(section).getByText("640.0 KB")).toBeTruthy()

    fireEvent.click(
      within(section).getByRole("button", { name: "view view.png" })
    )
    const dialog = await screen.findByRole("dialog")
    expect(await within(dialog).findByAltText("view.png")).toBeTruthy()
    // One picture has nothing to go on to.
    expect(within(dialog).queryByRole("button", { name: "next" })).toBeNull()
  })

  it("holds the place of a file until it knows whether it is there", async () => {
    let answer: (files: PathStat[]) => void = () => {}
    vi.mocked(statPaths).mockReturnValue(
      new Promise<PathStat[]>((resolve) => (answer = resolve))
    )
    show(`At ${at("a.png")}`)
    const section = await card()
    const figure = section.querySelector("figure")!
    expect(figure.dataset.mediaState).toBe("pending")
    expect(figure.className).toContain("invisible")
    const height = figure.querySelector<HTMLElement>("[style]")!.style.height
    expect(height).toBe("20rem")

    await waitFor(() => expect(statPaths).toHaveBeenCalled())
    await act(async () =>
      answer([
        {
          path: at("a.png"),
          allowed: true,
          exists: true,
          isFile: true,
          isDir: false,
          size: 5,
          modifiedMs: 1,
        },
      ])
    )
    const after = (await card()).querySelector("figure")!
    expect(after.dataset.mediaState).toBe("present")
    expect(after.querySelector<HTMLElement>("[style]")!.style.height).toBe(
      height
    )
  })

  it("shows nothing for a file that isn't there, except one the reply wrote", async () => {
    show(`See ${at("gone.png")} and ${at("written.png")}`, [
      {
        type: "tool_use",
        tool_use_id: "w",
        tool_name: "Write",
        input_preview: JSON.stringify({ file_path: at("made.svg") }),
      },
    ])
    await waitFor(async () =>
      expect((await card()).textContent).toBe("made.svggone")
    )
    expect(screen.queryByRole("button", { name: /made\.svg/ })).toBeNull()
  })

  it("shows nothing while the reply is being written", async () => {
    files["a.png"] = {}
    render(<Reply turns={[turn(`At \`${at("a.png")}\``)]} complete={false} />)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(screen.queryByTestId("reply-media")).toBeNull()
    expect(statPaths).not.toHaveBeenCalled()
  })

  it("lays several out as a grid, with the rest behind a button", async () => {
    const names = Array.from({ length: 8 }, (_, i) => `shot${i}.png`)
    for (const name of names) files[name] = {}
    show(names.map((name) => at(name)).join("\n"))
    const section = await card()
    await waitFor(() => expect(section.querySelectorAll("img")).toHaveLength(6))
    fireEvent.click(within(section).getByRole("button", { name: "showMore 2" }))
    await waitFor(() => expect(section.querySelectorAll("img")).toHaveLength(8))

    // From one to the next in the viewer, by button and by key.
    fireEvent.click(
      within(section).getByRole("button", { name: "view shot1.png" })
    )
    const dialog = await screen.findByRole("dialog")
    expect(within(dialog).getByText("position 2 8")).toBeTruthy()
    fireEvent.click(within(dialog).getByRole("button", { name: "next" }))
    expect(await within(dialog).findByAltText("shot2.png")).toBeTruthy()
    fireEvent.keyDown(dialog, { key: "ArrowLeft" })
    fireEvent.keyDown(dialog, { key: "ArrowLeft" })
    expect(await within(dialog).findByAltText("shot0.png")).toBeTruthy()
    const previous = within(dialog).getByRole("button", { name: "previous" })
    expect(previous.getAttribute("aria-disabled")).toBe("true")
    fireEvent.click(previous)
    expect(screen.getByRole("dialog")).toBeTruthy()
  })

  it("plays a video where it is, and lets go of it when it goes", async () => {
    files["reel.mp4"] = {}
    const view = show(`Done: ${at("reel.mp4")}`)
    const section = await card()
    const video = await waitFor(() => {
      const found = section.querySelector("video")
      if (!found) throw new Error("no video yet")
      return found
    })
    expect(openWorkspaceMediaStream).toHaveBeenCalledWith(root, "reel.mp4")
    expect(video.controls).toBe(false)
    expect(video.preload).toBe("metadata")
    Object.defineProperty(video, "duration", { value: 65.4 })
    fireEvent.durationChange(video)
    expect(within(section).getByText("1:05")).toBeTruthy()

    fireEvent.click(
      within(section).getByRole("button", { name: "play reel.mp4" })
    )
    expect(video.controls).toBe(true)
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled()
    expect(revokeWorkspaceMediaStream).not.toHaveBeenCalled()
    view.unmount()
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled()
    expect(revokeWorkspaceMediaStream).toHaveBeenCalledWith("t0")
  })

  it("says so when nothing plays the file", async () => {
    files["odd.webm"] = {}
    show(at("odd.webm"))
    const section = await card()
    await waitFor(() => expect(section.querySelector("video")).toBeTruthy())
    fireEvent.error(section.querySelector("video")!)
    expect(await within(section).findByText("unplayable WEBM")).toBeTruthy()
  })

  it("opens a PDF in the file panel, and loads audio only on a click", async () => {
    files["report.pdf"] = {}
    files["voice.m4a"] = {}
    files["old.avi"] = {}
    show(`${at("report.pdf")} ${at("voice.m4a")} ${at("old.avi")}`)
    const section = await card()
    fireEvent.click(
      await within(section).findByRole("button", { name: "open report.pdf" })
    )
    expect(mocks.openFilePreview).toHaveBeenCalledWith(at("report.pdf"), {
      line: undefined,
      folderId: undefined,
    })
    expect(section.querySelector("video, audio")).toBeNull()
    expect(openWorkspaceMediaStream).not.toHaveBeenCalled()
    fireEvent.click(
      within(section).getByRole("button", { name: "play voice.m4a" })
    )
    await waitFor(() =>
      expect(section.querySelector("audio")?.getAttribute("src")).toContain(
        "voice.m4a"
      )
    )
  })

  it("offers the Finder on this Mac and a download elsewhere", async () => {
    files["a.png"] = {}
    show(at("a.png"))
    const local = await card()
    fireEvent.click(
      await within(local).findByRole("button", { name: /^showIn/ })
    )
    expect(mocks.reveal).toHaveBeenCalledWith(at("a.png"))
    expect(within(local).queryByRole("button", { name: "download" })).toBeNull()
    cleanup()

    mocks.connection = 7
    mocks.invoke.mockResolvedValue(null)
    vi.mocked(downloadWorkspaceFile).mockResolvedValue({ status: "started" })
    show(at("a.png"))
    const remote = await card()
    fireEvent.click(
      await within(remote).findByRole("button", { name: "download" })
    )
    await waitFor(() =>
      expect(downloadWorkspaceFile).toHaveBeenCalledWith(root, "a.png", "a.png")
    )
    expect(within(remote).queryByRole("button", { name: /^showIn/ })).toBeNull()
    expect(downloadImage).not.toHaveBeenCalled()
  })

  it("loads once the user's scrolling rests", async () => {
    files["a.png"] = {}
    show(at("a.png"))
    await card()
    const scrolling = setInterval(() => fireEvent.wheel(document.body), 20)
    try {
      await new Promise((resolve) => setTimeout(resolve, 350))
      expect(readFileBase64).not.toHaveBeenCalled()
    } finally {
      clearInterval(scrolling)
    }
    await waitFor(() => expect(readFileBase64).toHaveBeenCalled())
  })

  it("loads nothing in a tab that is not on screen", async () => {
    mocks.hidden = true
    files["a.png"] = {}
    const view = show(at("a.png"))
    await card()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(readFileBase64).not.toHaveBeenCalled()
    mocks.hidden = false
    view.rerender(<Reply turns={[turn(at("a.png"))]} />)
    await waitFor(() => expect(readFileBase64).toHaveBeenCalled())
  })
})

describe("a remote session with its computer away", () => {
  const away = { code: "network_error", message: "Remote HTTP request failed" }

  beforeEach(() => {
    mocks.connection = 7
  })

  it("says where the file is, finds a delivered copy, and opens it", async () => {
    files["a.png"] = {}
    let delivered = false
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "kept_media_load") {
        if (!delivered) throw away
        return btoa("delivered")
      }
      if (command === "kept_media_find_delivered") return (delivered = true)
      return null
    })
    show(at("a.png"))
    const section = await card()
    expect(await within(section).findByText("away")).toBeTruthy()
    // Downloads is looked into on a click alone.
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "kept_media_find_delivered",
      expect.anything()
    )
    fireEvent.click(
      within(section).getByRole("button", { name: "lookInDownloads" })
    )
    expect(await within(section).findByAltText("a.png")).toBeTruthy()
  })

  it("opens by itself when the computer is back", async () => {
    files["a.png"] = {}
    let back = false
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command !== "kept_media_load") return null
      if (!back) throw away
      return btoa("fetched")
    })
    show(at("a.png"))
    const section = await card()
    await within(section).findByText("away")
    await waitFor(() => expect(mocks.reconnect).not.toHaveLength(0))
    back = true
    act(() => mocks.reconnect.forEach((callback) => callback()))
    expect(await within(section).findByAltText("a.png")).toBeTruthy()
  })

  it("names a file it could never ask about in a row", async () => {
    vi.mocked(statPaths).mockRejectedValue(away)
    show(at("never.png"))
    await waitFor(async () =>
      expect((await card()).textContent).toBe("never.pngaway")
    )
  })
})

describe("paths in a reply's text", () => {
  const path = (container: HTMLElement) =>
    container.querySelector<HTMLElement>("code[data-file-path]")

  it("opens what a code span names, a picture in the viewer", async () => {
    files["src/app.ts"] = {}
    files["a.png"] = {}
    const { container } = show(
      `Look at \`src/app.ts:12\`, \`${at("a.png")}\`, \`src/none.ts\`, \`/clear\` and \`run()\`.`
    )
    await waitFor(() =>
      expect(container.querySelectorAll("code[data-file-path]")).toHaveLength(2)
    )
    expect(vi.mocked(statPaths).mock.calls.flatMap(([p]) => p)).not.toContain(
      "/clear"
    )
    const [code, picture] = container.querySelectorAll<HTMLElement>(
      "code[data-file-path]"
    )
    expect(code.textContent).toBe("src/app.ts:12")
    fireEvent.click(code)
    expect(mocks.openFilePreview).toHaveBeenCalledWith(at("src/app.ts"), {
      line: 12,
      folderId: undefined,
    })
    fireEvent.click(picture)
    expect(await screen.findByRole("dialog")).toBeTruthy()
    expect(mocks.openFilePreview).toHaveBeenCalledTimes(1)
  })

  it("leaves the text to be selected", async () => {
    files["notes.md"] = {}
    const { container } = show(`In \`${at("notes.md")}\`.`)
    const code = await waitFor(() => {
      const found = path(container)
      if (!found) throw new Error("no path yet")
      return found
    })
    expect(code.tagName).toBe("CODE")
    window.getSelection()!.selectAllChildren(code)
    fireEvent.click(code)
    expect(mocks.openFilePreview).not.toHaveBeenCalled()
    window.getSelection()!.removeAllRanges()
    fireEvent.click(code)
    expect(mocks.openFilePreview).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(code, { key: "Enter" })
    expect(mocks.openFilePreview).toHaveBeenCalledTimes(2)
  })

  it("is only text while the reply is being written, and outside of one", async () => {
    files["notes.md"] = {}
    const { container } = render(
      <>
        <Reply turns={[turn(`\`${at("notes.md")}\``)]} complete={false} />
        <MessageResponse>{`\`${at("notes.md")}\``}</MessageResponse>
      </>
    )
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(path(container)).toBeNull()
    expect(statPaths).not.toHaveBeenCalled()
  })
})

describe("clockTime", () => {
  it("reads as a player's clock", () => {
    expect(clockTime(0.4)).toBe("0:00")
    expect(clockTime(59.6)).toBe("1:00")
    expect(clockTime(65)).toBe("1:05")
    expect(clockTime(3723)).toBe("1:02:03")
  })
})
