/**
 * What "Same on all my servers" can carry, and how the Settings page groups
 * it. Section ids are the wire names of `apply_synced_settings`
 * (`src-tauri/.../commands/settings_sync.rs`); a group is one switch on the
 * page.
 *
 * Only settings that are the user's own travel. Left out on purpose, because
 * each belongs to the machine it runs on: the built-in browser and computer
 * use (they drive that machine's browser and screen), create-from-chat (it
 * writes that server's automations and task board), delegation (its agent
 * defaults name agents installed there), iPhone push (that server's device
 * registrations), and window, terminal and rendering preferences.
 */

export const SYNC_SECTIONS = [
  "feedback",
  "question",
  "session_info",
  "prompt_suggestions",
  "talk",
  "dictation",
] as const

export type SyncSectionId = (typeof SYNC_SECTIONS)[number]

export type SyncGroupId =
  | "agentTools"
  | "dictation"
  | "promptSuggestions"
  | "talk"

export const SYNC_GROUPS: readonly SyncGroupId[] = [
  "agentTools",
  "dictation",
  "promptSuggestions",
  "talk",
]

/** The sections one switch covers. In the agent tools panel only the three
 *  conversation tools travel; its browser, computer and create-from-chat
 *  switches stay per machine. */
export const SYNC_GROUP_SECTIONS: Record<
  SyncGroupId,
  readonly SyncSectionId[]
> = {
  agentTools: ["feedback", "question", "session_info"],
  dictation: ["dictation"],
  promptSuggestions: ["prompt_suggestions"],
  talk: ["talk"],
}

export function isSyncSection(value: unknown): value is SyncSectionId {
  return (
    typeof value === "string" &&
    (SYNC_SECTIONS as readonly string[]).includes(value)
  )
}

export function groupOfSection(section: SyncSectionId): SyncGroupId {
  const group = SYNC_GROUPS.find((g) =>
    SYNC_GROUP_SECTIONS[g].includes(section)
  )
  // Every section is in exactly one group (sections.test.ts).
  return group as SyncGroupId
}

/** What a push does with the dictation provider key (Rust
 *  `DictationKeyAction`). */
export type DictationKeyAction = "skip" | "copy" | "remove"
