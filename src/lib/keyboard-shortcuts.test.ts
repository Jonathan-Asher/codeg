import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  ASSISTANT_SHORTCUT_IDS,
  DEFAULT_SHORTCUTS,
  analyzeShortcutAssignment,
  SHORTCUTS_STORAGE_KEY,
  NUMBERED_TAB_ACTION_IDS,
  SHORTCUT_DEFINITIONS,
  assistantShortcutFromEvent,
  canShareShortcut,
  defaultShortcutsFor,
  formatShortcutLabel,
  matchShortcutEvent,
  normalizeShortcut,
  readShortcutSettings,
  resolveChatTextZoomAction,
  resolveWindowZoomAction,
  setShortcutPlatformForTests,
  numberedTabIndexFromEvent,
  pickNumberedTabId,
  shortcutFromKeyboardEvent,
  shortcutMatchStrength,
  shortcutsConflict,
  writeShortcutSettings,
} from "./keyboard-shortcuts"

function keyEvent(
  key: string,
  modifiers: Partial<
    Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> & {
      code: string
    }
  > = {}
) {
  return {
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...modifiers,
  }
}

describe("tab cycling shortcuts", () => {
  it("registers next_tab and prev_tab with defaults", () => {
    const ids = SHORTCUT_DEFINITIONS.map((definition) => definition.id)
    expect(ids).toContain("next_tab")
    expect(ids).toContain("prev_tab")
    expect(DEFAULT_SHORTCUTS.next_tab).toBe("mod+tab")
    expect(DEFAULT_SHORTCUTS.prev_tab).toBe("mod+shift+tab")
  })

  it("matches Ctrl+Tab against the next_tab default", () => {
    expect(
      matchShortcutEvent(keyEvent("Tab", { ctrlKey: true }), "mod+tab")
    ).toBe(true)
    expect(matchShortcutEvent(keyEvent("Tab"), "mod+tab")).toBe(false)
  })

  it("matches Ctrl+Shift+Tab against the prev_tab default", () => {
    expect(
      matchShortcutEvent(
        keyEvent("Tab", { ctrlKey: true, shiftKey: true }),
        "mod+shift+tab"
      )
    ).toBe(true)
    // Without Shift it must not match prev_tab, and with Shift it must not
    // match next_tab, so the two bindings stay distinct.
    expect(
      matchShortcutEvent(keyEvent("Tab", { ctrlKey: true }), "mod+shift+tab")
    ).toBe(false)
    expect(
      matchShortcutEvent(
        keyEvent("Tab", { ctrlKey: true, shiftKey: true }),
        "mod+tab"
      )
    ).toBe(false)
  })
})

describe("sidebar session stepping shortcuts", () => {
  it("registers next_session and prev_session on Cmd/Ctrl+Shift+Down/Up", () => {
    const ids = SHORTCUT_DEFINITIONS.map((definition) => definition.id)
    expect(ids).toContain("next_session")
    expect(ids).toContain("prev_session")
    expect(DEFAULT_SHORTCUTS.next_session).toBe("mod+shift+arrowdown")
    expect(DEFAULT_SHORTCUTS.prev_session).toBe("mod+shift+arrowup")
  })

  it("collides with no other default", () => {
    for (const id of ["next_session", "prev_session"] as const) {
      const clashes = SHORTCUT_DEFINITIONS.filter(
        (definition) =>
          definition.id !== id &&
          shortcutsConflict(
            DEFAULT_SHORTCUTS[definition.id],
            DEFAULT_SHORTCUTS[id]
          )
      ).map((definition) => definition.id)
      expect(clashes).toEqual([])
    }
  })

  it("records the chord as pressed and labels it per platform", () => {
    expect(
      shortcutFromKeyboardEvent(
        keyEvent("ArrowDown", { metaKey: true, shiftKey: true })
      )
    ).toBe(DEFAULT_SHORTCUTS.next_session)
    expect(formatShortcutLabel(DEFAULT_SHORTCUTS.next_session, true)).toBe(
      "⌘⇧Down"
    )
    expect(formatShortcutLabel(DEFAULT_SHORTCUTS.prev_session, false)).toBe(
      "Ctrl+Shift+Up"
    )
  })

  it("arrives unbound when a stored binding already holds the chord", () => {
    // A profile from before these actions existed, with the chord on zoom.
    localStorage.setItem(
      SHORTCUTS_STORAGE_KEY,
      JSON.stringify({ zoom_in: "mod+shift+arrowdown" })
    )
    const settings = readShortcutSettings()
    expect(settings.zoom_in).toBe("mod+shift+arrowdown")
    expect(settings.next_session).toBe("")
    expect(settings.prev_session).toBe(DEFAULT_SHORTCUTS.prev_session)
    localStorage.removeItem(SHORTCUTS_STORAGE_KEY)
  })
})

describe("numbered tab shortcuts", () => {
  it("registers Ctrl/Cmd+1 through 9 as switch_tab_N", () => {
    const ids = SHORTCUT_DEFINITIONS.map((definition) => definition.id)
    for (const [index, actionId] of NUMBERED_TAB_ACTION_IDS.entries()) {
      expect(ids).toContain(actionId)
      expect(DEFAULT_SHORTCUTS[actionId]).toBe(`mod+${index + 1}`)
    }
  })

  it("maps Ctrl+1 to the first tab and ignores a missing ninth tab", () => {
    const tabs = ["conv-a", "conv-b", "conv-c"]
    expect(pickNumberedTabId(tabs, 0)).toBe("conv-a")
    expect(pickNumberedTabId(tabs, 2)).toBe("conv-c")
    expect(pickNumberedTabId(tabs, 8)).toBeNull()
    expect(pickNumberedTabId([], 0)).toBeNull()
  })

  it("resolves Ctrl+2 against the default numbered-tab bindings", () => {
    expect(
      numberedTabIndexFromEvent(
        keyEvent("2", { ctrlKey: true }),
        DEFAULT_SHORTCUTS
      )
    ).toBe(1)
    expect(
      numberedTabIndexFromEvent(keyEvent("2"), DEFAULT_SHORTCUTS)
    ).toBeNull()
    expect(
      numberedTabIndexFromEvent(
        keyEvent("Tab", { ctrlKey: true }),
        DEFAULT_SHORTCUTS
      )
    ).toBeNull()
  })
})

describe("reopen last closed tab", () => {
  it("defaults to Ctrl/Cmd+Shift+T", () => {
    const ids = SHORTCUT_DEFINITIONS.map((definition) => definition.id)
    expect(ids).toContain("reopen_last_closed_tab")
    expect(DEFAULT_SHORTCUTS.reopen_last_closed_tab).toBe("mod+shift+t")
    expect(
      matchShortcutEvent(
        keyEvent("t", { ctrlKey: true, shiftKey: true }),
        DEFAULT_SHORTCUTS.reopen_last_closed_tab
      )
    ).toBe(true)
    expect(
      matchShortcutEvent(
        keyEvent("t", { ctrlKey: true }),
        DEFAULT_SHORTCUTS.reopen_last_closed_tab
      )
    ).toBe(false)
  })
})

