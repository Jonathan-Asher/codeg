import { describe, expect, it } from "vitest"
import type { ModelOptionGroup } from "./model-config-groups"
import {
  agentShowsModelProvider,
  formatProviderModel,
  providerLabel,
  providerModelName,
  resolveModelDisplay,
  resolveProviderModelValue,
  splitProviderModel,
  withProviderLabels,
} from "./model-provider"

const opt = (value: string, name: string) => ({
  value,
  name,
  description: null,
})

describe("agentShowsModelProvider", () => {
  it("is Pi only", () => {
    expect(agentShowsModelProvider("pi")).toBe(true)
    for (const agent of ["claude_code", "codex", "open_code", "grok", null]) {
      expect(agentShowsModelProvider(agent)).toBe(false)
    }
  })
})

describe("providerLabel", () => {
  it("spells known providers their own way", () => {
    expect(providerLabel("mistral")).toBe("Mistral")
    expect(providerLabel("fireworks")).toBe("Fireworks")
    expect(providerLabel("baseten")).toBe("BaseTen")
    expect(providerLabel("friendliai")).toBe("FriendliAI")
    expect(providerLabel("inco")).toBe("Inco")
    expect(providerLabel("zai")).toBe("Z.ai")
    expect(providerLabel("openrouter")).toBe("OpenRouter")
    expect(providerLabel("groq")).toBe("Groq")
    expect(providerLabel("together")).toBe("Together")
    expect(providerLabel("deepinfra")).toBe("DeepInfra")
    expect(providerLabel("cerebras")).toBe("Cerebras")
  })

  it("matches a known id whatever its case", () => {
    expect(providerLabel("BaseTen")).toBe("BaseTen")
    expect(providerLabel("OPENROUTER")).toBe("OpenRouter")
  })

  it("Title Cases an unknown one", () => {
    expect(providerLabel("acme")).toBe("Acme")
    expect(providerLabel("my-gateway")).toBe("My Gateway")
    expect(providerLabel("local_llm")).toBe("Local Llm")
  })
})

describe("splitProviderModel", () => {
  it("splits on the first slash only", () => {
    expect(splitProviderModel("mistral/zai-glm-5-3")).toEqual({
      provider: "mistral",
      id: "zai-glm-5-3",
    })
    expect(
      splitProviderModel("fireworks/accounts/fireworks/models/glm-5p3")
    ).toEqual({
      provider: "fireworks",
      id: "accounts/fireworks/models/glm-5p3",
    })
    expect(splitProviderModel("inco/glm-5.3:fast")).toEqual({
      provider: "inco",
      id: "glm-5.3:fast",
    })
  })

  it("is null without a provider or an id", () => {
    expect(splitProviderModel("claude-opus-5-5")).toBeNull()
    expect(splitProviderModel("/glm")).toBeNull()
    expect(splitProviderModel("mistral/")).toBeNull()
    expect(splitProviderModel("")).toBeNull()
  })
})

