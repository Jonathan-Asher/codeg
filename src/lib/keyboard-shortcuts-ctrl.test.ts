import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  DEFAULT_SHORTCUTS,
  NUMBERED_SPACE_ACTION_IDS,
  SHORTCUT_DEFINITIONS,
  SHORTCUTS_STORAGE_KEY,
  analyzeShortcutAssignment,
  defaultShortcutsFor,
  formatShortcutLabel,
  isTerminalCtrlPress,
  matchShortcutEvent,
  normalizeShortcut,
  numberedSpaceIndexFromEvent,
  numberedTabIndexFromEvent,
  parseShortcut,
  readShortcutSettings,
  setShortcutPlatformForTests,
  shortcutContextOf,
  shortcutFromKeyboardEvent,
  shortcutHoldsCtrl,
  shortcutsConflict,
  tabHistoryStepFromEvent,
  withoutCtrlBindings,
  writeShortcutSettings,
} from "./keyboard-shortcuts"

type Modifiers = Partial<{
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  code: string
}>

function keyEvent(key: string, modifiers: Modifiers = {}) {
  return {
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...modifiers,
  }
}

function digit(n: number, modifiers: Modifiers) {
  return keyEvent(String(n), { code: `Digit${n}`, ...modifiers })
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  setShortcutPlatformForTests(null)
  localStorage.clear()
})

describe("the ctrl token", () => {
  it("parses ctrl/control as Ctrl and keeps cmd/meta/command as mod", () => {
    expect(parseShortcut("ctrl+1")).toEqual({
      mod: false,
      ctrl: true,
      alt: false,
      shift: false,
      key: "1",
    })
    expect(parseShortcut("control+k")?.ctrl).toBe(true)
    expect(parseShortcut("control+k")?.mod).toBe(false)
    for (const spelling of ["mod+k", "cmd+k", "command+k", "meta+k"]) {
      expect(parseShortcut(spelling)).toEqual({
        mod: true,
        ctrl: false,
        alt: false,
        shift: false,
        key: "k",
      })
    }
  })

  it("normalizes to mod+ctrl+alt+shift+key and round-trips", () => {
    expect(normalizeShortcut("shift+alt+ctrl+cmd+k")).toBe(
      "mod+ctrl+alt+shift+k"
    )
    expect(normalizeShortcut("Control+1")).toBe("ctrl+1")
    for (const chord of ["ctrl+1", "mod+ctrl+alt+shift+k", "ctrl+shift+tab"]) {
      expect(normalizeShortcut(chord)).toBe(chord)
      expect(normalizeShortcut(normalizeShortcut(chord)!)).toBe(chord)
    }
  })

  it("leaves every stored mod binding as it was", () => {
    for (const chord of Object.values(DEFAULT_SHORTCUTS)) {
      if (!chord.startsWith("mod+")) continue
      expect(normalizeShortcut(chord)).toBe(chord)
      expect(parseShortcut(chord)?.ctrl).toBe(false)
    }
    localStorage.setItem(
      SHORTCUTS_STORAGE_KEY,
      JSON.stringify({ toggle_search: "mod+k", zoom_in: "mod+shift+=" })
    )
    const settings = readShortcutSettings()
    expect(settings.toggle_search).toBe("mod+k")
    expect(settings.zoom_in).toBe("mod+shift+=")
  })

  it("labels ⌃ on macOS and Ctrl elsewhere", () => {
    expect(formatShortcutLabel("ctrl+1", true)).toBe("⌃1")
    expect(formatShortcutLabel("ctrl+1", false)).toBe("Ctrl+1")
    // In the order the binding is written, which leads with ⌘ like the rest.
    expect(formatShortcutLabel("mod+ctrl+alt+shift+k", true)).toBe("⌘⌃⌥⇧K")
    // One key off macOS, shown once.
    expect(formatShortcutLabel("mod+ctrl+1", false)).toBe("Ctrl+1")
    // ⌘Tab is the app switcher's: the tab keys are pressed with ⌃.
    expect(formatShortcutLabel("mod+tab", true)).toBe("⌃Tab")
    expect(formatShortcutLabel("mod+shift+tab", false)).toBe("Ctrl+Shift+Tab")
    // Unchanged for everything else.
    expect(formatShortcutLabel("mod+alt+shift+s", true)).toBe("⌘⌥⇧S")
  })
})