describe("read last reply", () => {
  it("registers read_last_reply on Cmd/Ctrl+Shift+L", () => {
    const ids = SHORTCUT_DEFINITIONS.map((definition) => definition.id)
    expect(ids).toContain("read_last_reply")
    expect(DEFAULT_SHORTCUTS.read_last_reply).toBe("mod+shift+l")
    expect(
      matchShortcutEvent(
        keyEvent("L", { metaKey: true, shiftKey: true }),
        DEFAULT_SHORTCUTS.read_last_reply
      )
    ).toBe(true)
    expect(
      matchShortcutEvent(
        keyEvent("l", { ctrlKey: true }),
        DEFAULT_SHORTCUTS.read_last_reply
      )
    ).toBe(false)
    expect(formatShortcutLabel(DEFAULT_SHORTCUTS.read_last_reply, true)).toBe(
      "⌘⇧L"
    )
  })

  it("collides with no other default, and leaves the browsers' reload alone", () => {
    const clashes = SHORTCUT_DEFINITIONS.filter(
      (definition) =>
        definition.id !== "read_last_reply" &&
        shortcutsConflict(
          DEFAULT_SHORTCUTS[definition.id],
          DEFAULT_SHORTCUTS.read_last_reply
        )
    ).map((definition) => definition.id)
    expect(clashes).toEqual([])
    expect(shortcutsConflict(DEFAULT_SHORTCUTS.read_last_reply, "mod+r")).toBe(
      false
    )
    expect(
      shortcutsConflict(DEFAULT_SHORTCUTS.read_last_reply, "mod+shift+r")
    ).toBe(false)
  })

  it("can be rebound, and the stored binding survives a reload", () => {
    writeShortcutSettings({
      ...readShortcutSettings(),
      read_last_reply: "mod+alt+r",
    })
    expect(readShortcutSettings().read_last_reply).toBe("mod+alt+r")
    expect(
      matchShortcutEvent(
        keyEvent("®", { metaKey: true, altKey: true, code: "KeyR" }),
        readShortcutSettings().read_last_reply
      )
    ).toBe(true)
    localStorage.removeItem(SHORTCUTS_STORAGE_KEY)
  })

  it("arrives unbound when a stored binding already holds the chord", () => {
    localStorage.setItem(
      SHORTCUTS_STORAGE_KEY,
      JSON.stringify({ toggle_sidebar: "mod+shift+l" })
    )
    expect(readShortcutSettings().read_last_reply).toBe("")
    localStorage.removeItem(SHORTCUTS_STORAGE_KEY)
  })
})

describe("close window", () => {
  it("defaults to Ctrl/Cmd+Shift+W, a chord of its own", () => {
    const ids = SHORTCUT_DEFINITIONS.map((definition) => definition.id)
    expect(ids).toContain("close_window")
    expect(DEFAULT_SHORTCUTS.close_window).toBe("mod+shift+w")
    expect(
      matchShortcutEvent(
        keyEvent("w", { ctrlKey: true, shiftKey: true }),
        DEFAULT_SHORTCUTS.close_window
      )
    ).toBe(true)
    // Closing every file tab moved off the window's chord to Cmd+Option+W,
    // so the window close is the same everywhere, file pane included.
    expect(DEFAULT_SHORTCUTS.close_all_file_tabs).toBe("mod+alt+w")
    expect(canShareShortcut("close_all_file_tabs", "close_window")).toBe(false)
    expect(canShareShortcut("close_window", "close_current_tab")).toBe(false)
    expect(
      shortcutsConflict(
        DEFAULT_SHORTCUTS.close_all_file_tabs,
        DEFAULT_SHORTCUTS.close_window
      )
    ).toBe(false)
  })

  it("keeps Cmd+W for one tab and Cmd+Shift+W for the window apart", () => {
    const cmdW = keyEvent("w", { metaKey: true })
    const cmdShiftW = keyEvent("w", { metaKey: true, shiftKey: true })
    expect(DEFAULT_SHORTCUTS.close_current_tab).toBe("mod+w")
    expect(matchShortcutEvent(cmdW, DEFAULT_SHORTCUTS.close_current_tab)).toBe(
      true
    )
    expect(matchShortcutEvent(cmdW, DEFAULT_SHORTCUTS.close_window)).toBe(false)
    expect(
      matchShortcutEvent(cmdShiftW, DEFAULT_SHORTCUTS.close_current_tab)
    ).toBe(false)
    expect(matchShortcutEvent(cmdShiftW, DEFAULT_SHORTCUTS.close_window)).toBe(
      true
    )
    expect(
      matchShortcutEvent(
        keyEvent("w", { metaKey: true, altKey: true, code: "KeyW" }),
        DEFAULT_SHORTCUTS.close_all_file_tabs
      )
    ).toBe(true)
  })

  it("leaves no two default chords clashing outside the shared pairs", () => {
    const entries = Object.entries(DEFAULT_SHORTCUTS) as Array<
      [keyof typeof DEFAULT_SHORTCUTS, string]
    >
    const clashes: string[] = []
    entries.forEach(([a, chordA], i) => {
      entries.slice(i + 1).forEach(([b, chordB]) => {
        if (!chordA || !chordB) return
        if (shortcutsConflict(chordA, chordB) && !canShareShortcut(a, b)) {
          clashes.push(`${a} / ${b}`)
        }
      })
    })
    expect(clashes).toEqual([])
  })
})

describe("alt combinations use event.code", () => {
  // macOS 上 ⌥S 报的 event.key 是 "ß"，不是 "s"。不看 event.code 的话，任何
  // 含 alt 的组合在 macOS 上都按不出来 —— 自定义样式的逃生舱正是这样一条。
  it("matches Cmd+Option+Shift+S even though the layout rewrote the key", () => {
    expect(
      matchShortcutEvent(
        keyEvent("ß", {
          metaKey: true,
          altKey: true,
          shiftKey: true,
          code: "KeyS",
        }),
        "mod+alt+shift+s"
      )
    ).toBe(true)
  })

  it("records the physical key rather than the rewritten character", () => {
    expect(
      shortcutFromKeyboardEvent(
        keyEvent("ß", {
          metaKey: true,
          altKey: true,
          shiftKey: true,
          code: "KeyS",
        })
      )
    ).toBe("mod+alt+shift+s")
  })

  it("leaves non-alt shortcuts on event.key", () => {
    // 没有 alt 时不改道：既有快捷键的行为必须逐字节不变。
    expect(
      matchShortcutEvent(
        keyEvent("k", { metaKey: true, code: "KeyK" }),
        "mod+k"
      )
    ).toBe(true)
    expect(
      matchShortcutEvent(
        keyEvent("Dead", { metaKey: true, code: "KeyK" }),
        "mod+k"
      )
    ).toBe(false)
  })

  it("still resolves the escape hatch when the runtime omits event.code", () => {
    expect(
      matchShortcutEvent(
        keyEvent("s", { metaKey: true, altKey: true, shiftKey: true }),
        "mod+alt+shift+s"
      )
    ).toBe(true)
  })
})

