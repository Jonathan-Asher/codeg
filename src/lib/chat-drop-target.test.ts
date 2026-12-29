import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  CHAT_DROP_TARGET_ATTR,
  chatDropTargetAt,
  markChatDropTarget,
} from "./chat-drop-target"

let under: Element | null
const find = (selector: string) =>
  document.querySelector<HTMLElement>(selector)!

beforeEach(() => {
  document.elementFromPoint = () => under
  document.body.innerHTML = `
    <div id="pane-1" data-tab-view-id="tab-1">
      <header id="title"></header>
      <div data-composer-scope>
        <p id="transcript"></p>
        <div id="composer-1" data-tree-drop-composer="tab-1"><b id="text"></b></div>
      </div>
    </div>
    <div data-tab-view-id="tab-2">
      <div id="card" data-composer-scope>
        <div id="composer-2" data-tree-drop-composer="card-2"></div>
      </div>
    </div>
    <div data-tab-view-id="tab-3"><p id="read-only"></p></div>
    <div data-composer-scope>
      <p id="no-scope"></p><div data-tree-drop-composer=""></div>
    </div>
    <nav id="elsewhere"></nav>`
})

afterEach(() => {
  document.body.innerHTML = ""
})

describe("chatDropTargetAt", () => {
  it.each([
    ["the composer itself", "#text", "tab-1"],
    ["the transcript above it", "#transcript", "tab-1"],
    ["a split pane's title bar", "#title", "tab-1"],
    ["a canvas card", "#card", "card-2"],
  ])("finds the composer from %s", (_name, selector, tabId) => {
    under = find(selector)
    expect(chatDropTargetAt(5, 5)?.tabId).toBe(tabId)
  })

  it.each([
    ["a chat without a composer", "#read-only"],
    ["a composer that takes no attachments", "#no-scope"],
    ["anything else", "#elsewhere"],
  ])("is null over %s", (_name, selector) => {
    under = find(selector)
    expect(chatDropTargetAt(5, 5)).toBeNull()
  })

  it("is null outside the window", () => {
    under = null
    expect(chatDropTargetAt(-5, 5)).toBeNull()
  })

  it("does not search a pane again while the pointer stays over it", () => {
    under = find("#transcript")
    const first = chatDropTargetAt(5, 5)
    const search = vi.spyOn(Element.prototype, "querySelector")
    expect(chatDropTargetAt(6, 6, first)).toBe(first)
    expect(search).not.toHaveBeenCalled()
    search.mockRestore()
    // Its composer was replaced meanwhile: looked up again.
    find("#composer-1").outerHTML =
      `<div data-tree-drop-composer="tab-9"></div>`
    expect(chatDropTargetAt(6, 6, first)?.tabId).toBe("tab-9")
  })
})

describe("markChatDropTarget", () => {
  it("moves the highlight from one composer to the next", () => {
    under = find("#transcript")
    const one = chatDropTargetAt(5, 5)
    under = find("#card")
    const two = chatDropTargetAt(5, 5)
    const marked = () =>
      [...document.querySelectorAll(`[${CHAT_DROP_TARGET_ATTR}]`)].map(
        (el) => el.id
      )
    markChatDropTarget(null, one)
    expect(marked()).toEqual(["composer-1"])
    markChatDropTarget(one, two)
    expect(marked()).toEqual(["composer-2"])
    markChatDropTarget(two, null)
    expect(marked()).toEqual([])
  })
})
