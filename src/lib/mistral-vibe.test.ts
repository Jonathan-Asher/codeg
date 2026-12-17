import { describe, expect, it } from "vitest"

import { showsMistralVibeCard } from "@/lib/antigravity-quota"
import { getAgentColor, getAgentLabel } from "@/lib/custom-agents"
import {
  AGENT_DISPLAY_ORDER,
  ALL_AGENT_TYPES,
  compareAgentType,
  isCustomAgentType,
  type ProviderUsageReport,
} from "@/lib/types"

describe("Mistral Vibe built-in identity", () => {
  it("appears exactly once in the built-in selection and display lists", () => {
    expect(ALL_AGENT_TYPES.filter((type) => type === "mistral_vibe")).toEqual([
      "mistral_vibe",
    ])
    expect(
      AGENT_DISPLAY_ORDER.filter((type) => type === "mistral_vibe")
    ).toEqual(["mistral_vibe"])
    expect(isCustomAgentType("mistral_vibe")).toBe(false)
    expect(
      compareAgentType("mistral_vibe", "custom:mistral-vibe")
    ).toBeLessThan(0)
  })

  it("has a stable name and color without a custom-agent registration", () => {
    expect(getAgentLabel("mistral_vibe")).toBe("Mistral Vibe")
    expect(getAgentColor("mistral_vibe")).toBe("bg-[#FA500F]")
  })
})

describe("showsMistralVibeCard", () => {
  const report = (
    state: NonNullable<ProviderUsageReport["mistral_vibe"]>["state"] | null
  ): ProviderUsageReport => ({
    grok: {
      state: "not_installed",
      message: null,
      checked_at: 1,
      snapshot: null,
    },
    unreported: [],
    ...(state
      ? {
          mistral_vibe: {
            state,
            message: null,
            checked_at: 1,
            allowance: null,
          },
        }
      : {}),
  })

  it("shows once vibe-acp is installed, whatever the read said", () => {
    expect(showsMistralVibeCard(report("ok"))).toBe(true)
    expect(showsMistralVibeCard(report("not_signed_in"))).toBe(true)
    expect(showsMistralVibeCard(report("not_installed"))).toBe(false)
    // An older server sends no Vibe read at all.
    expect(showsMistralVibeCard(report(null))).toBe(false)
    expect(showsMistralVibeCard(null)).toBe(false)
  })
})