describe("bracket keys and non-Latin layouts go by key position", () => {
  // Hebrew mirrors the bracket pair (the physical `[` key types `]`), and with
  // Cmd/Shift held the runtime may report either bracket, its shifted brace,
  // or a Hebrew letter. Whatever it reports, the physical key decides.
  const tabBindings = { next: "mod+shift+]", prev: "mod+shift+[" }
  const bracketKeys = ["]", "[", "}", "{", "ח"]

  function firedTabBindings(event: ReturnType<typeof keyEvent>) {
    const rivals = Object.values(tabBindings)
    return (["next", "prev"] as const).filter((name) =>
      matchShortcutEvent(event, tabBindings[name], rivals)
    )
  }

  for (const key of bracketKeys) {
    it(`fires prev_tab, and only prev_tab, from BracketLeft typing "${key}"`, () => {
      const event = keyEvent(key, {
        metaKey: true,
        shiftKey: true,
        code: "BracketLeft",
      })
      expect(firedTabBindings(event)).toEqual(["prev"])
    })

    it(`fires next_tab, and only next_tab, from BracketRight typing "${key}"`, () => {
      const event = keyEvent(key, {
        metaKey: true,
        shiftKey: true,
        code: "BracketRight",
      })
      expect(firedTabBindings(event)).toEqual(["next"])
    })
  }

  it("keeps the Shift state exact on a bracket binding", () => {
    for (const key of bracketKeys) {
      const unshifted = keyEvent(key, { metaKey: true, code: "BracketRight" })
      expect(matchShortcutEvent(unshifted, "mod+]")).toBe(true)
      expect(matchShortcutEvent(unshifted, "mod+shift+]")).toBe(false)
      expect(matchShortcutEvent(unshifted, "mod+[")).toBe(false)

      const shifted = keyEvent(key, {
        metaKey: true,
        shiftKey: true,
        code: "BracketLeft",
      })
      expect(matchShortcutEvent(shifted, "mod+shift+[")).toBe(true)
      expect(matchShortcutEvent(shifted, "mod+[")).toBe(false)
      expect(matchShortcutEvent(shifted, "mod+shift+]")).toBe(false)
    }
  })

  it("reads a brace binding as its bracket key", () => {
    expect(normalizeShortcut("mod+shift+{")).toBe("mod+shift+[")
    expect(normalizeShortcut("mod+shift+}")).toBe("mod+shift+]")
    expect(shortcutsConflict("mod+shift+{", "mod+shift+[")).toBe(true)
    expect(shortcutsConflict("mod+shift+[", "mod+shift+]")).toBe(false)
    expect(
      matchShortcutEvent(
        keyEvent("{", { metaKey: true, shiftKey: true, code: "BracketLeft" }),
        "mod+shift+{"
      )
    ).toBe(true)
    // A runtime that omits event.code still lands on the bracket.
    expect(
      matchShortcutEvent(
        keyEvent("}", { metaKey: true, shiftKey: true }),
        "mod+shift+]"
      )
    ).toBe(true)
    expect(formatShortcutLabel("mod+shift+}", true)).toBe("⌘⇧]")
  })

  it("matches the Russian bracket-position letters too", () => {
    expect(
      firedTabBindings(
        keyEvent("Х", { metaKey: true, shiftKey: true, code: "BracketLeft" })
      )
    ).toEqual(["prev"])
    expect(
      firedTabBindings(
        keyEvent("Ъ", { metaKey: true, shiftKey: true, code: "BracketRight" })
      )
    ).toEqual(["next"])
  })

  it("reads ⌘ + a Hebrew letter as the US letter on that key", () => {
    // Hebrew-QWERTY puts ש on the W key.
    const hebrewW = keyEvent("ש", { metaKey: true, code: "KeyW" })
    expect(matchShortcutEvent(hebrewW, "mod+w")).toBe(true)
    expect(matchShortcutEvent(hebrewW, "mod+shift+w")).toBe(false)
    expect(matchShortcutEvent(hebrewW, "mod+e")).toBe(false)

    // SI-1452 (the standard Hebrew layout): ך on L, ת on the comma key.
    expect(
      matchShortcutEvent(
        keyEvent("ך", { metaKey: true, shiftKey: true, code: "KeyL" }),
        DEFAULT_SHORTCUTS.read_last_reply
      )
    ).toBe(true)
    expect(
      matchShortcutEvent(
        keyEvent("ך", { metaKey: true, shiftKey: true, code: "KeyL" }),
        "mod+l"
      )
    ).toBe(false)
    expect(
      matchShortcutEvent(
        keyEvent("ת", { metaKey: true, code: "Comma" }),
        DEFAULT_SHORTCUTS.open_settings
      )
    ).toBe(true)
  })

  it("does the same for Russian and Greek", () => {
    expect(
      matchShortcutEvent(
        keyEvent("ц", { ctrlKey: true, code: "KeyW" }),
        "mod+w"
      )
    ).toBe(true)
    expect(
      matchShortcutEvent(
        keyEvent("Л", { ctrlKey: true, shiftKey: true, code: "KeyK" }),
        "mod+shift+k"
      )
    ).toBe(true)
    expect(
      matchShortcutEvent(
        keyEvent("ς", { metaKey: true, code: "KeyW" }),
        "mod+w"
      )
    ).toBe(true)
  })

  it("leaves a non-Latin character on a key with no US position alone", () => {
    expect(
      shortcutFromKeyboardEvent(
        keyEvent("ש", { metaKey: true, code: "IntlBackslash" })
      )
    ).toBe("mod+ש")
    expect(shortcutFromKeyboardEvent(keyEvent("ש", { metaKey: true }))).toBe(
      "mod+ש"
    )
  })

  it("gives a Hebrew press one binding among all the defaults", () => {
    const fired = (event: ReturnType<typeof keyEvent>) =>
      SHORTCUT_DEFINITIONS.filter((definition) =>
        matchShortcutEvent(
          event,
          DEFAULT_SHORTCUTS[definition.id],
          Object.values(DEFAULT_SHORTCUTS)
        )
      ).map((definition) => definition.id)

    // SI-1452 puts ל on K and ח on J: ⌘ + either is that one toggle.
    expect(fired(keyEvent("ל", { metaKey: true, code: "KeyK" }))).toEqual([
      "toggle_search",
    ])
    expect(fired(keyEvent("ח", { metaKey: true, code: "KeyJ" }))).toEqual([
      "toggle_terminal",
    ])
  })

  describe("Latin layouts keep event.key", () => {
    it("leaves QWERTZ + and ü on the bracket positions alone", () => {
      const plus = keyEvent("+", { ctrlKey: true, code: "BracketRight" })
      expect(resolveWindowZoomAction(plus, DEFAULT_SHORTCUTS)).toBe("in")
      expect(matchShortcutEvent(plus, "mod+]")).toBe(false)

      const umlaut = keyEvent("ü", { metaKey: true, code: "BracketLeft" })
      expect(matchShortcutEvent(umlaut, "mod+ü")).toBe(true)
      expect(matchShortcutEvent(umlaut, "mod+[")).toBe(false)
      expect(shortcutFromKeyboardEvent(umlaut)).toBe("mod+ü")
    })

    it("leaves the QWERTZ Y/Z swap on event.key", () => {
      expect(
        matchShortcutEvent(
          keyEvent("z", { metaKey: true, code: "KeyY" }),
          "mod+z"
        )
      ).toBe(true)
      expect(
        matchShortcutEvent(
          keyEvent("z", { metaKey: true, code: "KeyY" }),
          "mod+y"
        )
      ).toBe(false)
    })

    it("leaves AZERTY's accented and shifted keys alone", () => {
      const eAcute = keyEvent("é", { metaKey: true, code: "Digit2" })
      expect(shortcutFromKeyboardEvent(eAcute)).toBe("mod+é")
      expect(matchShortcutEvent(eAcute, "mod+é")).toBe(true)
      // Digit2's positional fallback yields to the binding that spells it.
      expect(matchShortcutEvent(eAcute, "mod+2", ["mod+é", "mod+2"])).toBe(
        false
      )
      // With nobody owning "é", the digit row still reaches tab 2.
      expect(numberedTabIndexFromEvent(eAcute, DEFAULT_SHORTCUTS)).toBe(1)

      const dollar = keyEvent("$", { metaKey: true, code: "BracketRight" })
      expect(shortcutFromKeyboardEvent(dollar)).toBe("mod+$")
      expect(matchShortcutEvent(dollar, "mod+]")).toBe(false)

      // AZERTY types "," on the M key.
      expect(
        matchShortcutEvent(
          keyEvent(",", { metaKey: true, code: "KeyM" }),
          DEFAULT_SHORTCUTS.open_settings
        )
      ).toBe(true)

      const section = keyEvent("§", { metaKey: true, code: "Digit6" })
      expect(shortcutFromKeyboardEvent(section)).toBe("mod+§")
    })

    it("leaves Dvorak's keys on the characters they type", () => {
      const equal = keyEvent("=", { metaKey: true, code: "BracketRight" })
      expect(resolveWindowZoomAction(equal, DEFAULT_SHORTCUTS)).toBe("in")
      expect(matchShortcutEvent(equal, "mod+]")).toBe(false)

      const slash = keyEvent("/", { metaKey: true, code: "BracketLeft" })
      expect(matchShortcutEvent(slash, "mod+/")).toBe(true)
      expect(matchShortcutEvent(slash, "mod+[")).toBe(false)

      // Dvorak's brackets sit on Minus/Equal; they still match by character.
      expect(
        matchShortcutEvent(
          keyEvent("{", { metaKey: true, shiftKey: true, code: "Minus" }),
          "mod+shift+["
        )
      ).toBe(true)
    })
  })

  describe("recording", () => {
    for (const key of bracketKeys) {
      it(`records ⌘⇧ + the BracketLeft key typing "${key}" as mod+shift+[`, () => {
        expect(
          shortcutFromKeyboardEvent(
            keyEvent(key, {
              metaKey: true,
              shiftKey: true,
              code: "BracketLeft",
            })
          )
        ).toBe("mod+shift+[")
        expect(
          shortcutFromKeyboardEvent(
            keyEvent(key, {
              metaKey: true,
              shiftKey: true,
              code: "BracketRight",
            })
          )
        ).toBe("mod+shift+]")
      })
    }

    it("records ⌘ + a Hebrew letter as the US letter on that key", () => {
      expect(
        shortcutFromKeyboardEvent(
          keyEvent("ש", { metaKey: true, code: "KeyW" })
        )
      ).toBe("mod+w")
      expect(
        shortcutFromKeyboardEvent(
          keyEvent("ך", { metaKey: true, shiftKey: true, code: "KeyL" })
        )
      ).toBe("mod+shift+l")
      expect(
        shortcutFromKeyboardEvent(
          keyEvent("ת", { metaKey: true, code: "Comma" })
        )
      ).toBe("mod+,")
    })

    it("records the US brace press as its bracket key", () => {
      expect(
        shortcutFromKeyboardEvent(
          keyEvent("{", { metaKey: true, shiftKey: true, code: "BracketLeft" })
        )
      ).toBe("mod+shift+[")
    })

    it("still needs a modifier for a non-Latin letter", () => {
      expect(shortcutFromKeyboardEvent(keyEvent("ש", { code: "KeyW" }))).toBe(
        null
      )
    })
  })
})

