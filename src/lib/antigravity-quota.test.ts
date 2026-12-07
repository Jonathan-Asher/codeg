import { describe, expect, it } from "vitest"
import {
  bucketWindow,
  groupForModel,
  isLowBucket,
  lowGroupsForSession,
  sessionModelText,
  showsAntigravityCard,
  showsMistralCard,
  tightestBucket,
} from "@/lib/antigravity-quota"
import type {
  AntigravityQuotaBucket,
  AntigravityQuotaGroup,
  AntigravityQuotaRead,
  MistralPlanRead,
  ProviderUsageReport,
  SessionConfigOptionInfo,
} from "@/lib/types"

function bucket(
  overrides: Partial<AntigravityQuotaBucket> = {}
): AntigravityQuotaBucket {
  return {
    id: "weekly",
    kind: "weekly",
    window: "weekly",
    label: null,
    remaining_percent: 80,
    resets_at: 2_000_000_000,
    disabled: false,
    ...overrides,
  }
}

const gemini: AntigravityQuotaGroup = {
  name: "Gemini Models",
  description: "Models within this group: Gemini 3.1 Pro, Gemini 3 Flash",
  models: ["Gemini 3.1 Pro", "Gemini 3 Flash"],
  buckets: [
    bucket({ id: "g-5h", kind: "five_hour", remaining_percent: 62 }),
    bucket({ id: "g-week", remaining_percent: 86 }),
  ],
}

const others: AntigravityQuotaGroup = {
  name: "Claude and GPT Models",
  description: null,
  models: ["Claude Opus 4.6 (Thinking)", "GPT-OSS 120B"],
  buckets: [
    bucket({ id: "o-5h", kind: "five_hour", remaining_percent: 15 }),
    bucket({ id: "o-week", remaining_percent: 40 }),
  ],
}

function read(groups: AntigravityQuotaGroup[]): AntigravityQuotaRead {
  return {
    state: "ok",
    message: null,
    checked_at: 1_000,
    groups,
    raw_lines: [],
    command: "agy usage --output-format json",
  }
}

function modelOption(value: string, name: string): SessionConfigOptionInfo {
  return {
    id: "model",
    name: "Model",
    category: "model",
    kind: {
      type: "select",
      current_value: value,
      options: [],
      groups: [{ group: "g", name: "G", options: [{ value, name }] }],
    },
  }
}

describe("antigravity quota", () => {
  it("calls a window low at 20% left or less, never a disabled one", () => {
    expect(isLowBucket(bucket({ remaining_percent: 20 }))).toBe(true)
    expect(isLowBucket(bucket({ remaining_percent: 20.5 }))).toBe(false)
    expect(
      isLowBucket(bucket({ remaining_percent: null, disabled: true }))
    ).toBe(false)
    expect(tightestBucket(others)?.id).toBe("o-5h")
  })

  it("draws a bucket as a usage window: what is used, and its span", () => {
    const w = bucketWindow(
      bucket({ kind: "five_hour", remaining_percent: 15 }),
      9
    )
    expect(w.used_percent).toBe(85)
    expect(w.kind).toBe("session")
    expect(w.window_minutes).toBe(300)
    expect(w.observed_at).toBe(9)
  })

  it("reads an unused window's epoch reset time as no reset time", () => {
    expect(bucketWindow(bucket({ resets_at: 0 }), 1).resets_at).toBeNull()
    expect(bucketWindow(bucket({ resets_at: 86_400 }), 1).resets_at).toBeNull()
    expect(
      bucketWindow(bucket({ resets_at: 2_000_000_000 }), 1).resets_at
    ).toBe(2_000_000_000)
  })

  it("finds the group a session's model draws on", () => {
    const groups = [gemini, others]
    expect(groupForModel(groups, "Gemini 3.1 Pro (High) m1")?.name).toBe(
      "Gemini Models"
    )
    expect(groupForModel(groups, "Claude Opus 4.6 (Thinking)")?.name).toBe(
      "Claude and GPT Models"
    )
    // Not named in any description: by maker.
    expect(groupForModel(groups, "Gemini 9 Ultra")?.name).toBe("Gemini Models")
    expect(groupForModel(groups, "Claude Sonnet 4.6")?.name).toBe(
      "Claude and GPT Models"
    )
    expect(groupForModel(groups, null)).toBeNull()
  })

  it("warns a session only about its own group, or every low one when unknown", () => {
    const answer = read([gemini, others])
    expect(lowGroupsForSession(answer, "Gemini 3 Flash")).toEqual([])
    expect(
      lowGroupsForSession(answer, "Claude Opus 4.6").map((g) => g.name)
    ).toEqual(["Claude and GPT Models"])
    expect(lowGroupsForSession(answer, null).map((g) => g.name)).toEqual([
      "Claude and GPT Models",
    ])
    expect(
      lowGroupsForSession({ ...answer, state: "not_signed_in" }, null)
    ).toEqual([])
    expect(lowGroupsForSession(null, null)).toEqual([])
  })

  it("reads the session's model from its model option", () => {
    expect(
      sessionModelText([modelOption("m18", "Gemini 3.1 Pro (High)")])
    ).toBe("Gemini 3.1 Pro (High) m18")
    expect(sessionModelText([])).toBeNull()
    expect(sessionModelText(undefined)).toBeNull()
  })

  it("shows the cards only where there is something to say", () => {
    const base: ProviderUsageReport = {
      grok: {
        state: "not_installed",
        message: null,
        checked_at: 0,
        snapshot: null,
      },
      unreported: [],
    }
    const missing: AntigravityQuotaRead = {
      ...read([]),
      state: "not_installed",
    }
    expect(showsAntigravityCard(null)).toBe(false)
    expect(showsAntigravityCard(base)).toBe(false)
    expect(showsAntigravityCard({ ...base, antigravity: missing })).toBe(false)
    expect(
      showsAntigravityCard({
        ...base,
        antigravity: { ...missing, agent_enabled: true },
      })
    ).toBe(true)
    expect(
      showsAntigravityCard({
        ...base,
        antigravity: { ...missing, state: "not_signed_in" },
      })
    ).toBe(true)

    const mistral = {
      configured: false,
      calls: 0,
      previous_period_calls: 0,
    } as MistralPlanRead
    expect(showsMistralCard({ ...base, mistral })).toBe(false)
    expect(
      showsMistralCard({ ...base, mistral: { ...mistral, calls: 3 } })
    ).toBe(true)
    expect(
      showsMistralCard({
        ...base,
        mistral: { ...mistral, previous_period_calls: 1 },
      })
    ).toBe(true)
    expect(
      showsMistralCard({ ...base, mistral: { ...mistral, configured: true } })
    ).toBe(true)
  })
})
