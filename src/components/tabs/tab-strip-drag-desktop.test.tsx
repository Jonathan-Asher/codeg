import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { TabItemInternal } from "@/stores/tab-store"
import type { FolderDetail } from "@/lib/types"

/**
 * The strip's drag as the desktop app runs it: `__TAURI_INTERNALS__` is in
 * place (so the page is the app, its tear-off handler registered by the
 * window bridge), and every IPC call the page makes is recorded where the
 * app's own `invoke` would take it.
 */
const ipc = vi.hoisted(() => {
  const state = {
    calls: [] as Array<{ cmd: string; args: unknown }>,
    dropTarget: { kind: "self" } as unknown,
    nextId: 1,
  }
  ;(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ =
    {
      metadata: {
        currentWindow: { label: "main" },
        currentWebview: { label: "main" },
      },
      invoke: async (cmd: string, args: unknown) => {
        state.calls.push({ cmd, args })
        switch (cmd) {
          case "resolve_tab_drop":
            return state.dropTarget
          case "plugin:event|listen":
            return state.nextId++
          case "list_workspace_windows":
            return []
          default:
            return null
        }
      },
      transformCallback: () => state.nextId++,
      unregisterCallback: () => {},
    }
  return state
})

// The app's transport, as the desktop build makes it (its `require` of the
// Tauri transport does not load under the test runner).
vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>()
  const { TauriTransport } = await import("@/lib/transport/tauri-transport")
  const shell = new TauriTransport()
  return {
    ...actual,
    getShellTransport: () => shell,
    getTransport: () => shell,
  }
})
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn() }),
}))
vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceView: () => ({
    mode: "conversation",
    conversationMaximized: false,
  }),
  useWorkspaceActions: () => ({ toggleConversationMaximized: vi.fn() }),
}))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: null }),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ openConversations: vi.fn() }),
}))

import { TabBar } from "./tab-bar"
import { TabDragGhost } from "./tab-drag-ghost"
import { WorkspaceWindowBridge } from "@/components/workspace/workspace-window-bridge"
import { useTabStore } from "@/stores/tab-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabArrangeStore } from "@/stores/tab-arrangement-store"
import { windowTearOffHandler } from "@/lib/tab-drag-out"
import { tabTearOffHandler } from "@/lib/tab-tear-off"
import {
  ipcCommandOf,
  logTabDragTraceLine,
  setTabDragTraceSink,
} from "@/lib/tab-drag-trace"
import { dragSlotTo, layoutStrip } from "./strip-drag-test-utils"

function tab(id: string): TabItemInternal {
  return {
    id,
    kind: "conversation",
    folderId: 1,
    conversationId: Number(id.replace(/\D/g, "")) + 100,
    agentType: "claude_code",
    title: id,
    isPinned: true,
    status: "completed",
  }
}

const IDS = ["a1", "b1", "c1", "d1", "e1"]

function folder(id: number, name: string): FolderDetail {
  return {
    id,
    name,
    alias: null,
    color: "inherit",
    kind: "regular",
    path: `/tmp/${name}`,
  } as unknown as FolderDetail
}

function seed(tabs = IDS.map(tab)) {
  useTabStore.setState({
    rawTabs: tabs,
    tabs,
    activeTabId: tabs[0].id,
    manualGroups: { groups: {}, members: {} },
    tabsHydrated: true,
  })
}

const order = () => useTabStore.getState().rawTabs.map((t) => t.id)

// ── Frames, by hand ─────────────────────────────────────────────────────────
let queued = new Map<number, FrameRequestCallback>()
let frameId = 0

function nextFrame() {
  const batch = [...queued.values()]
  queued = new Map()
  act(() => {
    for (const cb of batch) cb(performance.now())
  })
}

// ── Pointer, by hand ────────────────────────────────────────────────────────
const at = (x: number, y: number, buttons = 1) => ({
  pointerId: 1,
  pointerType: "mouse",
  button: 0,
  buttons,
  clientX: x,
  clientY: y,
  screenX: x + 300,
  screenY: y + 200,
})

const stripOf = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('[role="tablist"]')!
const slotEl = (container: HTMLElement, id: string) =>
  container.querySelector<HTMLElement>(`[data-strip-slot="tab:${id}"]`)!

