import { afterEach, describe, expect, it } from "vitest"
import type { ModelOptionGroup } from "./model-config-groups"
import {
  initialProviderKey,
  modelPaneRows,
  PROVIDER_PANES_MIN_OPTIONS,
  PROVIDER_PREF_STORAGE_KEY,
  providerCounts,
  providerKeyOf,
  providerPanes,
  rememberedProvider,
  rememberProvider,
} from "./model-provider-panes"
import { SESSION_SETTING_SEARCH_THRESHOLD } from "./session-settings"

const opt = (value: string, name = value) => ({
  value,
  name,
  description: null,
})

const group = (
  key: string,
  name: string | null,
  values: string[]
): ModelOptionGroup => ({
  key,
  name,
  options: values.map((value) => opt(`${key}/${value}`, value)),
})

// Pi, as `withProviderLabels` hands it over: proper names on the headers.
const PI: ModelOptionGroup[] = [
  group("mistral", "Mistral", ["glm-5-3", "devstral-2"]),
  group("fireworks", "Fireworks", ["glm-5p3", "kimi-k3", "qwen-4"]),
  group("baseten", "BaseTen", ["glm-5.3", "glm-5.3-fast"]),
  group("inco", "Inco", ["glm-5.3", "glm-5.3:fast"]),
]

afterEach(() => localStorage.clear())

describe("providerPanes", () => {
  it("splits a long list across several providers, in the agent's order", () => {
    const panes = providerPanes(PI)
    expect(panes?.map((pane) => [pane.key, pane.label])).toEqual([
      ["mistral", "Mistral"],
      ["fireworks", "Fireworks"],
      ["baseten", "BaseTen"],
      ["inco", "Inco"],
    ])
    expect(panes?.[1].options.map((o) => o.value)).toEqual([
      "fireworks/glm-5p3",
      "fireworks/kimi-k3",
      "fireworks/qwen-4",
    ])
  })

  it("starts where the model list gets its search box", () => {
    expect(PROVIDER_PANES_MIN_OPTIONS).toBe(
      SESSION_SETTING_SEARCH_THRESHOLD + 1
    )
    // Eight models across two providers: one list under two headers.
    const short = [
      group("a", "A", ["1", "2", "3", "4"]),
      group("b", "B", ["1", "2", "3", "4"]),
    ]
    expect(providerPanes(short)).toBeNull()
    expect(
      providerPanes([...short, group("c", "C", ["1"])])?.map((p) => p.key)
    ).toEqual(["a", "b", "c"])
  })

  it("keeps one provider's list, however long, as one list", () => {
    const many = Array.from({ length: 200 }, (_, i) => `m${i}`)
    expect(providerPanes([group("opencode", "OpenCode Zen", many)])).toBeNull()
    expect(
      providerPanes([
        { key: "__all__", name: null, options: many.map((v) => opt(v)) },
      ])
    ).toBeNull()
  })

  it("lists the models that name no provider as a provider of their own", () => {
    const panes = providerPanes([
      { key: "__ungrouped__", name: null, options: [opt("solo")] },
      ...PI,
    ])
    expect(panes?.[0]).toMatchObject({ key: "__ungrouped__", label: null })
  })

  it("spells a bare value prefix as the provider's name", () => {
    // OpenCode names `anthropic/…` rows without a provider of their own, so
    // the group's header is the prefix itself.
    const panes = providerPanes([
      group("anthropic", "anthropic", ["opus", "sonnet", "haiku", "x"]),
      group("openai", "openai", ["gpt-5", "gpt-5-mini", "o5", "y"]),
      group("opencode", "OpenCode Zen", ["big-pickle", "z"]),
    ])
    expect(panes?.map((pane) => pane.label)).toEqual([
      "Anthropic",
      "OpenAI",
      "OpenCode Zen",
    ])
  })

  it("skips an empty group", () => {
    const panes = providerPanes([...PI, group("empty", "Empty", [])])
    expect(panes?.map((pane) => pane.key)).not.toContain("empty")
  })
})