describe("providerModelName", () => {
  it("takes pi-acp's provider prefix off the name", () => {
    expect(providerModelName("mistral/zai-glm-5-3", "mistral/GLM 5.3")).toEqual(
      { model: "GLM 5.3", provider: "Mistral" }
    )
  })

  it("drops a trailing (Provider) that repeats the provider", () => {
    expect(
      providerModelName("baseten/zai-org/GLM-5.3", "baseten/GLM 5.3 (BaseTen)")
    ).toEqual({ model: "GLM 5.3", provider: "BaseTen" })
    expect(
      providerModelName("friendliai/zai-org/GLM-5.3", "GLM-5.3 (FriendliAI)")
    ).toEqual({ model: "GLM-5.3", provider: "FriendliAI" })
    expect(
      providerModelName("inco/glm-5.3:fast", "inco/GLM 5.3 FAST (Inco)")
    ).toEqual({ model: "GLM 5.3 FAST", provider: "Inco" })
    // A longer spelling of the same provider.
    expect(
      providerModelName(
        "fireworks/accounts/fireworks/models/glm-5p3",
        "GLM 5.3 (Fireworks AI)"
      )
    ).toEqual({ model: "GLM 5.3", provider: "Fireworks" })
  })

  it("keeps a parenthesis that is not the provider", () => {
    expect(providerModelName("inco/glm-5.3:fast", "GLM 5.3 (fast)")).toEqual({
      model: "GLM 5.3 (fast)",
      provider: "Inco",
    })
    expect(providerModelName("zai/glm-5.3", "GLM 5.3 (preview)")).toEqual({
      model: "GLM 5.3 (preview)",
      provider: "Z.ai",
    })
  })

  it("falls back to the model id with no name", () => {
    expect(providerModelName("mistral/zai-glm-5-3")).toEqual({
      model: "zai-glm-5-3",
      provider: "Mistral",
    })
    expect(providerModelName("baseten/zai-org/GLM-5.3", "  ")).toEqual({
      model: "zai-org/GLM-5.3",
      provider: "BaseTen",
    })
  })

  it("is null for a value with no provider", () => {
    expect(providerModelName("claude-opus-5-5", "Opus 5.5")).toBeNull()
  })

  it("formats as Name · Provider", () => {
    expect(formatProviderModel({ model: "GLM 5.3", provider: "Mistral" })).toBe(
      "GLM 5.3 · Mistral"
    )
  })
})

describe("withProviderLabels", () => {
  it("spells each provider header and strips the provider from its rows", () => {
    const groups: ModelOptionGroup[] = [
      {
        key: "mistral",
        name: "mistral",
        options: [opt("mistral/zai-glm-5-3", "GLM 5.3")],
      },
      {
        key: "baseten",
        name: "baseten",
        options: [
          opt("baseten/zai-org/GLM-5.3", "GLM 5.3 (BaseTen)"),
          opt("baseten/zai-org/GLM-5.3-Fast", "GLM 5.3 Fast (BaseTen)"),
        ],
      },
    ]
    const labelled = withProviderLabels(groups)
    expect(labelled.map((g) => g.name)).toEqual(["Mistral", "BaseTen"])
    expect(labelled[1].options.map((o) => o.name)).toEqual([
      "GLM 5.3",
      "GLM 5.3 Fast",
    ])
    // Values are untouched.
    expect(labelled[1].options.map((o) => o.value)).toEqual([
      "baseten/zai-org/GLM-5.3",
      "baseten/zai-org/GLM-5.3-Fast",
    ])
  })

  it("leaves a headerless bucket of unprefixed values alone", () => {
    const groups: ModelOptionGroup[] = [
      {
        key: "__ungrouped__",
        name: null,
        options: [opt("default", "Default")],
      },
    ]
    expect(withProviderLabels(groups)).toEqual(groups)
  })

  it("names a single flat group's provider when every row shares it", () => {
    const groups: ModelOptionGroup[] = [
      {
        key: "__all__",
        name: null,
        options: [opt("inco/glm-5.3", "inco/GLM 5.3 (Inco)")],
      },
    ]
    const [group] = withProviderLabels(groups)
    expect(group.name).toBe("Inco")
    expect(group.options[0].name).toBe("GLM 5.3")
  })
})