function press(container: HTMLElement, id: string, x: number, y = 20) {
  act(() => {
    fireEvent.pointerDown(slotEl(container, id), at(x, y))
  })
}

/** A move, then the frame it asks for. */
function moveTo(x: number, y = 20, buttons = 1) {
  act(() => {
    fireEvent.pointerMove(window, at(x, y, buttons))
  })
  nextFrame()
}

function release(x: number, y = 20) {
  act(() => {
    fireEvent.pointerUp(window, at(x, y, 0))
  })
}

function renderApp(ui = <TabBar />) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
      <TabDragGhost />
      <WorkspaceWindowBridge />
    </NextIntlClientProvider>
  )
}

/** Let the bridge's own start-up calls land (they wait on module loads),
 *  then forget them. */
async function settleStartup() {
  await vi.waitFor(() => expect(tabTearOffHandler()).toBe(windowTearOffHandler))
  await vi.waitFor(() =>
    expect(ipc.calls.map((c) => c.cmd)).toContain("list_workspace_windows")
  )
  let seen = -1
  while (seen !== ipc.calls.length) {
    seen = ipc.calls.length
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
    })
  }
  ipc.calls.length = 0
}

beforeEach(() => {
  window.localStorage.clear()
  ipc.calls.length = 0
  ipc.dropTarget = { kind: "self" }
  queued = new Map()
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frameId++
    queued.set(frameId, cb)
    return frameId
  })
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    queued.delete(id)
  })
  useAppWorkspaceStore.setState({
    allFolders: [folder(1, "alpha-repo")],
    folders: [folder(1, "alpha-repo")],
    branches: new Map(),
  })
  seed()
  useTabArrangeStore.setState({
    groupBy: "none",
    sort: "manual",
    groupOrder: { folder: [], status: [] },
    collapsedRuns: new Set(),
    hydrated: true,
  })
})

afterEach(() => {
  cleanup()
  setTabDragTraceSink(null)
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("a strip drag in the desktop app", () => {
  it("calls the app only for the drop outside the window", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    const accepts = vi.spyOn(windowTearOffHandler, "accepts")
    const setItem = vi.spyOn(Storage.prototype, "setItem")
    const removeItem = vi.spyOn(Storage.prototype, "removeItem")
    const storeWrites = vi.fn()
    const unsubscribe = useTabStore.subscribe(storeWrites)
    try {
      // c1 (200–300) lifted and taken along the strip…
      press(container, "c1", 250)
      for (const x of [256, 300, 350, 420, 380]) moveTo(x)
      // …off it, below…
      for (const x of [380, 360]) moveTo(x, 200)
      // …out of the window (twice), and back.
      for (const y of [-40, -200, -400]) moveTo(360, y)
      moveTo(360, 20)
      for (const y of [-60, -300]) moveTo(360, y)

      expect(ipc.calls).toEqual([])
      expect(setItem).not.toHaveBeenCalled()
      expect(removeItem).not.toHaveBeenCalled()
      expect(storeWrites).not.toHaveBeenCalled()
      // Asked once per trip out of the window, not once a frame.
      expect(accepts).toHaveBeenCalledTimes(2)

      release(360, -300)
      await vi.waitFor(() =>
        expect(ipc.calls.map((c) => c.cmd)).toEqual(["resolve_tab_drop"])
      )
      // The strip itself is as it was ("self": dropped back on this window).
      expect(order()).toEqual(IDS)
    } finally {
      unsubscribe()
    }
  })

  it("still tears a tab off into a new window", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    ipc.dropTarget = { kind: "outside", screenX: 640, screenY: 120 }
    press(container, "c1", 250)
    moveTo(256)
    moveTo(260, -300)
    release(260, -300)
    await vi.waitFor(() =>
      expect(ipc.calls.map((c) => c.cmd)).toContain("open_workspace_window")
    )
    const cmds = ipc.calls.map((c) => c.cmd)
    expect(cmds[0]).toBe("resolve_tab_drop")
    const opened = ipc.calls.find((c) => c.cmd === "open_workspace_window")!
    const { handoff, at: point } = opened.args as {
      handoff: { tabs: Array<{ conversationId: number }> }
      at: { x: number; y: number }
    }
    expect(handoff.tabs.map((t) => t.conversationId)).toEqual([101])
    expect(point).toEqual({ x: 640, y: 120 })
  })

  it("puts a tab released just past the edge back (an overshoot)", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    press(container, "c1", 250)
    moveTo(256)
    moveTo(260, -4)
    release(260, -4)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(ipc.calls).toEqual([])
    expect(order()).toEqual(IDS)
  })
})