const defaultZoom = {
  zoom_in: DEFAULT_SHORTCUTS.zoom_in,
  zoom_out: DEFAULT_SHORTCUTS.zoom_out,
  zoom_reset: DEFAULT_SHORTCUTS.zoom_reset,
}

describe("window zoom shortcuts", () => {
  it("registers zoom_in / zoom_out / zoom_reset defaults", () => {
    const ids = SHORTCUT_DEFINITIONS.map((definition) => definition.id)
    expect(ids).toContain("zoom_in")
    expect(ids).toContain("zoom_out")
    expect(ids).toContain("zoom_reset")
    expect(DEFAULT_SHORTCUTS.zoom_in).toBe("mod+=")
    expect(DEFAULT_SHORTCUTS.zoom_out).toBe("mod+-")
    expect(DEFAULT_SHORTCUTS.zoom_reset).toBe("mod+0")
  })

  it("lets + survive normalize so Ctrl/Cmd Shift = can be recorded", () => {
    expect(normalizeShortcut("mod++")).toBe("mod++")
    expect(normalizeShortcut("mod+shift++")).toBe("mod+shift++")
    expect(
      shortcutFromKeyboardEvent(
        keyEvent("+", { ctrlKey: true, shiftKey: true })
      )
    ).toBe("mod+shift++")
    expect(formatShortcutLabel("mod++", false)).toBe("Ctrl++")
    expect(formatShortcutLabel("mod++", true)).toBe("⌘+")
  })

  it("treats = and + as the same physical key on the bound zoom-in shortcut", () => {
    expect(matchShortcutEvent(keyEvent("=", { ctrlKey: true }), "mod+=")).toBe(
      true
    )
    // QWERTZ types + on its own key, without Shift.
    expect(
      matchShortcutEvent(
        keyEvent("+", { ctrlKey: true, code: "BracketRight" }),
        "mod+="
      )
    ).toBe(true)
    // Shift+= reaches it too, as long as no binding claims Shift+= outright
    // (the chat text size does by default — see below).
    expect(
      matchShortcutEvent(
        keyEvent("+", { ctrlKey: true, shiftKey: true }),
        "mod+=",
        []
      )
    ).toBe(true)
    expect(matchShortcutEvent(keyEvent("k", { ctrlKey: true }), "mod+=")).toBe(
      false
    )
  })

  it("treats - and _ as the same physical key on the bound zoom-out shortcut", () => {
    expect(matchShortcutEvent(keyEvent("-", { ctrlKey: true }), "mod+-")).toBe(
      true
    )
    expect(
      matchShortcutEvent(
        keyEvent("_", { ctrlKey: true, shiftKey: true }),
        "mod+-",
        []
      )
    ).toBe(true)
    expect(matchShortcutEvent(keyEvent("=", { ctrlKey: true }), "mod+-")).toBe(
      false
    )
  })

  it("follows a remapped zoom-in binding and ignores the old default", () => {
    const remapped = {
      ...defaultZoom,
      zoom_in: "mod+shift+z",
    }
    expect(
      resolveWindowZoomAction(
        keyEvent("z", { ctrlKey: true, shiftKey: true }),
        remapped
      )
    ).toBe("in")
    expect(
      resolveWindowZoomAction(keyEvent("=", { ctrlKey: true }), remapped)
    ).toBeNull()
    expect(
      resolveWindowZoomAction(
        keyEvent("+", { ctrlKey: true, shiftKey: true }),
        remapped
      )
    ).toBeNull()
  })

  it("still matches a repeat of the bound zoom key", () => {
    expect(
      resolveWindowZoomAction(keyEvent("=", { ctrlKey: true }), defaultZoom)
    ).toBe("in")
    expect(
      resolveWindowZoomAction(keyEvent("-", { ctrlKey: true }), defaultZoom)
    ).toBe("out")
    expect(
      resolveWindowZoomAction(keyEvent("0", { ctrlKey: true }), defaultZoom)
    ).toBe("reset")
  })

  it("does not treat AZERTY Ctrl+) as zoom out just because code is Minus", () => {
    expect(
      matchShortcutEvent(
        keyEvent(")", { ctrlKey: true, code: "Minus" }),
        "mod+-"
      )
    ).toBe(false)
  })

  it("still matches numpad + / - against the default zoom bindings", () => {
    expect(
      matchShortcutEvent(
        keyEvent("Add", { ctrlKey: true, code: "NumpadAdd" }),
        "mod+="
      )
    ).toBe(true)
    expect(
      matchShortcutEvent(
        keyEvent("Subtract", { ctrlKey: true, code: "NumpadSubtract" }),
        "mod+-"
      )
    ).toBe(true)
  })
})

