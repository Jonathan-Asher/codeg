"use client"

/**
 * "Sync drafts across devices" — the settings-page half of
 * `lib/draft-sync-prefs`.
 *
 * On (the default), what is typed in a session's message box is kept on the
 * server the session lives on, and shows on that server's other clients (the
 * iPhone, a remote window, a browser). Off, this client neither sends its
 * drafts nor takes the others'.
 */

import { useTranslations } from "next-intl"
import { MonitorSmartphone } from "lucide-react"

import { SettingsSection } from "@/components/shared/settings-section"
import { Switch } from "@/components/ui/switch"
import { useDraftSyncEnabled } from "@/lib/draft-sync-prefs"

export function DraftSyncSettingsSection() {
  const t = useTranslations("DraftSyncSettings")
  const [enabled, setEnabled] = useDraftSyncEnabled()

  return (
    <SettingsSection
      anchor="general.draft-sync"
      icon={MonitorSmartphone}
      title={t("title")}
      description={t("description")}
      htmlFor="draft-sync-enabled"
      control={
        <Switch
          id="draft-sync-enabled"
          checked={enabled}
          onCheckedChange={setEnabled}
        />
      }
    />
  )
}
