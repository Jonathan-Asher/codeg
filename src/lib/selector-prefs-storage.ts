"use client"

/**
 * The NEW-CONVERSATION DEFAULT (mode & config option selections) per
 * agentType, in localStorage (codeg#1179). Written only by an explicit pick
 * in a draft (the surfaces decide at pick time); read by new drafts, and once
 * by a legacy conversation that never recorded a selection of its own. Every
 * existing conversation keeps its own selection on its row
 * (`conversation.selector_state`, written by the backend), which the backend
 * replays on connect instead of this default — so picking in one
 * conversation never changes another, and changing the default never changes
 * an existing conversation.
 *
 * Structure hash is stored alongside values — when the saved value no
 * longer exists in the current option set (item renamed / removed) the
 * backend's `set_session_config_option` will reject the application and
 * the stale value is naturally dropped on the next user pick.
 *
 * Preferences are shipped to the backend at `acp_connect` time (see
 * `getSavedPrefsForConnect`) which applies them to the agent BEFORE
 * the initial `session_modes` / `session_config_options` events are
 * emitted. Snapshots, replays, and live events therefore all carry the
 * user-preferred values uniformly — there is no client-side "intercept
 * incoming event and overwrite locally" path.
 */

import { useMemo, useSyncExternalStore } from "react"
import type { SelectorValues } from "@/lib/selector-display"
import type { SessionConfigOptionInfo, SessionModeStateInfo } from "@/lib/types"

const STORAGE_KEY = "codeg:selector-prefs"

// Same-window writers notify here; other windows arrive as `storage` events.
const listeners = new Set<() => void>()

function notifyListeners() {
  for (const listener of listeners) listener()
}

/** Called whenever the saved picks may have changed — in this window or, for
 *  the same storage, in another one. */
export function subscribeSelectorPrefs(listener: () => void): () => void {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === STORAGE_KEY) listener()
  }
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage)
  }
  return () => {
    listeners.delete(listener)
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage)
    }
  }
}

interface SelectorPrefs {
  modeId?: string
  configValues?: Record<string, string>
}

type AllPrefs = Record<string, SelectorPrefs>

function readAll(): AllPrefs {
  if (typeof window === "undefined") return {}
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw ? (JSON.parse(raw) as AllPrefs) : {}
  } catch {
    return {}
  }
}

function writeAll(all: AllPrefs) {
  if (typeof window === "undefined") return
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all))
  } catch {
    /* ignore */
  }
  notifyListeners()
}

/**
 * Built-in agent types that took over a custom agent, mapped to the custom
 * agent's id. The database migration that retired it
 * (`m20261015_000001_kiro_builtin_agent`) cannot reach this device-local
 * store, so until the built-in has picks of its own it starts from the custom
 * agent's: both ran the same `kiro-cli acp`, so its saved agent (the mode) is
 * one the built-in offers too.
 */
const RETIRED_CUSTOM_AGENTS = new Map([["kiro", "custom:kiro-cli"]])

function prefsOf(all: AllPrefs, agentType: string): SelectorPrefs | undefined {
  const own = all[agentType]
  if (own) return own
  const retired = RETIRED_CUSTOM_AGENTS.get(agentType)
  return retired ? all[retired] : undefined
}

function updatePrefs(
  agentType: string,
  fn: (prefs: SelectorPrefs) => SelectorPrefs
) {
  const all = readAll()
  const existing = prefsOf(all, agentType)
  // Re-project onto the current schema so legacy fields (`modesHash` /
  // `configHash` from before the backend took ownership of preference
  // application) don't survive across writes. Without this an upgrade
  // user's first save would re-persist the stale hash bytes forever.
  const normalized: SelectorPrefs = {
    modeId: existing?.modeId,
    configValues: existing?.configValues,
  }
  all[agentType] = fn(normalized)
  writeAll(all)
}

/**
 * cursor-agent's model-parameter vocabulary, as it appeared inside the
 * stringified variants its old picker used.
 *
 * The match below keys on these NAMES, not merely on a `key=value` shape,
 * because healing runs for every agent (see [`healLegacyValues`]) and some
 * agents accept arbitrary model ids: OpenCode builds its selector values as
 * `<provider>/<modelId>` straight from the user's own config, so
 * `mygw/llama[quant=q4]` is a perfectly legitimate id that a shape-only match
 * would truncate on every reconnect.
 */
const CURSOR_VARIANT_KEYS = new Set(["thinking", "context", "effort", "fast"])

