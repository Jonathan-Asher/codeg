"use client"

/**
 * "Draft changed on <device>" under the composer: another client of this
 * server changed the conversation's draft while this one has edits the server
 * has not seen (see `lib/draft-sync.ts`). Nothing is overwritten until the
 * user picks: Use it takes the other device's draft, Keep mine saves this
 * composer's over it.
 */

import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import type { DraftSyncNotice } from "@/lib/draft-sync"

/** How the notice names the device: its own name, else what kind it is. */
export function draftSyncDeviceLabel(
  notice: Pick<DraftSyncNotice, "deviceName" | "deviceKind">,
  t: (key: "deviceIos" | "deviceBrowser" | "deviceOther") => string
): string {
  const name = notice.deviceName?.trim()
  if (name) return name
  if (notice.deviceKind === "ios") return t("deviceIos")
  if (notice.deviceKind === "web") return t("deviceBrowser")
  return t("deviceOther")
}

export function DraftSyncNoticeBar({
  notice,
  onTakeRemote,
  onKeepLocal,
}: {
  notice: DraftSyncNotice
  onTakeRemote: () => void
  onKeepLocal: () => void
}) {
  const t = useTranslations("Folder.chat.messageInput.draftSync")
  const device = draftSyncDeviceLabel(notice, t)
  return (
    <div
      role="status"
      data-testid="composer-draft-sync-notice"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 pb-1 text-xs text-muted-foreground"
    >
      <span className="min-w-0 flex-1 truncate">
        {notice.cleared
          ? t("clearedOn", { device })
          : t("changedOn", { device })}
      </span>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          size="xs"
          variant="secondary"
          data-testid="composer-draft-sync-take"
          onClick={onTakeRemote}
        >
          {t("useIt")}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          data-testid="composer-draft-sync-keep"
          onClick={onKeepLocal}
        >
          {t("keepMine")}
        </Button>
      </div>
    </div>
  )
}
