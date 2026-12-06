import {
  act,
  createEvent,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DEFAULT_SHORTCUTS } from "@/lib/keyboard-shortcuts"
import {
  CLOSE_SHORTCUT_EVENT,
  type CloseShortcutPayload,
} from "@/lib/menu-close-shortcut"

import { WorkspaceChromeController } from "./workspace-chrome-controller"

const state = vi.hoisted(() => ({
  mode: "fusion" as "conversation" | "fusion",
  activePane: "conversation" as "conversation" | "files",
  filesMaximized: false,
  conversationMaximized: false,
  activeTabId: "conv-1" as string | null,
  activeFileTabId: "browser:tab-1" as string | null,
  desktop: true,
  shortcuts: {} as Record<string, string>,
  listeners: new Map<string, (payload: unknown) => void>(),
  /** What `empty-window-close` decides for the window. */
  emptyWindow: null as "close" | "ask" | null,
  /** The file tab count it was asked with. */
  emptyWindowFileTabs: [] as number[],
}))

const spies = vi.hoisted(() => ({
  closeTab: vi.fn(),
  /** Tabs selected on the strip: ⌘W closes them (true) instead. */
  closeSelectedTabs: vi.fn(() => false),
  closeFileTab: vi.fn(),
  switchTab: vi.fn(),
  switchFileTab: vi.fn(),
  closeAllFileTabs: vi.fn(),
  setActivePane: vi.fn(),
  closeCurrentWindow: vi.fn(() => Promise.resolve()),
  subscribe: vi.fn(),
  askToCloseWindow: vi.fn<(prompt: unknown) => Promise<boolean>>(() =>
    Promise.resolve(true)
  ),
}))

vi.mock("@/lib/api", () => ({ openSettingsWindow: vi.fn() }))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: { id: 1, path: "/repo" } }),
}))
vi.mock("@/hooks/use-is-active-chat-mode", () => ({
  useIsActiveChatMode: () => false,
}))
vi.mock("@/contexts/sidebar-context", () => ({
  useSidebarContext: () => ({ toggle: vi.fn() }),
}))
vi.mock("@/contexts/aux-panel-context", () => ({
<<<<<<< HEAD
  useAuxPanelActions: () => ({ toggle: vi.fn() }),
=======
  useAuxPanelContext: () => ({ toggle: vi.fn() }),
  useOptionalAuxPanelContext: () => null,
>>>>>>> upstream/main
}))
vi.mock("@/contexts/terminal-context", () => ({
  useTerminalContext: () => ({ toggle: vi.fn() }),
}))
vi.mock("@/stores/tab-store", () => ({
  useVisibleConversationTabs: () =>
    state.activeTabId ? [{ id: state.activeTabId }] : [],
  splitTabFocusTarget: (tabId: string) => tabId,
}))
// Tab switching walks the strip's arranged order (grouping/sorting); with no
// grouping or sorting that is the visible order, which is all these tests need.
vi.mock("@/hooks/use-arranged-tabs", () => ({
  useArrangedTabs: <T,>(tabs: readonly T[]) => ({ shown: tabs }),
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({
    openNewConversationTab: vi.fn(),
    openTab: vi.fn(),
    switchTab: spies.switchTab,
    closeTab: spies.closeTab,
    closeSelectedTabs: spies.closeSelectedTabs,
  }),
  useTabStore: <T,>(
    selector: (s: {
      tabs: { id: string }[]
      activeTabId: string | null
      splitTabs: Record<string, never>
    }) => T
  ) =>
    selector({
      tabs: state.activeTabId ? [{ id: state.activeTabId }] : [],
      activeTabId: state.activeTabId,
      splitTabs: {},
    }),
}))
vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceView: () => ({
    mode: state.mode,
    activePane: state.activePane,
    filesMaximized: state.filesMaximized,
    conversationMaximized: state.conversationMaximized,
  }),
  useWorkspaceFileTabs: () => ({
    activeFileTabId: state.activeFileTabId,
    fileTabs: state.activeFileTabId ? [{ id: state.activeFileTabId }] : [],
  }),
  useWorkspaceActions: () => ({
    closeFileTab: spies.closeFileTab,
    closeAllFileTabs: spies.closeAllFileTabs,
    switchFileTab: spies.switchFileTab,
    openFilePreview: vi.fn(),
    openBrowserTab: vi.fn(),
    setActivePane: spies.setActivePane,
  }),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ openConversations: vi.fn() }),
}))
vi.mock("@/contexts/search-dialog-context", () => ({
  useSearchDialog: () => ({ open: false, setOpen: vi.fn() }),
  useSearchDialogSetter: () => vi.fn(),
}))
vi.mock("@/hooks/use-shortcut-settings", () => ({
  useShortcutSettings: () => ({ shortcuts: state.shortcuts }),
}))
vi.mock("@/stores/app-workspace-store", () => ({
  isConversationDeleted: () => false,
  useAppWorkspaceStore: { getState: () => ({ getFolder: () => null }) },
}))
vi.mock("@/lib/closed-tab-stack", () => ({ popClosedTab: () => null }))
vi.mock("@/components/conversations/search-command-dialog", () => ({
  SearchCommandDialog: () => null,
}))
vi.mock("@/components/layout/workspace-folder-dialog", () => ({
  WorkspaceFolderDialog: () => null,
}))
vi.mock("@/lib/transport", () => ({
  isDesktop: () => state.desktop,
  getShellTransport: () => ({ subscribe: spies.subscribe }),
}))
vi.mock("@/lib/platform", () => ({
  closeCurrentWindow: spies.closeCurrentWindow,
}))
vi.mock("@/lib/browser/window-label", () => ({
  getCurrentWindowLabel: () => "main",
}))
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
vi.mock("@/lib/empty-window-close", () => ({
  currentEmptyWindowClose: (fileTabCount: number) => {
    state.emptyWindowFileTabs.push(fileTabCount)
    return state.emptyWindow
  },
  askToCloseWindow: spies.askToCloseWindow,
}))

