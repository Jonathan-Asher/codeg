import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  APPEARANCE_INIT_SCRIPT,
  STORAGE_KEY_THEME_COLOR,
} from "./appearance-script"
import {
  GLOBAL_THEME_ATTRIBUTE,
  SPACE_THEME_CACHE_KEY,
  __resetWindowThemeForTests,
  applyThemeColor,
  cacheSpaceThemes,
  readGlobalThemeColor,
  setWindowThemeOverride,
} from "./window-theme"

const root = () => document.documentElement

beforeEach(() => {
  localStorage.clear()
  root().removeAttribute("data-theme")
  root().removeAttribute(GLOBAL_THEME_ATTRIBUTE)
  __resetWindowThemeForTests()
  vi.stubGlobal(
    "matchMedia",
    vi.fn().mockReturnValue({ matches: false }) as unknown as typeof matchMedia
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  window.history.replaceState({}, "", "/")
})

describe("a window showing a colored space", () => {
  it("paints with the space's color, in this window only", () => {
    applyThemeColor("neutral")
    expect(root().getAttribute("data-theme")).toBe("neutral")
    setWindowThemeOverride("blue")
    expect(root().getAttribute("data-theme")).toBe("blue")
    expect(root().getAttribute(GLOBAL_THEME_ATTRIBUTE)).toBe("neutral")
    // Settings › Appearance (here or in another window) changes the global
    // color: it waits under the space's.
    applyThemeColor("green")
    expect(root().getAttribute("data-theme")).toBe("blue")
    expect(readGlobalThemeColor()).toBe("green")
    // Back on a space without a color (or a loose window): the global one.
    setWindowThemeOverride(null)
    expect(root().getAttribute("data-theme")).toBe("green")
    // Nothing of it is stored as the global choice.
    expect(localStorage.getItem(STORAGE_KEY_THEME_COLOR)).toBeNull()
  })

  it("is remembered per server and space for the next window that opens on it", () => {
    cacheSpaceThemes("remote-2", { s4: "red" })
    cacheSpaceThemes("local", { default: "violet", s3: "blue" })
    cacheSpaceThemes("local", { s3: "rose" })
    expect(JSON.parse(localStorage.getItem(SPACE_THEME_CACHE_KEY)!)).toEqual({
      "remote-2:s4": "red",
      "local:s3": "rose",
    })
  })
})

describe("the boot script", () => {
  function boot(url: string) {
    window.history.replaceState({}, "", url)
    ;(0, eval)(APPEARANCE_INIT_SCRIPT)
  }

  beforeEach(() => {
    localStorage.setItem(STORAGE_KEY_THEME_COLOR, "zinc")
    localStorage.setItem(
      SPACE_THEME_CACHE_KEY,
      JSON.stringify({
        "local:s3": "blue",
        "local:default": "red",
        "remote-2:s3": "green",
      })
    )
  })

  it("paints a window opening on a colored space before the first frame", () => {
    boot("/workspace?space=3")
    expect(root().getAttribute("data-theme")).toBe("blue")
    expect(root().getAttribute(GLOBAL_THEME_ATTRIBUTE)).toBe("zinc")
    expect(readGlobalThemeColor()).toBe("zinc")
    boot("/workspace?remoteConnectionId=2&space=3")
    expect(root().getAttribute("data-theme")).toBe("green")
    // A primary window shows the Default space.
    boot("/workspace")
    expect(root().getAttribute("data-theme")).toBe("red")
  })

  it("leaves loose windows and other pages on the global color", () => {
    boot("/workspace?win=41")
    expect(root().getAttribute("data-theme")).toBe("zinc")
    boot("/workspace?win=41&space=default")
    expect(root().getAttribute("data-theme")).toBe("red")
    boot("/settings")
    expect(root().getAttribute("data-theme")).toBe("zinc")
  })

  it("ignores a broken cache", () => {
    localStorage.setItem(SPACE_THEME_CACHE_KEY, "{oops")
    boot("/workspace?space=3")
    expect(root().getAttribute("data-theme")).toBe("zinc")
  })
})