/**
 * Heal a `model` preference saved before codeg opted into cursor-agent's
 * parameterized model picker.
 *
 * That older surface identified a model by a stringified variant —
 * `claude-opus-5[thinking=true,context=300k,effort=high,fast=false]` — and the
 * agent now rejects anything but the bare base id, so the saved value would
 * fail to apply on every connect (logged and skipped, i.e. the user silently
 * keeps landing on whatever model Cursor felt like). The base is the prefix
 * before the bracket, which is exactly what the new surface wants; the
 * parameters inside it are re-offered as their own selectors.
 *
 * Matched on the VALUE rather than on the agent id. Scoping this to
 * `agentType === "cursor"` would strand every CUSTOM agent that wraps the same
 * `cursor-agent … acp` binary: the capability gate that turns the new picker on
 * keys on the resolved launch recipe, not on the built-in identity, so those
 * agents get the new surface and carry the very same stale preference under a
 * user-chosen id this module cannot enumerate. Running for everyone is only
 * safe because the match demands cursor's own parameter names — see
 * [`CURSOR_VARIANT_KEYS`].
 */
function healLegacyValues(
  values: Record<string, string>
): Record<string, string> {
  const model = values.model
  if (typeof model !== "string" || !model.endsWith("]")) return values
  // `<= 0` also rejects a leading bracket, which would heal to an empty model.
  const open = model.lastIndexOf("[")
  if (open <= 0) return values
  // Every cursor id is a flat slug — `composer-2.5`, `claude-opus-5-thinking-
  // max-fast`. A namespaced id belongs to somebody else (OpenCode's values are
  // `<provider>/<modelId>`, and the model half comes from the user's own
  // config, so it may legitimately end in anything at all).
  if (model.slice(0, open).includes("/")) return values
  const isVariantSuffix = model
    .slice(open + 1, -1)
    .split(",")
    .every((param) => {
      const eq = param.indexOf("=")
      return eq > 0 && CURSOR_VARIANT_KEYS.has(param.slice(0, eq))
    })
  if (!isVariantSuffix) return values
  return { ...values, model: model.slice(0, open) }
}

// ── Read ──

/** Read saved mode id for an agent (no validation, just the raw value). */
export function getSavedModeId(agentType: string): string | null {
  return prefsOf(readAll(), agentType)?.modeId ?? null
}

/**
 * Read all saved preferences for an agent. Returned shape mirrors what
 * the backend `acp_connect` command accepts (`preferred_mode_id` +
 * `preferred_config_values`). Null/empty fields are normalized so the
 * call site can pass the result through unchanged.
 *
 * The backend applies these on the freshly-attached session before any
 * `session_modes` / `session_config_options` event is emitted, so the
 * frontend never needs to "intercept event and overwrite, then sync back".
 */
export function getSavedPrefsForConnect(
  agentType: string,
  /** The surface connecting: a one-off selection registered for it
   *  ({@link setConnectSelection}) is laid over the saved default. */
  contextKey?: string
): {
  modeId: string | null
  configValues: Record<string, string> | null
} {
  const prefs = prefsOf(readAll(), agentType)
  const saved =
    prefs?.configValues && Object.keys(prefs.configValues).length > 0
      ? healLegacyValues(prefs.configValues)
      : null
  const own = contextKey != null ? connectSelections.get(contextKey) : null
  const configValues =
    own && own.agentType === agentType
      ? { ...saved, ...own.configValues }
      : saved
  return {
    modeId: prefs?.modeId ?? null,
    configValues,
  }
}

/**
 * The per-agent picks a brand-new chat of `agentType` starts from, kept
 * current as they change (a pick in another tab moves them), or `null` when
 * nothing is saved or `enabled` is false. Stable identity while unchanged.
 */
export function useSavedSelectorPrefs(
  agentType: string,
  enabled: boolean
): {
  modeId: string | null
  configValues: Record<string, string> | null
} | null {
  const raw = useSyncExternalStore(
    subscribeSelectorPrefs,
    () => (enabled ? JSON.stringify(getSavedPrefsForConnect(agentType)) : null),
    () => null
  )
  return useMemo(() => {
    if (raw === null) return null
    const prefs = JSON.parse(raw) as ReturnType<typeof getSavedPrefsForConnect>
    return prefs.modeId || prefs.configValues ? prefs : null
  }, [raw])
}

// ── One-off connect selections (memory only) ──

/**
 * Config selections a surface's FIRST connect starts from instead of the saved
 * default, keyed by its connection key — never persisted, and never written to
 * the default. The selection bubble's ask composer picks the new
 * conversation's model and options before any connection exists; registering
 * them here lets `acp_connect` apply them on the session it creates, the same
 * atomic way it applies the default (no "default first, then switch" flicker,
 * no set racing the first send).
 *
 * Laid over the default rather than replacing it: an option the pick leaves
 * out still starts from the saved value. Ignored for any other agent than the
 * one it was picked for, and harmless after the conversation exists — the
 * backend replays the row's own stored selection over it from then on.
 */
const connectSelections = new Map<
  string,
  { agentType: string; configValues: Record<string, string> }
>()

