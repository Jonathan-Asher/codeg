/**
 * A space's color, and the window tint derived from it.
 *
 * Stored on the server as text (`space.color`): a hex color (`#3b82f6`), an
 * `oklch(L C H)` color, or — from the first release of spaces — one of the
 * theme preset names (`blue`), read as the palette color closest to it. An
 * intensity may follow after a semicolon (`#3b82f6;vivid`); without one it is
 * medium. Anything else reads as no color.
 *
 * Every derived color is computed in OKLCH and brought inside sRGB by lowering
 * its chroma, so each hue keeps its lightness — and so its legibility — and
 * the tints of different hues look equally strong.
 */

export const SPACE_INTENSITIES = ["subtle", "medium", "vivid"] as const
export type SpaceIntensity = (typeof SPACE_INTENSITIES)[number]
export const DEFAULT_SPACE_INTENSITY: SpaceIntensity = "medium"

export interface Oklch {
  /** Lightness, 0–1. */
  l: number
  /** Chroma, 0 and up (about 0.37 at most inside sRGB). */
  c: number
  /** Hue, degrees 0–360. */
  h: number
}

/** A space's color as read from its stored text. */
export interface SpaceColor extends Oklch {
  /** The color part as stored: `#rrggbb`, `oklch(…)` or a palette id. */
  spec: string
  intensity: SpaceIntensity
}

export type SpacePaletteId =
  | "red"
  | "orange"
  | "amber"
  | "yellow"
  | "lime"
  | "green"
  | "teal"
  | "cyan"
  | "sky"
  | "blue"
  | "indigo"
  | "violet"
  | "purple"
  | "magenta"
  | "pink"
  | "brown"
  | "slate"
  | "graphite"

export interface SpacePaletteEntry extends Oklch {
  /** Stable id: names the color in the UI (translations) and in tests. */
  id: SpacePaletteId
}

/**
 * The colors offered in the space editor: hues around the wheel at even
 * steps, each at the lightness where it looks its best, plus brown and two
 * neutrals. Their stored form is their `oklch(…)` text (`paletteSpec`).
 */
export const SPACE_PALETTE: readonly SpacePaletteEntry[] = [
  { id: "red", l: 0.63, c: 0.21, h: 27 },
  { id: "orange", l: 0.7, c: 0.18, h: 50 },
  { id: "amber", l: 0.78, c: 0.16, h: 74 },
  { id: "yellow", l: 0.86, c: 0.17, h: 97 },
  { id: "lime", l: 0.8, c: 0.19, h: 128 },
  { id: "green", l: 0.66, c: 0.17, h: 148 },
  { id: "teal", l: 0.68, c: 0.12, h: 182 },
  { id: "cyan", l: 0.73, c: 0.12, h: 212 },
  { id: "sky", l: 0.7, c: 0.14, h: 238 },
  { id: "blue", l: 0.58, c: 0.19, h: 260 },
  { id: "indigo", l: 0.52, c: 0.2, h: 278 },
  { id: "violet", l: 0.58, c: 0.21, h: 296 },
  { id: "purple", l: 0.56, c: 0.21, h: 314 },
  { id: "magenta", l: 0.62, c: 0.23, h: 332 },
  { id: "pink", l: 0.69, c: 0.18, h: 355 },
  { id: "brown", l: 0.55, c: 0.08, h: 55 },
  { id: "slate", l: 0.55, c: 0.035, h: 255 },
  { id: "graphite", l: 0.45, c: 0, h: 0 },
]

/** The theme preset names the first release of spaces stored, read as the
 *  palette color nearest each. */
const LEGACY_PRESETS: Record<string, SpacePaletteId> = {
  neutral: "graphite",
  zinc: "graphite",
  stone: "graphite",
  gray: "slate",
  slate: "slate",
  red: "red",
  rose: "pink",
  orange: "orange",
  green: "green",
  blue: "blue",
  yellow: "yellow",
  violet: "violet",
}

const MAX_CHROMA = 0.37

// ── Color math ─────────────────────────────────────────────────────────────

const toRad = (deg: number) => (deg * Math.PI) / 180