describe("matching on macOS", () => {
  beforeEach(() => setShortcutPlatformForTests(true))

  it("reads ⌘ as mod and ⌃ as ctrl, never one for the other", () => {
    expect(matchShortcutEvent(digit(1, { metaKey: true }), "mod+1")).toBe(true)
    expect(matchShortcutEvent(digit(1, { ctrlKey: true }), "mod+1")).toBe(false)
    expect(matchShortcutEvent(digit(1, { ctrlKey: true }), "ctrl+1")).toBe(true)
    expect(matchShortcutEvent(digit(1, { metaKey: true }), "ctrl+1")).toBe(
      false
    )
    const both = digit(1, { metaKey: true, ctrlKey: true })
    expect(matchShortcutEvent(both, "mod+1")).toBe(false)
    expect(matchShortcutEvent(both, "ctrl+1")).toBe(false)
    expect(matchShortcutEvent(both, "mod+ctrl+1")).toBe(true)
  })

  it("leaves ⌃ + a letter to the text field", () => {
    // ⌃K is kill-to-end-of-line in every macOS text field.
    expect(matchShortcutEvent(keyEvent("k", { ctrlKey: true }), "mod+k")).toBe(
      false
    )
  })

  it("keeps the tab keys on ⌃Tab, which ⌘Tab can never reach", () => {
    const ctrlTab = keyEvent("Tab", { ctrlKey: true })
    expect(matchShortcutEvent(ctrlTab, "mod+tab", [])).toBe(true)
    expect(
      matchShortcutEvent(
        keyEvent("Tab", { ctrlKey: true, shiftKey: true }),
        "mod+shift+tab",
        []
      )
    ).toBe(true)
    expect(
      matchShortcutEvent(keyEvent("Tab", { metaKey: true }), "mod+tab")
    ).toBe(false)
    // A ctrl binding on the same press spells it and takes it.
    expect(matchShortcutEvent(ctrlTab, "mod+tab", ["ctrl+tab"])).toBe(false)
    expect(matchShortcutEvent(ctrlTab, "ctrl+tab", ["mod+tab"])).toBe(true)
    expect(shortcutsConflict("mod+tab", "ctrl+tab")).toBe(true)
  })

  it("lets ⌃1 and ⌘1 coexist on two actions", () => {
    expect(shortcutsConflict("mod+1", "ctrl+1")).toBe(false)
    expect(shortcutsConflict("ctrl+1", "ctrl+1")).toBe(true)
    expect(shortcutsConflict("ctrl+1", "control+1")).toBe(true)
  })

  it("sends ⌃1 to the space and ⌘1 to the tab with the defaults", () => {
    const shortcuts = defaultShortcutsFor(true)
    writeShortcutSettings(shortcuts)
    const ctrl1 = digit(1, { ctrlKey: true })
    expect(numberedSpaceIndexFromEvent(ctrl1, shortcuts)).toBe(0)
    expect(numberedTabIndexFromEvent(ctrl1, shortcuts)).toBeNull()
    const cmd9 = digit(9, { metaKey: true })
    expect(numberedSpaceIndexFromEvent(cmd9, shortcuts)).toBeNull()
    expect(numberedTabIndexFromEvent(cmd9, shortcuts)).toBe(8)
  })

  it("records ⌘ as mod and ⌃ as ctrl", () => {
    expect(shortcutFromKeyboardEvent(digit(1, { metaKey: true }))).toBe("mod+1")
    expect(shortcutFromKeyboardEvent(digit(1, { ctrlKey: true }))).toBe(
      "ctrl+1"
    )
    expect(
      shortcutFromKeyboardEvent(digit(1, { metaKey: true, ctrlKey: true }))
    ).toBe("mod+ctrl+1")
    expect(
      shortcutFromKeyboardEvent(
        keyEvent("K", {
          ctrlKey: true,
          altKey: true,
          shiftKey: true,
          code: "KeyK",
        })
      )
    ).toBe("ctrl+alt+shift+k")
    // What is recorded fires on the press it was recorded from.
    const press = digit(3, { ctrlKey: true })
    expect(matchShortcutEvent(press, shortcutFromKeyboardEvent(press)!)).toBe(
      true
    )
  })
})

