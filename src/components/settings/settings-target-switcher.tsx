"use client"

/**
 * Which machine this Settings window changes, at the top of the window, and a
 * way to open another machine's Settings on the same page.
 *
 * A Settings window opened from a remote server's window saves that server's
 * backend settings; one opened from this machine's window saves this
 * machine's. Before this said so, a change made from the box's window looked
 * like a change that would not stick on the Mac.
 */

import { Check, ChevronDown, Laptop, Server } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useSettingsTarget, useSyncServers } from "@/hooks/use-settings-sync"
import { openSettingsWindowOn, type SettingsSection } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { cn } from "@/lib/utils"

/** The pages `open_settings_window` opens by name. */
const NAMED_SECTIONS: readonly SettingsSection[] = [
  "general",
  "appearance",
  "agents",
  "collaboration",
  "browser",
  "computer-use",
  "version-control",
  "shortcuts",
  "system",
  "web-service",
  "model-providers",
  "quick-messages",
  "chat-channels",
  "logs",
]

/** `/settings/general` → `general`; anything else → undefined. */
export function settingsSectionOf(
  pathname: string
): SettingsSection | undefined {
  const page = pathname.replace(/^\/settings\/?/, "").split("/")[0]
  return NAMED_SECTIONS.find((section) => section === page)
}

export function SettingsTargetSwitcher({ pathname }: { pathname: string }) {
  const t = useTranslations("SettingsSync")
  const target = useSettingsTarget()
  const servers = useSyncServers()
  if (target.kind === "web") return null

  const remote = target.kind === "remote"
  const Icon = remote ? Server : Laptop
  const label = (
    <>
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span className="max-w-40 truncate">{target.name}</span>
    </>
  )
  const chipClass = cn(
    "h-6 gap-1.5 rounded-full px-2.5 text-xs font-medium",
    remote
      ? "bg-primary/10 text-primary hover:bg-primary/15"
      : "bg-muted text-muted-foreground hover:bg-muted"
  )

  // Nothing to switch to: the name alone.
  if (!servers || servers.length === 0) {
    return (
      <span
        className={cn(chipClass, "inline-flex items-center")}
        data-testid="settings-target"
        title={t("targetHint", { machine: target.name })}
      >
        {label}
      </span>
    )
  }

  const open = (connectionId: number | null) => {
    if (connectionId === target.connectionId) return
    openSettingsWindowOn(connectionId, settingsSectionOf(pathname)).catch(
      (err) => {
        toast.error(t("switchFailed", { message: toErrorMessage(err) }))
      }
    )
  }

  const machines = [
    { id: null as number | null, name: target.localName, Icon: Laptop },
    ...servers.map((s) => ({
      id: s.id as number | null,
      name: s.name,
      Icon: Server,
    })),
  ]

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          className={chipClass}
          data-testid="settings-target"
          aria-label={t("targetHint", { machine: target.name })}
          title={t("targetHint", { machine: target.name })}
        >
          {label}
          <ChevronDown className="size-3 shrink-0 opacity-70" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-56">
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
          {t("switchLabel")}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {machines.map((machine) => {
          const current = machine.id === target.connectionId
          return (
            <DropdownMenuItem
              key={String(machine.id)}
              onSelect={() => open(machine.id)}
              data-current={current || undefined}
            >
              <machine.Icon className="size-3.5" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{machine.name}</span>
              {current ? <Check className="size-3.5" aria-hidden /> : null}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
