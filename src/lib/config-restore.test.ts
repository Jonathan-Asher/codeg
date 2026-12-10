import { describe, expect, it } from "vitest"

import {
  isModelRestore,
  restoreValueLabel,
  shownConfigRestores,
} from "@/lib/config-restore"
import type { ConfigRestoreInfo, SessionConfigOptionInfo } from "@/lib/types"

function select(
  id: string,
  category: string,
  current: string,
  rows: [string, string][]
): SessionConfigOptionInfo {
  return {
    id,
    name: id,
    category,
    kind: {
      type: "select",
      current_value: current,
      options: rows.map(([value, name]) => ({ value, name })),
      groups: [],
    },
  }
}

const options = [
  select("model", "model", "sonnet", [
    ["sonnet", "Sonnet 5.5"],
    ["claude-fable-5-2", "Fable 5.2"],
  ]),
  select("effort", "thought_level", "medium", [
    ["medium", "Medium"],
    ["high", "High"],
  ]),
]

function restore(
  configId: string,
  wanted: string,
  actual: string,
  retrying = false
): ConfigRestoreInfo {
  return {
    config_id: configId,
    option_name: configId,
    wanted_value: wanted,
    wanted,
    actual_value: actual,
    actual,
    retrying,
  }
}

describe("shownConfigRestores", () => {
  it("holds a restore back while the backend still retries it", () => {
    expect(
      shownConfigRestores(
        [restore("model", "claude-fable-5-2", "sonnet", true)],
        options
      )
    ).toEqual([])
  })

  it("hides a restore the session has already reached", () => {
    const reached = [
      select("model", "model", "claude-fable-5-2", [
        ["claude-fable-5-2", "Fable 5.2"],
      ]),
    ]
    expect(
      shownConfigRestores(
        [restore("model", "claude-fable-5-2", "sonnet")],
        reached
      )
    ).toEqual([])
  })

  it("shows the model first", () => {
    const shown = shownConfigRestores(
      [
        restore("effort", "high", "medium"),
        restore("model", "claude-fable-5-2", "sonnet"),
      ],
      options
    )
    expect(shown.map((r) => r.config_id)).toEqual(["model", "effort"])
    expect(isModelRestore(shown[0], options)).toBe(true)
    expect(isModelRestore(shown[1], options)).toBe(false)
  })

  it("shows nothing without restores", () => {
    expect(shownConfigRestores(undefined, options)).toEqual([])
  })
})

describe("restoreValueLabel", () => {
  it("names a value as the option lists it now, else as recorded", () => {
    expect(
      restoreValueLabel(options, "model", "claude-fable-5-2", "fable")
    ).toBe("Fable 5.2")
    expect(restoreValueLabel(options, "model", "opus", "Opus 5.5")).toBe(
      "Opus 5.5"
    )
    expect(restoreValueLabel(null, "model", "sonnet", "Sonnet")).toBe("Sonnet")
  })
})