describe("over another split group", () => {
  it("writes the store when the target changes, not once a frame", async () => {
    const tabs = IDS.map(tab)
    useTabStore.setState({
      rawTabs: tabs,
      tabs,
      activeTabId: "a1",
      groupLayout: {
        type: "split",
        id: "s",
        orientation: "horizontal",
        ratios: [0.5, 0.5],
        children: [
          { type: "group", id: "g-1" },
          { type: "group", id: "g-2" },
        ],
      },
      groupOf: { a1: "g-1", b1: "g-1", c1: "g-1", d1: "g-2", e1: "g-2" },
      groupSelection: { "g-1": "a1", "g-2": "d1" },
    })
    const other = document.createElement("div")
    other.setAttribute("data-conv-group-strip", "g-2")
    const inside = document.createElement("span")
    other.appendChild(inside)
    document.body.appendChild(other)
    const elementFromPoint = vi
      .spyOn(document, "elementFromPoint")
      .mockImplementation((_x: number, y: number) => (y > 100 ? inside : null))
    try {
      const { container } = renderApp(<TabBar groupId="g-1" />)
      await settleStartup()
      layoutStrip(container)
      const storeWrites = vi.fn()
      const unsubscribe = useTabStore.subscribe(storeWrites)
      try {
        press(container, "b1", 150)
        moveTo(156)
        moveTo(160, 300)
        expect(storeWrites).toHaveBeenCalledTimes(1)
        expect(useTabStore.getState().tabDrag).toMatchObject({
          tabId: "b1",
          overGroupId: "g-2",
        })
        const ghost = document.querySelector<HTMLElement>(
          "[data-tab-drag-ghost]"
        )!
        expect(ghost.style.transform).toBe("translate3d(170px, 312px, 0)")
        for (const x of [200, 260, 320]) moveTo(x, 300)
        // Followed by the chip, not the store.
        expect(storeWrites).toHaveBeenCalledTimes(1)
        expect(ghost.style.transform).toBe("translate3d(330px, 312px, 0)")
        expect(elementFromPoint).toHaveBeenCalled()
        expect(ipc.calls).toEqual([])

        release(320, 300)
        expect(useTabStore.getState().groupOf.b1).toBe("g-2")
        expect(useTabStore.getState().tabDrag).toBeNull()
      } finally {
        unsubscribe()
      }
    } finally {
      other.remove()
    }
  })
})

