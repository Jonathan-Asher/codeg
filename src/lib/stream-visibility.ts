/**
 * Which connections' transcripts are on screen right now, so streaming into
 * one that is not can wait (see `streamFlushDelayMs` and its caller in
 * `acp-connections-context.tsx`).
 *
 * Every open tab keeps its whole view mounted, hidden tabs included, so a
 * delta for a background session is rendered exactly like one in front of
 * the user: the reply re-parsed, laid out, scrolled to its end. Three
 * sessions streaming behind one idle tab kept the web view busy most of a
 * core with nothing visible changing. Nobody reads a hidden tab, so its
 * deltas coalesce for a second instead of a frame (every tab's for longer
 * while the whole window is hidden); the moment it shows (its tab comes
 * forward, the window comes back) whatever is queued lands at once.
 *
 * Only the coalescing window changes. Every event that mutates the live
 * message — a tool card, a permission prompt, the end of the turn — still
 * flushes the queue first, so nothing lands late or out of order.
 *
 * A key with no view reporting here (no panel mounted for it) keeps the
 * normal window: nothing renders it either way.
 */

import { getWindowIdle, subscribeWindowIdle } from "./window-idle"

/** How long a background tab's deltas coalesce: one batch a second. */
export const HIDDEN_STREAM_FLUSH_MS = 1000
/**
 * How long the front tab's deltas coalesce while the window is unfocused
 * (`getWindowIdle()`): still updates live once a second if visible beside
 * another app, while avoiding 60fps layout and GPU commits while out of focus.
 */
export const UNFOCUSED_STREAM_FLUSH_MS = 1000
/**
 * How long deltas coalesce while the whole page is hidden (the window
 * minimized, covered, the app hidden): every tab, the front one included.
 * The engine draws nothing then, so a batch is all script — rebuilding the
 * reply and its rows — and fewer of them is all there is to save.
 */
export const PAGE_HIDDEN_STREAM_FLUSH_MS = 4000

type ShownListener = (contextKey: string) => void

interface ViewEntry {
  token: symbol
  shown: boolean
}

const views = new Map<string, ViewEntry>()
const listeners = new Set<ShownListener>()
let listening = false

function pageVisible(): boolean {
  return typeof document === "undefined"
    ? true
    : document.visibilityState !== "hidden"
}

function notify(contextKey: string): void {
  for (const listener of listeners) {
    try {
      listener(contextKey)
    } catch (err) {
      console.debug("[stream-visibility] listener failed:", err)
    }
  }
}

function flushShownViews(): void {
  if (!pageVisible() || getWindowIdle()) return
  for (const [key, entry] of views) {
    if (entry.shown) notify(key)
  }
}

function listen(): void {
  if (listening) return
  listening = true
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", flushShownViews)
  }
  subscribeWindowIdle(flushShownViews)
}

export interface StreamView {
  /** Whether the view is on screen now (its tab visible). */
  update(shown: boolean): void
  /** The view is gone (unmounted). */
  dispose(): void
}

/**
 * A view of `contextKey`'s transcript, reporting whether it is on screen.
 * A later view of the same key replaces an earlier one, and disposing a
 * replaced view does nothing.
 */
export function registerStreamView(
  contextKey: string,
  shown: boolean
): StreamView {
  listen()
  const token = Symbol(contextKey)
  views.set(contextKey, { token, shown })
  const current = () => {
    const entry = views.get(contextKey)
    return entry?.token === token ? entry : null
  }
  return {
    update(next) {
      const entry = current()
      if (!entry || entry.shown === next) return
      entry.shown = next
      if (next && pageVisible() && !getWindowIdle()) notify(contextKey)
    },
    dispose() {
      if (current()) views.delete(contextKey)
    },
  }
}

/**
 * How long `contextKey`'s deltas may wait, when it has a view and nobody can
 * see it: its tab is in the background (`HIDDEN_STREAM_FLUSH_MS`), or the
 * whole page is hidden (`PAGE_HIDDEN_STREAM_FLUSH_MS`). `null` = on screen,
 * or no view: the normal window.
 */
export function streamHoldMs(contextKey: string): number | null {
  const entry = views.get(contextKey)
  if (!entry) return null
  if (!pageVisible()) return PAGE_HIDDEN_STREAM_FLUSH_MS
  if (getWindowIdle()) return UNFOCUSED_STREAM_FLUSH_MS
  return entry.shown ? null : HIDDEN_STREAM_FLUSH_MS
}

/**
 * Called with a key whose view has just come on screen, so whatever was held
 * back for it can land now.
 */
export function onStreamViewShown(listener: ShownListener): () => void {
  listen()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Test-only: forget every report and listener. */
export function resetStreamVisibilityForTests(): void {
  views.clear()
  listeners.clear()
}