describe("chat text size shortcuts", () => {
  beforeEach(() => {
    localStorage.clear()
  })

  /** Which zoom a press reaches under a profile: one at most. */
  function zoomFor(
    event: ReturnType<typeof keyEvent>,
    settings = DEFAULT_SHORTCUTS
  ): string | null {
    const rivals = Object.values(settings)
    const chat = resolveChatTextZoomAction(event, settings, rivals)
    const win = resolveWindowZoomAction(event, settings, rivals)
    expect(chat !== null && win !== null).toBe(false)
    if (chat) return `chat:${chat}`
    if (win) return `window:${win}`
    return null
  }

  it("registers the three actions on Shift + the window zoom keys", () => {
    const ids = SHORTCUT_DEFINITIONS.map((definition) => definition.id)
    expect(ids).toEqual(
      expect.arrayContaining([
        "chat_text_zoom_in",
        "chat_text_zoom_out",
        "chat_text_zoom_reset",
      ])
    )
    expect(DEFAULT_SHORTCUTS.chat_text_zoom_in).toBe("mod+shift+=")
    expect(DEFAULT_SHORTCUTS.chat_text_zoom_out).toBe("mod+shift+-")
    expect(DEFAULT_SHORTCUTS.chat_text_zoom_reset).toBe("mod+shift+0")
    expect(formatShortcutLabel(DEFAULT_SHORTCUTS.chat_text_zoom_in, true)).toBe(
      "⌘⇧="
    )
    expect(
      formatShortcutLabel(DEFAULT_SHORTCUTS.chat_text_zoom_reset, false)
    ).toBe("Ctrl+Shift+0")
  })

  it("collides with no other default", () => {
    const chatIds = [
      "chat_text_zoom_in",
      "chat_text_zoom_out",
      "chat_text_zoom_reset",
    ] as const
    for (const id of chatIds) {
      const clashes = SHORTCUT_DEFINITIONS.filter(
        (definition) =>
          definition.id !== id &&
          shortcutsConflict(
            DEFAULT_SHORTCUTS[definition.id],
            DEFAULT_SHORTCUTS[id]
          )
      ).map((definition) => definition.id)
      expect(clashes).toEqual([])
    }
  })

  // US: Shift+= types "+", Shift+- types "_", Shift+0 types ")". The browser
  // reports the shifted character in `key` and the physical key in `code`.
  it("splits the US keys between the two zooms by Shift", () => {
    const mac = (key: string, code: string, shiftKey = false) =>
      keyEvent(key, { metaKey: true, shiftKey, code })

    expect(zoomFor(mac("+", "Equal", true))).toBe("chat:in")
    expect(zoomFor(mac("=", "Equal"))).toBe("window:in")
    expect(zoomFor(mac("_", "Minus", true))).toBe("chat:out")
    expect(zoomFor(mac("-", "Minus"))).toBe("window:out")
    expect(zoomFor(mac(")", "Digit0", true))).toBe("chat:reset")
    expect(zoomFor(mac("0", "Digit0"))).toBe("window:reset")
    // Some engines leave the unshifted character in `key` while Cmd is held.
    expect(zoomFor(mac("=", "Equal", true))).toBe("chat:in")
    expect(zoomFor(mac("0", "Digit0", true))).toBe("chat:reset")
  })

  it("does the same with Ctrl on Windows and Linux", () => {
    const ctrl = (key: string, code: string, shiftKey = false) =>
      keyEvent(key, { ctrlKey: true, shiftKey, code })

    expect(zoomFor(ctrl("+", "Equal", true))).toBe("chat:in")
    expect(zoomFor(ctrl("=", "Equal"))).toBe("window:in")
    expect(zoomFor(ctrl("_", "Minus", true))).toBe("chat:out")
    expect(zoomFor(ctrl(")", "Digit0", true))).toBe("chat:reset")
  })

  it("follows the numpad + and - with and without Shift", () => {
    expect(zoomFor(keyEvent("+", { ctrlKey: true, code: "NumpadAdd" }))).toBe(
      "window:in"
    )
    expect(
      zoomFor(
        keyEvent("+", { ctrlKey: true, shiftKey: true, code: "NumpadAdd" })
      )
    ).toBe("chat:in")
    expect(
      zoomFor(
        keyEvent("-", {
          ctrlKey: true,
          shiftKey: true,
          code: "NumpadSubtract",
        })
      )
    ).toBe("chat:out")
  })

  // French AZERTY: = sits on its own key (Slash on macOS, Equal on Windows)
  // with + on Shift, and the digit row needs Shift to type a digit.
  it("works on AZERTY, where the digits need Shift", () => {
    expect(
      zoomFor(keyEvent("+", { metaKey: true, shiftKey: true, code: "Slash" }))
    ).toBe("chat:in")
    expect(zoomFor(keyEvent("=", { metaKey: true, code: "Slash" }))).toBe(
      "window:in"
    )
    expect(
      zoomFor(keyEvent("0", { ctrlKey: true, shiftKey: true, code: "Digit0" }))
    ).toBe("chat:reset")
    // The unshifted zero key types "à" and stays the window reset.
    expect(zoomFor(keyEvent("à", { ctrlKey: true, code: "Digit0" }))).toBe(
      "window:reset"
    )
    // AZERTY ")" sits on the Minus position: neither zoom out, shifted or not.
    expect(
      zoomFor(keyEvent(")", { ctrlKey: true, shiftKey: true, code: "Minus" }))
    ).toBeNull()
  })

  it("hands Shift+= back to the window zoom once the chat key is unbound", () => {
    const shiftEquals = keyEvent("+", {
      metaKey: true,
      shiftKey: true,
      code: "Equal",
    })
    const unbound = { ...DEFAULT_SHORTCUTS, chat_text_zoom_in: "" }

    // Through explicit rivals…
    expect(zoomFor(shiftEquals, unbound)).toBe("window:in")

    // …and through the stored profile every listener reads by default.
    writeShortcutSettings(unbound)
    expect(resolveChatTextZoomAction(shiftEquals, unbound)).toBeNull()
    expect(resolveWindowZoomAction(shiftEquals, unbound)).toBe("in")
  })

  it("follows a rebound chat key, and the old chord stops working", () => {
    const rebound = { ...DEFAULT_SHORTCUTS, chat_text_zoom_in: "mod+alt+=" }
    writeShortcutSettings(rebound)

    expect(
      resolveChatTextZoomAction(
        keyEvent("=", { metaKey: true, altKey: true, code: "Equal" }),
        rebound
      )
    ).toBe("in")
    const shiftEquals = keyEvent("+", {
      metaKey: true,
      shiftKey: true,
      code: "Equal",
    })
    expect(resolveChatTextZoomAction(shiftEquals, rebound)).toBeNull()
    expect(resolveWindowZoomAction(shiftEquals, rebound)).toBe("in")
  })

  it("ranks a literal match above every tolerated one", () => {
    const shiftEquals = keyEvent("+", { ctrlKey: true, shiftKey: true })
    expect(shortcutMatchStrength(shiftEquals, "mod+shift+=")).toBe(4)
    expect(shortcutMatchStrength(shiftEquals, "mod+=")).toBe(2)
    expect(
      shortcutMatchStrength(
        keyEvent(")", { ctrlKey: true, shiftKey: true, code: "Digit0" }),
        "mod+shift+0"
      )
    ).toBe(3)
    expect(
      shortcutMatchStrength(
        keyEvent("à", { ctrlKey: true, code: "Digit0" }),
        "mod+0"
      )
    ).toBe(3)
    expect(
      shortcutMatchStrength(keyEvent("k", { ctrlKey: true }), "mod+=")
    ).toBe(0)
  })
})

