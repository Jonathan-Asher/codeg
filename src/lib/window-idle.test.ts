import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const focus = vi.hoisted(() => ({
  desktop: false,
  handler: null as ((event: { payload: boolean }) => void) | null,
  focused: true,
}))

vi.mock("./transport", () => ({ isDesktop: () => focus.desktop }))
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onFocusChanged: async (fn: (event: { payload: boolean }) => void) => {
      focus.handler = fn
      return () => {
        focus.handler = null
      }
    },
    isFocused: async () => focus.focused,
  }),
}))

import {
  WINDOW_IDLE_ATTRIBUTE,
  getWindowIdle,
  startWindowIdleTracking,
  subscribeWindowIdle,
  windowIsIdle,
} from "./window-idle"

let pageState: DocumentVisibilityState = "visible"
let docFocused = true

beforeEach(() => {
  pageState = "visible"
  docFocused = true
  focus.desktop = false
  focus.handler = null
  focus.focused = true
  vi.spyOn(document, "visibilityState", "get").mockImplementation(
    () => pageState
  )
  vi.spyOn(document, "hasFocus").mockImplementation(() => docFocused)
})

afterEach(() => {
  vi.restoreAllMocks()
})

const idleMark = () =>
  document.documentElement.hasAttribute(WINDOW_IDLE_ATTRIBUTE)

describe("windowIsIdle", () => {
  const doc = (visibilityState: DocumentVisibilityState, hasFocus: boolean) =>
    ({ visibilityState, hasFocus: () => hasFocus }) as Pick<
      Document,
      "visibilityState" | "hasFocus"
    >

  it("is idle whenever the page is hidden", () => {
    expect(windowIsIdle(doc("hidden", true), true)).toBe(true)
  })

  it("follows the native focus once known", () => {
    // A built-in browser tab focused: the document is not, the window is.
    expect(windowIsIdle(doc("visible", false), true)).toBe(false)
    expect(windowIsIdle(doc("visible", true), false)).toBe(true)
  })

  it("falls back to the document's focus", () => {
    expect(windowIsIdle(doc("visible", true), null)).toBe(false)
    expect(windowIsIdle(doc("visible", false), null)).toBe(true)
  })
})

describe("startWindowIdleTracking", () => {
  it("marks the page while the window is blurred or hidden", () => {
    const heard = vi.fn()
    const off = subscribeWindowIdle(heard)
    const stop = startWindowIdleTracking()
    try {
      expect(idleMark()).toBe(false)
      expect(getWindowIdle()).toBe(false)

      docFocused = false
      window.dispatchEvent(new Event("blur"))
      expect(idleMark()).toBe(true)
      expect(getWindowIdle()).toBe(true)
      expect(heard).toHaveBeenCalledTimes(1)

      docFocused = true
      window.dispatchEvent(new Event("focus"))
      expect(idleMark()).toBe(false)
      expect(getWindowIdle()).toBe(false)

      pageState = "hidden"
      document.dispatchEvent(new Event("visibilitychange"))
      expect(idleMark()).toBe(true)
    } finally {
      stop()
      off()
    }
    // Stopping clears the mark: nothing would ever take it off again.
    expect(idleMark()).toBe(false)
    expect(getWindowIdle()).toBe(false)
  })

  it("follows the native window's focus in the desktop app", async () => {
    focus.desktop = true
    focus.focused = true
    const stop = startWindowIdleTracking()
    try {
      await vi.waitFor(() => expect(focus.handler).not.toBeNull())
      // The document lost focus to a child webview; the window did not.
      docFocused = false
      window.dispatchEvent(new Event("blur"))
      await vi.waitFor(() => expect(idleMark()).toBe(false))

      focus.handler!({ payload: false })
      expect(idleMark()).toBe(true)
      focus.handler!({ payload: true })
      expect(idleMark()).toBe(false)
    } finally {
      stop()
    }
  })
})
