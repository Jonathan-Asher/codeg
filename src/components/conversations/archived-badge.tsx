"use client"

/**
 * The "Archived" chip on an archived session wherever it shows outside its
 * list's "Archived" row: the open session's header (opened from search or a
 * `codeg://` link) and the Manage conversations rows. See
 * `lib/session-archive.ts`.
 */

import { useTranslations } from "next-intl"

import { cn } from "@/lib/utils"

export function ArchivedBadge({ className }: { className?: string }) {
  const t = useTranslations("Folder.conversationCard")
  return (
    <span
      data-archived-badge
      className={cn(
        "inline-flex shrink-0 items-center rounded border border-border px-1 text-[0.625rem] leading-4 text-muted-foreground",
        className
      )}
    >
      {t("archivedBadge")}
    </span>
  )
}
