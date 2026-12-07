import { afterEach, describe, expect, it } from "vitest"
import {
  describeElement,
  focusKind,
  setSwipeTraceSink,
  swipeStartLine,
  traceSwipeStart,
} from "./swipe-trace"

afterEach(() => {
  setSwipeTraceSink(null)
  document.body.innerHTML = ""
})

describe("an element in a swipe's trace line", () => {
  it("is its tag, a few classes and its data attribute names, never values", () => {
    const el = document.createElement("div")
    el.className = "flex h-8 w-full rounded-full px-2"
    el.setAttribute("data-conv-key", "conversation-1234")
    el.setAttribute("title", "Refactor the login form")
    el.textContent = "Refactor the login form"
    expect(describeElement(el)).toBe("div.flex.h-8.w-full[data-conv-key]")
    expect(describeElement(null)).toBe("-")
  })
})

describe("what holds the keyboard", () => {
  it("tells the composer from another field and from nothing", () => {
    document.body.innerHTML = `
      <div class="codeg-composer-chrome"><div id="editor" contenteditable="true" tabindex="0"></div></div>
      <input id="search" />
      <button id="button">x</button>
    `
    expect(focusKind()).toBe("-")
    document.getElementById("editor")!.focus()
    expect(focusKind()).toBe("composer")
    document.getElementById("search")!.focus()
    expect(focusKind()).toBe("editable")
    document.getElementById("button")!.focus()
    expect(focusKind()).toBe("-")
  })
})

describe("a swipe's trace line", () => {
  it("says where it began, what was under it, the region and the outcome", () => {
    const row = document.createElement("div")
    row.className = "flex h-8"
    row.setAttribute("data-conv-key", "k")
    const line = swipeStartLine({
      surface: "sidebar",
      source: "native",
      x: 212.4,
      y: 388.6,
      dx: 7.2,
      under: row,
      region: { x: 0, y: 0, width: 320, height: 868 },
      decision: "track",
    })
    expect(line).toBe(
      "sidebar native at=212,389 dx=7 decision=track under=div.flex.h-8[data-conv-key] region=0,0 320x868 focus=-"
    )
  })

  it("names what kept the gesture, and the transition it found under way", () => {
    const bar = document.createElement("div")
    bar.className = "relative flex overflow-x-auto"
    bar.setAttribute("data-space-bar", "true")
    expect(
      swipeStartLine({
        surface: "sidebar",
        source: "wheel",
        dx: -12,
        under: bar,
        decision: "scroller",
        by: bar,
      })
    ).toBe(
      "sidebar wheel dx=-12 decision=scroller under=div.relative.flex.overflow-x-auto[data-space-bar] by=div.relative.flex.overflow-x-auto[data-space-bar] focus=-"
    )
    expect(
      swipeStartLine({
        surface: "content",
        source: "native",
        x: 1,
        y: 2,
        dx: 12,
        under: null,
        region: null,
        decision: "busy",
        busy: "landing 5321ms",
      })
    ).toBe(
      "content native at=1,2 dx=12 decision=busy under=- busy=landing 5321ms region=none focus=-"
    )
  })

  it("goes to the sink, a few a minute at most, and nowhere while tracing is off", () => {
    const start = {
      surface: "sidebar" as const,
      source: "native" as const,
      dx: 8,
      under: null,
      decision: "track" as const,
    }
    traceSwipeStart(start)
    const lines: string[] = []
    setSwipeTraceSink((line) => lines.push(line))
    for (let i = 0; i < 50; i++) traceSwipeStart(start)
    expect(lines.length).toBe(20)
    expect(lines[0]).toContain("sidebar native dx=8 decision=track")
  })
})
