import { describe, expect, it } from "vitest"

import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_DEFINITIONS,
  analyzeShortcutAssignment,
  formatShortcutLabel,
  matchShortcutEvent,
  shortcutContextOf,
} from "./keyboard-shortcuts"
import enMessages from "@/i18n/messages/en.json"

function press(key: string, shiftKey = false) {
  return {
    key,
    code: "Backslash",
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey,
  }
}

/** Every default binding a press fires. */
function fired(event: ReturnType<typeof press>) {
  return SHORTCUT_DEFINITIONS.filter((definition) =>
    matchShortcutEvent(
      event,
      DEFAULT_SHORTCUTS[definition.id],
      Object.values(DEFAULT_SHORTCUTS)
    )
  ).map((definition) => definition.id)
}

describe("split tab shortcuts", () => {
  it("are workspace shortcuts listed in Settings → Shortcuts", () => {
    const listed = SHORTCUT_DEFINITIONS.map((d) => d.id)
    expect(listed).toContain("split_tab")
    expect(listed).toContain("focus_split_pane")
    expect(shortcutContextOf("split_tab")).toBe("workspace")
    expect(shortcutContextOf("focus_split_pane")).toBe("workspace")
    const actions = enMessages.ShortcutSettings.actions
    expect(actions.split_tab.title).toBeTruthy()
    expect(actions.focus_split_pane.title).toBeTruthy()
  })

  it("are ⌘\\ and ⌘| (⌘⇧\\) by default, taken from no other default", () => {
    expect(DEFAULT_SHORTCUTS.split_tab).toBe("mod+\\")
    expect(DEFAULT_SHORTCUTS.focus_split_pane).toBe("mod+shift+|")
    for (const id of ["split_tab", "focus_split_pane"] as const) {
      expect(
        analyzeShortcutAssignment(id, DEFAULT_SHORTCUTS[id], DEFAULT_SHORTCUTS)
          .clashes
      ).toEqual([])
    }
    expect(formatShortcutLabel("mod+\\", true)).toContain("\\")
  })

  it("each fire alone, by the key's position whatever it types", () => {
    expect(fired(press("\\"))).toEqual(["split_tab"])
    expect(fired(press("|", true))).toEqual(["focus_split_pane"])
    // A layout that types something else on that key (here: ISO/Hebrew).
    expect(fired(press("ֿ"))).toEqual(["split_tab"])
  })
})
