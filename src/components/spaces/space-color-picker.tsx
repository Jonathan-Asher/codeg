"use client"

/**
 * The space editor's color field: the palette, a custom color (a hue slider,
 * the system color picker, or a hex code), how strongly the window takes it,
 * and a small picture of a window wearing it. The value is the space's stored
 * color text (`space-colors.ts`); null is no color.
 */

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { Check } from "lucide-react"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import {
  DEFAULT_SPACE_INTENSITY,
  SPACE_INTENSITIES,
  SPACE_PALETTE,
  formatSpaceColor,
  hexToOklch,
  oklchToHex,
  paletteEntryOf,
  paletteSpec,
  parseSpaceColor,
  spaceTint,
  type SpaceIntensity,
} from "@/lib/space-colors"

/** Lightness and chroma a hue from the slider takes: about the palette's
 *  middle, so a custom hue sits among them. */
const SLIDER_L = 0.64
const SLIDER_C = 0.18

const HUE_TRACK = `linear-gradient(to right, ${Array.from(
  { length: 13 },
  (_, i) => oklchToHex({ l: 0.7, c: 0.16, h: i * 30 })
).join(", ")})`

const CUSTOM_SWATCH = `conic-gradient(${Array.from({ length: 7 }, (_, i) =>
  oklchToHex({ l: 0.7, c: 0.16, h: i * 60 })
).join(", ")})`

const round1 = (v: number) => Math.round(v * 10) / 10

function sliderSpec(hue: number): string {
  return `oklch(${SLIDER_L} ${SLIDER_C} ${round1(hue)})`
}

function isDarkMode(): boolean {
  return (
    typeof document !== "undefined" &&
    document.documentElement.classList.contains("dark")
  )
}

const SWATCH =
  "relative flex size-6 items-center justify-center rounded-full outline-none ring-offset-2 ring-offset-background transition-transform duration-100 hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring"

