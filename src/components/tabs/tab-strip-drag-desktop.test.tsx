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
  __resetWindowRegistryForTests,
  notePresence,
} from "@/lib/window-registry"
import { currentServerKey } from "@/lib/workspace-window"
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
    selectedTabIds: [],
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
  __resetWindowRegistryForTests()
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
    // Its two tabs, 500–600 and 600–700, on a strip at y 300.
    for (const [id, left] of [
      ["d1", 500],
      ["e1", 600],
    ] as const) {
      const tabEl = document.createElement("div")
      tabEl.setAttribute("data-tab-id", id)
      tabEl.getBoundingClientRect = () =>
        ({
          left,
          right: left + 100,
          width: 100,
          top: 300,
          bottom: 334,
          height: 34,
        }) as DOMRect
      other.appendChild(tabEl)
    }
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
        // b1 (100–200) held 50px in, 20px down.
        press(container, "b1", 150)
        moveTo(156)
        moveTo(160, 300)
        expect(storeWrites).toHaveBeenCalledTimes(1)
        expect(useTabStore.getState().tabDrag).toMatchObject({
          tabId: "b1",
          overGroupId: "g-2",
        })
        // The tab's card follows the pointer, held where the tab was.
        const ghost = document.querySelector<HTMLElement>(
          "[data-tab-detach-ghost]"
        )!
        expect(ghost.textContent).toContain("b1")
        expect(ghost.style.transform).toBe("translate3d(110px, 280px, 0)")
        // The other strip shows where it would land: before its first tab.
        const marker = () =>
          document.querySelector<HTMLElement>("[data-tab-insert-marker]")
        expect(marker()!.style.transform).toBe("translate3d(499px, 304px, 0)")
        for (const x of [200, 260, 320]) moveTo(x, 300)
        // Followed by the card, not the store.
        expect(storeWrites).toHaveBeenCalledTimes(1)
        expect(ghost.style.transform).toBe("translate3d(270px, 280px, 0)")
        // Between its two tabs, then after them.
        moveTo(620, 300)
        expect(marker()!.style.transform).toBe("translate3d(599px, 304px, 0)")
        moveTo(680, 300)
        expect(marker()!.style.transform).toBe("translate3d(699px, 304px, 0)")
        expect(storeWrites).toHaveBeenCalledTimes(1)
        expect(elementFromPoint).toHaveBeenCalled()
        expect(ipc.calls).toEqual([])

        // c1 closed up behind it…
        const c1 = slotEl(container, "c1")
        expect(c1.style.transform).toBe("translate3d(-100px, 0, 0)")
        release(680, 300)
        expect(useTabStore.getState().groupOf.b1).toBe("g-2")
        expect(useTabStore.getState().tabDrag).toBeNull()
        expect(marker()).toBeNull()
        expect(document.querySelector("[data-tab-detach-ghost]")).toBeNull()
        // …and once b1 has left this strip, c1 sits where the layout puts it,
        // its offset dropped at once (nothing moves on screen).
        await act(async () => {
          await Promise.resolve()
        })
        expect(container.querySelector('[data-strip-slot="tab:b1"]')).toBeNull()
        expect(c1.style.transform).toBe("")
        expect(c1.style.transition).toBe("none")
      } finally {
        unsubscribe()
      }
    } finally {
      other.remove()
    }
  })
})