/** Linear sRGB of an OKLCH color (may be outside 0–1: out of gamut). */
function oklchToLinearRgb({ l, c, h }: Oklch): [number, number, number] {
  const a = c * Math.cos(toRad(h))
  const b = c * Math.sin(toRad(h))
  const l_ = l + 0.3963377774 * a + 0.2158037573 * b
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b
  const s_ = l - 0.0894841775 * a - 1.291485548 * b
  const L = l_ * l_ * l_
  const M = m_ * m_ * m_
  const S = s_ * s_ * s_
  return [
    4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
    -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
    -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
  ]
}

function linearRgbToOklch(r: number, g: number, b: number): Oklch {
  const L = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const M = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const S = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const l = 0.2104542553 * L + 0.793617785 * M - 0.0040720468 * S
  const A = 1.9779984951 * L - 2.428592205 * M + 0.4505937099 * S
  const B = 0.0259040371 * L + 0.7827717662 * M - 0.808675766 * S
  const c = Math.sqrt(A * A + B * B)
  let h = (Math.atan2(B, A) * 180) / Math.PI
  if (h < 0) h += 360
  return { l, c: c < 1e-4 ? 0 : c, h: c < 1e-4 ? 0 : h }
}

const toLinear = (v: number) =>
  v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
const toGamma = (v: number) =>
  v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055

function inGamut([r, g, b]: [number, number, number]): boolean {
  const e = 1e-4
  return r >= -e && r <= 1 + e && g >= -e && g <= 1 + e && b >= -e && b <= 1 + e
}

/** `color` with its chroma lowered until it is inside sRGB; lightness and hue
 *  kept. */
export function clampToSrgb(color: Oklch): Oklch {
  const l = Math.min(1, Math.max(0, color.l))
  const base = { l, c: Math.max(0, color.c), h: color.h }
  if (inGamut(oklchToLinearRgb(base))) return base
  let lo = 0
  let hi = base.c
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2
    if (inGamut(oklchToLinearRgb({ l, c: mid, h: base.h }))) lo = mid
    else hi = mid
  }
  return { l, c: lo, h: base.h }
}

/** `#rrggbb` of an OKLCH color (brought inside sRGB first). */
export function oklchToHex(color: Oklch): string {
  const rgb = oklchToLinearRgb(clampToSrgb(color))
  return (
    "#" +
    rgb
      .map((v) =>
        Math.round(Math.min(1, Math.max(0, toGamma(v))) * 255)
          .toString(16)
          .padStart(2, "0")
      )
      .join("")
  )
}

/** OKLCH of a `#rgb` / `#rrggbb` color; null when it is not one. */
export function hexToOklch(hex: string): Oklch | null {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim())
  if (!match) return null
  let digits = match[1]
  if (digits.length === 3) digits = digits.replace(/./g, (d) => d + d)
  const channel = (i: number) =>
    toLinear(parseInt(digits.slice(i * 2, i * 2 + 2), 16) / 255)
  return linearRgbToOklch(channel(0), channel(1), channel(2))
}