describe("matching on Windows and Linux", () => {
  beforeEach(() => setShortcutPlatformForTests(false))

  it("reads Ctrl as both mod and ctrl, and the ctrl binding takes it", () => {
    const ctrl1 = digit(1, { ctrlKey: true })
    expect(matchShortcutEvent(ctrl1, "mod+1", [])).toBe(true)
    expect(matchShortcutEvent(ctrl1, "ctrl+1", [])).toBe(true)
    expect(matchShortcutEvent(ctrl1, "mod+1", ["ctrl+1"])).toBe(false)
    expect(matchShortcutEvent(ctrl1, "ctrl+1", ["mod+1"])).toBe(true)
    expect(shortcutsConflict("mod+1", "ctrl+1")).toBe(true)
  })

  it("keeps the Windows key on mod only", () => {
    const win1 = digit(1, { metaKey: true })
    expect(matchShortcutEvent(win1, "mod+1", [])).toBe(true)
    expect(matchShortcutEvent(win1, "ctrl+1", [])).toBe(false)
  })

  it("hands Ctrl+1 to a ctrl space binding over the tab, from the stored profile", () => {
    const shortcuts = {
      ...defaultShortcutsFor(false),
      switch_space_1: "ctrl+1",
    }
    writeShortcutSettings(shortcuts)
    const ctrl1 = digit(1, { ctrlKey: true })
    expect(numberedSpaceIndexFromEvent(ctrl1, shortcuts)).toBe(0)
    expect(numberedTabIndexFromEvent(ctrl1, shortcuts)).toBeNull()
    // Ctrl+2 still belongs to the tab.
    expect(
      numberedTabIndexFromEvent(digit(2, { ctrlKey: true }), shortcuts)
    ).toBe(1)
  })

  it("records Ctrl as mod, as before", () => {
    expect(shortcutFromKeyboardEvent(digit(1, { ctrlKey: true }))).toBe("mod+1")
    expect(shortcutFromKeyboardEvent(digit(1, { metaKey: true }))).toBe("mod+1")
  })

  it("puts the spaces on Alt+1–9", () => {
    const shortcuts = defaultShortcutsFor(false)
    const alt4 = keyEvent("4", { altKey: true, code: "Digit4" })
    expect(numberedSpaceIndexFromEvent(alt4, shortcuts)).toBe(3)
    expect(numberedTabIndexFromEvent(alt4, shortcuts)).toBeNull()
  })
})