describe("digit bindings on a shifted digit row", () => {
  // AZERTY shifts the digit row: unshifted Digit0 types "à", and "0" needs
  // Shift. Both spellings used to miss `mod+0`, leaving reset unpressable.
  it("resolves reset from the unshifted AZERTY zero key", () => {
    expect(
      resolveWindowZoomAction(
        keyEvent("à", { ctrlKey: true, code: "Digit0" }),
        defaultZoom
      )
    ).toBe("reset")
  })

  it("resolves reset from the shifted AZERTY spelling that actually types 0", () => {
    // Ctrl+Shift+0 is the chat text reset by default, which spells this press
    // outright; the window reset only reaches it through the surplus-Shift
    // tolerance, so it yields. Unbind the chat reset and the window gets it.
    const shiftedZero = keyEvent("0", {
      ctrlKey: true,
      shiftKey: true,
      code: "Digit0",
    })
    expect(resolveWindowZoomAction(shiftedZero, defaultZoom)).toBeNull()
    expect(resolveChatTextZoomAction(shiftedZero, DEFAULT_SHORTCUTS)).toBe(
      "reset"
    )
    expect(
      resolveWindowZoomAction(
        shiftedZero,
        defaultZoom,
        Object.values(defaultZoom)
      )
    ).toBe("reset")
  })

  it("keeps QWERTY Ctrl+0 working, with or without event.code", () => {
    expect(
      resolveWindowZoomAction(
        keyEvent("0", { ctrlKey: true, code: "Digit0" }),
        defaultZoom
      )
    ).toBe("reset")
    expect(
      resolveWindowZoomAction(keyEvent("0", { ctrlKey: true }), defaultZoom)
    ).toBe("reset")
  })

  // The positional fallback must not claim a SHIFTED digit key: with Shift that
  // key types a character that belongs to another binding, so matching by
  // position would make one press satisfy two.
  it("leaves shifted US Digit0 to whoever owns the character it types", () => {
    expect(
      matchShortcutEvent(
        keyEvent(")", { metaKey: true, shiftKey: true, code: "Digit0" }),
        "mod+0"
      )
    ).toBe(false)
  })

  it("gives QWERTZ Ctrl+Shift+0 to one zoom-in only, not also to a reset", () => {
    // On German QWERTZ that keypress types "=" with Shift held: exactly the
    // chat text zoom-in, and the window zoom-in only through a surplus Shift.
    const event = keyEvent("=", {
      ctrlKey: true,
      shiftKey: true,
      code: "Digit0",
    })
    expect(matchShortcutEvent(event, "mod+0")).toBe(false)
    expect(matchShortcutEvent(event, "mod+shift+0")).toBe(false)
    expect(matchShortcutEvent(event, "mod+shift+=")).toBe(true)
    expect(matchShortcutEvent(event, "mod+=")).toBe(false)
    expect(resolveChatTextZoomAction(event, DEFAULT_SHORTCUTS)).toBe("in")
    expect(resolveWindowZoomAction(event, defaultZoom)).toBeNull()
    // With the chat chord unbound, it is the window's again.
    expect(
      resolveWindowZoomAction(event, defaultZoom, Object.values(defaultZoom))
    ).toBe("in")
  })

  // AZERTY puts `-` on Digit6 and `_` on Digit8. Binding the digits 1-9 to tab
  // jumps put those two physical keys in reach of the positional fallback, so
  // one Ctrl+- press would have matched `mod+-` by key AND `mod+6` by code —
  // and the zoom listener preventDefaults without stopping propagation, so the
  // window would zoom out *and* the app would jump to tab 6. `shortcutsConflict`
  // cannot see the pair, so Settings shows no warning either.
  it("leaves the AZERTY minus/underscore keys to the zoom bindings", () => {
    const minus = keyEvent("-", { ctrlKey: true, code: "Digit6" })
    expect(matchShortcutEvent(minus, "mod+6")).toBe(false)
    expect(numberedTabIndexFromEvent(minus, DEFAULT_SHORTCUTS)).toBeNull()
    expect(resolveWindowZoomAction(minus, defaultZoom)).toBe("out")

    const underscore = keyEvent("_", { ctrlKey: true, code: "Digit8" })
    expect(matchShortcutEvent(underscore, "mod+8")).toBe(false)
    expect(numberedTabIndexFromEvent(underscore, DEFAULT_SHORTCUTS)).toBeNull()
  })

  it("still reaches tab 6 from the AZERTY spelling that types the digit", () => {
    // Shift is how you type "6" there, and the surplus-Shift tolerance for
    // digits already accepts it — so declining the position costs nothing.
    expect(
      numberedTabIndexFromEvent(
        keyEvent("6", { ctrlKey: true, shiftKey: true, code: "Digit6" }),
        DEFAULT_SHORTCUTS
      )
    ).toBe(5)
  })

  it("keeps the positional fallback for AZERTY digits nobody else claims", () => {
    // Unshifted Digit1 types "&", which no binding owns by name.
    expect(
      numberedTabIndexFromEvent(
        keyEvent("&", { ctrlKey: true, code: "Digit1" }),
        DEFAULT_SHORTCUTS
      )
    ).toBe(0)
  })

  it("only accepts the bound digit's own physical key", () => {
    expect(
      matchShortcutEvent(
        keyEvent("à", { ctrlKey: true, code: "Digit0" }),
        "mod+1"
      )
    ).toBe(false)
    expect(
      matchShortcutEvent(
        keyEvent("&", { ctrlKey: true, code: "Digit1" }),
        "mod+0"
      )
    ).toBe(false)
  })

  it("leaves the surplus-Shift rule exact for non-digit keys", () => {
    // The tolerance is scoped to the digit row; a letter must still be exact,
    // or every mod+shift+X binding would start firing its mod+X neighbour.
    expect(
      matchShortcutEvent(
        keyEvent("k", { ctrlKey: true, shiftKey: true, code: "KeyK" }),
        "mod+k"
      )
    ).toBe(false)
    expect(
      matchShortcutEvent(
        keyEvent("Enter", { shiftKey: true, code: "Enter" }),
        "enter"
      )
    ).toBe(false)
  })
})

