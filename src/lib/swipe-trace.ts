/**
 * How each two-finger swipe the page heard began, as one line in the app's
 * log (`[client-trace] swipe: …`, through `log_client_error`), so a swipe
 * that did nothing in the real app can be read afterwards: where it started,
 * what was under the fingers, the box the native side was last given, what
 * held the keyboard, and what became of it.
 *
 *   sidebar native at=212,388 dx=7 decision=track
 *   under=div.flex.h-8[data-conv-key] region=0,0 320x868 focus=composer
 *
 * One line per gesture, never one per move, and at most a few a minute. Only
 * the shape of the page goes in: tags, class names, data attribute names —
 * never text, values or ids.
 */

import { getShellTransport } from "@/lib/transport"
import type { CssRect } from "@/lib/space-swipe/native"
import {
  COMPOSER_SELECTOR,
  TEXT_FIELD_SELECTOR,
} from "@/lib/space-swipe/under-fingers"

export type SwipeSurface = "sidebar" | "content"

/** Where the gesture's phases came from: the native side (macOS app) or the
 *  page's own wheel events. */
export type SwipeSource = "native" | "wheel"

export type SwipeDecision =
  /** Taken: the transition follows the fingers. */
  | "track"
  /** Something under the fingers scrolls that way itself (`by`). */
  | "scroller"
  /** Started over the composer or a text field (`by`): left to it. */
  | "editable"
  /** A transition (or a tab swipe) was already under way. */
  | "busy"
  /** Not taken: nowhere to go (no spaces, no tab history, no tab here). */
  | "refused"
  /** Nothing of the surface under the fingers. */
  | "outside"

export interface SwipeStart {
  surface: SwipeSurface
  source: SwipeSource
  /** Where the fingers started, CSS px (native only). */
  x?: number | null
  y?: number | null
  /** The travel when it was read as sideways, positive toward the next. */
  dx: number
  under: Element | null
  /** The box the native side was last told (native only). */
  region?: CssRect | null
  decision: SwipeDecision
  /** The element that kept the gesture (`scroller`, `editable`). */
  by?: Element | null
  /** What the busy transition is doing, and for how long (`busy`). */
  busy?: string | null
  /** The same for one this gesture took over from (`track`). */
  over?: string | null
}

const MAX_LINES_PER_MINUTE = 20
const MAX_CLASSES = 3
const MAX_DATA_ATTRS = 3

/** An element as a short selector: `div.flex.h-8[data-conv-key]`. */
export function describeElement(el: Element | null | undefined): string {
  if (!el) return "-"
  const tag = el.tagName.toLowerCase()
  const raw =
    typeof el.className === "string"
      ? el.className
      : (el.getAttribute("class") ?? "")
  const classes = raw
    .split(/\s+/)
    .filter((c) => c && /^[\w:./@[\]()%#-]+$/.test(c))
    .slice(0, MAX_CLASSES)
    .map((c) => `.${c}`)
    .join("")
  const data = Array.from(el.attributes)
    .map((a) => a.name)
    .filter((name) => name.startsWith("data-"))
    .slice(0, MAX_DATA_ATTRS)
  return `${tag}${classes}${data.length ? `[${data.join(",")}]` : ""}`
}

/** What holds the keyboard: the composer, another text field, or neither. */
export function focusKind(): "composer" | "editable" | "-" {
  if (typeof document === "undefined") return "-"
  const active = document.activeElement
  if (!active || active === document.body) return "-"
  if (active.closest(COMPOSER_SELECTOR)) return "composer"
  if (active.matches(TEXT_FIELD_SELECTOR)) return "editable"
  return "-"
}

const px = (value: number) => String(Math.round(value))

function regionText(region: CssRect | null | undefined): string {
  if (region === undefined) return ""
  if (region === null) return "none"
  return `${px(region.x)},${px(region.y)} ${px(region.width)}x${px(region.height)}`
}

/** The line for one gesture start. */
export function swipeStartLine(start: SwipeStart): string {
  const at =
    start.x != null && start.y != null
      ? ` at=${px(start.x)},${px(start.y)}`
      : ""
  const parts = [
    `${start.surface} ${start.source}${at} dx=${px(start.dx)} decision=${start.decision}`,
    `under=${describeElement(start.under)}`,
  ]
  if (start.by) parts.push(`by=${describeElement(start.by)}`)
  if (start.busy) parts.push(`busy=${start.busy}`)
  if (start.over) parts.push(`over=${start.over}`)
  const region = regionText(start.region)
  if (region) parts.push(`region=${region}`)
  parts.push(`focus=${focusKind()}`)
  return parts.join(" ")
}

type Sink = (line: string) => void

/** The default sink: the line goes to the app's log (the window's own
 *  backend; in a browser, the server the page came from). */
export const logSwipeTraceLine: Sink = (line) => {
  try {
    void getShellTransport()
      .call("log_client_error", {
        report: { kind: "trace", scope: "swipe", message: line },
      })
      .catch(() => {})
  } catch {
    /* no backend to tell: the swipe itself is unaffected */
  }
}

// Off in unit tests unless a test sets a sink (`setSwipeTraceSink`).
let sink: Sink | null =
  typeof process !== "undefined" && process.env.NODE_ENV === "test"
    ? null
    : logSwipeTraceLine

let sentInMinute = 0
let minuteStart = 0

/** Where trace lines go (null: tracing off). Tests pass their own. */
export function setSwipeTraceSink(next: Sink | null): void {
  sink = next
  sentInMinute = 0
  minuteStart = 0
}

/** Write one gesture's start (rate-limited). */
export function traceSwipeStart(start: SwipeStart): void {
  const target = sink
  if (!target) return
  const t = Date.now()
  if (t - minuteStart >= 60_000) {
    minuteStart = t
    sentInMinute = 0
  }
  if (sentInMinute >= MAX_LINES_PER_MINUTE) return
  sentInMinute++
  try {
    target(swipeStartLine(start))
  } catch {
    /* a trace never breaks a swipe */
  }
}