/** WCAG relative luminance of an OKLCH color (inside sRGB). */
function luminance(color: Oklch): number {
  const [r, g, b] = oklchToLinearRgb(clampToSrgb(color)).map((v) =>
    Math.min(1, Math.max(0, v))
  )
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG contrast ratio of two colors (1–21). */
export function contrastRatio(a: Oklch, b: Oklch): number {
  const la = luminance(a)
  const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

const round = (v: number, digits: number) => {
  const f = 10 ** digits
  return Math.round(v * f) / f
}

/** CSS `oklch(…)` text of a color, brought inside sRGB first; `alpha` 0–1. */
export function oklchCss(color: Oklch, alpha?: number): string {
  const { l, c, h } = clampToSrgb(color)
  const body = `${round(l, 3)} ${round(c, 3)} ${round(c === 0 ? 0 : h, 1)}`
  return alpha == null || alpha >= 1
    ? `oklch(${body})`
    : `oklch(${body} / ${round(alpha, 2)})`
}

// ── Stored text ────────────────────────────────────────────────────────────

const OKLCH_RE =
  /^oklch\(\s*([0-9]*\.?[0-9]+)(%?)\s+([0-9]*\.?[0-9]+)\s+([0-9]*\.?[0-9]+)(?:deg)?\s*\)$/i

function parseOklch(text: string): Oklch | null {
  const match = OKLCH_RE.exec(text.trim())
  if (!match) return null
  let l = Number(match[1])
  if (match[2] === "%") l /= 100
  const c = Number(match[3])
  const h = Number(match[4]) % 360
  if (![l, c, h].every(Number.isFinite) || l > 1) return null
  return { l, c: Math.min(c, MAX_CHROMA), h }
}

/** The stored form of a palette color. */
export function paletteSpec(entry: Oklch): string {
  return `oklch(${entry.l} ${entry.c} ${entry.h})`
}

function paletteById(id: string): SpacePaletteEntry | undefined {
  return SPACE_PALETTE.find((entry) => entry.id === id)
}

function isIntensity(value: string): value is SpaceIntensity {
  return (SPACE_INTENSITIES as readonly string[]).includes(value)
}

/** A space's stored color, read; null for none (or text that is not one). */
export function parseSpaceColor(
  text: string | null | undefined
): SpaceColor | null {
  if (typeof text !== "string") return null
  const [rawSpec, rawIntensity] = text.split(";", 2)
  const spec = rawSpec.trim()
  if (!spec) return null
  const wanted = rawIntensity?.trim().toLowerCase() ?? ""
  const intensity = isIntensity(wanted) ? wanted : DEFAULT_SPACE_INTENSITY
  const lower = spec.toLowerCase()
  const legacy = LEGACY_PRESETS[lower]
  const named = legacy ? paletteById(legacy) : paletteById(lower)
  if (named) {
    return { ...named, spec: paletteSpec(named), intensity }
  }
  const parsed = spec.startsWith("#") ? hexToOklch(spec) : parseOklch(spec)
  if (!parsed) return null
  return { ...parsed, spec: lower, intensity }
}

/** The text a space's color is stored as. Medium, the default, is left out. */
export function formatSpaceColor(
  spec: string | null,
  intensity: SpaceIntensity = DEFAULT_SPACE_INTENSITY
): string | null {
  const trimmed = spec?.trim()
  if (!trimmed) return null
  return intensity === DEFAULT_SPACE_INTENSITY
    ? trimmed
    : `${trimmed};${intensity}`
}

/** The palette entry a stored color is, if it is one. */
export function paletteEntryOf(
  color: Pick<SpaceColor, "spec"> | null
): SpacePaletteEntry | null {
  if (!color) return null
  return (
    SPACE_PALETTE.find((entry) => paletteSpec(entry) === color.spec) ?? null
  )
}

/** The color a space shows as on its dot (the space bar, menus, the Window
 *  menu): `#rrggbb`, or null for no color. */
export function spaceSwatchHex(text: string | null | undefined): string | null {
  const color = parseSpaceColor(text)
  return color ? oklchToHex(color) : null
}

// ── The window tint ────────────────────────────────────────────────────────

/**
 * Per mode and intensity: the lightness and the most chroma of the window
 * frame (sidebar, tab strip, status bar). A saturated color gets all of that
 * chroma, a muted one a share in proportion, a neutral none (its frame is
 * only a shade darker or lighter).
 */
const FRAME = {
  light: {
    subtle: { l: 0.967, c: 0.022 },
    medium: { l: 0.948, c: 0.042 },
    vivid: { l: 0.918, c: 0.075 },
  },
  dark: {
    subtle: { l: 0.215, c: 0.022 },
    medium: { l: 0.24, c: 0.042 },
    vivid: { l: 0.275, c: 0.07 },
  },
} as const

/** The CSS variables a tinted window takes, by mode; globals.css maps them
 *  onto the theme's tokens under `[data-space-tint]`. */
export const SPACE_TINT_TOKENS = [
  "frame",
  "frame-accent",
  "frame-border",
  "primary",
  "primary-foreground",
  "ring",
  "accent",
  "activity",
  "selection",
] as const
export type SpaceTintToken = (typeof SPACE_TINT_TOKENS)[number]

export interface SpaceTint {
  light: Record<SpaceTintToken, string>
  dark: Record<SpaceTintToken, string>
}

/** Text on a button of color `on`: near-white whenever it reads well enough
 *  (as most apps put white on red, blue or green), else near-black. */
function pickForeground(on: Oklch, h: number, c: number): Oklch {
  const light: Oklch = { l: 0.985, c: Math.min(c, 0.012), h }
  const dark: Oklch = { l: 0.21, c: Math.min(c, 0.04), h }
  const onLight = contrastRatio(on, light)
  if (onLight >= 3.4) return light
  return onLight >= contrastRatio(on, dark) ? light : dark
}

/**
 * The frame color: `target` chroma at `l`, or — where sRGB holds less chroma
 * that light (blue and red near white, yellow near black) — a slightly darker
 * (light mode) or lighter (dark mode) shade that holds more, so every hue's
 * frame looks about as colored as the others.
 */
function frameColor(
  l: number,
  target: number,
  h: number,
  mode: "light" | "dark"
): Oklch {
  let best = clampToSrgb({ l, c: target, h })
  const step = mode === "dark" ? 0.005 : -0.005
  for (let i = 1; i <= 7 && best.c < target - 0.002; i++) {
    const next = clampToSrgb({ l: l + step * i, c: target, h })
    if (next.c > best.c) best = next
  }
  return best
}

const clamp = (v: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, v))

function tintFor(
  color: SpaceColor,
  mode: "light" | "dark"
): Record<SpaceTintToken, string> {
  const { h } = color
  // How colorful the frame may get: full for a saturated color, nothing for a
  // neutral one.
  const share = clamp(color.c / 0.12, 0, 1)
  const target = FRAME[mode][color.intensity]
  const frame = frameColor(target.l, target.c * share, h, mode)
  const frameC = frame.c
  const dark = mode === "dark"
  const step = dark ? 1 : -1

  const primary = clampToSrgb({
    l: dark ? clamp(color.l, 0.64, 0.82) : clamp(color.l, 0.46, 0.7),
    c: color.c,
    h,
  })
  const foreground = pickForeground(primary, h, color.c)
  const ring = dark
    ? { l: primary.l - 0.08, c: primary.c, h }
    : { l: primary.l, c: primary.c, h }
  // Text in the accent color on the window's own background (the timeline's
  // running title, badges): as THEME_COLOR_TITLE, dark text in light mode and
  // light text in dark mode.
  const activity = { l: dark ? 0.8 : 0.5, c: color.c, h }

  return {
    frame: oklchCss(frame),
    "frame-accent": oklchCss({
      l: frame.l + step * 0.045,
      c: frameC * 1.25,
      h,
    }),
    "frame-border": oklchCss({
      l: frame.l + step * (dark ? 0.07 : 0.06),
      c: frameC * 1.1,
      h,
    }),
    primary: oklchCss(primary),
    "primary-foreground": oklchCss(foreground),
    ring: oklchCss(ring),
    accent: oklchCss({
      l: dark ? 0.3 : 0.955,
      c: (dark ? 0.03 : 0.022) * share,
      h,
    }),
    activity: oklchCss(activity),
    selection: oklchCss(
      { l: dark ? 0.62 : 0.72, c: Math.max(color.c, 0.02), h },
      dark ? 0.45 : 0.4
    ),
  }
}

/** The window tint of a space's color, in both modes. */
export function spaceTint(color: SpaceColor): SpaceTint {
  return { light: tintFor(color, "light"), dark: tintFor(color, "dark") }
}

/** The tint as the CSS variables written on `<html>`: `--space-l-*` for light
 *  mode and `--space-d-*` for dark (globals.css picks by `.dark`). */
export function spaceTintVariables(tint: SpaceTint): Record<string, string> {
  const vars: Record<string, string> = {}
  for (const token of SPACE_TINT_TOKENS) {
    vars[`--space-l-${token}`] = tint.light[token]
    vars[`--space-d-${token}`] = tint.dark[token]
  }
  return vars
}
