import { act, createEvent, fireEvent, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  defaultShortcutsFor,
  setShortcutPlatformForTests,
  writeShortcutSettings,
  type ShortcutSettings,
} from "@/lib/keyboard-shortcuts"
import {
  setSpaceIndexSwitchHandler,
  setSpaceStepHandler,
} from "@/lib/space-switch-registry"

/**
 * The workspace's real dispatch of ⌃1–9 / Alt+1–9 to the Spaces UI, fed by
 * the real stored profile, against the numbered tab keys it must not steal
 * from or lose to.
 */
const spies = vi.hoisted(() => ({
  switchTab: vi.fn(),
  toggleTerminal: vi.fn(),
  navigateTabHistory: vi.fn(() => true),
}))

vi.mock("@/lib/api", () => ({ openSettingsWindow: vi.fn() }))
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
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
  useAuxPanelActions: () => ({ toggle: vi.fn() }),
}))
vi.mock("@/contexts/terminal-context", () => ({
  useTerminalContext: () => ({ toggle: spies.toggleTerminal }),
}))
vi.mock("@/stores/tab-store", () => ({
  useVisibleConversationTabs: () => [{ id: "conv-1" }],
  splitTabFocusTarget: (tabId: string) => tabId,
}))
vi.mock("@/stores/tab-step-store", () => ({
  stepConversationTab: vi.fn(),
  tabStepPreviewId: () => null,
}))
vi.mock("@/hooks/use-arranged-tabs", () => ({
  useArrangedTabs: <T,>(tabs: readonly T[]) => ({ shown: tabs }),
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({
    openNewConversationTab: vi.fn(),
    openTab: vi.fn(),
    switchTab: spies.switchTab,
    closeTab: vi.fn(),
    closeSelectedTabs: () => false,
  }),
  useTabStore: Object.assign(
    <T,>(
      selector: (s: {
        tabs: { id: string }[]
        activeTabId: string | null
        splitTabs: Record<string, never>
      }) => T
    ) =>
      selector({
        tabs: [{ id: "conv-1" }],
        activeTabId: "conv-1",
        splitTabs: {},
      }),
    {
      getState: () => ({ navigateTabHistory: spies.navigateTabHistory }),
    }
  ),
}))
vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceView: () => ({
    mode: "conversation",
    activePane: "conversation",
    filesMaximized: false,
    conversationMaximized: false,
  }),
  useWorkspaceFileTabs: () => ({ activeFileTabId: null, fileTabs: [] }),
  useWorkspaceActions: () => ({
    closeFileTab: vi.fn(),
    closeAllFileTabs: vi.fn(),
    switchFileTab: vi.fn(),
    openFilePreview: vi.fn(),
    openBrowserTab: vi.fn(),
    setActivePane: vi.fn(),
  }),
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({ openConversations: vi.fn() }),
}))
vi.mock("@/contexts/search-dialog-context", () => ({
  useSearchDialog: () => ({ open: false, setOpen: vi.fn() }),
  useSearchDialogSetter: () => vi.fn(),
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
  isDesktop: () => false,
  getShellTransport: () => ({ subscribe: vi.fn(async () => () => {}) }),
}))
vi.mock("@/lib/platform", () => ({ closeCurrentWindow: vi.fn() }))
vi.mock("@/lib/browser/window-label", () => ({
  getCurrentWindowLabel: () => "main",
}))

import { WorkspaceChromeController } from "./workspace-chrome-controller"

const handler = vi.fn<(index: number) => boolean>()

function setup(mac: boolean, shortcuts?: Partial<ShortcutSettings>) {
  setShortcutPlatformForTests(mac)
  writeShortcutSettings({ ...defaultShortcutsFor(mac), ...shortcuts })
  document.body.innerHTML =
    '<div data-terminal-panel-region="true"><textarea id="xterm"></textarea></div>'
  render(<WorkspaceChromeController />)
}

/** A digit-row press on `target` (the document unless given). */
function pressDigit(
  n: number,
  modifiers: { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean },
  target: Element | Document = document
): Event {
  const event = createEvent.keyDown(target, {
    key: String(n),
    code: `Digit${n}`,
    ...modifiers,
  })
  act(() => {
    fireEvent(target, event)
  })
  return event
}

