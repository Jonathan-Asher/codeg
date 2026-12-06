import { afterEach, describe, expect, it } from "vitest"
import {
  SPACE_MOUSE_BUTTONS_EVENT,
  SPACE_NAV_PASSTHROUGH_ATTRIBUTE,
  createMouseButtonDedupe,
  isMouseNavPassthrough,
  readSpaceMouseButtons,
  spaceStepForMouseButton,
  writeSpaceMouseButtons,
} from "./mouse-buttons"

afterEach(() => {
  localStorage.clear()
  document.body.innerHTML = ""
})

describe("the mouse's back and forward buttons", () => {
  it("go to the previous and next space; no other button does", () => {
    expect(spaceStepForMouseButton(3)).toBe(-1)
    expect(spaceStepForMouseButton(4)).toBe(1)
    for (const button of [0, 1, 2, 5]) {
      expect(spaceStepForMouseButton(button)).toBeNull()
    }
  })

  it("are left to frames, browser pages and previews", () => {
    document.body.innerHTML = `
      <div id="app"><button id="plain">x</button></div>
      <iframe id="frame"></iframe>
      <div ${SPACE_NAV_PASSTHROUGH_ATTRIBUTE}><span id="page">page</span></div>
    `
    expect(isMouseNavPassthrough(document.getElementById("plain"))).toBe(false)
    expect(isMouseNavPassthrough(document.getElementById("frame"))).toBe(true)
    expect(isMouseNavPassthrough(document.getElementById("page"))).toBe(true)
    expect(isMouseNavPassthrough(null)).toBe(false)
  })

  it("count once when the native side and the page both report a press", () => {
    const dedupe = createMouseButtonDedupe(80)
    expect(dedupe.accept(3, 1000)).toBe(true)
    expect(dedupe.accept(3, 1010)).toBe(false)
    // A second press a moment later is a second step.
    expect(dedupe.accept(3, 1200)).toBe(true)
    // The other button is another press.
    expect(dedupe.accept(4, 1205)).toBe(true)
  })

  it("are on until turned off, and say so when they change", () => {
    expect(readSpaceMouseButtons()).toBe(true)
    let heard = 0
    const listener = () => heard++
    window.addEventListener(SPACE_MOUSE_BUTTONS_EVENT, listener)
    writeSpaceMouseButtons(false)
    expect(readSpaceMouseButtons()).toBe(false)
    writeSpaceMouseButtons(true)
    expect(readSpaceMouseButtons()).toBe(true)
    window.removeEventListener(SPACE_MOUSE_BUTTONS_EVENT, listener)
    expect(heard).toBe(2)
  })
})

describe("what the side buttons do", () => {
  it("is the spaces by default, the tab or nothing once chosen, kept on this device", async () => {
    const {
      readMouseNavButtonsMode,
      writeMouseNavButtonsMode,
      readSpaceMouseButtons,
    } = await import("./mouse-buttons")
    localStorage.clear()
    expect(readMouseNavButtonsMode()).toBe("space")
    writeMouseNavButtonsMode("tab")
    expect(readMouseNavButtonsMode()).toBe("tab")
    expect(readSpaceMouseButtons()).toBe(true)
    writeMouseNavButtonsMode("off")
    expect(readSpaceMouseButtons()).toBe(false)
    // What an earlier build stored still reads the same.
    localStorage.setItem("codeg-space-mouse-buttons", "on")
    expect(readMouseNavButtonsMode()).toBe("space")
    writeMouseNavButtonsMode("space")
    expect(localStorage.getItem("codeg-space-mouse-buttons")).toBeNull()
  })
})