/** Render, and hand back the ⌘W the app menu would deliver. */
async function renderController(): Promise<
  (payload: CloseShortcutPayload) => void
> {
  render(<WorkspaceChromeController />)
  await waitFor(() =>
    expect(state.listeners.has(CLOSE_SHORTCUT_EVENT)).toBe(true)
  )
  return (payload) => {
    act(() => state.listeners.get(CLOSE_SHORTCUT_EVENT)?.(payload))
  }
}

function mount(html: string): void {
  document.body.insertAdjacentHTML("beforeend", html)
}

function focusIframe(id: string): void {
  const frame = document.getElementById(id)
  vi.spyOn(document, "hasFocus").mockReturnValue(true)
  vi.spyOn(document, "activeElement", "get").mockReturnValue(frame)
}

beforeEach(() => {
  state.mode = "fusion"
  state.activePane = "conversation"
  state.filesMaximized = false
  state.conversationMaximized = false
  state.activeTabId = "conv-1"
  state.activeFileTabId = "browser:tab-1"
  state.desktop = true
  state.shortcuts = { ...DEFAULT_SHORTCUTS }
  state.listeners.clear()
  state.emptyWindow = null
  state.emptyWindowFileTabs = []
  spies.askToCloseWindow.mockReset()
  spies.askToCloseWindow.mockImplementation(() => Promise.resolve(true))
  spies.closeTab.mockClear()
  spies.closeSelectedTabs.mockReset()
  spies.closeSelectedTabs.mockImplementation(() => false)
  spies.closeFileTab.mockClear()
  spies.switchTab.mockClear()
  spies.switchFileTab.mockClear()
  spies.closeAllFileTabs.mockClear()
  spies.setActivePane.mockClear()
  spies.closeCurrentWindow.mockClear()
  spies.subscribe.mockReset()
  spies.subscribe.mockImplementation(
    async (event: string, handler: (payload: unknown) => void) => {
      state.listeners.set(event, handler)
      return () => state.listeners.delete(event)
    }
  )
})

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ""
})

