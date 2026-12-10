"use client"

import { ShieldX } from "lucide-react"
import { useTranslations } from "next-intl"

import type { AdaptedAutoModeBlockPart } from "@/lib/adapters/ai-elements-adapter"
import { detectTextDirection } from "@/lib/text-direction"

/**
 * A tool call that Claude Code's auto mode classifier blocked, as a notice in
 * the thread: "Auto mode blocked: Write /path — [Destructive or Unwanted
 * Actions]". It stays in view however the turn's activity folds, because
 * the block changes what the agent did, and the agent itself may only
 * mention it in passing. When the adapter asks about the block, the
 * permission card below the thread is where the user answers it.
 */
export function AutoModeBlockPart({
  part,
}: {
  part: AdaptedAutoModeBlockPart
}) {
  const t = useTranslations("Folder.chat.messageList")
  const heading = part.target
    ? t("autoModeBlockedCall", { tool: part.toolName, target: part.target })
    : t("autoModeBlockedTool", { tool: part.toolName })
  return (
    <div
      role="note"
      data-testid="auto-mode-block"
      className="flex items-start gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/5 px-2 py-1.5 text-xs"
    >
      <ShieldX className="mt-px size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
      <div className="min-w-0 space-y-0.5">
        <p
          dir={detectTextDirection(heading)}
          className="font-medium text-foreground/90 wrap-break-word"
        >
          {heading}
        </p>
        <p className="text-muted-foreground wrap-break-word">
          {t("autoModeBlockedReason", { reason: part.reason })}
        </p>
      </div>
    </div>
  )
}
