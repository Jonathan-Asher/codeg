import { describe, expect, it } from "vitest"
import {
  SPACE_INTENSITIES,
  SPACE_PALETTE,
  clampToSrgb,
  contrastRatio,
  formatSpaceColor,
  hexToOklch,
  oklchToHex,
  paletteEntryOf,
  paletteSpec,
  parseSpaceColor,
  spaceSwatchHex,
  spaceTint,
  type Oklch,
} from "./space-colors"
import { THEME_COLORS } from "./theme-presets"

/** OKLCH back from `oklch(L C H[ / A])` text. */
function read(css: string): Oklch {
  const m = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)(?: \/ [\d.]+)?\)$/.exec(css)
  if (!m) throw new Error(`not oklch: ${css}`)
  return { l: Number(m[1]), c: Number(m[2]), h: Number(m[3]) }
}

/** Euclidean distance in OKLab: about 0.02 is a just-visible difference. */
function deltaE(a: Oklch, b: Oklch): number {
  const ab = (x: Oklch) => [
    x.l,
    x.c * Math.cos((x.h * Math.PI) / 180),
    x.c * Math.sin((x.h * Math.PI) / 180),
  ]
  const [l1, a1, b1] = ab(a)
  const [l2, a2, b2] = ab(b)
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2)
}

describe("stored text", () => {
  it("reads hex, oklch and palette text, with an optional intensity", () => {
    expect(parseSpaceColor("#3B82F6")).toMatchObject({
      spec: "#3b82f6",
      intensity: "medium",
    })
    expect(parseSpaceColor("#3b82f6")!.h).toBeCloseTo(259.8, 0)
    expect(parseSpaceColor("#f80;vivid")).toMatchObject({
      spec: "#f80",
      intensity: "vivid",
    })
    expect(parseSpaceColor("oklch(62% 0.2 30) ; subtle")).toMatchObject({
      l: 0.62,
      c: 0.2,
      h: 30,
      intensity: "subtle",
    })
    expect(parseSpaceColor("oklch(0.5 0.1 400deg)")!.h).toBe(40)
    // An unknown intensity is medium; nothing after the color is used as is
    // (the tint is computed from the numbers alone).
    expect(parseSpaceColor("#000000;loud")!.intensity).toBe("medium")
    expect(parseSpaceColor("oklch(0.5 0.1 30); background: red")).toMatchObject(
      { spec: "oklch(0.5 0.1 30)", intensity: "medium" }
    )
  })

  it("reads no color from nothing or from text that is none", () => {
    for (const text of [
      null,
      undefined,
      "",
      "  ",
      ";vivid",
      "plaid",
      "#12345",
      "rgb(1,2,3)",
      "oklch(2 0.1 30)",
      "oklch(0.5 0.1)",
    ]) {
      expect(parseSpaceColor(text as string), String(text)).toBeNull()
    }
  })

  it("maps every preset name of the first release onto the palette", () => {
    for (const preset of THEME_COLORS) {
      const color = parseSpaceColor(preset)
      expect(color, preset).not.toBeNull()
      expect(paletteEntryOf(color), preset).not.toBeNull()
    }
    expect(paletteEntryOf(parseSpaceColor("blue"))!.id).toBe("blue")
    expect(paletteEntryOf(parseSpaceColor("rose"))!.id).toBe("pink")
    expect(paletteEntryOf(parseSpaceColor("neutral"))!.id).toBe("graphite")
    expect(parseSpaceColor("violet;vivid")!.intensity).toBe("vivid")
  })

  it("writes medium as the bare color and the others after a semicolon", () => {
    expect(formatSpaceColor("#3b82f6")).toBe("#3b82f6")
    expect(formatSpaceColor("#3b82f6", "medium")).toBe("#3b82f6")
    expect(formatSpaceColor("#3b82f6", "vivid")).toBe("#3b82f6;vivid")
    expect(formatSpaceColor(null, "vivid")).toBeNull()
    expect(formatSpaceColor("  ")).toBeNull()
    for (const entry of SPACE_PALETTE) {
      for (const intensity of SPACE_INTENSITIES) {
        const text = formatSpaceColor(paletteSpec(entry), intensity)!
        const back = parseSpaceColor(text)!
        expect(back.intensity).toBe(intensity)
        expect(paletteEntryOf(back)!.id).toBe(entry.id)
      }
    }
  })

  it("stays within the 64 characters the server keeps", () => {
    for (const entry of SPACE_PALETTE) {
      expect(
        formatSpaceColor(paletteSpec(entry), "subtle")!.length
      ).toBeLessThanOrEqual(64)
    }
  })
})

