/**
 * Per-session archive (`conversation.archived_at`). Archiving is
 * presentational and codeg-only: an archived session leaves its folder's
 * normal sidebar list (each list shows it under a collapsed "Archived" row
 * instead), its tabs close, and its pin goes, but it keeps running if it runs
 * and a session waiting on the user still says so. Search and `codeg://`
 * links still find and open it.
 */

import type { DbConversationSummary } from "@/lib/types"

/** Whether the session is archived. A summary from a server that predates
 *  the field carries no `archived_at` and is never archived. */
export function isConversationArchived(
  conversation: Pick<DbConversationSummary, "archived_at">
): boolean {
  return conversation.archived_at != null
}

/** The `archived_at` stamp in milliseconds, 0 when absent or unreadable. */
function archivedTime(conversation: DbConversationSummary): number {
  if (!conversation.archived_at) return 0
  const t = Date.parse(conversation.archived_at)
  return Number.isNaN(t) ? 0 : t
}

/** The order an "Archived" list shows its sessions in: the most recently
 *  archived first (what was just put away is the likeliest to be fetched
 *  back), then the newest. */
export function compareByArchivedAtDesc(
  a: DbConversationSummary,
  b: DbConversationSummary
): number {
  return (
    archivedTime(b) - archivedTime(a) ||
    Date.parse(b.created_at) - Date.parse(a.created_at) ||
    b.id - a.id
  )
}

/** The fields an archive or unarchive changes at once, before the server's
 *  upsert brings the exact ones: archiving also drops the pin, as the server
 *  does; unarchiving leaves it gone. */
export function archivePatch(
  archived: boolean,
  now: Date = new Date()
): Partial<
  Pick<DbConversationSummary, "archived_at" | "pinned_at" | "pin_order">
> {
  return archived
    ? { archived_at: now.toISOString(), pinned_at: null, pin_order: null }
    : { archived_at: null }
}