function xterm(): Element {
  return document.getElementById("xterm")!
}

beforeEach(() => {
  localStorage.clear()
  spies.switchTab.mockClear()
  spies.toggleTerminal.mockClear()
  spies.navigateTabHistory.mockClear()
  handler.mockReset()
  handler.mockReturnValue(true)
  setSpaceIndexSwitchHandler(handler)
})

afterEach(() => {
  setSpaceIndexSwitchHandler(null)
  setShortcutPlatformForTests(null)
  localStorage.clear()
  document.body.innerHTML = ""
})

describe("WorkspaceChromeController — spaces on macOS", () => {
  it("sends ⌃1 to the space, not the tab", () => {
    setup(true)
    const event = pressDigit(1, { ctrlKey: true })
    expect(handler).toHaveBeenCalledWith(0)
    expect(spies.switchTab).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })

  it("keeps ⌘1 on the tab", () => {
    setup(true)
    const event = pressDigit(1, { metaKey: true })
    expect(spies.switchTab).toHaveBeenCalledWith("conv-1")
    expect(handler).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })

  it("lets ⌃N go on when there is no space to switch to", () => {
    setup(true)
    handler.mockReturnValue(false)
    const declined = pressDigit(3, { ctrlKey: true })
    expect(handler).toHaveBeenCalledWith(2)
    expect(declined.defaultPrevented).toBe(false)
    expect(spies.switchTab).not.toHaveBeenCalled()

    setSpaceIndexSwitchHandler(null)
    const uninstalled = pressDigit(1, { ctrlKey: true })
    expect(uninstalled.defaultPrevented).toBe(false)
    expect(spies.switchTab).not.toHaveBeenCalled()
  })

  it("leaves ⌃N to a focused terminal, and still takes ⌘N there", () => {
    setup(true)
    const ctrl = pressDigit(1, { ctrlKey: true }, xterm())
    expect(handler).not.toHaveBeenCalled()
    expect(ctrl.defaultPrevented).toBe(false)

    const cmd = pressDigit(1, { metaKey: true }, xterm())
    expect(spies.switchTab).toHaveBeenCalledWith("conv-1")
    expect(cmd.defaultPrevented).toBe(true)
  })

  it("leaves any other ctrl binding to a focused terminal too", () => {
    setup(true, { toggle_terminal: "ctrl+j" })
    const pressCtrlJ = (target: Element | Document) => {
      const event = createEvent.keyDown(target, {
        key: "j",
        code: "KeyJ",
        ctrlKey: true,
      })
      act(() => {
        fireEvent(target, event)
      })
      return event
    }
    // In the terminal the press reaches the shell…
    expect(pressCtrlJ(xterm()).defaultPrevented).toBe(false)
    expect(spies.toggleTerminal).not.toHaveBeenCalled()
    // …and everywhere else it is the binding's.
    expect(pressCtrlJ(document).defaultPrevented).toBe(true)
    expect(spies.toggleTerminal).toHaveBeenCalledTimes(1)
  })
})

