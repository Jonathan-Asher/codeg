import type { ModelOptionGroup } from "@/lib/model-config-groups"
import type { AgentType } from "@/lib/types"

/**
 * The provider a model is served by, for an agent that runs one model through
 * several providers.
 *
 * Pi is that agent: pi-acp names every model `provider/model-id`
 * (`mistral/zai-glm-5-3`, `baseten/zai-org/GLM-5.3`) and every display name
 * `provider/Name`, and the same model is commonly configured under several
 * providers. Once the picker strips the shared `provider/` from each row, four
 * GLM 5.3 rows read "GLM 5.3" and the composer chip cannot say which one a
 * session runs on. These helpers put the provider back as "GLM 5.3 · Mistral".
 *
 * Only Pi: OpenCode ids carry a `provider/` prefix too, but other agents keep
 * their own display, and a value's leading segment is not a provider in
 * general — Pi's own transcripts record the bare id, which can hold a slash of
 * its own (`zai-org/GLM-5.3`, `accounts/fireworks/models/glm-5p3`).
 */

/** Whether `agentType` names its models `provider/model-id`, so the provider is
 *  shown beside the model. */
export function agentShowsModelProvider(
  agentType: AgentType | null | undefined
): boolean {
  return agentType === "pi"
}

/** Providers whose names are not plain Title Case, keyed by Pi's provider id. */
const KNOWN_PROVIDER_LABELS: ReadonlyMap<string, string> = new Map([
  ["mistral", "Mistral"],
  ["fireworks", "Fireworks"],
  ["baseten", "BaseTen"],
  ["friendliai", "FriendliAI"],
  ["inco", "Inco"],
  ["zai", "Z.ai"],
  ["openrouter", "OpenRouter"],
  ["groq", "Groq"],
  ["together", "Together"],
  ["deepinfra", "DeepInfra"],
  ["cerebras", "Cerebras"],
  ["openai", "OpenAI"],
  ["openai-codex", "OpenAI Codex"],
  ["azure-openai", "Azure OpenAI"],
  ["xai", "xAI"],
  ["deepseek", "DeepSeek"],
  ["minimax", "MiniMax"],
  ["huggingface", "Hugging Face"],
  ["github-copilot", "GitHub Copilot"],
  ["vercel-ai-gateway", "Vercel AI Gateway"],
])

/**
 * The short name a provider id is shown by: a known provider's own spelling,
 * else the id in Title Case (`my-gateway` → "My Gateway").
 */
export function providerLabel(provider: string): string {
  const id = provider.trim()
  const known = KNOWN_PROVIDER_LABELS.get(id.toLowerCase())
  if (known) return known
  return id
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ")
}

/** A `provider/model-id` value split on its FIRST "/", or `null` when either
 *  side is empty. The id keeps any slashes of its own. */
export function splitProviderModel(
  value: string
): { provider: string; id: string } | null {
  const trimmed = value.trim()
  const at = trimmed.indexOf("/")
  if (at <= 0) return null
  const provider = trimmed.slice(0, at).trim()
  const id = trimmed.slice(at + 1).trim()
  if (!provider || !id) return null
  return { provider, id }
}

/** Lowercase letters and digits only, so "Friendli AI", "friendli-ai" and
 *  "FriendliAI" compare equal. */
function squash(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "")
}

// A trailing "(...)" on a display name, with the text before it.
const TRAILING_PARENS = /^(.*\S)\s*\(([^()]+)\)\s*$/

/** Whether a name's trailing "(X)" names `provider`: the same letters, or one
 *  a prefix of the other ("Fireworks AI" for `fireworks`), never a two-letter
 *  stub. */
function namesProvider(text: string, provider: string): boolean {
  const a = squash(text)
  const b = squash(provider)
  if (!a || !b) return false
  if (a === b) return true
  const [short, long] = a.length < b.length ? [a, b] : [b, a]
  return short.length >= 4 && long.startsWith(short)
}

/** The model and its provider, ready to show side by side. */
export interface ProviderModelName {
  model: string
  provider: string
}

