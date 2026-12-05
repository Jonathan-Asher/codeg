/**
 * The theme color THIS window paints with: the user's global choice
 * (Settings › Appearance, kept in `codeg-theme-color` and followed by every
 * window), unless the window shows a space with a color of its own, which
 * then wins in this window only (`<html data-theme>`).
 *
 * `AppearanceProvider` applies the global color through `applyThemeColor`,
 * so a change to it never paints over a space's color; the space bar sets the
 * override as the window moves between spaces. The boot script
 * (`appearance-script.ts`) applies a remembered override before the first
 * paint (`SPACE_THEME_CACHE_KEY`) and records the global color in
 * `data-theme-global`, so the provider starts from the right one.
 */

import { THEME_COLORS, type ThemeColor } from "@/lib/theme-presets"

/** `{ "<serverKey>:<tabSetKey>": "<color>" }` for every space with a color,
 *  so a window opening on one paints with it from the first frame. */
export const SPACE_THEME_CACHE_KEY = "codeg-space-theme:v1"

/** Where the boot script leaves the global color when it paints a space's. */
export const GLOBAL_THEME_ATTRIBUTE = "data-theme-global"

let globalColor: ThemeColor | null = null
let override: ThemeColor | null = null

export function isThemeColor(value: unknown): value is ThemeColor {
  return (
    typeof value === "string" &&
    (THEME_COLORS as readonly string[]).includes(value)
  )
}

function root(): HTMLElement | null {
  return typeof document === "undefined" ? null : document.documentElement
}

function paint() {
  const el = root()
  if (!el) return
  const base = globalColor ?? readGlobalThemeColor()
  const color = override ?? base
  if (color) el.setAttribute("data-theme", color)
  if (base) el.setAttribute(GLOBAL_THEME_ATTRIBUTE, base)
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

/** This window shows a space colored `color`, or none (null): its own color
 *  goes, the global one is back. */
export function setWindowThemeOverride(color: ThemeColor | null): void {
  if (override === color) return
  override = color
  paint()
}

export function windowThemeOverride(): ThemeColor | null {
  return override
}

/** Remember every colored space of `serverKey` for the boot script, by tab-set
 *  key (`default`, `s{id}`); entries of that server not listed go. */
export function cacheSpaceThemes(
  serverKey: string,
  colors: Record<string, ThemeColor>
): void {
  try {
    const raw = localStorage.getItem(SPACE_THEME_CACHE_KEY)
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    const next: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed ?? {})) {
      if (key.startsWith(`${serverKey}:`)) continue
      if (isThemeColor(value)) next[key] = value
    }
    for (const [tabSet, color] of Object.entries(colors)) {
      next[`${serverKey}:${tabSet}`] = color
    }
    const blob = JSON.stringify(next)
    if (blob !== raw) localStorage.setItem(SPACE_THEME_CACHE_KEY, blob)
  } catch {
    /* storage unavailable: the color arrives with the list instead */
  }
}

/** Test-only. */
export function __resetWindowThemeForTests(): void {
  globalColor = null
  override = null
}