describe("color math", () => {
  it("round-trips sRGB hex through OKLCH", () => {
    for (const hex of ["#3b82f6", "#ef4444", "#000000", "#ffffff", "#7f7f7f"]) {
      expect(oklchToHex(hexToOklch(hex)!)).toBe(hex)
    }
    expect(hexToOklch("zzz")).toBeNull()
  })

  it("brings an out-of-gamut color inside sRGB by chroma alone", () => {
    const wild = { l: 0.95, c: 0.3, h: 260 }
    const kept = clampToSrgb(wild)
    expect(kept.l).toBe(0.95)
    expect(kept.h).toBe(260)
    expect(kept.c).toBeLessThan(0.05)
    expect(kept.c).toBeGreaterThan(0)
  })

  it("measures contrast like WCAG", () => {
    expect(
      contrastRatio({ l: 0, c: 0, h: 0 }, { l: 1, c: 0, h: 0 })
    ).toBeCloseTo(21, 0)
  })
})

describe("the palette", () => {
  it("has 16 to 20 colors, at most two of them neutral", () => {
    expect(SPACE_PALETTE.length).toBeGreaterThanOrEqual(16)
    expect(SPACE_PALETTE.length).toBeLessThanOrEqual(20)
    const neutral = SPACE_PALETTE.filter((entry) => entry.c < 0.05)
    expect(neutral.length).toBeLessThanOrEqual(2)
    expect(new Set(SPACE_PALETTE.map((e) => e.id)).size).toBe(
      SPACE_PALETTE.length
    )
  })

  it("has no two colors that look alike", () => {
    for (let i = 0; i < SPACE_PALETTE.length; i++) {
      for (let j = i + 1; j < SPACE_PALETTE.length; j++) {
        const a = clampToSrgb(SPACE_PALETTE[i])
        const b = clampToSrgb(SPACE_PALETTE[j])
        expect(
          deltaE(a, b),
          `${SPACE_PALETTE[i].id} / ${SPACE_PALETTE[j].id}`
        ).toBeGreaterThan(0.06)
      }
    }
  })

  it("shows each color as its own swatch", () => {
    expect(spaceSwatchHex(null)).toBeNull()
    expect(spaceSwatchHex("plaid")).toBeNull()
    expect(spaceSwatchHex("#3b82f6;vivid")).toBe("#3b82f6")
    const swatches = SPACE_PALETTE.map((e) => spaceSwatchHex(paletteSpec(e)))
    expect(new Set(swatches).size).toBe(SPACE_PALETTE.length)
    for (const swatch of swatches) expect(swatch).toMatch(/^#[0-9a-f]{6}$/)
  })
})

describe("the window tint", () => {
  const colors = [
    ...SPACE_PALETTE.map((e) => paletteSpec(e)),
    "#ffffff",
    "#000000",
    "#ffff00",
    "#0000ff",
  ]

  it("keeps button text readable on the accent, in both modes", () => {
    for (const text of colors) {
      for (const intensity of SPACE_INTENSITIES) {
        const tint = spaceTint({ ...parseSpaceColor(text)!, intensity })
        for (const mode of ["light", "dark"] as const) {
          const ratio = contrastRatio(
            read(tint[mode].primary),
            read(tint[mode]["primary-foreground"])
          )
          expect(ratio, `${text} ${mode}`).toBeGreaterThanOrEqual(3.4)
        }
      }
    }
  })

  it("keeps the sidebar's text readable on the frame, in both modes", () => {
    const lightText = { l: 0.145, c: 0, h: 0 }
    const darkText = { l: 0.985, c: 0, h: 0 }
    for (const text of colors) {
      for (const intensity of SPACE_INTENSITIES) {
        const tint = spaceTint({ ...parseSpaceColor(text)!, intensity })
        expect(
          contrastRatio(read(tint.light.frame), lightText),
          `${text} ${intensity} light`
        ).toBeGreaterThanOrEqual(12)
        expect(
          contrastRatio(read(tint.dark.frame), darkText),
          `${text} ${intensity} dark`
        ).toBeGreaterThanOrEqual(10)
        // The selected row stands out from the frame around it.
        expect(
          deltaE(read(tint.light.frame), read(tint.light["frame-accent"]))
        ).toBeGreaterThan(0.03)
      }
    }
  })

  it("colors the frame about as much for every hue, more as it gets vivid", () => {
    for (const mode of ["light", "dark"] as const) {
      const chroma = (intensity: (typeof SPACE_INTENSITIES)[number]) =>
        SPACE_PALETTE.filter((e) => e.c >= 0.12).map(
          (e) =>
            read(
              spaceTint({ ...parseSpaceColor(paletteSpec(e))!, intensity })[
                mode
              ].frame
            ).c
        )
      const subtle = chroma("subtle")
      const medium = chroma("medium")
      const vivid = chroma("vivid")
      for (let i = 0; i < medium.length; i++) {
        expect(subtle[i]).toBeLessThan(medium[i])
        expect(medium[i]).toBeLessThan(vivid[i])
      }
      // No hue's frame is under two thirds as colored as the most colored.
      expect(Math.min(...medium) / Math.max(...medium)).toBeGreaterThan(0.66)
    }
  })

  it("leaves a neutral color's frame without hue", () => {
    const tint = spaceTint(parseSpaceColor("graphite")!)
    expect(read(tint.light.frame).c).toBe(0)
    expect(read(tint.dark.frame).c).toBe(0)
  })
})
