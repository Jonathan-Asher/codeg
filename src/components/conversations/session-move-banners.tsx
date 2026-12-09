"use client"

/**
 * A moved session's two banners: "Moved to <server>", at the end of the
 * copy left (archived) on the computer it moved from, which opens the new
 * one in that server's window; and "Moved here from <server>", at the start
 * of the copy it became. Read from the conversation's move records
 * (`get_session_move_records`), asked again when its status changes — a
 * move archives the copy it leaves.
 */

import { memo, useEffect, useState } from "react"
import { useLocale, useTranslations } from "next-intl"

import {
  getSessionMoveRecords,
  openMovedSession,
  type MoveRecord,
  type SessionMoveRecords,
} from "@/lib/session-transfer"
import { isDesktop } from "@/lib/transport"
import { cn } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"

const NONE: SessionMoveRecords = { movedTo: null, movedFrom: null }

/** The move records of `conversationId` (none until they are read). */
export function useSessionMoveRecords(
  conversationId: number | null
): SessionMoveRecords {
  const status = useAppWorkspaceStore((s) =>
    conversationId == null
      ? null
      : (s.conversations.find((c) => c.id === conversationId)?.status ?? null)
  )
  const [records, setRecords] = useState<{
    id: number | null
    value: SessionMoveRecords
  }>({ id: null, value: NONE })

  useEffect(() => {
    if (conversationId == null) return
    let live = true
    getSessionMoveRecords(conversationId)
      .then((value) => {
        if (live) setRecords({ id: conversationId, value: value ?? NONE })
      })
      .catch(() => {
        // A server from before moves has no records to give.
      })
    return () => {
      live = false
    }
  }, [conversationId, status])

  return records.id === conversationId ? records.value : NONE
}

function useMovedAt(record: MoveRecord): string {
  const locale = useLocale()
  const at = new Date(record.movedAt)
  if (Number.isNaN(at.getTime())) return ""
  return at.toLocaleDateString(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  })
}

function open(record: MoveRecord) {
  if (!record.link) return
  openMovedSession(record.link).catch((err: unknown) => {
    console.warn("[move-to-server] could not open the moved session:", err)
  })
}

/** "Moved to <server> · <date>", a divider at the end of the copy left. */
export const MovedToBanner = memo(function MovedToBanner({
  record,
}: {
  record: MoveRecord
}) {
  const t = useTranslations("MoveToServer")
  const date = useMovedAt(record)
  const server = record.serverName || t("unknownServer")
  const canOpen = Boolean(record.link) && isDesktop()
  const text = t("movedToBanner", { server, date })
  return (
    <div className="flex items-center gap-3 py-1" data-testid="moved-to-banner">
      <span aria-hidden className="h-px flex-1 bg-border" />
      {canOpen ? (
        <button
          type="button"
          onClick={() => open(record)}
          title={t("openOnServer", { server })}
          className={cn(
            "min-w-0 max-w-[80%] truncate rounded-full px-2 py-0.5 text-xs text-muted-foreground",
            "transition-colors hover:bg-muted hover:text-foreground"
          )}
        >
          {text}
        </button>
      ) : (
        <span className="min-w-0 max-w-[80%] truncate px-2 py-0.5 text-xs text-muted-foreground">
          {text}
        </span>
      )}
      <span aria-hidden className="h-px flex-1 bg-border" />
    </div>
  )
})

/** "Moved here from <server> · <date>", at the start of the copy it became. */
export const MovedFromBanner = memo(function MovedFromBanner({
  record,
}: {
  record: MoveRecord
}) {
  const t = useTranslations("MoveToServer")
  const date = useMovedAt(record)
  const server = record.serverName || t("unknownServer")
  return (
    <div className="flex justify-center" data-testid="moved-from-banner">
      <span className="flex min-w-0 max-w-full items-center rounded-full border border-border bg-muted/40 px-3 py-1 text-xs text-muted-foreground">
        <span className="truncate">
          {t("movedFromBanner", { server, date })}
        </span>
      </span>
    </div>
  )
})