describe("switch_space_N", () => {
  it("is ⌃1–9 on macOS and Alt+1–9 elsewhere, in the workspace", () => {
    const ids = SHORTCUT_DEFINITIONS.map((definition) => definition.id)
    for (const [index, id] of NUMBERED_SPACE_ACTION_IDS.entries()) {
      expect(ids).toContain(id)
      expect(shortcutContextOf(id)).toBe("workspace")
      expect(defaultShortcutsFor(true)[id]).toBe(`ctrl+${index + 1}`)
      expect(defaultShortcutsFor(false)[id]).toBe(`alt+${index + 1}`)
    }
    // The tests run off macOS.
    expect(DEFAULT_SHORTCUTS.switch_space_1).toBe("alt+1")
  })

  it.each([true, false])(
    "leaves no two defaults clashing (macOS: %s)",
    (mac) => {
      setShortcutPlatformForTests(mac)
      const defaults = defaultShortcutsFor(mac)
      for (const id of NUMBERED_SPACE_ACTION_IDS) {
        expect(
          analyzeShortcutAssignment(id, defaults[id], defaults).clashes
        ).toEqual([])
      }
    }
  )

  it("arrives unbound on macOS when a stored binding holds ⌃N", () => {
    setShortcutPlatformForTests(true)
    localStorage.setItem(
      SHORTCUTS_STORAGE_KEY,
      JSON.stringify({ toggle_sidebar: "ctrl+1" })
    )
    const settings = readShortcutSettings()
    expect(settings.toggle_sidebar).toBe("ctrl+1")
    expect(settings.switch_space_1).toBe("")
    expect(settings.switch_space_2).toBe("ctrl+2")
  })

  it("arrives on ⌃N over a profile written before it, which only holds ⌘N", () => {
    setShortcutPlatformForTests(true)
    const legacy: Record<string, string> = { ...defaultShortcutsFor(true) }
    for (const id of NUMBERED_SPACE_ACTION_IDS) delete legacy[id]
    localStorage.setItem(SHORTCUTS_STORAGE_KEY, JSON.stringify(legacy))
    const settings = readShortcutSettings()
    expect(settings.switch_tab_1).toBe("mod+1")
    expect(settings.switch_space_1).toBe("ctrl+1")
    expect(settings.switch_space_9).toBe("ctrl+9")
  })

  it("arrives unbound elsewhere when a stored binding holds Alt+N", () => {
    setShortcutPlatformForTests(false)
    localStorage.setItem(
      SHORTCUTS_STORAGE_KEY,
      JSON.stringify({ toggle_sidebar: "alt+3" })
    )
    const settings = readShortcutSettings()
    expect(settings.switch_space_3).toBe("")
    expect(settings.switch_space_1).toBe("alt+1")
  })
})

describe("Ctrl in the terminal", () => {
  function terminalTarget(): Element {
    document.body.innerHTML =
      '<div data-terminal-panel-region="true"><textarea id="xterm"></textarea></div><input id="composer" />'
    return document.getElementById("xterm")!
  }

  afterEach(() => {
    document.body.innerHTML = ""
  })

  it("knows a Ctrl press typed into the terminal", () => {
    const xterm = terminalTarget()
    const composer = document.getElementById("composer")!
    const press = (target: Element, mods: Modifiers) => ({
      ...digit(1, mods),
      target,
    })
    expect(isTerminalCtrlPress(press(xterm, { ctrlKey: true }))).toBe(true)
    expect(isTerminalCtrlPress(press(xterm, { metaKey: true }))).toBe(false)
    expect(
      isTerminalCtrlPress(press(xterm, { ctrlKey: true, metaKey: true }))
    ).toBe(false)
    expect(isTerminalCtrlPress(press(composer, { ctrlKey: true }))).toBe(false)
  })

  it("unbinds every binding that holds Ctrl, and only those", () => {
    setShortcutPlatformForTests(true)
    const shortcuts = withoutCtrlBindings(defaultShortcutsFor(true))
    for (const id of NUMBERED_SPACE_ACTION_IDS) expect(shortcuts[id]).toBe("")
    // ⌃Tab is a Ctrl press on macOS.
    expect(shortcuts.next_tab).toBe("")
    expect(shortcuts.switch_tab_1).toBe("mod+1")
    expect(shortcuts.toggle_terminal).toBe("mod+j")

    setShortcutPlatformForTests(false)
    expect(shortcutHoldsCtrl("ctrl+1")).toBe(true)
    // Off macOS mod is Ctrl, but Ctrl+J must still close the terminal.
    expect(shortcutHoldsCtrl("mod+j")).toBe(false)
    expect(shortcutHoldsCtrl("mod+tab")).toBe(false)
  })
})