describe("a drag always ends", () => {
  const triggers: Array<[string, (container: HTMLElement) => void]> = [
    ["the window loses focus", () => fireEvent.blur(window)],
    [
      "the page is hidden",
      () => {
        const spy = vi
          .spyOn(document, "visibilityState", "get")
          .mockReturnValue("hidden")
        fireEvent(document, new Event("visibilitychange"))
        spy.mockRestore()
      },
    ],
    [
      "the strip loses the pointer",
      (container) =>
        fireEvent(
          stripOf(container),
          new PointerEvent("lostpointercapture", {
            pointerId: 1,
            bubbles: true,
          })
        ),
    ],
    [
      "a move comes with the button up (a release it never saw)",
      () => fireEvent.pointerMove(window, at(520, 20, 0)),
    ],
    ["Escape is pressed", () => fireEvent.keyDown(window, { key: "Escape" })],
  ]

  it.each(triggers)("when %s", async (_name, trigger) => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    const strip = stripOf(container)
    const c1 = slotEl(container, "c1")
    press(container, "c1", 250)
    moveTo(256)
    moveTo(420)
    expect(strip).toHaveAttribute("data-strip-dragging")
    expect(c1.style.transform).not.toBe("")

    act(() => trigger(container))

    // Nothing stays lifted or blocked…
    expect(strip).not.toHaveAttribute("data-strip-dragging")
    expect(c1.style.transform).toBe("")
    expect(c1.style.opacity).toBe("")
    const select = new Event("selectstart", { bubbles: true, cancelable: true })
    document.body.dispatchEvent(select)
    expect(select.defaultPrevented).toBe(false)
    // …the pointer no longer carries it…
    moveTo(480)
    expect(c1.style.transform).toBe("")
    expect(order()).toEqual(IDS)
    // …and the next drag works.
    dragSlotTo(container, "tab:c1", "tab:a1")
    expect(order()).toEqual(["c1", "a1", "b1", "d1", "e1"])
  })

  it("when a new press comes while the last one is still open", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    const strip = stripOf(container)
    const c1 = slotEl(container, "c1")
    press(container, "c1", 250)
    moveTo(256)
    moveTo(420)
    // The release went unseen; the next press is on e1.
    press(container, "e1", 450)
    expect(strip).not.toHaveAttribute("data-strip-dragging")
    expect(c1.style.transform).toBe("")
    // That press drags as usual: e1 to the front.
    moveTo(444)
    moveTo(50)
    release(50)
    expect(order()).toEqual(["e1", "a1", "b1", "c1", "d1"])
  })

  it("when the next press lands outside the strip", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    const strip = stripOf(container)
    const c1 = slotEl(container, "c1")
    press(container, "c1", 250)
    moveTo(256)
    moveTo(420)
    // The release went unseen; the next press is in the page below.
    act(() => {
      fireEvent.pointerDown(document.body, at(420, 400))
    })
    expect(strip).not.toHaveAttribute("data-strip-dragging")
    expect(c1.style.transform).toBe("")
    // Its drag and release carry no tab along.
    moveTo(300, 400)
    release(300, 400)
    expect(order()).toEqual(IDS)
  })
})

describe("the drag trace", () => {
  it("writes one line per drag to the app's log", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    setTabDragTraceSink(logTabDragTraceLine)
    const fetchStub = vi.fn(async () => new Response(null))
    vi.stubGlobal("fetch", fetchStub)

    press(container, "c1", 250)
    moveTo(256)
    moveTo(320)
    // Something else in the page calls the app and writes storage mid-drag.
    void window.fetch("ipc://localhost/plugin%3Aevent%7Cemit", {
      method: "POST",
    })
    window.localStorage.setItem("elsewhere", "1")
    moveTo(60)
    release(60)
    nextFrame()
    expect(order()).toEqual(["c1", "a1", "b1", "d1", "e1"])
    expect(ipc.calls.map((c) => c.cmd)).not.toContain("log_client_error")

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    vi.useRealTimers()
    await vi.waitFor(() =>
      expect(ipc.calls.map((c) => c.cmd)).toContain("log_client_error")
    )
    const logged = ipc.calls.filter((c) => c.cmd === "log_client_error")
    expect(logged).toHaveLength(1)
    const { report } = logged[0].args as {
      report: { kind: string; scope: string; message: string }
    }
    expect(report.kind).toBe("trace")
    expect(report.scope).toBe("tab-drag")
    const [head, drag, drop, next] = report.message.split(" | ")
    expect(head).toBe("end=up result=reorder slots=5 app")
    expect(drag).toMatch(
      /^drag \d+ms frames=\d+ late=\d+ worst=\d+ms moves=2 work=[\d.]+\/[\d.]+ms ipc=1 net=0 storage=1 \(plugin:event\|emit\)$/
    )
    expect(drop).toMatch(/^drop [\d.]+ms paint=\d+ms$/)
    expect(next).toMatch(/^next 1000ms frames=\d+ late=\d+ worst=\d+ms /)
    // The counting is gone with the trace.
    expect(window.fetch).toBe(fetchStub)
  })

  it("names the Tauri command an IPC request carries", () => {
    expect(ipcCommandOf("ipc://localhost/resolve_tab_drop")).toBe(
      "resolve_tab_drop"
    )
    expect(ipcCommandOf("ipc://localhost/plugin%3Aevent%7Cemit")).toBe(
      "plugin:event|emit"
    )
    expect(ipcCommandOf("http://ipc.localhost/list_workspace_windows")).toBe(
      "list_workspace_windows"
    )
    expect(ipcCommandOf(new URL("ipc://localhost/a?b=1"))).toBe("a")
    expect(ipcCommandOf("https://example.com/api/x")).toBeNull()
    expect(ipcCommandOf({ url: "ipc://localhost/x" })).toBe("x")
  })
})
