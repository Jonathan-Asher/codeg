/**
 * How THIS window is colored: the user's global theme color (Settings ›
 * Appearance, kept in `codeg-theme-color` and followed by every window), and
 * on top of it the tint of the space the window shows, when that space has a
 * color — in this window only.
 *
 * The global color is the `<html data-theme>` preset. A space's tint is a set
 * of CSS variables on `<html>` (`--space-l-*` for light mode, `--space-d-*`
 * for dark, from `space-colors.ts`) switched on by `data-space-tint`;
 * globals.css maps them onto the frame (sidebar, tab strip, status bar) and
 * the accent (buttons, focus rings, selection). The global color stays
 * underneath, so a window leaving a colored space is back on it at once.
 *
 * `AppearanceProvider` applies the global color through `applyThemeColor`;
 * `SpacesBridge` sets the tint as the window moves between spaces; the space
 * editor previews a color while it is being picked. The boot script
 * (`appearance-script.ts`) paints a remembered tint before the first frame
 * (`SPACE_THEME_CACHE_KEY`).
 */

import { THEME_COLORS, type ThemeColor } from "@/lib/theme-presets"
import {
  SPACE_TINT_TOKENS,
  parseSpaceColor,
  spaceTint,
  spaceTintVariables,
} from "@/lib/space-colors"

/** `{ "<serverKey>:<tabSetKey>": { "--space-l-frame": "oklch(…)", … } }` for
 *  every space with a color, so a window opening on one paints with it from
 *  the first frame. */
export const SPACE_THEME_CACHE_KEY = "codeg-space-theme:v2"
/** The first release's cache (preset names); dropped on the next write. */
const LEGACY_SPACE_THEME_CACHE_KEY = "codeg-space-theme:v1"

/** Where the boot script records the global color. */
export const GLOBAL_THEME_ATTRIBUTE = "data-theme-global"

/** Set on `<html>` while the window wears a space's tint. */
export const SPACE_TINT_ATTRIBUTE = "data-space-tint"

/** What a cached tint may hold — checked again by the boot script before it
 *  writes anything (the cache is plain local storage). */
export const SPACE_TINT_NAME_SOURCE = "^--space-[ld]-[a-z-]{1,24}$"
export const SPACE_TINT_VALUE_SOURCE =
  "^oklch\\([0-9. ]{5,40}(?:/ [0-9.]{1,5})?\\)$"

type TintVariables = Record<string, string>

let globalColor: ThemeColor | null = null
/** The tint of the space on screen (SpacesBridge). */
let windowTint: TintVariables | null = null
/** A color being picked in the space editor: wins while set. */
let previewTint: TintVariables | null | undefined = undefined

export function isThemeColor(value: unknown): value is ThemeColor {
  return (
    typeof value === "string" &&
    (THEME_COLORS as readonly string[]).includes(value)
  )
}

function root(): HTMLElement | null {
  return typeof document === "undefined" ? null : document.documentElement
}

function tintOf(color: string | null | undefined): TintVariables | null {
  const parsed = parseSpaceColor(color)
  return parsed ? spaceTintVariables(spaceTint(parsed)) : null
}

function paint() {
  const el = root()
  if (!el) return
  const base = globalColor ?? readGlobalThemeColor()
  const vars = previewTint !== undefined ? previewTint : windowTint
  // Whatever tint is written (this module's or the boot script's) and not
  // wanted now goes.
  const stale: string[] = []
  for (let i = 0; i < el.style.length; i++) {
    const name = el.style.item(i)
    if (name.startsWith("--space-") && !(vars && name in vars)) {
      stale.push(name)
    }
  }
  const tintChanges =
    stale.length > 0 ||
    el.hasAttribute(SPACE_TINT_ATTRIBUTE) !== (vars != null) ||
    (vars != null &&
      Object.entries(vars).some(
        ([name, value]) => el.style.getPropertyValue(name) !== value
      ))
  const themeChanges =
    base != null &&
    (el.getAttribute("data-theme") !== base ||
      el.getAttribute(GLOBAL_THEME_ATTRIBUTE) !== base)
  // Nothing to write: a no-op must not touch <html> (any change there
  // restyles the whole page).
  if (!tintChanges && !themeChanges) return
  // What the tint-dependent properties are now, before they change: a tab
  // view hidden in the same step keeps them (`tintPinStyle`).
  noteOutgoingTint()
  if (base) {
    el.setAttribute("data-theme", base)
    el.setAttribute(GLOBAL_THEME_ATTRIBUTE, base)
  }
  for (const name of stale) el.style.removeProperty(name)
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      if (el.style.getPropertyValue(name) !== value) {
        el.style.setProperty(name, value)
      }
    }
    el.setAttribute(SPACE_TINT_ATTRIBUTE, "")
  } else {
    el.removeAttribute(SPACE_TINT_ATTRIBUTE)
  }
}

// ── Hidden views keep the tint they had ──────────────────────────────────

/**
 * The custom properties on `<html>` whose values follow the space tint: the
 * tint's own (`--space-l-*`, `--space-d-*`, written here) and the ones
 * globals.css computes from them on the root (the space-tint block, and what
 * reads those there). window-theme.test.ts checks globals.css against it.
 */