describe("initialProviderKey", () => {
  const panes = providerPanes(PI)!

  it("opens on the provider serving the current model", () => {
    expect(initialProviderKey(panes, "baseten/glm-5.3", "inco")).toBe("baseten")
  })

  it("falls back to the provider last looked at, then to the first", () => {
    expect(initialProviderKey(panes, null, "inco")).toBe("inco")
    expect(initialProviderKey(panes, "gone/model", "inco")).toBe("inco")
    expect(initialProviderKey(panes, null, "retired")).toBe("mistral")
    expect(initialProviderKey(panes, null, null)).toBe("mistral")
  })

  it("names the provider of a value", () => {
    expect(providerKeyOf(panes, "fireworks/kimi-k3")).toBe("fireworks")
    expect(providerKeyOf(panes, "nobody/none")).toBeNull()
    expect(providerKeyOf(panes, null)).toBeNull()
  })
})

describe("modelPaneRows", () => {
  const panes = providerPanes(PI)!

  it("lists the browsed provider's models alone, with no header", () => {
    const rows = modelPaneRows(panes, "baseten", "", "Other")
    expect(rows.map((row) => row.kind)).toEqual(["option", "option"])
    expect(
      rows.map((row) => (row.kind === "option" ? row.option.value : null))
    ).toEqual(["baseten/glm-5.3", "baseten/glm-5.3-fast"])
  })

  it("searches every provider, under the providers' headers", () => {
    const rows = modelPaneRows(panes, "mistral", "glm 5.3", "Other")
    expect(
      rows.map((row) =>
        row.kind === "header" ? `# ${row.name}` : row.option.value
      )
    ).toEqual([
      "# BaseTen",
      "baseten/glm-5.3",
      "baseten/glm-5.3-fast",
      "# Inco",
      "inco/glm-5.3",
      "inco/glm-5.3:fast",
    ])
  })

  it("matches a provider by its name", () => {
    const rows = modelPaneRows(panes, "mistral", "fireworks kimi", "Other")
    expect(
      rows.flatMap((row) => (row.kind === "option" ? [row.option.value] : []))
    ).toEqual(["fireworks/kimi-k3"])
  })

  it("keys a row the same while browsing and searching", () => {
    const browsing = modelPaneRows(panes, "inco", "", "Other")
    const searching = modelPaneRows(panes, "mistral", "fast", "Other")
    const key = (rows: typeof browsing, value: string) =>
      rows.find((row) => row.kind === "option" && row.option.value === value)
        ?.key
    expect(key(searching, "inco/glm-5.3:fast")).toBe(
      key(browsing, "inco/glm-5.3:fast")
    )
  })
})

describe("providerCounts", () => {
  const panes = providerPanes(PI)!

  it("counts every model, or the matches while searching", () => {
    expect([...providerCounts(panes, "", "Other")]).toEqual([
      ["mistral", 2],
      ["fireworks", 3],
      ["baseten", 2],
      ["inco", 2],
    ])
    expect([...providerCounts(panes, "kimi", "Other")]).toEqual([
      ["mistral", 0],
      ["fireworks", 1],
      ["baseten", 0],
      ["inco", 0],
    ])
  })
})

describe("the provider last looked at", () => {
  it("is remembered per agent", () => {
    rememberProvider("pi", "baseten")
    rememberProvider("open_code", "anthropic")
    expect(rememberedProvider("pi")).toBe("baseten")
    expect(rememberedProvider("open_code")).toBe("anthropic")
    expect(rememberedProvider("cline")).toBeNull()
    rememberProvider("pi", "inco")
    expect(rememberedProvider("pi")).toBe("inco")
  })

  it("needs an agent to be remembered for", () => {
    rememberProvider(null, "baseten")
    expect(localStorage.getItem(PROVIDER_PREF_STORAGE_KEY)).toBeNull()
    expect(rememberedProvider(null)).toBeNull()
  })

  it("reads anything else in storage as nothing remembered", () => {
    localStorage.setItem(PROVIDER_PREF_STORAGE_KEY, "{not json")
    expect(rememberedProvider("pi")).toBeNull()
    localStorage.setItem(PROVIDER_PREF_STORAGE_KEY, '["pi"]')
    expect(rememberedProvider("pi")).toBeNull()
    localStorage.setItem(PROVIDER_PREF_STORAGE_KEY, '{"pi": 3}')
    expect(rememberedProvider("pi")).toBeNull()
    rememberProvider("pi", "mistral")
    expect(rememberedProvider("pi")).toBe("mistral")
  })
})