describe("WorkspaceChromeController — ⌘W from the app menu", () => {
  it("closes the tab of the page that had focus, not the active pane's", async () => {
    mount(
      `<div data-workspace-pane="files"><div data-browser-surface="tab-1"></div></div>`
    )
    const press = await renderController()
    press({ window: "main", surfaceTabId: "tab-1" })
    expect(spies.closeFileTab).toHaveBeenCalledWith("browser:tab-1")
    expect(spies.closeTab).not.toHaveBeenCalled()
    expect(spies.setActivePane).toHaveBeenCalledWith("files")
    expect(spies.closeCurrentWindow).not.toHaveBeenCalled()
  })

  it("closes the conversation tab from an iframe in the transcript", async () => {
    state.activePane = "files"
    mount(
      `<div data-workspace-pane="conversation"><iframe id="frame"></iframe></div>`
    )
    focusIframe("frame")
    const press = await renderController()
    press({ window: "main", surfaceTabId: null })
    expect(spies.closeTab).toHaveBeenCalledWith("conv-1")
    expect(spies.closeFileTab).not.toHaveBeenCalled()
    expect(spies.setActivePane).toHaveBeenCalledWith("conversation")
    expect(spies.closeCurrentWindow).not.toHaveBeenCalled()
  })

  it("routes a page outside both panes the way the workspace routes ⌘W", async () => {
    state.activePane = "files"
    state.activeFileTabId = "file:%2Frepo%2Fa.html"
    // The side panel over a full-page route.
    mount(`<div><div data-browser-surface="tab-1"></div></div>`)
    const press = await renderController()
    press({ window: "main", surfaceTabId: "tab-1" })
    expect(spies.closeFileTab).toHaveBeenCalledWith("file:%2Frepo%2Fa.html")
    expect(spies.setActivePane).not.toHaveBeenCalled()
  })

  it("routes ⌘W that no view held by the active pane", async () => {
    // The page that had the keyboard was just closed by the previous ⌘W.
    state.activePane = "files"
    vi.spyOn(document, "hasFocus").mockReturnValue(false)
    const press = await renderController()
    press({ window: "main", surfaceTabId: null })
    expect(spies.closeFileTab).toHaveBeenCalledWith("browser:tab-1")
    expect(spies.closeCurrentWindow).not.toHaveBeenCalled()
  })

  // A press traced to a column the other one covers — reachable only where
  // the engine cannot report the hidden placeholder's visibility (no
  // `checkVisibility`, as here in jsdom) — must not move the pane into it,
  // and acts on the strip that is on screen.
  it("never moves the pane into a column a maximized conversation covers", async () => {
    state.conversationMaximized = true
    mount(
      `<div data-workspace-pane="files"><div data-browser-surface="tab-1"></div></div>`
    )
    const press = await renderController()
    press({ window: "main", surfaceTabId: "tab-1" })
    expect(spies.setActivePane).not.toHaveBeenCalled()
    expect(spies.closeTab).toHaveBeenCalledWith("conv-1")
    expect(spies.closeFileTab).not.toHaveBeenCalled()
  })

  // The file strip is hidden under the conversation: a pane last left on
  // "files" must not close a file tab nobody can see.
  it("routes ⌘W that no view held to a maximized conversation", async () => {
    state.activePane = "files"
    state.conversationMaximized = true
    vi.spyOn(document, "hasFocus").mockReturnValue(false)
    const press = await renderController()
    press({ window: "main", surfaceTabId: null })
    expect(spies.closeTab).toHaveBeenCalledWith("conv-1")
    expect(spies.closeFileTab).not.toHaveBeenCalled()
    expect(spies.closeCurrentWindow).not.toHaveBeenCalled()
  })

  it("closes the active pane's tab when the page heard ⌘W and let it through", async () => {
    mount(`<button id="button">x</button>`)
    vi.spyOn(document, "hasFocus").mockReturnValue(true)
    document.getElementById("button")?.focus()
    const press = await renderController()
    press({ window: "main", surfaceTabId: null })
    expect(spies.closeTab).toHaveBeenCalledWith("conv-1")
    expect(spies.closeFileTab).not.toHaveBeenCalled()
    expect(spies.closeCurrentWindow).not.toHaveBeenCalled()
  })

  it("closes nothing, and never the window, when the pane it was pressed in has no tab", async () => {
    state.activeFileTabId = null
    mount(
      `<div data-workspace-pane="files"><div data-browser-surface="tab-1"></div></div>`
    )
    const press = await renderController()
    press({ window: "main", surfaceTabId: "tab-1" })
    expect(spies.closeCurrentWindow).not.toHaveBeenCalled()
    expect(spies.closeTab).not.toHaveBeenCalled()
    expect(spies.closeFileTab).not.toHaveBeenCalled()
  })

  it("closes the pressed pane's tab, not the window, for someone who moved close-tab elsewhere", async () => {
    state.shortcuts = { ...DEFAULT_SHORTCUTS, close_current_tab: "mod+shift+x" }
    mount(
      `<div data-workspace-pane="files"><div data-browser-surface="tab-1"></div></div>`
    )
    const press = await renderController()
    press({ window: "main", surfaceTabId: "tab-1" })
    expect(spies.closeFileTab).toHaveBeenCalledWith("browser:tab-1")
    expect(spies.closeCurrentWindow).not.toHaveBeenCalled()
  })

  it("does nothing for a surface this window does not show", async () => {
    const press = await renderController()
    press({ window: "main", surfaceTabId: "tab-9" })
    expect(spies.closeTab).not.toHaveBeenCalled()
    expect(spies.closeFileTab).not.toHaveBeenCalled()
    expect(spies.closeCurrentWindow).not.toHaveBeenCalled()
  })

  it("ignores ⌘W pressed in another workspace window", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false)
    const press = await renderController()
    press({ window: "remote-workspace-2", surfaceTabId: null })
    expect(spies.closeTab).not.toHaveBeenCalled()
    expect(spies.closeFileTab).not.toHaveBeenCalled()
    expect(spies.closeCurrentWindow).not.toHaveBeenCalled()
  })

  it("listens only in the desktop app", () => {
    state.desktop = false
    render(<WorkspaceChromeController />)
    expect(spies.subscribe).not.toHaveBeenCalled()
  })
})