describe("resolveProviderModelValue", () => {
  const known = new Map([
    ["mistral/zai-glm-5-3", "mistral/GLM 5.3"],
    ["baseten/zai-org/GLM-5.3", "baseten/GLM 5.3 (BaseTen)"],
    ["friendliai/zai-org/GLM-5.3", "friendliai/GLM-5.3 (FriendliAI)"],
    ["inco/glm-5.3:fast", "inco/GLM 5.3 FAST (Inco)"],
  ])

  it("takes a selector value naming the recorded id under a provider", () => {
    expect(
      resolveProviderModelValue("zai-org/GLM-5.3", known, [
        null,
        "friendliai/zai-org/GLM-5.3",
      ])
    ).toBe("friendliai/zai-org/GLM-5.3")
  })

  it("takes a selector value that is the recorded value itself", () => {
    expect(
      resolveProviderModelValue("mistral/zai-glm-5-3", null, [
        "mistral/zai-glm-5-3",
      ])
    ).toBe("mistral/zai-glm-5-3")
  })

  it("ignores a selector value for another model", () => {
    expect(
      resolveProviderModelValue("zai-glm-5-3", known, ["inco/glm-5.3:fast"])
    ).toBe("mistral/zai-glm-5-3")
  })

  it("accepts a full value the agent lists", () => {
    expect(resolveProviderModelValue("baseten/zai-org/GLM-5.3", known)).toBe(
      "baseten/zai-org/GLM-5.3"
    )
  })

  it("finds the one provider listing a bare id", () => {
    expect(resolveProviderModelValue("zai-glm-5-3", known)).toBe(
      "mistral/zai-glm-5-3"
    )
    expect(resolveProviderModelValue("glm-5.3:fast", known)).toBe(
      "inco/glm-5.3:fast"
    )
  })

  it("does not guess between two providers listing the same id", () => {
    expect(resolveProviderModelValue("zai-org/GLM-5.3", known)).toBeNull()
  })

  it("is null for an id nothing lists", () => {
    expect(resolveProviderModelValue("gpt-6.2-sol", known)).toBeNull()
    expect(resolveProviderModelValue("zai-glm-5-3", null)).toBeNull()
    expect(resolveProviderModelValue("  ", known)).toBeNull()
  })
})

describe("resolveModelDisplay", () => {
  const piKnown = new Map([
    ["mistral/zai-glm-5-3", "mistral/GLM 5.3"],
    ["baseten/zai-org/GLM-5.3", "baseten/GLM 5.3 (BaseTen)"],
    ["friendliai/zai-org/GLM-5.3", "friendliai/GLM-5.3 (FriendliAI)"],
  ])

  it("names the provider of a Pi model", () => {
    expect(resolveModelDisplay("pi", piKnown, "mistral/zai-glm-5-3")).toBe(
      "GLM 5.3 · Mistral"
    )
    expect(resolveModelDisplay("pi", piKnown, "zai-glm-5-3")).toBe(
      "GLM 5.3 · Mistral"
    )
    expect(
      resolveModelDisplay("pi", piKnown, "zai-org/GLM-5.3", [
        "baseten/zai-org/GLM-5.3",
      ])
    ).toBe("GLM 5.3 · BaseTen")
  })

  it("names the provider from the selector before the agent listed it", () => {
    expect(
      resolveModelDisplay("pi", null, "zai-glm-5-3", ["mistral/zai-glm-5-3"])
    ).toBe("zai-glm-5-3 · Mistral")
  })

  it("shows the recorded id when the provider cannot be told", () => {
    expect(resolveModelDisplay("pi", piKnown, "zai-org/GLM-5.3")).toBe(
      "zai-org/GLM-5.3"
    )
  })

  it("keeps every other agent's display, slashes and all", () => {
    const openCode = new Map([["anthropic/claude-x", "Anthropic/Claude X"]])
    expect(
      resolveModelDisplay("open_code", openCode, "anthropic/claude-x")
    ).toBe("Anthropic/Claude X")
    expect(
      resolveModelDisplay("open_code", openCode, "openai/gpt-6", [
        "openai/gpt-6",
      ])
    ).toBe("openai/gpt-6")
    expect(resolveModelDisplay("claude_code", null, "claude-opus-5-5")).toBe(
      "claude-opus-5-5"
    )
    const qoder = new Map([["qfmodel", "Qwen3.8-Flash"]])
    expect(resolveModelDisplay("qoder", qoder, "qfmodel")).toBe("Qwen3.8-Flash")
  })

  it("is null for no model", () => {
    expect(resolveModelDisplay("pi", piKnown, null)).toBeNull()
    expect(resolveModelDisplay("pi", piKnown, "")).toBeNull()
  })
})