export const TINT_SENSITIVE_PROPERTIES: readonly string[] = [
  ...SPACE_TINT_TOKENS.flatMap((token) => [
    `--space-l-${token}`,
    `--space-d-${token}`,
  ]),
  ...SPACE_TINT_TOKENS.map((token) => `--space-${token}`),
  "--primary",
  "--primary-foreground",
  "--ring",
  "--accent",
  "--activity-accent",
  "--activity-ring-live",
  "--sidebar",
  "--sidebar-accent",
  "--sidebar-border",
  "--sidebar-primary",
  "--sidebar-primary-foreground",
  "--sidebar-ring",
]

type TintPin = Readonly<Record<string, string>>

/** The tint-dependent values before the last write, until that write has
 *  been on screen (a frame). */
let outgoing: TintPin | null = null
/** The values read last, for the rest of the frame they were read in. */
let current: TintPin | null = null
let frameClear: number | null = null

function clearNextFrame() {
  if (frameClear != null || typeof requestAnimationFrame !== "function") return
  frameClear = requestAnimationFrame(() => {
    frameClear = null
    outgoing = null
    current = null
  })
}

/** The tint-dependent properties as `<html>` has them now; null where the
 *  page has no theme stylesheet (nothing would be kept). */
function readTintValues(): TintPin | null {
  const el = root()
  if (!el || typeof getComputedStyle !== "function") return null
  const style = getComputedStyle(el)
  const values: Record<string, string> = {}
  for (const name of TINT_SENSITIVE_PROPERTIES) {
    // An absent property is kept absent: `initial` is its guaranteed-invalid
    // value, what a descendant inherits when the root has none.
    values[name] = style.getPropertyValue(name).trim() || "initial"
  }
  if (values["--primary"] === "initial") return null
  return values
}

function noteOutgoingTint() {
  if (outgoing) return
  outgoing = current ?? readTintValues()
  current = null
  clearNextFrame()
}

/**
 * What a tab view that is hidden now keeps of the window's tint, as inline
 * custom properties on its wrapper: the values it has (when the tint changes
 * in this same step — a space switched — the ones from before the change).
 *
 * Any change of a custom property on `<html>` restyles every element under
 * it in WebKit, and a window keeps many views mounted behind the one on
 * screen (hidden tabs, and the views of the spaces it left). An element whose
 * own computed values stay the same stops that restyle from going further
 * down, so a hidden view that keeps its tint costs nothing when the window
 * changes color; it takes the window's current tint as it is shown again.
 * Null when there is nothing to keep (no theme stylesheet: tests).
 */
export function tintPinStyle(): TintPin | null {
  if (outgoing) return outgoing
  if (!current) {
    current = readTintValues()
    clearNextFrame()
  }
  return current
}

/** The global color as the page started with it (before any provider ran). */
export function readGlobalThemeColor(): ThemeColor | null {
  const el = root()
  if (!el) return null
  const recorded = el.getAttribute(GLOBAL_THEME_ATTRIBUTE)
  if (isThemeColor(recorded)) return recorded
  const painted = el.getAttribute("data-theme")
  return isThemeColor(painted) ? painted : null
}

/** The user's global color changed (or is applied at start). */
export function applyThemeColor(color: ThemeColor): void {
  globalColor = color
  paint()
}

/** This window shows a space colored `color` (its stored text), or one
 *  without a color / no space (null): the tint follows. */
export function setWindowSpaceColor(color: string | null | undefined): void {
  windowTint = tintOf(color)
  paint()
}

/** Show `color` on this window while it is being picked (null: no color);
 *  `undefined` ends the preview, back to the space's own. */
export function previewWindowSpaceColor(
  color: string | null | undefined
): void {
  previewTint = color === undefined ? undefined : tintOf(color)
  paint()
}

/** Whether this window wears a space's tint now. */
export function windowHasSpaceTint(): boolean {
  return root()?.hasAttribute(SPACE_TINT_ATTRIBUTE) ?? false
}

/** Remember every colored space of `serverKey` for the boot script, by tab-set
 *  key (`default`, `s{id}`) and stored color text; entries of that server not
 *  listed go. */
export function cacheSpaceThemes(
  serverKey: string,
  colors: Record<string, string>
): void {
  try {
    const raw = localStorage.getItem(SPACE_THEME_CACHE_KEY)
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    const next: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(parsed ?? {})) {
      if (key.startsWith(`${serverKey}:`)) continue
      if (value && typeof value === "object") next[key] = value
    }
    for (const [tabSet, color] of Object.entries(colors)) {
      const vars = tintOf(color)
      if (vars) next[`${serverKey}:${tabSet}`] = vars
    }
    const blob = JSON.stringify(next)
    if (blob !== raw) localStorage.setItem(SPACE_THEME_CACHE_KEY, blob)
    localStorage.removeItem(LEGACY_SPACE_THEME_CACHE_KEY)
  } catch {
    /* storage unavailable: the tint arrives with the list instead */
  }
}

/** Test-only. */
export function __resetWindowThemeForTests(): void {
  globalColor = null
  windowTint = null
  previewTint = undefined
  outgoing = null
  current = null
  if (frameClear != null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(frameClear)
  }
  frameClear = null
}