/**
 * The model name and provider label for a `provider/model-id` value, or `null`
 * when the value names no provider.
 *
 * `name` is the agent's display name for the value, if known. Pi's `provider/`
 * prefix is taken off it, and so is a trailing "(Provider)" that repeats the
 * provider (custom providers in `models.json` are often named "GLM 5.3
 * (BaseTen)"), so every row reads the same "Name · Provider" way. With no name,
 * the model id stands in.
 */
export function providerModelName(
  value: string,
  name?: string | null
): ProviderModelName | null {
  const split = splitProviderModel(value)
  if (!split) return null
  const provider = providerLabel(split.provider)
  let model = (name ?? "").trim()
  const prefix = `${split.provider.toLowerCase()}/`
  if (model.toLowerCase().startsWith(prefix)) {
    model = model.slice(prefix.length).trim()
  }
  const parens = TRAILING_PARENS.exec(model)
  if (
    parens &&
    (namesProvider(parens[2], split.provider) ||
      namesProvider(parens[2], provider))
  ) {
    model = parens[1].trim()
  }
  return { model: model || split.id, provider }
}

/** "GLM 5.3 · Mistral". */
export function formatProviderModel({
  model,
  provider,
}: ProviderModelName): string {
  return `${model} · ${provider}`
}

/**
 * A model picker's groups with each provider's header spelled by
 * {@link providerLabel} and each row named without the provider it sits under.
 * A group whose rows span several providers (or name none) keeps its header.
 * Values are never changed.
 */
export function withProviderLabels(
  groups: ModelOptionGroup[]
): ModelOptionGroup[] {
  return groups.map((group) => {
    const providers = new Set<string>()
    const options = group.options.map((option) => {
      const split = splitProviderModel(option.value)
      providers.add(split ? split.provider : "")
      const parts = providerModelName(option.value, option.name)
      return parts && parts.model !== option.name
        ? { ...option, name: parts.model }
        : option
    })
    const [only] = providers
    const name = providers.size === 1 && only ? providerLabel(only) : group.name
    return { ...group, name, options }
  })
}

/**
 * The full `provider/model-id` value a recorded model stands for, or `null`
 * when that cannot be told.
 *
 * Pi's transcripts record the bare model id (`zai-glm-5-3`), while its model
 * selector and the conversation's stored selector state hold the full value.
 * So, in order:
 *   1. a selector value (`selectorValues`: the live selector, the stored
 *      state) that is `model` itself, or `model` under a provider;
 *   2. `model` itself, when it is a value the agent lists (`known`);
 *   3. the one listed value that is `model` under a provider. The same id under
 *      two providers (BaseTen's and FriendliAI's `zai-org/GLM-5.3`) is
 *      ambiguous, and stays unresolved rather than guessed.
 */
export function resolveProviderModelValue(
  model: string,
  known: ReadonlyMap<string, string> | null | undefined,
  selectorValues: readonly (string | null | undefined)[] = []
): string | null {
  const recorded = model.trim()
  if (!recorded) return null
  for (const raw of selectorValues) {
    const value = raw?.trim()
    if (!value) continue
    const split = splitProviderModel(value)
    if (!split) continue
    if (value === recorded || split.id === recorded) return value
  }
  if (!known) return null
  if (known.has(recorded) && splitProviderModel(recorded)) return recorded
  let match: string | null = null
  for (const value of known.keys()) {
    if (splitProviderModel(value)?.id !== recorded) continue
    if (match !== null) return null
    match = value
  }
  return match
}

/**
 * What a surface shows for a model this agent recorded: for an agent that
 * names providers, "Name · Provider" when the provider can be told; otherwise
 * the agent's own name for the id (`known`), else the id. `null` for no model.
 */
export function resolveModelDisplay(
  agentType: AgentType | null | undefined,
  known: ReadonlyMap<string, string> | null | undefined,
  model: string | null | undefined,
  selectorValues: readonly (string | null | undefined)[] = []
): string | null {
  if (!model) return null
  if (agentShowsModelProvider(agentType)) {
    const value = resolveProviderModelValue(model, known, selectorValues)
    const parts = value ? providerModelName(value, known?.get(value)) : null
    if (parts) return formatProviderModel(parts)
  }
  return known?.get(model) ?? model
}