describe("the next / previous space keys", () => {
  it("are ⌘⌥→ / ⌘⌥← on macOS and step nothing else", () => {
    setShortcutPlatformForTests(true)
    const defaults = defaultShortcutsFor(true)
    const right = keyEvent("ArrowRight", { metaKey: true, altKey: true })
    const left = keyEvent("ArrowLeft", { metaKey: true, altKey: true })
    expect(matchShortcutEvent(right, defaults.next_space)).toBe(true)
    expect(matchShortcutEvent(left, defaults.prev_space)).toBe(true)
    expect(matchShortcutEvent(left, defaults.next_space)).toBe(false)
    // ⌘← / ⌥← stay the text field's (line and word jumps) and the
    // terminal's; ⌃⌥← is not the chord either.
    for (const press of [
      keyEvent("ArrowLeft", { metaKey: true }),
      keyEvent("ArrowLeft", { altKey: true }),
      keyEvent("ArrowLeft", { ctrlKey: true, altKey: true }),
      keyEvent("ArrowLeft", { metaKey: true, altKey: true, shiftKey: true }),
    ]) {
      expect(matchShortcutEvent(press, defaults.prev_space)).toBe(false)
    }
    expect(formatShortcutLabel(defaults.next_space, true)).toContain("⌘")
  })

  it("share their chord with no other default", () => {
    for (const mac of [true, false]) {
      const defaults = defaultShortcutsFor(mac)
      for (const id of ["next_space", "prev_space"] as const) {
        expect(shortcutContextOf(id)).toBe("workspace")
        const { clashes, shadows } = analyzeShortcutAssignment(
          id,
          defaults[id],
          defaults
        )
        expect(clashes, `${id} mac=${mac}`).toEqual([])
        expect(shadows, `${id} mac=${mac}`).toEqual([])
      }
    }
    expect(SHORTCUT_DEFINITIONS.map((d) => d.id)).toEqual(
      expect.arrayContaining(["next_space", "prev_space"])
    )
  })
})

describe("back / forward in the tab", () => {
  it("are ⌘[ / ⌘] on macOS, what mouse software sends for the side buttons", () => {
    setShortcutPlatformForTests(true)
    const defaults = defaultShortcutsFor(true)
    expect(defaults.tab_history_back).toBe("mod+[")
    expect(defaults.tab_history_forward).toBe("mod+]")
    const forward = keyEvent("]", { metaKey: true, code: "BracketRight" })
    const back = keyEvent("[", { metaKey: true, code: "BracketLeft" })
    expect(matchShortcutEvent(forward, defaults.tab_history_forward)).toBe(true)
    expect(matchShortcutEvent(back, defaults.tab_history_back)).toBe(true)
    expect(matchShortcutEvent(back, defaults.tab_history_forward)).toBe(false)
    // ⇧⌘[ (the tab switch of many apps) and ⌥⌘[ are not the chord.
    for (const press of [
      keyEvent("{", { metaKey: true, shiftKey: true, code: "BracketLeft" }),
      keyEvent("[", { metaKey: true, altKey: true, code: "BracketLeft" }),
      keyEvent("[", { ctrlKey: true, code: "BracketLeft" }),
    ]) {
      expect(matchShortcutEvent(press, defaults.tab_history_back)).toBe(false)
    }
    expect(formatShortcutLabel(defaults.tab_history_back, true)).toContain("⌘")
  })

  it("are Alt+← / Alt+→ off macOS, where Ctrl+[ is Escape in a terminal", () => {
    setShortcutPlatformForTests(false)
    const other = defaultShortcutsFor(false)
    expect(other.tab_history_back).toBe("alt+arrowleft")
    expect(other.tab_history_forward).toBe("alt+arrowright")
    const back = keyEvent("ArrowLeft", { altKey: true })
    expect(matchShortcutEvent(back, other.tab_history_back)).toBe(true)
    // Ctrl+Alt+← is the previous space there.
    const space = keyEvent("ArrowLeft", { ctrlKey: true, altKey: true })
    expect(matchShortcutEvent(space, other.tab_history_back)).toBe(false)
    expect(matchShortcutEvent(space, other.prev_space)).toBe(true)
  })

  it("take no chord from another default, on either platform", () => {
    for (const mac of [true, false]) {
      setShortcutPlatformForTests(mac)
      const defaults = defaultShortcutsFor(mac)
      for (const id of ["tab_history_back", "tab_history_forward"] as const) {
        expect(shortcutContextOf(id)).toBe("workspace")
        const { clashes, shadows } = analyzeShortcutAssignment(
          id,
          defaults[id],
          defaults
        )
        expect(clashes, `${id} mac=${mac}`).toEqual([])
        expect(shadows, `${id} mac=${mac}`).toEqual([])
      }
    }
    expect(SHORTCUT_DEFINITIONS.map((d) => d.id)).toEqual(
      expect.arrayContaining(["tab_history_back", "tab_history_forward"])
    )
    // The space's second keys are gone: ⌘[ / ⌘] went to the tab.
    expect(SHORTCUT_DEFINITIONS.map((d) => d.id)).not.toContain(
      "next_space_alt"
    )
  })
})

