"use client"

/**
 * Whether the window is out of the user's way — another app is active, or the
 * window is hidden. Marked with `data-window-idle` on `<html>`, so the endless
 * decorative motion (spinners, pulses, the running step's shimmer, the
 * composer's flowing border) pauses (globals.css), and readable through
 * `useWindowIdle` by what animates in script: a streaming reply then neither
 * fades its text in nor eases its scroll. Each of those keeps the engine
 * drawing a frame every 16 ms, and a window left open beside other work pays
 * that the whole day on battery. Everything that carries information —
 * streamed text, statuses, counts — keeps updating; only the motion waits, and
 * it picks up when the window comes back.
 *
 * Focus is the native window's in the desktop app (Tauri), because the
 * document alone disagrees in one real case: typing into a built-in browser
 * tab (a child webview) leaves this document unfocused in a window the user
 * is working in. In a browser it is the document's own.
 */

import { isDesktop } from "./transport"

export const WINDOW_IDLE_ATTRIBUTE = "data-window-idle"

/** Whether the window counts as idle, from what is known right now. */
export function windowIsIdle(
  doc: Pick<Document, "visibilityState" | "hasFocus">,
  nativeFocused: boolean | null
): boolean {
  if (doc.visibilityState === "hidden") return true
  if (nativeFocused !== null) return !nativeFocused
  return typeof doc.hasFocus === "function" ? !doc.hasFocus() : false
}

// The current answer, for the few places that change what they render (not
// only how it moves) while the window is idle — see `useWindowIdle`.
let idleNow = false
const idleListeners = new Set<() => void>()

function setIdle(idle: boolean): void {
  if (idle === idleNow) return
  idleNow = idle
  for (const listener of idleListeners) listener()
}

/** Whether the window is idle right now (false until tracking starts). */
export function getWindowIdle(): boolean {
  return idleNow
}

export function subscribeWindowIdle(onChange: () => void): () => void {
  idleListeners.add(onChange)
  return () => {
    idleListeners.delete(onChange)
  }
}

/**
 * Follow the window's focus and visibility, keeping the attribute current,
 * until the returned stop function runs.
 */
export function startWindowIdleTracking(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {}
  }
  let nativeFocused: boolean | null = null
  let stopped = false
  let unlistenNative: (() => void) | null = null

  const apply = () => {
    if (stopped) return
    const root = document.documentElement
    const idle = windowIsIdle(document, nativeFocused)
    setIdle(idle)
    if (idle) {
      if (!root.hasAttribute(WINDOW_IDLE_ATTRIBUTE)) {
        root.setAttribute(WINDOW_IDLE_ATTRIBUTE, "")
      }
    } else if (root.hasAttribute(WINDOW_IDLE_ATTRIBUTE)) {
      root.removeAttribute(WINDOW_IDLE_ATTRIBUTE)
    }
  }

  window.addEventListener("focus", apply)
  window.addEventListener("blur", apply)
  document.addEventListener("visibilitychange", apply)
  apply()

  if (isDesktop()) {
    void (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window")
        const win = getCurrentWindow()
        let events = 0
        const unlisten = await win.onFocusChanged(({ payload }) => {
          events += 1
          nativeFocused = payload
          apply()
        })
        if (stopped) {
          unlisten()
          return
        }
        unlistenNative = unlisten
        const before = events
        const focused = await win.isFocused()
        if (events === before) nativeFocused = focused
        apply()
      } catch {
        // No native focus to follow: the document's stands in.
      }
    })()
  }

  return () => {
    stopped = true
    window.removeEventListener("focus", apply)
    window.removeEventListener("blur", apply)
    document.removeEventListener("visibilitychange", apply)
    unlistenNative?.()
    document.documentElement.removeAttribute(WINDOW_IDLE_ATTRIBUTE)
    setIdle(false)
  }
}
