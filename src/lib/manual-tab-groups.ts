import type { CSSProperties } from "react"

/**
 * Tab groups the user makes, like a browser's: a name (optional), a color
 * from a small palette, and a folded state. The strip shows a group as a
 * colored chip ahead of its tabs; a click on the chip folds the group.
 *
 * Not to be confused with the strip's automatic grouping (`TabGroupBy`, by
 * work folder or status) or with the workspace's split groups (`groupLayout`,
 * the panes side by side). These groups are shown while automatic grouping is
 * off; with it on, the automatic groups are what the strip shows and these
 * wait, untouched, until it is turned off again.
 *
 * A group is a set of tabs (membership by tab id). The tabs keep their place
 * in the manual order, and the strip keeps a group's tabs together: they show
 * where its first tab is (see `arrangeTabs`). Every write that moves tabs
 * keeps them together in the manual order too, so the order other clients
 * see (they know nothing of the groups) reads the same.
 *
 * Device-local, stored per server by restart-stable tab id, like split tabs.
 * Pure: the tab store, the strip and the arrangement share these rules.
 */

/** Chrome's tab group colors, in its order. */
export const MANUAL_GROUP_COLORS = [
  "grey",
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange",
] as const
export type ManualGroupColor = (typeof MANUAL_GROUP_COLORS)[number]

/** Each color's tone on a light and on a dark background. */
const COLOR_TONES: Record<ManualGroupColor, { light: string; dark: string }> = {
  grey: { light: "#5f6368", dark: "#dadce0" },
  blue: { light: "#1a73e8", dark: "#8ab4f8" },
  red: { light: "#d93025", dark: "#f28b82" },
  yellow: { light: "#e37400", dark: "#fdd663" },
  green: { light: "#188038", dark: "#81c995" },
  pink: { light: "#d01884", dark: "#ff8bcb" },
  purple: { light: "#9334e6", dark: "#d7aefb" },
  cyan: { light: "#007b83", dark: "#78d9ec" },
  orange: { light: "#c26401", dark: "#fcad70" },
}

const tintCache = new Map<ManualGroupColor, CSSProperties>()

/**
 * The tint vars a group's chip and its tabs' color line read (the same pair
 * `folder-title-tint` resolves for light and dark). The same object for a
 * color every time, so memoized tabs keep their props.
 */
export function manualGroupTintVars(color: ManualGroupColor): CSSProperties {
  const known = tintCache.get(color)
  if (known) return known
  const tone = COLOR_TONES[color] ?? COLOR_TONES.grey
  const vars = {
    "--folder-title-light": tone.light,
    "--folder-title-dark": tone.dark,
  } as CSSProperties
  tintCache.set(color, vars)
  return vars
}

export function isManualGroupColor(value: unknown): value is ManualGroupColor {
  return (
    typeof value === "string" &&
    (MANUAL_GROUP_COLORS as readonly string[]).includes(value)
  )
}

export interface ManualTabGroup {
  id: string
  /** Empty: no name; the chip then shows only its color. */
  name: string
  color: ManualGroupColor
  /** Folded to its chip (the tab in use stays shown beside it). */
  collapsed: boolean
}

export interface ManualTabGroups {
  groups: Readonly<Record<string, ManualTabGroup>>
  /** Tab id → group id. A split tab's two panes are both listed, in the
   *  first pane's group (see `normalizeManualGroups`). */
  members: Readonly<Record<string, string>>
}

export const NO_MANUAL_GROUPS: ManualTabGroups = Object.freeze({
  groups: Object.freeze({}),
  members: Object.freeze({}),
}) as ManualTabGroups