describe("WorkspaceChromeController — spaces on Windows and Linux", () => {
  it("sends Alt+1 to the space", () => {
    setup(false)
    const event = pressDigit(1, { altKey: true })
    expect(handler).toHaveBeenCalledWith(0)
    expect(spies.switchTab).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })

  it("hands Ctrl+1 to a ctrl+1 space binding over the tab's mod+1", () => {
    setup(false, { switch_space_1: "ctrl+1" })
    pressDigit(1, { ctrlKey: true })
    expect(handler).toHaveBeenCalledWith(0)
    expect(spies.switchTab).not.toHaveBeenCalled()

    // Ctrl+2 is still the tab's.
    pressDigit(2, { ctrlKey: true })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("gives that Ctrl+1 to neither inside the terminal", () => {
    setup(false, { switch_space_1: "ctrl+1" })
    const event = pressDigit(1, { ctrlKey: true }, xterm())
    expect(handler).not.toHaveBeenCalled()
    expect(spies.switchTab).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })
})

describe("WorkspaceChromeController — next / previous space", () => {
  const step = vi.fn<(delta: 1 | -1) => boolean>()

  beforeEach(() => {
    step.mockReset()
    step.mockReturnValue(true)
    setSpaceStepHandler(step)
  })
  afterEach(() => setSpaceStepHandler(null))

  function pressArrow(
    key: "ArrowLeft" | "ArrowRight",
    modifiers: { metaKey?: boolean; altKey?: boolean; ctrlKey?: boolean },
    target: Element | Document = document
  ): Event {
    const event = createEvent.keyDown(target, { key, code: key, ...modifiers })
    act(() => {
      fireEvent(target, event)
    })
    return event
  }

  it("steps with ⌘⌥→ / ⌘⌥←, over a text field and the terminal too", () => {
    setup(true)
    expect(
      pressArrow("ArrowRight", { metaKey: true, altKey: true }).defaultPrevented
    ).toBe(true)
    expect(step).toHaveBeenLastCalledWith(1)
    pressArrow("ArrowLeft", { metaKey: true, altKey: true }, xterm())
    expect(step).toHaveBeenLastCalledWith(-1)
    expect(step).toHaveBeenCalledTimes(2)
  })

  it("leaves ⌘← and ⌥← to the text field", () => {
    setup(true)
    const line = pressArrow("ArrowLeft", { metaKey: true })
    const word = pressArrow("ArrowLeft", { altKey: true })
    expect(step).not.toHaveBeenCalled()
    expect(line.defaultPrevented).toBe(false)
    expect(word.defaultPrevented).toBe(false)
  })

  it("lets the key go on when there is no space to step to", () => {
    setup(true)
    step.mockReturnValue(false)
    const event = pressArrow("ArrowRight", { metaKey: true, altKey: true })
    expect(step).toHaveBeenCalledWith(1)
    expect(event.defaultPrevented).toBe(false)
  })

  function pressBracket(
    key: "[" | "]",
    target: Element | Document = document,
    before?: (event: Event) => void
  ): Event {
    const event = createEvent.keyDown(target, {
      key,
      code: key === "[" ? "BracketLeft" : "BracketRight",
      metaKey: true,
    })
    before?.(event)
    act(() => {
      fireEvent(target, event)
    })
    return event
  }

  it("leaves ⌘] / ⌘[ to the tab: they are its back and forward now", () => {
    setup(true)
    pressBracket("]")
    pressBracket("[")
    expect(step).not.toHaveBeenCalled()
  })
})

describe("WorkspaceChromeController — back / forward in the tab", () => {
  function pressBracket(
    key: "[" | "]",
    target: Element | Document = document,
    before?: (event: Event) => void
  ): Event {
    const event = createEvent.keyDown(target, {
      key,
      code: key === "[" ? "BracketLeft" : "BracketRight",
      metaKey: true,
    })
    before?.(event)
    act(() => {
      fireEvent(target, event)
    })
    return event
  }

  it("goes back with ⌘[ and forward with ⌘], over the terminal too", () => {
    setup(true)
    expect(pressBracket("[").defaultPrevented).toBe(true)
    expect(spies.navigateTabHistory).toHaveBeenLastCalledWith("conv-1", -1)
    pressBracket("]", xterm())
    expect(spies.navigateTabHistory).toHaveBeenLastCalledWith("conv-1", 1)
  })

  it("claims the key even with nowhere to go (a browser's own back)", () => {
    setup(true)
    spies.navigateTabHistory.mockReturnValueOnce(false)
    expect(pressBracket("[").defaultPrevented).toBe(true)
  })

  it("leaves ⌘[ to whatever focused took it first (the code editor)", () => {
    setup(true)
    pressBracket("[", document, (event) => event.preventDefault())
    expect(spies.navigateTabHistory).not.toHaveBeenCalled()
  })

  it("is Alt+← / Alt+→ on Windows and Linux, the shell's in the terminal", () => {
    setup(false)
    const press = (target: Element | Document) => {
      const event = createEvent.keyDown(target, {
        key: "ArrowLeft",
        code: "ArrowLeft",
        altKey: true,
      })
      act(() => {
        fireEvent(target, event)
      })
      return event
    }
    const inTerminal = press(xterm())
    expect(spies.navigateTabHistory).not.toHaveBeenCalled()
    expect(inTerminal.defaultPrevented).toBe(false)
    expect(press(document).defaultPrevented).toBe(true)
    expect(spies.navigateTabHistory).toHaveBeenCalledWith("conv-1", -1)
  })
})
