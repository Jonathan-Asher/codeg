import {
  filterModelGroups,
  flattenModelGroups,
  type ModelOptionGroup,
  type ModelOptionRow,
} from "@/lib/model-config-groups"
import { providerLabel } from "@/lib/model-provider"
import type { SessionConfigSelectOptionInfo } from "@/lib/types"

/**
 * A model list split by provider, for the two-pane model picker: providers on
 * one side, the chosen provider's models on the other.
 *
 * Agents that run models through several providers (Pi, OpenCode, Cline,
 * Kilo) list every provider's models in one flat selector, a few hundred rows
 * long. The picker groups them already (`modelListGroups`), but one long list
 * with a header per provider still has to be scrolled end to end. Shown as
 * panes, the provider is picked first and only its models are listed.
 */

/** One provider of a model list, as the provider pane lists it. */
export interface ProviderPane {
  /** The group's key: the `provider/` prefix of its values, or the agent's own
   *  group id. Stable across updates, and what the remembered choice holds. */
  key: string
  /** The provider's name, or `null` for the models that name no provider (the
   *  caller supplies a translated "Other"). */
  label: string | null
  options: SessionConfigSelectOptionInfo[]
}

/**
 * A list needs this many models before it is split by provider: the point at
 * which the composer gives a model list its search box
 * (`SESSION_SETTING_SEARCH_THRESHOLD` + 1). A short list across two providers
 * reads fine as one list under two headers.
 */
export const PROVIDER_PANES_MIN_OPTIONS = 9

/** The name a group is listed by in the provider pane. A header that is just
 *  the value prefix (`anthropic`, when the agent's names carry no provider of
 *  their own) gets the provider's proper spelling ("Anthropic"). */
function paneLabel(group: ModelOptionGroup): string | null {
  if (group.name === null) return null
  if (group.name === group.key) return providerLabel(group.name)
  return group.name
}

/**
 * The providers to show side by side for a model list's groups, or `null` when
 * the list stays one list: fewer than two non-empty groups (one provider, or a
 * flat list), no named group at all, or fewer than
 * {@link PROVIDER_PANES_MIN_OPTIONS} models in total. Group order is kept, so
 * the agent's own order (and the headerless "floating" models first) carries
 * over.
 */
export function providerPanes(
  groups: readonly ModelOptionGroup[]
): ProviderPane[] | null {
  const panes: ProviderPane[] = []
  let total = 0
  for (const group of groups) {
    if (group.options.length === 0) continue
    panes.push({
      key: group.key,
      label: paneLabel(group),
      options: group.options,
    })
    total += group.options.length
  }
  if (panes.length < 2) return null
  if (!panes.some((pane) => pane.label !== null)) return null
  if (total < PROVIDER_PANES_MIN_OPTIONS) return null
  return panes
}

/**
 * The provider the picker opens on: the one serving the current model; else
 * the one last looked at (`remembered`), while it is still listed; else the
 * one serving `fallbackValue` (the agent's own default, where nothing is
 * picked); else the first.
 */
export function initialProviderKey(
  panes: readonly ProviderPane[],
  currentValue: string | null | undefined,
  remembered: string | null | undefined,
  fallbackValue?: string | null
): string {
  const serving = providerKeyOf(panes, currentValue)
  if (serving) return serving
  if (remembered && panes.some((pane) => pane.key === remembered)) {
    return remembered
  }
  return providerKeyOf(panes, fallbackValue) ?? panes[0]?.key ?? ""
}

/** The key of the provider serving `value`, or `null` when none lists it. */
export function providerKeyOf(
  panes: readonly ProviderPane[],
  value: string | null | undefined
): string | null {
  if (!value) return null
  return (
    panes.find((pane) => pane.options.some((o) => o.value === value))?.key ??
    null
  )
}

/** The panes as model groups, each headed by its provider's name (`other` for
 *  the unnamed one), so search matches the provider by name too. */
export function paneGroups(
  panes: readonly ProviderPane[],
  other: string
): ModelOptionGroup[] {
  return panes.map((pane) => ({
    key: pane.key,
    name: pane.label ?? other,
    options: pane.options,
  }))
}

/**
 * The rows the model pane shows: with no query, the browsed provider's models
 * alone (no header — the provider pane names it); with one, every provider's
 * matches under their providers' headers. Row keys are the same in both, so a
 * cursor carries from one to the other.
 */
export function modelPaneRows(
  panes: readonly ProviderPane[],
  browsedKey: string,
  query: string,
  other: string
): ModelOptionRow[] {
  if (query.trim()) {
    return flattenModelGroups(
      filterModelGroups(paneGroups(panes, other), query)
    )
  }
  const pane = panes.find((candidate) => candidate.key === browsedKey)
  if (!pane) return []
  return flattenModelGroups([
    { key: pane.key, name: null, options: pane.options },
  ])
}

/** How many models each provider has: all of them, or with a query, how many
 *  of them match it. */
export function providerCounts(
  panes: readonly ProviderPane[],
  query: string,
  other: string
): Map<string, number> {
  const counts = new Map<string, number>()
  if (!query.trim()) {
    for (const pane of panes) counts.set(pane.key, pane.options.length)
    return counts
  }
  for (const pane of panes) counts.set(pane.key, 0)
  for (const group of filterModelGroups(paneGroups(panes, other), query)) {
    counts.set(group.key, group.options.length)
  }
  return counts
}

// ---------------------------------------------------------------------------
// The provider last looked at, per agent. A view preference of this device
// only (like a remembered panel width), so it lives in localStorage and never
// reaches the server.
// ---------------------------------------------------------------------------

export const PROVIDER_PREF_STORAGE_KEY = "codeg:model-picker-provider:v1"

function readPrefs(): Record<string, string> {
  try {
    const raw = localStorage.getItem(PROVIDER_PREF_STORAGE_KEY)
    if (!raw) return {}
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== "object" || Array.isArray(value)) return {}
    const prefs: Record<string, string> = {}
    for (const [agent, key] of Object.entries(value)) {
      if (typeof key === "string" && key) prefs[agent] = key
    }
    return prefs
  } catch {
    return {}
  }
}

/** The provider last looked at in `agentType`'s model picker, if any. */
export function rememberedProvider(
  agentType: string | null | undefined
): string | null {
  if (!agentType) return null
  return readPrefs()[agentType] ?? null
}

/** Remember `providerKey` as the provider last looked at for `agentType`. */
export function rememberProvider(
  agentType: string | null | undefined,
  providerKey: string
): void {
  if (!agentType || !providerKey) return
  const prefs = readPrefs()
  if (prefs[agentType] === providerKey) return
  prefs[agentType] = providerKey
  try {
    localStorage.setItem(PROVIDER_PREF_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    /* quota / private mode: the picker simply opens on its default */
  }
}