describe("a tab pulled off the strip", () => {
  const ghost = () =>
    document.querySelector<HTMLElement>("[data-tab-detach-ghost]")
  const badge = () =>
    ghost()?.querySelector<HTMLElement>("[data-tab-detach-badge]") ?? null

  it("leaves the strip a tab's height below it, and comes back near it", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    const [a1, b1, c1, d1, e1] = IDS.map((id) => slotEl(container, id))
    // c1 (200–300) taken along the strip: it moves, d1 makes room.
    press(container, "c1", 250)
    moveTo(256)
    moveTo(350)
    expect(c1.style.transform).toBe("translate3d(100px, 0, 0)")
    expect(d1.style.transform).toBe("translate3d(-100px, 0, 0)")
    expect(ghost()).toBeNull()

    // Down by up to a tab's height past the strip (40px): still on it.
    moveTo(350, 80)
    expect(ghost()).toBeNull()
    expect(c1.style.opacity).toBe("")

    // Further: off it. The card follows, the tab waits unseen in its own
    // place, and the strip closes up behind it.
    moveTo(350, 81)
    expect(ghost()).not.toBeNull()
    expect(ghost()!.textContent).toContain("c1")
    expect(c1.style.opacity).toBe("0")
    expect(c1.style.transform).toBe("")
    expect(a1.style.transform).toBe("")
    expect(b1.style.transform).toBe("")
    expect(d1.style.transform).toBe("translate3d(-100px, 0, 0)")
    expect(e1.style.transform).toBe("translate3d(-100px, 0, 0)")

    // Back up to just inside where it left: still off (no flicker)…
    moveTo(350, 70)
    expect(ghost()).not.toBeNull()
    // …within half a tab's height of the strip: back on it, in place,
    // reordering again.
    moveTo(110, 60)
    expect(ghost()).toBeNull()
    expect(c1.style.opacity).toBe("")
    expect(c1.style.transform).toBe("translate3d(-140px, 0, 0)")
    expect(b1.style.transform).toBe("translate3d(100px, 0, 0)")
    expect(d1.style.transform).toBe("")
    release(110, 60)
    expect(order()).toEqual(["a1", "c1", "b1", "d1", "e1"])
  })

  it("follows the pointer in both directions, held where the tab was", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    // Held 30px into c1, 20px down.
    press(container, "c1", 230)
    moveTo(236)
    moveTo(300, 200)
    expect(ghost()!.style.transform).toBe("translate3d(270px, 180px, 0)")
    moveTo(520, 420)
    expect(ghost()!.style.transform).toBe("translate3d(490px, 400px, 0)")
    moveTo(80, 600)
    expect(ghost()!.style.transform).toBe("translate3d(50px, 580px, 0)")
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" })
    })
    expect(ghost()).toBeNull()
    expect(order()).toEqual(IDS)
  })

  it("puts the tab back where it was when released in the window with no target", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    const c1 = slotEl(container, "c1")
    const d1 = slotEl(container, "d1")
    press(container, "c1", 250)
    moveTo(256)
    moveTo(300, 300)
    expect(c1.style.opacity).toBe("0")
    release(300, 300)
    expect(ghost()).toBeNull()
    expect(c1.style.opacity).toBe("")
    expect(c1.style.transform).toBe("")
    expect(d1.style.transform).toBe("")
    expect(order()).toEqual(IDS)
  })

  it("says a release outside the window opens a new one", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    press(container, "c1", 250)
    moveTo(256)
    moveTo(300, 300)
    // In the window, over nothing: the card says nothing.
    expect(badge()).toBeNull()
    // Out past the right edge: a new window, the card waiting at the edge.
    moveTo(1100, 300)
    expect(badge()).toHaveAttribute("data-tab-detach-badge", "new-window")
    expect(badge()!.textContent).toBe("Open in new window")
    expect(ghost()!.style.transform).toBe(
      `translate3d(${1024 - 256 - 4}px, 280px, 0)`
    )
    // Back in: nothing to say again.
    moveTo(600, 300)
    expect(badge()).toBeNull()
    expect(ipc.calls).toEqual([])
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" })
    })
  })

  it("names the window of this server a release would move it to", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    // Pointer screen = client + (300, 200). Another window to the right.
    notePresence({
      from: "workspace-w2",
      serverKey: currentServerKey(),
      scope: "x",
      title: "Research — alpha-repo",
      conversations: [],
      frame: { x: 1400, y: 100, width: 800, height: 600 },
      focusedAt: 10,
    })
    notePresence({
      from: "remote-7",
      serverKey: "remote:7",
      scope: "y",
      title: "Box",
      conversations: [],
      frame: { x: 1400, y: 800, width: 800, height: 600 },
      focusedAt: 5,
    })
    press(container, "c1", 250)
    moveTo(256)
    // Over the other window of this server…
    moveTo(1200, 300)
    expect(badge()).toHaveAttribute("data-tab-detach-badge", "window")
    expect(badge()!.textContent).toBe("Move to Research — alpha-repo")
    // …over a window of another server: it would stay here…
    moveTo(1200, 700)
    expect(badge()).toHaveAttribute("data-tab-detach-badge", "other-server")
    // …over neither: a new window.
    moveTo(1050, 300)
    expect(badge()).toHaveAttribute("data-tab-detach-badge", "new-window")
    expect(ipc.calls).toEqual([])
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" })
    })
  })

  it("doesn't promise a new window while a window's place is unknown", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    notePresence({
      from: "workspace-w3",
      serverKey: currentServerKey(),
      scope: "x",
      title: "Old build",
      conversations: [],
    })
    press(container, "c1", 250)
    moveTo(256)
    moveTo(1100, 300)
    expect(badge()).toHaveAttribute("data-tab-detach-badge", "out")
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" })
    })
  })

  it("keeps the strip closed up while another window takes the tab", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    const c1 = slotEl(container, "c1")
    const d1 = slotEl(container, "d1")
    ipc.dropTarget = { kind: "outside", screenX: 1400, screenY: 500 }
    press(container, "c1", 250)
    moveTo(256)
    moveTo(1100, 300)
    release(1100, 300)
    expect(ghost()).toBeNull()
    expect(c1.style.opacity).toBe("0")
    expect(d1.style.transform).toBe("translate3d(-100px, 0, 0)")
    await vi.waitFor(() =>
      expect(ipc.calls.map((c) => c.cmd)).toContain("open_workspace_window")
    )
    // Handed over: still gone from the strip until the new window has it.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(c1.style.opacity).toBe("0")
    expect(d1.style.transform).toBe("translate3d(-100px, 0, 0)")
  })

  it("brings the tab back when the drop outside leaves it here", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    const c1 = slotEl(container, "c1")
    ipc.dropTarget = { kind: "self" }
    press(container, "c1", 250)
    moveTo(256)
    moveTo(1100, 300)
    release(1100, 300)
    expect(c1.style.opacity).toBe("0")
    await vi.waitFor(() => expect(c1.style.opacity).toBe(""))
    expect(slotEl(container, "d1").style.transform).toBe("")
    expect(order()).toEqual(IDS)
  })

  it("stacks the selected tabs on the card, and takes them all off the strip", async () => {
    const { container } = renderApp()
    await settleStartup()
    act(() => useTabStore.getState().setTabSelection(["a1", "c1", "e1"]))
    layoutStrip(container)
    const [a1, b1, c1, d1, e1] = IDS.map((id) => slotEl(container, id))
    press(container, "c1", 250)
    moveTo(256)
    moveTo(300, 300)
    expect(ghost()).toHaveAttribute("data-tab-detach-count", "3")
    expect(ghost()!.querySelectorAll("[data-tab-detach-stack]")).toHaveLength(2)
    expect(
      ghost()!.querySelector("[data-tab-detach-count-pill]")!.textContent
    ).toBe("3 tabs")
    // All three leave the strip, which closes up around them.
    for (const el of [a1, c1, e1]) expect(el.style.opacity).toBe("0")
    expect(b1.style.transform).toBe("translate3d(-100px, 0, 0)")
    expect(d1.style.transform).toBe("translate3d(-200px, 0, 0)")
    // Out of the window: one card, still stacked, says where they go.
    moveTo(1100, 300)
    expect(badge()).toHaveAttribute("data-tab-detach-badge", "new-window")
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" })
    })
    for (const el of [a1, b1, c1, d1, e1]) {
      expect(el.style.opacity).toBe("")
      expect(el.style.transform).toBe("")
    }
    expect(order()).toEqual(IDS)
  })

  it("shows a tab group's card when its chip is pulled off", async () => {
    useTabStore.setState({
      manualGroups: {
        groups: {
          work: { id: "work", name: "Work", color: "blue", collapsed: false },
        },
        members: { b1: "work", c1: "work" },
      },
    })
    const { container } = renderApp()
    await settleStartup()
    const boxes = layoutStrip(container)
    const chip = boxes.get("run:manual-work")!
    const chipEl = container.querySelector<HTMLElement>(
      '[data-strip-slot="run:manual-work"]'
    )!
    const x0 = chip.left + chip.width / 2
    act(() => {
      fireEvent.pointerDown(chipEl, at(x0, 20))
    })
    moveTo(x0 + 6)
    moveTo(400, 300)
    expect(ghost()).toHaveAttribute("data-tab-detach-ghost", "group")
    expect(ghost()!.querySelector("[data-tab-detach-title]")!.textContent).toBe(
      "Work"
    )
    expect(
      ghost()!.querySelector("[data-tab-detach-count-pill]")!.textContent
    ).toBe("2 tabs")
    // The chip and its tabs leave the strip; the tabs after them close up.
    for (const id of ["b1", "c1"]) {
      expect(slotEl(container, id).style.opacity).toBe("0")
    }
    expect(chipEl.style.opacity).toBe("0")
    expect(slotEl(container, "d1").style.transform).toBe(
      `translate3d(-${chip.width + 200}px, 0, 0)`
    )
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" })
    })
    expect(ghost()).toBeNull()
  })

  it("asks for nothing a frame: no calls to the app, no store writes", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    const storeWrites = vi.fn()
    const unsubscribe = useTabStore.subscribe(storeWrites)
    try {
      press(container, "c1", 250)
      moveTo(256)
      for (const [x, y] of [
        [300, 300],
        [500, 420],
        [700, 600],
        [1100, 300],
        [1200, 500],
        [700, 600],
        [300, 30],
        [300, 300],
      ]) {
        moveTo(x, y)
      }
      expect(ipc.calls).toEqual([])
      expect(storeWrites).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
      act(() => {
        fireEvent.keyDown(window, { key: "Escape" })
      })
    }
  })

  it("counts each time the tab left the strip in the drag's trace line", async () => {
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    setTabDragTraceSink(logTabDragTraceLine)
    press(container, "c1", 250)
    moveTo(256)
    moveTo(300, 300)
    moveTo(300, 20)
    moveTo(300, 300)
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" })
    })
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    vi.useRealTimers()
    await vi.waitFor(() =>
      expect(ipc.calls.map((c) => c.cmd)).toContain("log_client_error")
    )
    const { report } = ipc.calls.find((c) => c.cmd === "log_client_error")!
      .args as { report: { message: string } }
    expect(report.message.split(" | ")[0]).toBe(
      "end=escape result=back slots=5 app detach=2"
    )
  })

  it("closes the gap without gliding when the system asks for less motion, keeping the card", async () => {
    vi.stubGlobal(
      "matchMedia",
      (query: string) =>
        ({
          matches: query.includes("prefers-reduced-motion"),
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
        }) as unknown as MediaQueryList
    )
    const { container } = renderApp()
    await settleStartup()
    layoutStrip(container)
    const c1 = slotEl(container, "c1")
    const d1 = slotEl(container, "d1")
    press(container, "c1", 250)
    moveTo(256)
    moveTo(300, 300)
    expect(ghost()).not.toBeNull()
    expect(d1.style.transition).toBe("none")
    expect(d1.style.transform).toBe("translate3d(-100px, 0, 0)")
    release(300, 300)
    expect(c1.style.transition).toBe("none")
    expect(c1.style.opacity).toBe("")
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

  it.each(triggers)(
    "when %s while the tab is off the strip",
    async (_name, trigger) => {
      const { container } = renderApp()
      await settleStartup()
      layoutStrip(container)
      const strip = stripOf(container)
      const slots = IDS.map((id) => slotEl(container, id))
      press(container, "c1", 250)
      moveTo(256)
      moveTo(420, 300)
      expect(document.querySelector("[data-tab-detach-ghost]")).not.toBeNull()
      expect(slots[2].style.opacity).toBe("0")

      act(() => trigger(container))

      // The card is gone, the tab is back, the strip is whole again…
      expect(strip).not.toHaveAttribute("data-strip-dragging")
      expect(document.querySelector("[data-tab-detach-ghost]")).toBeNull()
      for (const el of slots) {
        expect(el.style.transform).toBe("")
        expect(el.style.opacity).toBe("")
      }
      // …the pointer no longer carries it…
      moveTo(480, 300)
      expect(document.querySelector("[data-tab-detach-ghost]")).toBeNull()
      expect(order()).toEqual(IDS)
      // …and the next drag works.
      dragSlotTo(container, "tab:c1", "tab:a1")
      expect(order()).toEqual(["c1", "a1", "b1", "d1", "e1"])
    }
  )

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
    expect(head).toBe("end=up result=reorder slots=5 app detach=0")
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
