import { describe, expect, it } from "vitest"

import {
  antigravityBypassNotice,
  markPendingMode,
  pendingModeNote,
} from "@/lib/antigravity-bypass"
import type { SessionConfigOptionInfo } from "@/lib/types"

const row = (value: string, name: string) => ({
  value,
  name,
  description: null,
})

function agyOptions(current: string): SessionConfigOptionInfo[] {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      kind: {
        type: "select",
        current_value: "gemini-4-neon",
        options: [row("gemini-4-neon", "Gemini 4 Neon")],
        groups: [],
      },
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      kind: {
        type: "select",
        current_value: current,
        options: [
          row("default", "Default"),
          row("plan", "Plan"),
          row("bypassPermissions", "Bypass permissions"),
        ],
        groups: [],
      },
    },
  ]
}

function rowNames(options: SessionConfigOptionInfo[], id: string): string[] {
  const kind = options.find((o) => o.id === id)?.kind
  return kind?.type === "select" ? kind.options.map((r) => r.name) : []
}

describe("antigravityBypassNotice", () => {
  it("says nothing without a switch or the guard", () => {
    expect(antigravityBypassNotice(null, true)).toBeNull()
    expect(antigravityBypassNotice({}, true)).toBeNull()
    expect(antigravityBypassNotice({ ask_guard: false }, false)).toBeNull()
  })

  it("waits for the running turn until the user restarts now", () => {
    expect(
      antigravityBypassNotice({ pending: { entering: true } }, true)
    ).toEqual({ kind: "afterTurn", entering: true })
    expect(
      antigravityBypassNotice({ pending: { entering: false } }, true)
    ).toEqual({ kind: "afterTurn", entering: false })
    expect(
      antigravityBypassNotice(
        { pending: { entering: true, restart_now: true } },
        true
      )
    ).toEqual({ kind: "restarting", entering: true })
  })

  it("restarts at once when no turn runs", () => {
    expect(
      antigravityBypassNotice({ pending: { entering: true } }, false)
    ).toEqual({ kind: "restarting", entering: true })
  })

  it("leaves the ask guard's note to a calm moment", () => {
    expect(antigravityBypassNotice({ ask_guard: true }, true)).toEqual({
      kind: "askGuard",
    })
    expect(
      antigravityBypassNotice(
        { ask_guard: true, pending: { entering: true } },
        true
      )
    ).toEqual({ kind: "afterTurn", entering: true })
  })
})

describe("markPendingMode", () => {
  it("marks only the Mode selector's current row", () => {
    const marked = markPendingMode(
      agyOptions("bypassPermissions"),
      "after this turn"
    )
    expect(rowNames(marked, "mode")).toEqual([
      "Default",
      "Plan",
      "Bypass permissions · after this turn",
    ])
    expect(rowNames(marked, "model")).toEqual(["Gemini 4 Neon"])
  })

  it("marks the mode a switch leaves for", () => {
    expect(
      rowNames(markPendingMode(agyOptions("plan"), "restarting"), "mode")
    ).toEqual(["Default", "Plan · restarting", "Bypass permissions"])
  })

  it("returns the options themselves without a note", () => {
    const options = agyOptions("default")
    expect(markPendingMode(options, null)).toBe(options)
    const noMode = options.slice(0, 1)
    expect(markPendingMode(noMode, "after this turn")).toBe(noMode)
  })
})

describe("pendingModeNote", () => {
  const t = (key: "afterTurnMarker" | "restartingMarker") =>
    key === "afterTurnMarker" ? "after this turn" : "restarting"

  it("names the wait or the restart, and nothing else", () => {
    expect(pendingModeNote({ kind: "afterTurn", entering: true }, t)).toBe(
      "after this turn"
    )
    expect(pendingModeNote({ kind: "restarting", entering: false }, t)).toBe(
      "restarting"
    )
    expect(pendingModeNote({ kind: "askGuard" }, t)).toBeNull()
    expect(pendingModeNote(null, t)).toBeNull()
  })
})