describe("WorkspaceChromeController — ⌘W the page hears", () => {
  it("closes the active pane's tab and keeps the keystroke from the menu", () => {
    render(<WorkspaceChromeController />)
    const event = createEvent.keyDown(document, { key: "w", metaKey: true })
    fireEvent(document, event)
    expect(spies.closeTab).toHaveBeenCalledWith("conv-1")
    expect(event.defaultPrevented).toBe(true)
  })

  it("closes the tabs selected on the strip instead of the one in front", () => {
    spies.closeSelectedTabs.mockImplementation(() => true)
    render(<WorkspaceChromeController />)
    const event = createEvent.keyDown(document, { key: "w", metaKey: true })
    fireEvent(document, event)
    expect(spies.closeSelectedTabs).toHaveBeenCalledTimes(1)
    expect(spies.closeTab).not.toHaveBeenCalled()
    expect(spies.closeCurrentWindow).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })

  it("leaves the selection alone when ⌘W is for the file pane", () => {
    spies.closeSelectedTabs.mockImplementation(() => true)
    state.activePane = "files"
    render(<WorkspaceChromeController />)
    fireEvent.keyDown(document, { key: "w", metaKey: true })
    expect(spies.closeSelectedTabs).not.toHaveBeenCalled()
    expect(spies.closeFileTab).toHaveBeenCalledWith("browser:tab-1")
  })

  it("closes the conversation tab while the conversation is maximized, whatever the pane", () => {
    state.activePane = "files"
    state.conversationMaximized = true
    render(<WorkspaceChromeController />)
    const event = createEvent.keyDown(document, { key: "w", metaKey: true })
    fireEvent(document, event)
    expect(spies.closeTab).toHaveBeenCalledWith("conv-1")
    expect(spies.closeFileTab).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })

  // The rest of the strip shortcuts follow the same rule: the numbered jump
  // picks from the conversation strip, and "close all file tabs" declines —
  // with the file strip hidden, it would empty a column nobody can see.
  it("keeps the other tab shortcuts off the hidden file strip while the conversation is maximized", () => {
    state.activePane = "files"
    state.conversationMaximized = true
    render(<WorkspaceChromeController />)

    const jump = createEvent.keyDown(document, {
      key: "1",
      code: "Digit1",
      metaKey: true,
    })
    fireEvent(document, jump)
    expect(spies.switchTab).toHaveBeenCalledWith("conv-1")
    expect(spies.switchFileTab).not.toHaveBeenCalled()
    expect(jump.defaultPrevented).toBe(true)

    // ⌥⌘W: ⇧⌘W is the close-window shortcut.
    const closeAll = createEvent.keyDown(document, {
      key: "w",
      metaKey: true,
      altKey: true,
    })
    fireEvent(document, closeAll)
    expect(spies.closeAllFileTabs).not.toHaveBeenCalled()
    expect(closeAll.defaultPrevented).toBe(false)
  })

  it("claims ⌘W when the active pane has nothing to close, so the menu never closes the window", () => {
    state.activePane = "files"
    state.activeFileTabId = null
    render(<WorkspaceChromeController />)
    const event = createEvent.keyDown(document, { key: "w", metaKey: true })
    fireEvent(document, event)
    expect(spies.closeFileTab).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })
})

