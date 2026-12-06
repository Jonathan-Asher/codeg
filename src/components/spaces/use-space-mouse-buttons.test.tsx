import { cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  step: vi.fn(() => true),
  tabStep: vi.fn(() => true),
  setNative: vi.fn(async () => false),
  handler: null as null | ((payload: unknown) => void),
}))

vi.mock("@/lib/space-swipe/controller", () => ({
  requestSpaceStep: h.step,
}))
vi.mock("@/lib/tab-history-step", () => ({
  stepTabHistory: h.tabStep,
}))
vi.mock("@/lib/space-swipe/native", () => ({
  SPACE_NAV_BUTTON_EVENT: "space-gesture://button",
  setNativeMouseButtons: h.setNative,
  subscribeNative: (_event: string, handler: (payload: unknown) => void) => {
    h.handler = handler
    return () => {
      h.handler = null
    }
  },
}))

import { useSpaceMouseButtons } from "./use-space-mouse-buttons"
import {
  SPACE_NAV_PASSTHROUGH_ATTRIBUTE,
  writeMouseNavButtonsMode,
  writeSpaceMouseButtons,
} from "@/lib/space-swipe/mouse-buttons"

function Host({ spaces = true }: { spaces?: boolean }) {
  useSpaceMouseButtons(spaces)
  return (
    <div>
      <button id="plain">x</button>
      <div {...{ [SPACE_NAV_PASSTHROUGH_ATTRIBUTE]: "" }}>
        <span id="page">page</span>
      </div>
    </div>
  )
}

function press(target: Element, button: number) {
  const down = new MouseEvent("mousedown", {
    button,
    bubbles: true,
    cancelable: true,
  })
  target.dispatchEvent(down)
  const up = new MouseEvent("mouseup", {
    button,
    bubbles: true,
    cancelable: true,
  })
  target.dispatchEvent(up)
  return { down, up }
}

beforeEach(() => {
  localStorage.clear()
  h.step.mockClear()
  h.tabStep.mockClear()
  h.setNative.mockClear()
})

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe("the mouse's side buttons", () => {
  it("step back and forward, and nothing else reads the press", () => {
    render(<Host />)
    const plain = document.getElementById("plain")!
    const back = press(plain, 3)
    expect(h.step).toHaveBeenLastCalledWith(-1, { wrap: false })
    expect(back.down.defaultPrevented).toBe(true)
    expect(back.up.defaultPrevented).toBe(true)
    // A second press a moment later is a second step.
    return new Promise<void>((resolve) =>
      setTimeout(() => {
        press(plain, 4)
        expect(h.step).toHaveBeenLastCalledWith(1, { wrap: false })
        expect(h.step).toHaveBeenCalledTimes(2)
        resolve()
      }, 100)
    )
  })

  it("leave the other buttons alone", () => {
    render(<Host />)
    const { down } = press(document.getElementById("plain")!, 1)
    expect(h.step).not.toHaveBeenCalled()
    expect(down.defaultPrevented).toBe(false)
  })

  it("are left to a browser page or a preview under them", () => {
    render(<Host />)
    const { down } = press(document.getElementById("page")!, 3)
    expect(h.step).not.toHaveBeenCalled()
    expect(down.defaultPrevented).toBe(false)
  })

  it("come from the native side too, once per press", () => {
    render(<Host />)
    document.elementFromPoint = vi.fn(() => document.getElementById("plain"))
    h.handler?.({ window: "main", button: 4, x: 5, y: 5 })
    expect(h.step).toHaveBeenCalledWith(1, { wrap: false })
    // The page's own report of the same press (if any) adds nothing.
    press(document.getElementById("plain")!, 4)
    expect(h.step).toHaveBeenCalledTimes(1)
    // Over a page the native press is left alone.
    document.elementFromPoint = vi.fn(() => document.getElementById("page"))
    h.handler?.({ window: "main", button: 3, x: 5, y: 5 })
    expect(h.step).toHaveBeenCalledTimes(1)
  })

  it("do nothing once turned off, and tell the native side", async () => {
    render(<Host />)
    expect(h.setNative).toHaveBeenLastCalledWith(true)
    writeSpaceMouseButtons(false)
    expect(h.setNative).toHaveBeenLastCalledWith(false)
    const { down } = press(document.getElementById("plain")!, 3)
    expect(h.step).not.toHaveBeenCalled()
    expect(down.defaultPrevented).toBe(false)
    h.handler?.({ window: "main", button: 3, x: 1, y: 1 })
    expect(h.step).not.toHaveBeenCalled()
  })
})

describe("the side buttons given to the tab", () => {
  it("go back and forward in the tab under the pointer, not the space", () => {
    writeMouseNavButtonsMode("tab")
    render(<Host />)
    const plain = document.getElementById("plain")!
    const { down } = press(plain, 3)
    expect(h.tabStep).toHaveBeenCalledWith(-1, expect.any(Object))
    expect(h.step).not.toHaveBeenCalled()
    expect(down.defaultPrevented).toBe(true)
    document.elementFromPoint = vi.fn(() => plain)
    h.handler?.({ window: "main", button: 4, x: 7, y: 9 })
    expect(h.tabStep).toHaveBeenLastCalledWith(1, { x: 7, y: 9 })
  })

  it("work without spaces, which the space switch needs", () => {
    render(<Host spaces={false} />)
    expect(h.setNative).toHaveBeenLastCalledWith(false)
    const { down } = press(document.getElementById("plain")!, 3)
    expect(down.defaultPrevented).toBe(false)
    writeMouseNavButtonsMode("tab")
    expect(h.setNative).toHaveBeenLastCalledWith(true)
    press(document.getElementById("plain")!, 3)
    expect(h.tabStep).toHaveBeenCalledTimes(1)
    expect(h.step).not.toHaveBeenCalled()
  })

  it("still leave a browser page its own buttons", () => {
    writeMouseNavButtonsMode("tab")
    render(<Host />)
    press(document.getElementById("page")!, 3)
    expect(h.tabStep).not.toHaveBeenCalled()
  })
})