export function newManualGroupId(): string {
  return `tg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** The group `tabId` is in, or null. */
export function manualGroupOf(
  state: ManualTabGroups,
  tabId: string | null | undefined
): ManualTabGroup | null {
  if (tabId == null) return null
  const id = state.members[tabId]
  return id != null ? (state.groups[id] ?? null) : null
}

/** The color a new group gets: the palette's first among the least used, so
 *  groups made one after another are told apart. */
export function nextManualGroupColor(state: ManualTabGroups): ManualGroupColor {
  const uses = new Map<ManualGroupColor, number>(
    MANUAL_GROUP_COLORS.map((color) => [color, 0])
  )
  for (const group of Object.values(state.groups)) {
    uses.set(group.color, (uses.get(group.color) ?? 0) + 1)
  }
  let best: ManualGroupColor = MANUAL_GROUP_COLORS[0]
  for (const color of MANUAL_GROUP_COLORS) {
    if (uses.get(color)! < uses.get(best)!) best = color
  }
  return best
}

/** A new group holding `tabIds` (taken out of any group they were in). */
export function withNewManualGroup(
  state: ManualTabGroups,
  group: ManualTabGroup,
  tabIds: readonly string[]
): ManualTabGroups {
  const members = { ...state.members }
  for (const tabId of tabIds) members[tabId] = group.id
  return dropEmptyGroups({
    groups: { ...state.groups, [group.id]: group },
    members,
  })
}

/** `tabIds` moved into `groupId` (null: out of every group). The same state
 *  when nothing changes, or when `groupId` names no group. */
export function withTabsInManualGroup(
  state: ManualTabGroups,
  tabIds: readonly string[],
  groupId: string | null
): ManualTabGroups {
  if (groupId != null && !state.groups[groupId]) return state
  let members: Record<string, string> | null = null
  for (const tabId of tabIds) {
    if ((state.members[tabId] ?? null) === groupId) continue
    members = members ?? { ...state.members }
    if (groupId == null) delete members[tabId]
    else members[tabId] = groupId
  }
  if (!members) return state
  return dropEmptyGroups({ groups: state.groups, members })
}

/** Rename, recolor, fold or unfold a group. */
export function withManualGroupPatch(
  state: ManualTabGroups,
  groupId: string,
  patch: Partial<Pick<ManualTabGroup, "name" | "color" | "collapsed">>
): ManualTabGroups {
  const group = state.groups[groupId]
  if (!group) return state
  const next: ManualTabGroup = {
    ...group,
    ...(patch.name != null ? { name: patch.name.trim() } : {}),
    ...(patch.color != null && isManualGroupColor(patch.color)
      ? { color: patch.color }
      : {}),
    ...(patch.collapsed != null ? { collapsed: patch.collapsed } : {}),
  }
  if (
    next.name === group.name &&
    next.color === group.color &&
    next.collapsed === group.collapsed
  ) {
    return state
  }
  return {
    groups: { ...state.groups, [groupId]: next },
    members: state.members,
  }
}

/** "Ungroup": the group goes, its tabs stay where they are. */
export function withoutManualGroup(
  state: ManualTabGroups,
  groupId: string
): ManualTabGroups {
  if (!state.groups[groupId]) return state
  const groups = { ...state.groups }
  delete groups[groupId]
  const members: Record<string, string> = {}
  for (const [tabId, id] of Object.entries(state.members)) {
    if (id !== groupId) members[tabId] = id
  }
  return { groups, members }
}

/** A tab that took another's place (a replaced preview, a draft that became
 *  a session under a new id) takes its group too. */
export function renameManualGroupMember(
  state: ManualTabGroups,
  from: string,
  to: string
): ManualTabGroups {
  const id = state.members[from]
  if (id == null || from === to) return state
  const members = { ...state.members, [to]: id }
  delete members[from]
  return { groups: state.groups, members }
}

/** The tabs of `groupId`, in `order`. */
export function manualGroupMembers<T extends { id: string }>(
  state: ManualTabGroups,
  groupId: string,
  order: readonly T[]
): T[] {
  return order.filter((tab) => state.members[tab.id] === groupId)
}

function dropEmptyGroups(state: ManualTabGroups): ManualTabGroups {
  const used = new Set(Object.values(state.members))
  let groups: Record<string, ManualTabGroup> | null = null
  for (const id of Object.keys(state.groups)) {
    if (used.has(id)) continue
    groups = groups ?? { ...state.groups }
    delete groups[id]
  }
  let members: Record<string, string> | null = null
  for (const [tabId, id] of Object.entries(state.members)) {
    if (state.groups[id]) continue
    members = members ?? { ...state.members }
    delete members[tabId]
  }
  if (!groups && !members) return state
  return { groups: groups ?? state.groups, members: members ?? state.members }
}

/**
 * The state with everything that cannot stand dropped:
 * - a member that is no longer open;
 * - a pinned member (pinned tabs lead the strip, outside every group, as in a
 *   browser: pinning a grouped tab takes it out of its group);
 * - a split tab's second pane follows its first (`pairs`: first → second), in
 *   or out of a group, so the pair stays one strip entry wherever it goes;
 * - a group left with no member, and a member of no group.
 * The same state back when nothing changed.
 */
export function normalizeManualGroups(
  state: ManualTabGroups,
  options: {
    isOpen?: (tabId: string) => boolean
    isAnchored?: (tabId: string) => boolean
    pairs?: Readonly<Record<string, { partner: string }>>
  } = {}
): ManualTabGroups {
  const { isOpen, isAnchored, pairs } = options
  let members: Record<string, string> | null = null
  const edit = () => (members = members ?? { ...state.members })
  for (const tabId of Object.keys(state.members)) {
    if ((isOpen && !isOpen(tabId)) || (isAnchored && isAnchored(tabId))) {
      delete edit()[tabId]
    }
  }
  if (pairs) {
    for (const [host, pair] of Object.entries(pairs)) {
      const current = members ?? state.members
      const hostGroup = current[host]
      if ((current[pair.partner] ?? undefined) === hostGroup) continue
      if (hostGroup == null) delete edit()[pair.partner]
      else edit()[pair.partner] = hostGroup
    }
  }
  const next = members ? { groups: state.groups, members } : state
  return dropEmptyGroups(next)
}

/**
 * `tabs` (the manual order) with each group's tabs brought together where its
 * first tab is. Tabs of no group keep their order around them. The same array
 * when every group is already together.
 */
export function withManualGroupsTogether<T extends { id: string }>(
  tabs: readonly T[],
  members: Readonly<Record<string, string>>
): readonly T[] {
  const blocks: T[][] = []
  const blockOf = new Map<string, T[]>()
  for (const tab of tabs) {
    const id = members[tab.id]
    if (id == null) {
      blocks.push([tab])
      continue
    }
    const block = blockOf.get(id)
    if (block) {
      block.push(tab)
      continue
    }
    const fresh = [tab]
    blockOf.set(id, fresh)
    blocks.push(fresh)
  }
  const out = blocks.flat()
  return out.every((tab, i) => tab === tabs[i]) ? tabs : out
}

/**
 * Where "Add tab to group" puts the tab: right after the group's last tab, as
 * in a browser. `order` is the manual order (ids); returns the new one, or
 * null when the tab is already there (or the group has no other tab).
 */
export function orderWithTabAtGroupEnd(
  order: readonly string[],
  members: Readonly<Record<string, string>>,
  tabIds: readonly string[],
  groupId: string
): string[] | null {
  const moving = new Set(tabIds)
  const rest = order.filter((id) => !moving.has(id))
  let last = -1
  rest.forEach((id, i) => {
    if (members[id] === groupId) last = i
  })
  if (last < 0) return null
  const moved = order.filter((id) => moving.has(id))
  const next = [...rest.slice(0, last + 1), ...moved, ...rest.slice(last + 1)]
  return next.every((id, i) => id === order[i]) ? null : next
}

/**
 * `order` (the manual order, groups together) with the groups put in the
 * order `groupOrder` names, each taking the place of the one there before;
 * the tabs of no group keep theirs. Groups `groupOrder` leaves out keep
 * theirs too. Null when nothing moves.
 */
export function orderWithGroupsPermuted(
  order: readonly string[],
  members: Readonly<Record<string, string>>,
  groupOrder: readonly string[]
): string[] | null {
  const blocks: { group: string | null; ids: string[] }[] = []
  const byGroup = new Map<string, { group: string | null; ids: string[] }>()
  for (const id of order) {
    const g = members[id]
    if (g == null) {
      blocks.push({ group: null, ids: [id] })
      continue
    }
    const known = byGroup.get(g)
    if (known) {
      known.ids.push(id)
      continue
    }
    const block = { group: g, ids: [id] }
    byGroup.set(g, block)
    blocks.push(block)
  }
  const placed = new Set(groupOrder.filter((g) => byGroup.has(g)))
  const queue = groupOrder.filter((g) => byGroup.has(g))
  const out = blocks.flatMap((block) => {
    if (block.group == null || !placed.has(block.group)) return block.ids
    return byGroup.get(queue.shift()!)!.ids
  })
  return out.every((id, i) => id === order[i]) ? null : out
}

/**
 * "Move group left / right": the group's tabs swap places with the block
 * before (or after) them in `order` (the manual order, groups together): a
 * tab of no group, or a whole other group. `skipLoose`: only other groups
 * count as blocks (a sorted strip shows the groups first and its loose tabs
 * after them, sorted, so only the groups' order can change). Pinned tabs
 * (`isAnchored`) are never passed. Null when there is nothing to swap with.
 */
export function orderWithGroupMoved(
  order: readonly string[],
  members: Readonly<Record<string, string>>,
  groupId: string,
  direction: -1 | 1,
  options: { skipLoose?: boolean; isAnchored?: (id: string) => boolean } = {}
): string[] | null {
  const { skipLoose = false, isAnchored } = options
  // Blocks over the manual order (groups together).
  const blocks: { group: string | null; ids: string[] }[] = []
  const byGroup = new Map<string, { group: string | null; ids: string[] }>()
  for (const id of order) {
    if (isAnchored?.(id)) continue
    const g = members[id]
    if (g == null) {
      blocks.push({ group: null, ids: [id] })
      continue
    }
    const known = byGroup.get(g)
    if (known) {
      known.ids.push(id)
      continue
    }
    const block = { group: g, ids: [id] }
    byGroup.set(g, block)
    blocks.push(block)
  }
  const at = blocks.findIndex((b) => b.group === groupId)
  if (at < 0) return null
  let other = at + direction
  while (
    skipLoose &&
    other >= 0 &&
    other < blocks.length &&
    blocks[other].group == null
  ) {
    other += direction
  }
  if (other < 0 || other >= blocks.length) return null
  const next = [...blocks]
  ;[next[at], next[other]] = [next[other], next[at]]
  // Pinned tabs keep their places ahead of everything.
  const pinned = isAnchored ? order.filter((id) => isAnchored(id)) : []
  const out = [...pinned, ...next.flatMap((b) => b.ids)]
  return out.every((id, i) => id === order[i]) ? null : out
}

// ── Persistence ──────────────────────────────────────────────────────────────

/** Version of the stored record (`workspace:manual-tab-groups:v1:*`). */
export const MANUAL_GROUPS_STORAGE_VERSION = 1

export interface PersistedManualGroup {
  id: string
  name: string
  color: ManualGroupColor
  collapsed: boolean
  /** Its tabs, by restart-stable (canonical) tab id. */
  tabs: string[]
}

export interface PersistedManualGroups {
  v: typeof MANUAL_GROUPS_STORAGE_VERSION
  groups: PersistedManualGroup[]
}

/**
 * The stored record read back, whatever is there: nothing, an unreadable value
 * or another version all read as no groups (the tabs come back as plain tabs
 * either way). A malformed group or tab entry is skipped, and a color this
 * build does not know reads as grey.
 */
export function readPersistedManualGroups(value: unknown): ManualTabGroups {
  if (typeof value !== "object" || value === null) return NO_MANUAL_GROUPS
  const record = value as Record<string, unknown>
  if (record.v !== MANUAL_GROUPS_STORAGE_VERSION) return NO_MANUAL_GROUPS
  if (!Array.isArray(record.groups)) return NO_MANUAL_GROUPS
  const groups: Record<string, ManualTabGroup> = {}
  const members: Record<string, string> = {}
  for (const entry of record.groups) {
    if (typeof entry !== "object" || entry === null) continue
    const e = entry as Record<string, unknown>
    if (typeof e.id !== "string" || e.id.length === 0 || groups[e.id]) continue
    if (!Array.isArray(e.tabs)) continue
    const tabs = e.tabs.filter(
      (id): id is string =>
        typeof id === "string" && id.length > 0 && members[id] == null
    )
    if (tabs.length === 0) continue
    groups[e.id] = {
      id: e.id,
      name: typeof e.name === "string" ? e.name : "",
      color: isManualGroupColor(e.color) ? e.color : "grey",
      collapsed: e.collapsed === true,
    }
    for (const id of tabs) members[id] = e.id
  }
  return Object.keys(groups).length === 0
    ? NO_MANUAL_GROUPS
    : { groups, members }
}

/** The record to store: each group with its tabs by canonical id (`canonical`
 *  returns null for a tab a restart does not bring back, which is left out;
 *  a group left with none is not kept). */
export function persistManualGroups(
  state: ManualTabGroups,
  canonical: (tabId: string) => string | null
): PersistedManualGroups {
  const tabsOf = new Map<string, string[]>()
  for (const [tabId, groupId] of Object.entries(state.members)) {
    const id = canonical(tabId)
    if (id == null) continue
    const list = tabsOf.get(groupId)
    if (list) list.push(id)
    else tabsOf.set(groupId, [id])
  }
  const groups: PersistedManualGroup[] = []
  for (const group of Object.values(state.groups)) {
    const tabs = tabsOf.get(group.id)
    if (!tabs || tabs.length === 0) continue
    groups.push({
      id: group.id,
      name: group.name,
      color: group.color,
      collapsed: group.collapsed,
      tabs,
    })
  }
  return { v: MANUAL_GROUPS_STORAGE_VERSION, groups }
}
