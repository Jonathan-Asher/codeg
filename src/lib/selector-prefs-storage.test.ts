import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it } from "vitest"

import {
  clearConnectSelection,
  getSavedModeId,
  getSavedPrefsForConnect,
  isSessionOnlyConfigOption,
  isSessionOnlyConfigValue,
  saveConfigPreference,
  saveModePreference,
  setConnectSelection,
  useSavedSelectorPrefs,
  withoutSessionOnlyValues,
} from "./selector-prefs-storage"
import type { SessionConfigOptionInfo } from "@/lib/types"

const STORAGE_KEY = "codeg:selector-prefs"

function seed(prefs: Record<string, unknown>) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs))
}

describe("selector-prefs-storage", () => {
  beforeEach(() => localStorage.clear())

  it("round-trips a mode and config picks", () => {
    saveModePreference("codex", {
      current_mode_id: "plan",
      available_modes: [],
    })
    saveConfigPreference("codex", "model", "gpt-5.3-codex")
    expect(getSavedModeId("codex")).toBe("plan")
    expect(getSavedPrefsForConnect("codex")).toEqual({
      modeId: "plan",
      configValues: { model: "gpt-5.3-codex" },
    })
  })

  it("never saves Grok's permission mode as a new chat's default", () => {
    // A new Grok session starts in the mode the Grok settings launch it in;
    // the other Grok picks, and every other agent's mode, are still kept.
    saveConfigPreference("grok", "mode", "bypassPermissions")
    saveConfigPreference("grok", "model", "grok-4.6")
    saveConfigPreference("claude_code", "mode", "plan")
    expect(getSavedPrefsForConnect("grok")).toEqual({
      modeId: null,
      configValues: { model: "grok-4.6" },
    })
    expect(getSavedPrefsForConnect("claude_code").configValues).toEqual({
      mode: "plan",
    })
    expect(isSessionOnlyConfigOption("grok", "mode")).toBe(true)
    expect(isSessionOnlyConfigOption("grok", "model")).toBe(false)
    expect(isSessionOnlyConfigOption("claude_code", "mode")).toBe(false)
  })

  it("never saves Antigravity's Bypass permissions as a new chat's default", () => {
    // It belongs to the chat it was picked in (the backend restarts that
    // chat's agent with `--dangerously-skip-permissions`); Antigravity's other
    // modes stay per-agent picks, and so does Claude Code's bypass.
    saveConfigPreference("antigravity", "mode", "auto")
    saveConfigPreference("antigravity", "mode", "bypassPermissions")
    saveConfigPreference("antigravity", "model", "gemini-4-neon")
    saveConfigPreference("claude_code", "mode", "bypassPermissions")
    expect(getSavedPrefsForConnect("antigravity")).toEqual({
      modeId: null,
      configValues: { mode: "auto", model: "gemini-4-neon" },
    })
    expect(getSavedPrefsForConnect("claude_code").configValues).toEqual({
      mode: "bypassPermissions",
    })
    expect(
      isSessionOnlyConfigValue("antigravity", "mode", "bypassPermissions")
    ).toBe(true)
    expect(isSessionOnlyConfigValue("antigravity", "mode", "yolo")).toBe(true)
    expect(isSessionOnlyConfigValue("antigravity", "mode", "auto")).toBe(false)
    expect(
      isSessionOnlyConfigValue("claude_code", "mode", "bypassPermissions")
    ).toBe(false)
  })

  it("drops only the session-only rows from a defaults surface", () => {
    const mode: SessionConfigOptionInfo = {
      id: "mode",
      name: "Mode",
      kind: {
        type: "select",
        current_value: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "bypassPermissions", name: "Bypass permissions" },
        ],
        groups: [],
      },
    }
    const model: SessionConfigOptionInfo = {
      id: "model",
      name: "Model",
      kind: {
        type: "select",
        current_value: "m",
        options: [{ value: "m", name: "M" }],
        groups: [],
      },
    }
    const [shownMode, shownModel] = withoutSessionOnlyValues("antigravity", [
      mode,
      model,
    ])
    expect(
      shownMode.kind.type === "select" &&
        shownMode.kind.options.map((o) => o.value)
    ).toEqual(["default"])
    expect(shownModel).toBe(model)
    const claude = [mode, model]
    expect(withoutSessionOnlyValues("claude_code", claude)).toBe(claude)
  })

  it("reports nothing for an agent with no saved prefs", () => {
    expect(getSavedPrefsForConnect("grok")).toEqual({
      modeId: null,
      configValues: null,
    })
  })

  it("heals a Cursor model saved as a stringified variant", () => {
    // Pre-parameterized-picker rows hold the whole variant. cursor-agent now
    // rejects anything but the base id, so without this the preference would
    // fail to apply on EVERY connect and the user would silently keep landing
    // on whatever model Cursor picked. The bracketed parameters are not lost —
    // the agent re-offers them as their own selectors.
    seed({
      cursor: {
        configValues: {
          model:
            "claude-opus-5[thinking=true,context=300k,effort=high,fast=false]",
          effort: "max",
        },
      },
    })
    expect(getSavedPrefsForConnect("cursor").configValues).toEqual({
      model: "claude-opus-5",
      effort: "max",
    })
  })

  it("heals a custom agent that wraps the same cursor-agent binary", () => {
    // The capability gate that turns the new picker on keys on the LAUNCH
    // RECIPE (`cursor-agent … acp`), not on the built-in id — so a custom
    // agent gets the new surface and the same stale preference under a
    // user-chosen id. Matching the agent id instead of the value's shape
    // would strand these users on every reconnect, forever.
    seed({
      "my-cursor": {
        configValues: {
          model: "composer-2.5[fast=true]",
        },
      },
    })
    expect(getSavedPrefsForConnect("my-cursor").configValues).toEqual({
      model: "composer-2.5",
    })
  })

  it("leaves an already-bare model untouched", () => {
    seed({
      cursor: { configValues: { model: "claude-opus-5" } },
      codex: { configValues: { model: "gpt-5.3-codex" } },
    })
    expect(getSavedPrefsForConnect("cursor").configValues).toEqual({
      model: "claude-opus-5",
    })
    expect(getSavedPrefsForConnect("codex").configValues).toEqual({
      model: "gpt-5.3-codex",
    })
  })

  it("does not maul a value that only looks bracketed", () => {
    seed({
      cursor: {
        configValues: {
          // No closing bracket.
          model: "claude-opus-5[thinking=true",
          // Not the model key at all — never touched.
          effort: "[max]",
        },
      },
      // A trailing bracket with no `key=value` inside is a plain id, not a
      // stringified variant. Cursor ships none today, but the guard is what
      // lets this run un-scoped across every agent.
      codex: { configValues: { model: "weird[thing]" } },
      grok: { configValues: { model: "[a=b]" } },
      // OpenCode's selector value is `<provider>/<modelId>` built from the
      // user's OWN config, so the model id is arbitrary. `key=value` shape
      // alone would truncate these on every reconnect: the first is caught by
      // requiring cursor's parameter NAMES, the second — which collides with
      // that vocabulary head-on — by the namespaced-id guard, since no cursor
      // id contains a slash.
      opencode: { configValues: { model: "mygw/llama[quant=q4]" } },
      "opencode-2": { configValues: { model: "mygw/llama[fast=true]" } },
    })
    expect(getSavedPrefsForConnect("cursor").configValues).toEqual({
      model: "claude-opus-5[thinking=true",
      effort: "[max]",
    })
    expect(getSavedPrefsForConnect("codex").configValues).toEqual({
      model: "weird[thing]",
    })
    // Nothing but the suffix — healing it would save an empty model.
    expect(getSavedPrefsForConnect("grok").configValues).toEqual({
      model: "[a=b]",
    })
    expect(getSavedPrefsForConnect("opencode").configValues).toEqual({
      model: "mygw/llama[quant=q4]",
    })
    expect(getSavedPrefsForConnect("opencode-2").configValues).toEqual({
      model: "mygw/llama[fast=true]",
    })
  })

  it("heals only when every bracketed key is one of cursor's parameters", () => {
    seed({
      cursor: {
        configValues: { model: "claude-opus-5[thinking=true,quant=q4]" },
      },
      "other-cursor": {
        configValues: { model: "claude-opus-5[thinking=true,effort=max]" },
      },
    })
    // One foreign key is enough to disqualify the whole suffix: a partial
    // match here would mean truncating somebody else's legitimate id.
    expect(getSavedPrefsForConnect("cursor").configValues).toEqual({
      model: "claude-opus-5[thinking=true,quant=q4]",
    })
    expect(getSavedPrefsForConnect("other-cursor").configValues).toEqual({
      model: "claude-opus-5",
    })
  })

  it("starts the built-in Kiro from the retired custom agent's picks", () => {
    // The migration that turned `custom:kiro-cli` into `kiro` never sees this
    // device-local store, so a user's chosen Kiro agent would silently reset.
    seed({ "custom:kiro-cli": { modeId: "reviewer" } })
    expect(getSavedModeId("kiro")).toBe("reviewer")
    expect(getSavedPrefsForConnect("kiro")).toEqual({
      modeId: "reviewer",
      configValues: null,
    })

    // The built-in's first pick keeps the inherited one beside it…
    saveConfigPreference("kiro", "model", "claude-sonnet-5")
    expect(getSavedPrefsForConnect("kiro")).toEqual({
      modeId: "reviewer",
      configValues: { model: "claude-sonnet-5" },
    })
    // …and from then on its own entry is the one that counts.
    saveModePreference("kiro", {
      current_mode_id: "kiro_planner",
      available_modes: [],
    })
    expect(getSavedModeId("kiro")).toBe("kiro_planner")
    // The custom agent's entry is never rewritten.
    expect(
      JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}")["custom:kiro-cli"]
    ).toEqual({ modeId: "reviewer" })
  })

  it("prefers the built-in Kiro's own picks over the retired agent's", () => {
    seed({
      "custom:kiro-cli": { modeId: "reviewer" },
      kiro: { configValues: { model: "claude-sonnet-5" } },
    })
    expect(getSavedPrefsForConnect("kiro")).toEqual({
      modeId: null,
      configValues: { model: "claude-sonnet-5" },
    })
  })

  describe("one-off connect selections", () => {
    beforeEach(() => clearConnectSelection("ask-1"))

    it("lays a surface's own selection over the saved default", () => {
      saveModePreference("codex", {
        current_mode_id: "plan",
        available_modes: [],
      })
      saveConfigPreference("codex", "model", "gpt-5.3-codex")
      saveConfigPreference("codex", "effort", "high")
      setConnectSelection("ask-1", "codex", { model: "gpt-6.2" })

      expect(getSavedPrefsForConnect("codex", "ask-1")).toEqual({
        modeId: "plan",
        configValues: { model: "gpt-6.2", effort: "high" },
      })
      // Other surfaces still start from the default, which is untouched.
      expect(getSavedPrefsForConnect("codex", "tab-2").configValues).toEqual({
        model: "gpt-5.3-codex",
        effort: "high",
      })
      expect(getSavedPrefsForConnect("codex").configValues).toEqual({
        model: "gpt-5.3-codex",
        effort: "high",
      })
    })

    it("applies with no saved default at all", () => {
      setConnectSelection("ask-1", "claude_code", { model: "opus" })
      expect(getSavedPrefsForConnect("claude_code", "ask-1")).toEqual({
        modeId: null,
        configValues: { model: "opus" },
      })
    })

    it("is ignored for another agent, and gone once cleared", () => {
      setConnectSelection("ask-1", "claude_code", { model: "opus" })
      expect(getSavedPrefsForConnect("codex", "ask-1").configValues).toBeNull()

      clearConnectSelection("ask-1")
      expect(
        getSavedPrefsForConnect("claude_code", "ask-1").configValues
      ).toBeNull()
    })

    it("treats an empty selection as none", () => {
      setConnectSelection("ask-1", "claude_code", { model: "opus" })
      setConnectSelection("ask-1", "claude_code", {})
      expect(
        getSavedPrefsForConnect("claude_code", "ask-1").configValues
      ).toBeNull()
    })
  })
})

describe("useSavedSelectorPrefs", () => {
  beforeEach(() => localStorage.clear())

  it("follows a pick made after it mounted", () => {
    // A brand-new chat tab mounts, then a pick lands in another tab: the new
    // chat's chips must show the pick it will now be started with.
    saveConfigPreference("claude_code", "effort", "high")
    const { result } = renderHook(() =>
      useSavedSelectorPrefs("claude_code", true)
    )
    expect(result.current?.configValues).toEqual({ effort: "high" })
    const before = result.current

    act(() => saveConfigPreference("claude_code", "effort", "medium"))
    expect(result.current?.configValues).toEqual({ effort: "medium" })
    expect(result.current).not.toBe(before)
  })

  it("keeps its identity while nothing changes, and is off for an existing conversation", () => {
    saveConfigPreference("claude_code", "model", "opus")
    const { result, rerender } = renderHook(
      (props: { enabled: boolean }) =>
        useSavedSelectorPrefs("claude_code", props.enabled),
      { initialProps: { enabled: true } }
    )
    const first = result.current
    rerender({ enabled: true })
    expect(result.current).toBe(first)
    rerender({ enabled: false })
    expect(result.current).toBeNull()
  })
})