export function SpaceColorPicker({
  value,
  onChange,
}: {
  value: string | null
  onChange: (next: string | null) => void
}) {
  const t = useTranslations("Spaces")
  const parsed = parseSpaceColor(value)
  const intensity: SpaceIntensity = parsed?.intensity ?? DEFAULT_SPACE_INTENSITY
  const palette = paletteEntryOf(parsed)
  const [customOpen, setCustomOpen] = useState(parsed != null && !palette)
  const showCustom = customOpen || (parsed != null && !palette)
  const hex = parsed ? oklchToHex(parsed) : "#6b7cff"
  const [hexDraft, setHexDraft] = useState<string | null>(null)

  const set = (spec: string | null, next: SpaceIntensity = intensity) =>
    onChange(formatSpaceColor(spec, next))

  const choosePalette = (spec: string | null) => {
    setCustomOpen(false)
    setHexDraft(null)
    set(spec)
  }

  const chooseHex = (raw: string) => {
    const color = hexToOklch(raw)
    if (!color) return false
    const normalized = raw.trim().startsWith("#")
      ? raw.trim()
      : `#${raw.trim()}`
    set(normalized.toLowerCase())
    return true
  }

  const [dark] = useState(isDarkMode)
  const preview = useMemo(() => {
    if (!parsed) return null
    const tint = spaceTint(parsed)
    return dark ? tint.dark : tint.light
  }, [parsed, dark])

  return (
    <div className="flex flex-col gap-2.5" data-space-color-picker>
      <div
        role="radiogroup"
        aria-label={t("colorLabel")}
        className="grid grid-cols-10 justify-items-center gap-y-2"
      >
        <button
          type="button"
          role="radio"
          aria-label={t("noColor")}
          title={t("noColor")}
          aria-checked={parsed == null}
          data-space-color="none"
          onClick={() => choosePalette(null)}
          className={cn(
            SWATCH,
            "border border-dashed border-muted-foreground/50 text-[0.625rem] text-muted-foreground",
            parsed == null && "ring-2 ring-foreground/60"
          )}
        >
          ∅
        </button>
        {SPACE_PALETTE.map((entry) => {
          const selected = palette?.id === entry.id
          const name = t(`colors.${entry.id}`)
          return (
            <button
              key={entry.id}
              type="button"
              role="radio"
              aria-label={name}
              title={name}
              aria-checked={selected}
              data-space-color={entry.id}
              onClick={() => choosePalette(paletteSpec(entry))}
              className={cn(SWATCH, selected && "ring-2 ring-foreground/60")}
              style={{ backgroundColor: oklchToHex(entry) }}
            >
              {selected && (
                <Check
                  className="size-3.5 text-white mix-blend-difference"
                  aria-hidden="true"
                />
              )}
            </button>
          )
        })}
        <button
          type="button"
          role="radio"
          aria-label={t("customColor")}
          title={t("customColor")}
          aria-checked={showCustom}
          data-space-color="custom"
          onClick={() => {
            setCustomOpen(true)
            if (!parsed || palette) {
              set(sliderSpec(parsed?.h ?? 250))
            }
          }}
          className={cn(SWATCH, showCustom && "ring-2 ring-foreground/60")}
          style={{
            background:
              showCustom && parsed ? oklchToHex(parsed) : CUSTOM_SWATCH,
          }}
        />
      </div>

      {showCustom && (
        <div className="flex items-center gap-2" data-space-custom-color>
          <input
            type="range"
            min={0}
            max={359}
            step={1}
            value={Math.round(parsed?.h ?? 250)}
            aria-label={t("hue")}
            onChange={(e) => {
              setHexDraft(null)
              set(sliderSpec(Number(e.target.value)))
            }}
            className="space-hue-slider h-3 min-w-0 flex-1 cursor-pointer appearance-none rounded-full"
            style={{ background: HUE_TRACK }}
            data-space-hue
          />
          <label
            className="relative size-7 shrink-0 cursor-pointer overflow-hidden rounded-md border border-border"
            title={t("pickColor")}
            style={{ backgroundColor: hex }}
          >
            <input
              type="color"
              value={hex}
              aria-label={t("pickColor")}
              onChange={(e) => {
                setHexDraft(null)
                chooseHex(e.target.value)
              }}
              className="absolute inset-0 size-full cursor-pointer opacity-0"
            />
          </label>
          <Input
            value={hexDraft ?? hex}
            onChange={(e) => {
              setHexDraft(e.target.value)
              chooseHex(e.target.value)
            }}
            onBlur={() => setHexDraft(null)}
            aria-label={t("hexLabel")}
            spellCheck={false}
            maxLength={7}
            className="h-7 w-[5.5rem] shrink-0 px-2 font-mono text-xs"
            data-space-hex
          />
        </div>
      )}

      <div className="flex items-center gap-3">
        <span className="text-muted-foreground">{t("intensityLabel")}</span>
        <div
          role="radiogroup"
          aria-label={t("intensityLabel")}
          className="inline-flex rounded-md border border-border p-0.5"
        >
          {SPACE_INTENSITIES.map((option) => (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={intensity === option}
              disabled={!parsed}
              data-space-intensity={option}
              onClick={() => parsed && set(parsed.spec, option)}
              className={cn(
                "rounded px-2.5 py-0.5 text-xs text-muted-foreground transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                parsed &&
                  intensity === option &&
                  "bg-primary text-primary-foreground"
              )}
            >
              {t(`intensity.${option}`)}
            </button>
          ))}
        </div>
      </div>

      {preview && (
        <div
          aria-hidden="true"
          data-space-color-preview
          className="flex h-14 overflow-hidden rounded-lg border border-border"
          style={{ backgroundColor: preview.frame }}
        >
          <div className="flex w-1/4 flex-col gap-1 p-1.5">
            <span
              className="h-1.5 w-4/5 rounded-full"
              style={{ backgroundColor: preview["frame-border"] }}
            />
            <span
              className="h-2.5 rounded"
              style={{ backgroundColor: preview["frame-accent"] }}
            />
            <span
              className="h-1.5 w-3/5 rounded-full"
              style={{ backgroundColor: preview["frame-border"] }}
            />
          </div>
          <div className="flex flex-1 flex-col pt-1.5">
            <div className="flex h-3 items-end gap-1 px-1">
              <span className="h-full w-12 rounded-t bg-background" />
              <span
                className="mb-0.5 h-1.5 w-8 rounded-full"
                style={{ backgroundColor: preview["frame-border"] }}
              />
            </div>
            <div className="flex flex-1 items-center justify-end gap-2 bg-background px-2">
              <span className="h-1.5 w-16 rounded-full bg-muted" />
              <span
                className="h-4 w-10 rounded-full"
                style={{ backgroundColor: preview.primary }}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
