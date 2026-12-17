"use client"

import { useTranslations } from "next-intl"

import {
  AgentPanelCard,
  AgentPanelGroup,
} from "@/components/settings/agent-panel-layout"

/** The command that signs Vibe in, run in a terminal on the codeg machine. */
export const MISTRAL_VIBE_SIGN_IN_COMMAND = "vibe --setup"

/** Mistral Vibe signs in with its own login and keeps its own config. This
 * panel never asks for, reads or saves a key: a Mistral API key in Vibe's
 * environment would bill turns to the API allowance, so codeg strips them. */
export function MistralVibeConfigPanel() {
  const t = useTranslations("AcpAgentSettings.mistralVibe")

  return (
    <AgentPanelGroup title={t("title")} description={t("description")}>
      <AgentPanelCard>
        <div className="space-y-2">
          <p className="text-2xs text-muted-foreground">{t("signInHint")}</p>
          <code className="block overflow-x-auto rounded bg-muted px-2 py-1 text-2xs font-mono whitespace-nowrap">
            {MISTRAL_VIBE_SIGN_IN_COMMAND}
          </code>
          <p className="text-2xs text-muted-foreground">{t("statusHint")}</p>
        </div>
      </AgentPanelCard>
      <AgentPanelCard>
        <div className="space-y-2">
          <p className="text-2xs text-muted-foreground">{t("installHint")}</p>
          <code className="block overflow-x-auto rounded bg-muted px-2 py-1 text-2xs font-mono whitespace-nowrap">
            uv tool install mistral-vibe
          </code>
        </div>
      </AgentPanelCard>
      <AgentPanelCard>
        <div className="space-y-2">
          <p className="text-2xs text-muted-foreground">{t("modeHint")}</p>
          <p className="text-2xs text-muted-foreground">{t("modelHint")}</p>
          <p className="text-2xs text-muted-foreground">{t("keyHint")}</p>
        </div>
      </AgentPanelCard>
    </AgentPanelGroup>
  )
}
