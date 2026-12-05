import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  APPEARANCE_INIT_SCRIPT,
  STORAGE_KEY_THEME_COLOR,
} from "./appearance-script"
import {
  GLOBAL_THEME_ATTRIBUTE,
  SPACE_THEME_CACHE_KEY,
  SPACE_TINT_ATTRIBUTE,
  __resetWindowThemeForTests,
  applyThemeColor,
  cacheSpaceThemes,
  previewWindowSpaceColor,
  readGlobalThemeColor,
  setWindowSpaceColor,
  windowHasSpaceTint,
} from "./window-theme"
import { parseSpaceColor, spaceTint, spaceTintVariables } from "./space-colors"

const root = () => document.documentElement
const frame = () => root().style.getPropertyValue("--space-l-frame")
const tintOf = (color: string) =>
  spaceTintVariables(spaceTint(parseSpaceColor(color)!))

function clearRoot() {
  root().removeAttribute("data-theme")
  root().removeAttribute(GLOBAL_THEME_ATTRIBUTE)
  root().removeAttribute(SPACE_TINT_ATTRIBUTE)
  root().removeAttribute("style")
}

beforeEach(() => {
  localStorage.clear()
  clearRoot()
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
  it("wears the space's tint over the global color, in this window only", () => {
    applyThemeColor("neutral")
    expect(root().getAttribute("data-theme")).toBe("neutral")
    expect(windowHasSpaceTint()).toBe(false)

    setWindowSpaceColor("#3b82f6;vivid")
    // The global preset stays underneath; the tint rides on top.
    expect(root().getAttribute("data-theme")).toBe("neutral")
    expect(windowHasSpaceTint()).toBe(true)
    expect(frame()).toBe(tintOf("#3b82f6;vivid")["--space-l-frame"])
    expect(root().style.getPropertyValue("--space-d-primary")).toMatch(
      /^oklch\(/
    )

    // Settings › Appearance changes the global color: it changes underneath.
    applyThemeColor("green")
    expect(root().getAttribute("data-theme")).toBe("green")
    expect(readGlobalThemeColor()).toBe("green")
    expect(windowHasSpaceTint()).toBe(true)

    // A space without a color (or a loose window): no tint, nothing left.
    setWindowSpaceColor(null)
    expect(windowHasSpaceTint()).toBe(false)
    expect(root().getAttribute("style") ?? "").not.toContain("--space-")
    expect(localStorage.getItem(STORAGE_KEY_THEME_COLOR)).toBeNull()
  })

  it("keeps the first release's preset names working", () => {
    applyThemeColor("neutral")
    setWindowSpaceColor("blue")
    expect(windowHasSpaceTint()).toBe(true)
    expect(frame()).toBe(tintOf("blue")["--space-l-frame"])
  })

  it("ignores text that is no color", () => {
    setWindowSpaceColor("plaid")
    expect(windowHasSpaceTint()).toBe(false)
  })

  it("previews a color being picked, then goes back to the space's own", () => {
    applyThemeColor("neutral")
    setWindowSpaceColor("#ef4444")
    const own = frame()
    previewWindowSpaceColor("oklch(0.66 0.17 148);subtle")
    expect(frame()).toBe(
      tintOf("oklch(0.66 0.17 148);subtle")["--space-l-frame"]
    )
    // Previewing "no color" shows the window without a tint.
    previewWindowSpaceColor(null)
    expect(windowHasSpaceTint()).toBe(false)
    // The space changes color meanwhile (another device): kept underneath.
    setWindowSpaceColor("#22c55e")
    expect(windowHasSpaceTint()).toBe(false)
    previewWindowSpaceColor(undefined)
    expect(frame()).toBe(tintOf("#22c55e")["--space-l-frame"])
    expect(frame()).not.toBe(own)
  })

  it("is remembered per server and space for the next window that opens on it", () => {
    localStorage.setItem("codeg-space-theme:v1", '{"local:s3":"blue"}')
    cacheSpaceThemes("remote-2", { s4: "red" })
    cacheSpaceThemes("local", { default: "violet", s3: "blue" })
    cacheSpaceThemes("local", { s3: "#ff8800;subtle", s9: "plaid" })
    const cache = JSON.parse(localStorage.getItem(SPACE_THEME_CACHE_KEY)!)
    expect(Object.keys(cache).sort()).toEqual(["local:s3", "remote-2:s4"])
    expect(cache["local:s3"]).toEqual(tintOf("#ff8800;subtle"))
    expect(cache["remote-2:s4"]).toEqual(tintOf("red"))
    // The first release's cache goes.
    expect(localStorage.getItem("codeg-space-theme:v1")).toBeNull()
  })
})

describe("the boot script", () => {
  function boot(url: string) {
    clearRoot()
    window.history.replaceState({}, "", url)
    ;(0, eval)(APPEARANCE_INIT_SCRIPT)
  }

  beforeEach(() => {
    localStorage.setItem(STORAGE_KEY_THEME_COLOR, "zinc")
    cacheSpaceThemes("local", { s3: "#3b82f6", default: "red" })
    cacheSpaceThemes("remote-2", { s3: "green;vivid" })
  })

  it("tints a window opening on a colored space before the first frame", () => {
    boot("/workspace?space=3")
    expect(root().getAttribute("data-theme")).toBe("zinc")
    expect(root().getAttribute(GLOBAL_THEME_ATTRIBUTE)).toBe("zinc")
    expect(root().hasAttribute(SPACE_TINT_ATTRIBUTE)).toBe(true)
    expect(frame()).toBe(tintOf("#3b82f6")["--space-l-frame"])
    boot("/workspace?remoteConnectionId=2&space=3")
    expect(frame()).toBe(tintOf("green;vivid")["--space-l-frame"])
    // A primary window shows the Default space.
    boot("/workspace")
    expect(frame()).toBe(tintOf("red")["--space-l-frame"])
  })

  it("leaves loose windows and other pages untinted", () => {
    boot("/workspace?win=41")
    expect(root().hasAttribute(SPACE_TINT_ATTRIBUTE)).toBe(false)
    boot("/workspace?win=41&space=default")
    expect(frame()).toBe(tintOf("red")["--space-l-frame"])
    boot("/settings")
    expect(root().hasAttribute(SPACE_TINT_ATTRIBUTE)).toBe(false)
    expect(root().getAttribute("data-theme")).toBe("zinc")
  })

  it("writes nothing it does not recognise from the cache", () => {
    localStorage.setItem(
      SPACE_THEME_CACHE_KEY,
      JSON.stringify({
        "local:s3": {
          "--space-l-frame": "red; background: url(x)",
          "--primary": "oklch(0.5 0.2 30)",
          "--space-d-frame": "oklch(0.24 0.04 30)",
        },
      })
    )
    boot("/workspace?space=3")
    expect(frame()).toBe("")
    expect(root().style.getPropertyValue("--primary")).toBe("")
    expect(root().style.getPropertyValue("--space-d-frame")).toBe(
      "oklch(0.24 0.04 30)"
    )
  })

  it("ignores a broken cache", () => {
    localStorage.setItem(SPACE_THEME_CACHE_KEY, "{oops")
    boot("/workspace?space=3")
    expect(root().getAttribute("data-theme")).toBe("zinc")
    expect(root().hasAttribute(SPACE_TINT_ATTRIBUTE)).toBe(false)
  })

  it("hands over to the page: a window on a space without a color sheds the remembered tint", () => {
    boot("/workspace?space=3")
    expect(root().hasAttribute(SPACE_TINT_ATTRIBUTE)).toBe(true)
    applyThemeColor("zinc")
    setWindowSpaceColor(null)
    expect(root().hasAttribute(SPACE_TINT_ATTRIBUTE)).toBe(false)
    expect(root().getAttribute("style") ?? "").not.toContain("--space-")
  })
})