describe("binding conflicts use matcher semantics", () => {
  it("catches two different strings that fire on the same event", () => {
    // One chord, two spellings: string equality reports no conflict while
    // both actions run.
    expect(shortcutsConflict("mod+=", "mod++")).toBe(true)
    expect(shortcutsConflict("mod+shift+=", "mod+shift++")).toBe(true)
    expect(shortcutsConflict("mod+-", "mod+_")).toBe(true)
  })

  it("lets a Shift binding coexist with the one that only tolerates Shift", () => {
    // Both accept Ctrl/Cmd+Shift+=, but only the binding that names Shift
    // fires on it (the other yields), so no press fires both.
    const shiftEquals = keyEvent("+", { ctrlKey: true, shiftKey: true })
    const both = ["mod+=", "mod+shift++"]
    expect(matchShortcutEvent(shiftEquals, "mod+shift++", both)).toBe(true)
    expect(matchShortcutEvent(shiftEquals, "mod+=", both)).toBe(false)
    expect(shortcutsConflict("mod+=", "mod+shift++")).toBe(false)
    expect(shortcutsConflict("mod+=", "mod+shift+=")).toBe(false)
    expect(shortcutsConflict("mod+-", "mod+shift+-")).toBe(false)
  })

  it("does the same for a digit and its own shifted spelling", () => {
    expect(shortcutsConflict("mod+0", "mod+shift+0")).toBe(false)
    expect(shortcutsConflict("mod+shift+0", "mod+shift+0")).toBe(true)
  })

  it("does not invent a conflict between genuinely distinct chords", () => {
    expect(shortcutsConflict("mod+k", "mod+shift+k")).toBe(false)
    expect(shortcutsConflict("mod+k", "mod+j")).toBe(false)
    expect(shortcutsConflict("enter", "shift+enter")).toBe(false)
    expect(shortcutsConflict("mod+=", "mod+-")).toBe(false)
  })

  it("still reports an exact duplicate", () => {
    expect(shortcutsConflict("mod+b", "mod+b")).toBe(true)
  })

  it("treats an unparseable or unbound side as no conflict", () => {
    expect(shortcutsConflict("", "mod+b")).toBe(false)
    expect(shortcutsConflict("mod+b", "")).toBe(false)
  })
})

describe("a new default never steals a stored binding", () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it("leaves the new action unbound when the chord is already claimed", () => {
    // Exactly the payload the previously shipped app could have written: the
    // zoom keys are new, so they are absent and get seeded on top.
    localStorage.setItem(
      SHORTCUTS_STORAGE_KEY,
      JSON.stringify({ toggle_search: "mod+-", toggle_sidebar: "mod+0" })
    )

    const settings = readShortcutSettings()

    expect(settings.toggle_search).toBe("mod+-")
    expect(settings.toggle_sidebar).toBe("mod+0")
    expect(settings.zoom_out).toBe("")
    expect(settings.zoom_reset).toBe("")
    // The one that does not collide still arrives on its default.
    expect(settings.zoom_in).toBe(DEFAULT_SHORTCUTS.zoom_in)
  })

  it("compares with matcher semantics, not string equality", () => {
    // `mod+shift++` is not the string `mod+shift+=`, but it is the same chord,
    // so the new chat text default arrives unbound. The window zoom-in stays:
    // the stored Shift binding outranks its surplus-Shift tolerance instead.
    localStorage.setItem(
      SHORTCUTS_STORAGE_KEY,
      JSON.stringify({ toggle_search: "mod+shift++" })
    )

    const settings = readShortcutSettings()
    expect(settings.chat_text_zoom_in).toBe("")
    expect(settings.zoom_in).toBe(DEFAULT_SHORTCUTS.zoom_in)
  })

  it("seeds the chat text keys on a profile saved before they existed", () => {
    // What every earlier build wrote back: the full set minus the new actions.
    const previous = Object.fromEntries(
      Object.entries(DEFAULT_SHORTCUTS).filter(
        ([id]) => !id.startsWith("chat_text_zoom_")
      )
    )
    expect(Object.keys(previous)).not.toContain("chat_text_zoom_in")
    localStorage.setItem(SHORTCUTS_STORAGE_KEY, JSON.stringify(previous))

    const settings = readShortcutSettings()
    expect(settings.chat_text_zoom_in).toBe("mod+shift+=")
    expect(settings.chat_text_zoom_out).toBe("mod+shift+-")
    expect(settings.chat_text_zoom_reset).toBe("mod+shift+0")
    expect(settings.zoom_in).toBe("mod+=")
  })

  it("survives a later write instead of reseeding the collision", () => {
    localStorage.setItem(
      SHORTCUTS_STORAGE_KEY,
      JSON.stringify({ toggle_sidebar: "mod+0" })
    )

    const settings = readShortcutSettings()
    expect(settings.zoom_reset).toBe("")

    // Changing something unrelated writes the whole object back. The unbound
    // action has to stay unbound, or the collision returns on the next read.
    writeShortcutSettings({ ...settings, toggle_terminal: "mod+shift+j" })

    const reread = readShortcutSettings()
    expect(reread.zoom_reset).toBe("")
    expect(reread.toggle_sidebar).toBe("mod+0")
    expect(reread.toggle_terminal).toBe("mod+shift+j")
  })

  it("still seeds every default for a profile that never stored anything", () => {
    expect(readShortcutSettings()).toEqual(DEFAULT_SHORTCUTS)
  })

  it("keeps the pairs that are meant to share a chord", () => {
    // new_terminal_tab and new_conversation ship on the same chord on purpose,
    // so a stored copy of one must not unbind the other.
    localStorage.setItem(
      SHORTCUTS_STORAGE_KEY,
      JSON.stringify({ new_terminal_tab: "mod+t" })
    )

    const settings = readShortcutSettings()
    expect(settings.new_terminal_tab).toBe("mod+t")
    expect(settings.new_conversation).toBe(DEFAULT_SHORTCUTS.new_conversation)
  })

  it("does not unbind a default over a collision between two defaults", () => {
    localStorage.setItem(
      SHORTCUTS_STORAGE_KEY,
      JSON.stringify({ toggle_search: "mod+shift+f" })
    )

    const settings = readShortcutSettings()
    for (const definition of SHORTCUT_DEFINITIONS) {
      if (definition.id === "toggle_search") continue
      expect(settings[definition.id]).toBe(DEFAULT_SHORTCUTS[definition.id])
    }
  })
})

describe("session width cycle shortcut", () => {
  it("is registered but ships unassigned, taking no key from anyone", () => {
    const ids = SHORTCUT_DEFINITIONS.map((definition) => definition.id)
    expect(ids).toContain("cycle_session_width")
    expect(DEFAULT_SHORTCUTS.cycle_session_width).toBe("")
  })
})

describe("save to Prompts", () => {
  it("defaults to Option/Alt+Enter, a chord no other default holds", () => {
    const ids = SHORTCUT_DEFINITIONS.map((definition) => definition.id)
    expect(ids).toContain("save_to_prompts")
    expect(DEFAULT_SHORTCUTS.save_to_prompts).toBe("alt+enter")
    const clashes = SHORTCUT_DEFINITIONS.filter(
      (definition) =>
        definition.id !== "save_to_prompts" &&
        shortcutsConflict(
          DEFAULT_SHORTCUTS[definition.id],
          DEFAULT_SHORTCUTS.save_to_prompts
        )
    ).map((definition) => definition.id)
    expect(clashes).toEqual([])
  })

  it("fires on Option/Alt+Enter only", () => {
    const chord = DEFAULT_SHORTCUTS.save_to_prompts
    expect(matchShortcutEvent(keyEvent("Enter", { altKey: true }), chord)).toBe(
      true
    )
    expect(matchShortcutEvent(keyEvent("Enter"), chord)).toBe(false)
    expect(
      matchShortcutEvent(keyEvent("Enter", { shiftKey: true }), chord)
    ).toBe(false)
    expect(
      matchShortcutEvent(keyEvent("Enter", { metaKey: true }), chord)
    ).toBe(false)
    expect(
      matchShortcutEvent(
        keyEvent("Enter", { altKey: true, shiftKey: true }),
        chord
      )
    ).toBe(false)
  })

  it("is recorded and labelled like the other composer keys", () => {
    expect(
      shortcutFromKeyboardEvent(
        keyEvent("Enter", { altKey: true, code: "Enter" })
      )
    ).toBe("alt+enter")
    expect(formatShortcutLabel("alt+enter", true)).toBe("⌥Enter")
    expect(formatShortcutLabel("alt+enter", false)).toBe("Alt+Enter")
  })

  it("cannot share its chord with sending a message", () => {
    expect(
      analyzeShortcutAssignment("send_message", "alt+enter", DEFAULT_SHORTCUTS)
        .clashes
    ).toEqual(["save_to_prompts"])
  })

  it("arrives unbound when a stored binding already holds the chord", () => {
    localStorage.setItem(
      SHORTCUTS_STORAGE_KEY,
      JSON.stringify({ newline_in_message: "alt+enter" })
    )
    const settings = readShortcutSettings()
    expect(settings.newline_in_message).toBe("alt+enter")
    expect(settings.save_to_prompts).toBe("")
    localStorage.removeItem(SHORTCUTS_STORAGE_KEY)
  })
})