describe("which press steps the tab back or forward", () => {
  function press(
    key: string,
    modifiers: Modifiers,
    over: { defaultPrevented?: boolean; target?: Element | null } = {}
  ) {
    return {
      ...keyEvent(key, modifiers),
      defaultPrevented: over.defaultPrevented ?? false,
      target: over.target ?? document.body,
    }
  }

  it("reads ⌘[ as back and ⌘] as forward", () => {
    setShortcutPlatformForTests(true)
    const defaults = defaultShortcutsFor(true)
    expect(
      tabHistoryStepFromEvent(
        press("[", { metaKey: true, code: "BracketLeft" }),
        defaults
      )
    ).toBe(-1)
    expect(
      tabHistoryStepFromEvent(
        press("]", { metaKey: true, code: "BracketRight" }),
        defaults
      )
    ).toBe(1)
    expect(
      tabHistoryStepFromEvent(press("k", { metaKey: true }), defaults)
    ).toBeNull()
  })

  it("leaves ⌘[ to the code editor that took it (indent / outdent)", () => {
    setShortcutPlatformForTests(true)
    const defaults = defaultShortcutsFor(true)
    expect(
      tabHistoryStepFromEvent(
        press(
          "[",
          { metaKey: true, code: "BracketLeft" },
          { defaultPrevented: true }
        ),
        defaults
      )
    ).toBeNull()
  })

  it("takes ⌘[ in the terminal, but leaves it Alt+← (the shell's word move)", () => {
    const terminal = document.createElement("div")
    terminal.setAttribute("data-terminal-panel-region", "true")
    const input = document.createElement("textarea")
    terminal.appendChild(input)
    document.body.appendChild(terminal)
    try {
      setShortcutPlatformForTests(true)
      expect(
        tabHistoryStepFromEvent(
          press("[", { metaKey: true, code: "BracketLeft" }, { target: input }),
          defaultShortcutsFor(true)
        )
      ).toBe(-1)
      setShortcutPlatformForTests(false)
      const other = defaultShortcutsFor(false)
      expect(
        tabHistoryStepFromEvent(
          press("ArrowLeft", { altKey: true }, { target: input }),
          other
        )
      ).toBeNull()
      // Outside the terminal it is back.
      expect(
        tabHistoryStepFromEvent(press("ArrowLeft", { altKey: true }), other)
      ).toBe(-1)
    } finally {
      terminal.remove()
    }
  })
})
