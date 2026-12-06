import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  APPEARANCE_INIT_SCRIPT,
  STORAGE_KEY_THEME_COLOR,
} from "./appearance-script"
import fs from "node:fs"
import path from "node:path"
import {
  GLOBAL_THEME_ATTRIBUTE,
  SPACE_THEME_CACHE_KEY,
  SPACE_TINT_ATTRIBUTE,
  TINT_SENSITIVE_PROPERTIES,
  __resetWindowThemeForTests,
  applyThemeColor,
  cacheSpaceThemes,
  previewWindowSpaceColor,
  readGlobalThemeColor,
  setWindowSpaceColor,
  tintPinStyle,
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

describe("a hidden view keeps the tint it had", () => {
  // The theme's own tokens as globals.css would put them on <html>
  // (jsdom does not compute the stylesheet's).
  const theme = () =>
    root().style.setProperty("--primary", "oklch(0.5 0.1 100)")

  function captureFrames() {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.push(cb)
      return frames.length
    })
    vi.stubGlobal("cancelAnimationFrame", () => {})
    return () => {
      for (const cb of frames.splice(0)) cb(0)
    }
  }

  it("has nothing to keep where the page has no theme stylesheet", () => {
    expect(tintPinStyle()).toBeNull()
  })

  it("keeps the values from before a tint written in the same step", () => {
    const nextFrame = captureFrames()
    theme()
    setWindowSpaceColor("#3b82f6;vivid")
    const pin = tintPinStyle()
    // What every view had until now: the theme's, and no tint at all.
    expect(pin?.["--primary"]).toBe("oklch(0.5 0.1 100)")
    expect(pin?.["--space-l-frame"]).toBe("initial")
    // The same object for the whole step (every view hidden in it).
    expect(tintPinStyle()).toBe(pin)
    // Once that step is on screen, a view hidden from then on keeps the
    // tint as it is.
    nextFrame()
    expect(tintPinStyle()?.["--space-l-frame"]).toBe(
      tintOf("#3b82f6;vivid")["--space-l-frame"]
    )
  })

  it("leaves <html> alone when nothing changes", () => {
    captureFrames()
    theme()
    applyThemeColor("neutral")
    setWindowSpaceColor("#3b82f6;vivid")
    const setAttribute = vi.spyOn(root(), "setAttribute")
    const setProperty = vi.spyOn(root().style, "setProperty")
    setWindowSpaceColor("#3b82f6;vivid")
    applyThemeColor("neutral")
    expect(setAttribute).not.toHaveBeenCalled()
    expect(setProperty).not.toHaveBeenCalled()
    setAttribute.mockRestore()
    setProperty.mockRestore()
  })

  it("lists every property globals.css computes from the tint on the root", () => {
    const css = fs.readFileSync(
      path.resolve(process.cwd(), "src/app/globals.css"),
      "utf8"
    )
    const rootVars = rootCustomProperties(css)
    // Everything the tint's own variables reach on the root, transitively.
    const reached = new Set(
      TINT_SENSITIVE_PROPERTIES.filter((name) => /^--space-[ld]-/.test(name))
    )
    for (let grew = true; grew; ) {
      grew = false
      for (const [name, value] of rootVars) {
        if (reached.has(name)) continue
        const refs = [...value.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1])
        if (refs.some((ref) => reached.has(ref))) {
          reached.add(name)
          grew = true
        }
      }
    }
    expect(reached.size).toBeGreaterThan(30)
    expect(
      [...reached].filter((name) => !TINT_SENSITIVE_PROPERTIES.includes(name))
    ).toEqual([])
  })
})

/**
 * The custom properties globals.css declares on the root element: in rules
 * whose every selector is one compound selector naming the root (`:root…`,
 * `html…`) or what is set on it (`[data-theme…]`, `.dark…`), at any depth of
 * `@media` / `@supports` / `@layer`; `@theme` and the like are not rules on
 * the page.
 */
function rootCustomProperties(css: string): [string, string][] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "")
  const out: [string, string][] = []
  const rootLike = (selector: string) =>
    selector
      .split(",")
      .map((part) => part.trim())
      .every(
        (part) =>
          /^(:root|html|\[data-theme|\.dark)/.test(part) &&
          !/[\s>+~]/.test(part.replace(/\[[^\]]*\]/g, ""))
      )
  const walk = (from: number, to: number) => {
    let i = from
    while (i < to) {
      const open = text.indexOf("{", i)
      if (open < 0 || open >= to) return
      const prelude = text.slice(i, open).trim()
      // The matching close.
      let depth = 1
      let j = open + 1
      for (; j < to && depth > 0; j++) {
        if (text[j] === "{") depth++
        else if (text[j] === "}") depth--
      }
      const body = text.slice(open + 1, j - 1)
      const lastSemicolon = prelude.lastIndexOf(";")
      const head =
        lastSemicolon >= 0 ? prelude.slice(lastSemicolon + 1).trim() : prelude
      if (head.startsWith("@")) {
        if (/^@(media|supports|layer)\b/.test(head)) walk(open + 1, j - 1)
      } else if (rootLike(head)) {
        for (const decl of body.split(";")) {
          const m = /^\s*(--[\w-]+)\s*:([\s\S]*)$/.exec(decl)
          if (m) out.push([m[1], m[2].trim()])
        }
      }
      i = j
    }
  }
  walk(0, text.length)
  return out
}