describe("WorkspaceChromeController — ⌘W on a window with only a New tab", () => {
  function pressCmdW(): Event {
    const event = createEvent.keyDown(document, { key: "w", metaKey: true })
    fireEvent(document, event)
    return event
  }

  it("closes the window, through its own close, instead of the New tab", () => {
    state.activeTabId = "draft-1"
    state.activeFileTabId = null
    state.emptyWindow = "close"
    render(<WorkspaceChromeController />)
    const event = pressCmdW()
    expect(spies.closeCurrentWindow).toHaveBeenCalledTimes(1)
    expect(spies.closeTab).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
    // Every file tab of the window counts, not only the strip's.
    expect(state.emptyWindowFileTabs).toEqual([0])
  })

  it("closes a session tab as before, even the last one, and keeps the window", () => {
    state.emptyWindow = null
    render(<WorkspaceChromeController />)
    pressCmdW()
    expect(spies.closeTab).toHaveBeenCalledWith("conv-1")
    expect(spies.closeCurrentWindow).not.toHaveBeenCalled()
  })

  it("asks first when the New tab's unsent text would go with the window", async () => {
    state.activeTabId = "draft-1"
    state.activeFileTabId = null
    state.emptyWindow = "ask"
    render(<WorkspaceChromeController />)
    pressCmdW()
    expect(spies.askToCloseWindow).toHaveBeenCalledWith({
      title: "closeWindowUnsentTitle",
      message: "closeWindowUnsentMessage",
      confirm: "closeWindowUnsentConfirm",
      cancel: "closeWindowUnsentCancel",
    })
    expect(spies.closeTab).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(spies.closeCurrentWindow).toHaveBeenCalledTimes(1)
    )
  })

  it("keeps the window and the text when the answer is no", async () => {
    state.activeTabId = "draft-1"
    state.activeFileTabId = null
    state.emptyWindow = "ask"
    spies.askToCloseWindow.mockImplementation(() => Promise.resolve(false))
    render(<WorkspaceChromeController />)
    pressCmdW()
    await waitFor(() => expect(spies.askToCloseWindow).toHaveBeenCalled())
    await Promise.resolve()
    expect(spies.closeCurrentWindow).not.toHaveBeenCalled()
    expect(spies.closeTab).not.toHaveBeenCalled()
  })

  it("closes the window from an empty file pane too, when the window holds nothing else", () => {
    state.activePane = "files"
    state.activeTabId = "draft-1"
    state.activeFileTabId = null
    state.emptyWindow = "close"
    render(<WorkspaceChromeController />)
    pressCmdW()
    expect(spies.closeCurrentWindow).toHaveBeenCalledTimes(1)
    expect(spies.closeFileTab).not.toHaveBeenCalled()
  })

  it("closes the file tab in front first", () => {
    state.activePane = "files"
    state.emptyWindow = "close"
    render(<WorkspaceChromeController />)
    pressCmdW()
    expect(spies.closeFileTab).toHaveBeenCalledWith("browser:tab-1")
    expect(spies.closeCurrentWindow).not.toHaveBeenCalled()
  })

  it("does the same for ⌘W the app menu caught", async () => {
    state.activeTabId = "draft-1"
    state.activeFileTabId = null
    state.emptyWindow = "close"
    const press = await renderController()
    press({ window: "main", surfaceTabId: null })
    expect(spies.closeCurrentWindow).toHaveBeenCalledTimes(1)
    expect(spies.closeTab).not.toHaveBeenCalled()
  })

  it("leaves a browser tab's window alone: the web build closes the New tab as before", () => {
    state.desktop = false
    state.activeTabId = "draft-1"
    state.activeFileTabId = null
    state.emptyWindow = "close"
    render(<WorkspaceChromeController />)
    pressCmdW()
    expect(spies.closeCurrentWindow).not.toHaveBeenCalled()
    expect(spies.closeTab).toHaveBeenCalledWith("draft-1")
  })
})