describe("translate and send", () => {
  afterEach(() => setShortcutPlatformForTests(null))

  it("is ⌃Enter on macOS, where ⌘Enter stays Continue", () => {
    setShortcutPlatformForTests(true)
    const defaults = defaultShortcutsFor(true)
    const chord = defaults.translate_and_send
    expect(chord).toBe("ctrl+enter")
    expect(formatShortcutLabel(chord, true)).toBe("⌃Enter")
    const ctrlEnter = keyEvent("Enter", { ctrlKey: true })
    const cmdEnter = keyEvent("Enter", { metaKey: true })
    expect(matchShortcutEvent(ctrlEnter, chord)).toBe(true)
    expect(matchShortcutEvent(cmdEnter, chord)).toBe(false)
    expect(matchShortcutEvent(ctrlEnter, "mod+enter")).toBe(false)
    expect(matchShortcutEvent(cmdEnter, "mod+enter")).toBe(true)
    expect(
      analyzeShortcutAssignment("translate_and_send", chord, defaults).clashes
    ).toEqual([])
  })

  it("ships unassigned elsewhere, where Ctrl+Enter has a meaning already", () => {
    expect(defaultShortcutsFor(false).translate_and_send).toBe("")
  })
})

describe("the assistants page's keys", () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it("registers them on the tab keys' chords and ⌥↑ / ⌥↓", () => {
    const ids = SHORTCUT_DEFINITIONS.map((definition) => definition.id)
    for (const id of ASSISTANT_SHORTCUT_IDS) expect(ids).toContain(id)
    for (let n = 1; n <= 9; n += 1) {
      expect(
        DEFAULT_SHORTCUTS[`switch_assistant_${n}` as (typeof ids)[number]]
      ).toBe(`mod+${n}`)
    }
    expect(DEFAULT_SHORTCUTS.prev_assistant).toBe("alt+arrowup")
    expect(DEFAULT_SHORTCUTS.next_assistant).toBe("alt+arrowdown")
    // The next tab's chord, Ctrl+Tab: a `mod` binding on Tab is pressed with
    // Ctrl on macOS too (⌘Tab never reaches the window).
    expect(DEFAULT_SHORTCUTS.cycle_assistant).toBe(DEFAULT_SHORTCUTS.next_tab)
  })

  it("reads an event as the key it is", () => {
    expect(
      assistantShortcutFromEvent(
        keyEvent("3", { ctrlKey: true }),
        DEFAULT_SHORTCUTS
      )
    ).toEqual({ kind: "switch", index: 2 })
    expect(
      assistantShortcutFromEvent(
        keyEvent("1", { metaKey: true }),
        DEFAULT_SHORTCUTS
      )
    ).toEqual({ kind: "switch", index: 0 })
    expect(
      assistantShortcutFromEvent(
        keyEvent("ArrowUp", { altKey: true }),
        DEFAULT_SHORTCUTS
      )
    ).toEqual({ kind: "prev" })
    expect(
      assistantShortcutFromEvent(
        keyEvent("ArrowDown", { altKey: true }),
        DEFAULT_SHORTCUTS
      )
    ).toEqual({ kind: "next" })
    expect(
      assistantShortcutFromEvent(
        keyEvent("Tab", { ctrlKey: true }),
        DEFAULT_SHORTCUTS
      )
    ).toEqual({ kind: "cycle" })
    expect(
      assistantShortcutFromEvent(keyEvent("1"), DEFAULT_SHORTCUTS)
    ).toBeNull()
    expect(
      assistantShortcutFromEvent(
        keyEvent("ArrowUp", { altKey: true, shiftKey: true }),
        DEFAULT_SHORTCUTS
      )
    ).toBeNull()
    // The owner's own binding, not the default.
    expect(
      assistantShortcutFromEvent(keyEvent("2", { ctrlKey: true }), {
        ...DEFAULT_SHORTCUTS,
        switch_assistant_2: "mod+shift+2",
      })
    ).toBeNull()
  })

  it("shares chords with the tab keys only", () => {
    expect(canShareShortcut("switch_tab_1", "switch_assistant_1")).toBe(true)
    expect(canShareShortcut("cycle_assistant", "next_tab")).toBe(true)
    expect(canShareShortcut("prev_tab", "prev_assistant")).toBe(true)
    expect(canShareShortcut("switch_assistant_1", "toggle_search")).toBe(false)
    expect(canShareShortcut("close_current_tab", "switch_assistant_2")).toBe(
      false
    )
    expect(canShareShortcut("switch_assistant_1", "switch_assistant_2")).toBe(
      false
    )
  })

  it("raises no conflict for any default, as the settings page checks it", () => {
    // The check the recorder makes (shortcut-settings.tsx), per default.
    for (const recording of SHORTCUT_DEFINITIONS) {
      const shortcut = DEFAULT_SHORTCUTS[recording.id]
      if (!shortcut) continue
      const conflict = SHORTCUT_DEFINITIONS.find(
        (definition) =>
          definition.id !== recording.id &&
          !canShareShortcut(definition.id, recording.id) &&
          shortcutsConflict(DEFAULT_SHORTCUTS[definition.id], shortcut)
      )
      expect(conflict?.id, recording.id).toBeUndefined()
    }
    // A chord another key owns still conflicts.
    expect(
      SHORTCUT_DEFINITIONS.find(
        (definition) =>
          definition.id !== "prev_assistant" &&
          !canShareShortcut(definition.id, "prev_assistant") &&
          shortcutsConflict(DEFAULT_SHORTCUTS[definition.id], "mod+k")
      )?.id
    ).toBe("toggle_search")
  })

  it("keeps their defaults over the tab keys a profile stored, not over others", () => {
    localStorage.setItem(
      SHORTCUTS_STORAGE_KEY,
      JSON.stringify({
        switch_tab_1: "mod+1",
        next_tab: "mod+tab",
        close_current_tab: "alt+arrowup",
      })
    )
    const settings = readShortcutSettings()
    expect(settings.switch_assistant_1).toBe("mod+1")
    expect(settings.cycle_assistant).toBe("mod+tab")
    // A chord the owner gave another key: that one keeps it.
    expect(settings.prev_assistant).toBe("")
    expect(settings.next_assistant).toBe("alt+arrowdown")
  })
})