export function setConnectSelection(
  contextKey: string,
  agentType: string,
  configValues: Record<string, string>
) {
  if (Object.keys(configValues).length === 0) {
    connectSelections.delete(contextKey)
    return
  }
  connectSelections.set(contextKey, { agentType, configValues })
}

export function clearConnectSelection(contextKey: string) {
  connectSelections.delete(contextKey)
}

// ── Save (user actions only) ──

export function saveModePreference(
  agentType: string,
  modes: SessionModeStateInfo
) {
  updatePrefs(agentType, (prefs) => ({
    ...prefs,
    modeId: modes.current_mode_id,
  }))
}

/**
 * A pick that belongs to the one session it was made in and never becomes a
 * new chat's default: Grok's permission mode (`mode`). A new Grok session
 * starts in the mode its Grok settings launch it in; a picked mode stays with
 * its conversation (the backend records it there and re-applies it on
 * resume), and a pick made in a new chat before its session is ready still
 * reaches that session as a pending pick. The backend also drops it from a
 * new session's connect, for clients that still save it, and records it on a
 * conversation only once it is picked there.
 *
 * For the same reason "Continue in another agent" does not offer it (its
 * picks reach the new session only as saved per-agent picks), and the task
 * and automation editors save it only when it is picked in them.
 */
export function isSessionOnlyConfigOption(
  agentType: string,
  configId: string
): boolean {
  return agentType === "grok" && configId === "mode"
}

/**
 * A VALUE that belongs to the one session it was picked in, of an option whose
 * other values are ordinary per-agent picks: Google Antigravity's Bypass
 * permissions (`mode`), which codeg applies by restarting that session's agent
 * with `--dangerously-skip-permissions` (`acp::antigravity_bypass`). The
 * backend records it on the conversation and keeps it out of a new session's
 * connect; picking it never makes it the next chat's default, and choosing
 * another mode still does.
 */
export function isSessionOnlyConfigValue(
  agentType: string,
  configId: string,
  valueId: string
): boolean {
  return (
    agentType === "antigravity" &&
    configId === "mode" &&
    (valueId === "bypassPermissions" || valueId === "yolo")
  )
}

/** `options` without the rows {@link isSessionOnlyConfigValue} names, for a
 *  surface whose picks only ever become per-agent defaults. Unchanged options
 *  keep their identity. */
export function withoutSessionOnlyValues(
  agentType: string,
  options: SessionConfigOptionInfo[]
): SessionConfigOptionInfo[] {
  let changed = false
  const next = options.map((option) => {
    const kind = option.kind
    if (kind.type !== "select") return option
    const keep = (row: { value: string }) =>
      !isSessionOnlyConfigValue(agentType, option.id, row.value)
    const rows = kind.options.filter(keep)
    const groups = kind.groups.map((group) => {
      const groupRows = group.options.filter(keep)
      return groupRows.length === group.options.length
        ? group
        : { ...group, options: groupRows }
    })
    if (
      rows.length === kind.options.length &&
      groups.every((group, i) => group === kind.groups[i])
    ) {
      return option
    }
    changed = true
    return { ...option, kind: { ...kind, options: rows, groups } }
  })
  return changed ? next : options
}

/** The `--permission-mode` ids codeg launches Grok with; anything else in the
 *  Grok settings launches it without one, in Ask (`default`). */
const GROK_LAUNCH_PERMISSION_MODES: ReadonlySet<string> = new Set([
  "auto",
  "bypassPermissions",
  "acceptEdits",
  "plan",
  "dontAsk",
])

/**
 * What every session that never picked a session-only option runs with, as a
 * selector layer: Grok's permission mode is the one its Grok settings
 * (`[ui].permission_mode`, passed as `grokPermissionMode`) launch grok in —
 * the mode a new chat starts in and a chat that never picked one comes back
 * in. The backend's `GrokLaunchMode::initial_value` makes the same call, from
 * the same settings, for the selector it builds.
 *
 * `null` (nothing claimed) while `grokPermissionMode` is `undefined` — the
 * agent list has not loaded — and for every other agent.
 */
export function sessionOnlyDefaults(
  agentType: string,
  grokPermissionMode: string | null | undefined
): SelectorValues | null {
  if (agentType !== "grok" || grokPermissionMode === undefined) return null
  const mode =
    grokPermissionMode && GROK_LAUNCH_PERMISSION_MODES.has(grokPermissionMode)
      ? grokPermissionMode
      : "default"
  return { modeId: null, configValues: { mode } }
}

export function saveConfigPreference(
  agentType: string,
  configId: string,
  valueId: string
) {
  if (isSessionOnlyConfigOption(agentType, configId)) return
  if (isSessionOnlyConfigValue(agentType, configId, valueId)) return
  updatePrefs(agentType, (prefs) => ({
    ...prefs,
    configValues: { ...prefs.configValues, [configId]: valueId },
  }))
}
