"use client"

import { useState } from "react"
import { FolderSearch, ImageOff, MonitorOff, RotateCcw } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { mediaExtension, mediaName } from "@/lib/chat-media/formats"
import { keepsCopies } from "@/lib/chat-media/kept"
import {
  lookForDelivered,
  type MediaFailure,
  type MediaVersion,
} from "@/lib/chat-media/source"
import { cn } from "@/lib/utils"

/**
 * Why a picture or video is not shown, in its place. One on a computer that
 * can't be reached opens by itself when it can be; meanwhile a delivered copy
 * can be looked for, on a click only: macOS may ask whether the app may read
 * Downloads.
 */
export function MediaNotice({
  path,
  version,
  failure,
  onRetry,
  compact = false,
  className,
}: {
  path: string
  version: MediaVersion
  failure: MediaFailure | "unplayable"
  onRetry: () => void
  /** For a thumbnail: no second line. */
  compact?: boolean
  className?: string
}) {
  const t = useTranslations("Folder.chat.replyMedia")
  const [looking, setLooking] = useState(false)
  const name = mediaName(path)

  const look = async () => {
    setLooking(true)
    try {
      if (await lookForDelivered(path, version)) onRetry()
      else toast(t("noDeliveredCopy", { name }))
    } catch {
      toast(t("noDeliveredCopy", { name }))
    } finally {
      setLooking(false)
    }
  }

  const away = failure === "away"
  const Icon = away ? MonitorOff : ImageOff
  return (
    <div
      role="status"
      onClick={(event) => event.stopPropagation()}
      className={cn(
        "flex max-w-sm flex-col items-center gap-1.5 px-3 text-center text-xs text-muted-foreground",
        className
      )}
    >
      <Icon aria-hidden="true" className="size-5 opacity-70" />
      <p className="font-medium">
        {away
          ? t("away")
          : failure === "unplayable"
            ? t("unplayable", {
                format: mediaExtension(path).toUpperCase() || "?",
              })
            : t("failed", { name })}
      </p>
      {away && !compact && <p className="opacity-80">{t("awayHint")}</p>}
      {away && keepsCopies() && version.size !== null && (
        <Button
          variant="secondary"
          size="xs"
          disabled={looking}
          onClick={() => void look()}
        >
          <FolderSearch />
          {t("lookInDownloads")}
        </Button>
      )}
      {failure === "failed" && (
        <Button variant="secondary" size="xs" onClick={onRetry}>
          <RotateCcw />
          {t("retry")}
        </Button>
      )}
    </div>
  )
}
