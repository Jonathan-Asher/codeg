import { afterEach, describe, expect, it } from "vitest"
import { editableAt, sidewaysScrollerAt } from "./under-fingers"

afterEach(() => {
  document.body.innerHTML = ""
})

function size(
  el: Element,
  { scrollWidth, clientWidth }: { scrollWidth: number; clientWidth: number }
) {
  Object.defineProperty(el, "scrollWidth", {
    value: scrollWidth,
    configurable: true,
  })
  Object.defineProperty(el, "clientWidth", {
    value: clientWidth,
    configurable: true,
  })
}

const byId = (id: string) => document.getElementById(id)!

/**
 * The 0.52 sidebar as WebKit lays it out: the conversation list is an
 * OverlayScrollbars viewport that scrolls up and down and clips sideways
 * (`overflowXHidden overflowYScroll`), with virtua's rows in it; rows clip
 * their long titles; the space bar under the list scrolls sideways once it
 * holds more spaces than fit.
 */
function sidebar052() {
  document.body.innerHTML = `
    <aside id="aside" style="overflow: hidden">
      <div id="nav"><button id="new-chat"><span>New chat</span></button></div>
      <div id="list-host" data-overlayscrollbars-initialize="">
        <div id="viewport" data-overlayscrollbars-viewport="scrollbarHidden overflowXHidden overflowYScroll"
             style="overflow-x: hidden; overflow-y: scroll">
          <div id="virtua" style="position: relative">
            <div id="section"><span>Recent</span><span id="today">Today</span></div>
            <div id="row" data-conv-key="k1" style="overflow: hidden">
              <span id="title" style="overflow: hidden; white-space: nowrap; text-overflow: ellipsis">
                Investigate why the deployment pipeline sometimes fails
              </span>
            </div>
            <div id="assistants" data-pa-roster-bot=""><span id="bot">Bot</span></div>
          </div>
        </div>
      </div>
      <div id="bar" data-space-bar="true" style="overflow-x: auto">
        <button id="dot" data-space-dot="1"></button>
      </div>
    </aside>
    <main id="content"><div id="wide" style="overflow-x: auto"><code id="code">x</code></div></main>
  `
  // The list overflows down, not sideways; titles overflow their clip.
  size(byId("viewport"), { scrollWidth: 320, clientWidth: 320 })
  size(byId("virtua"), { scrollWidth: 320, clientWidth: 320 })
  size(byId("title"), { scrollWidth: 900, clientWidth: 240 })
  size(byId("row"), { scrollWidth: 330, clientWidth: 300 })
  size(byId("bar"), { scrollWidth: 348, clientWidth: 320 })
  size(byId("wide"), { scrollWidth: 2000, clientWidth: 600 })
  return byId("aside")
}

describe("what scrolls sideways under the fingers", () => {
  it("is nothing over the 0.52 sidebar's list, rows, headers and nav", () => {
    const aside = sidebar052()
    for (const id of ["title", "row", "today", "bot", "new-chat", "virtua"]) {
      for (const dx of [12, -12]) {
        expect(sidewaysScrollerAt(byId(id), aside, dx), `${id} ${dx}`).toBe(
          null
        )
      }
    }
  })

  it("is the space bar with more spaces than fit, while it can still go that way", () => {
    const aside = sidebar052()
    const bar = byId("bar")
    expect(sidewaysScrollerAt(byId("dot"), aside, 12)).toBe(bar)
    // At its start it cannot go back: the swipe's.
    expect(sidewaysScrollerAt(byId("dot"), aside, -12)).toBe(null)
    bar.scrollLeft = 28
    expect(sidewaysScrollerAt(byId("dot"), aside, 12)).toBe(null)
    expect(sidewaysScrollerAt(byId("dot"), aside, -12)).toBe(bar)
  })

  it("never looks past the surface: a scroller elsewhere is not the sidebar's", () => {
    const aside = sidebar052()
    expect(sidewaysScrollerAt(byId("code"), aside, 12)).toBe(null)
    expect(sidewaysScrollerAt(null, aside, 12)).toBe(null)
    expect(sidewaysScrollerAt(byId("code"), byId("content"), 12)).toBe(
      byId("wide")
    )
  })
})

describe("a text field under the fingers", () => {
  function view() {
    document.body.innerHTML = `
      <div id="view" data-tab-view-id="t1">
        <p id="text">a reply</p>
        <div id="chrome" class="codeg-composer-chrome">
          <div id="bar-row"><button id="send">Send</button></div>
          <div id="editor" contenteditable="true"><p id="line">draft</p></div>
        </div>
        <textarea id="edit-in-place"></textarea>
        <div id="readonly" contenteditable="false"><span id="ro">x</span></div>
        <ul><li><input id="task" type="checkbox" disabled /> a task</li></ul>
        <input id="search" type="search" />
      </div>
      <input id="outside" />
    `
    return byId("view")
  }

  it("is the composer anywhere in its box, its buttons included", () => {
    const root = view()
    expect(editableAt(byId("line"), root)).toBe(byId("chrome"))
    expect(editableAt(byId("send"), root)).toBe(byId("chrome"))
    expect(editableAt(byId("chrome"), root)).toBe(byId("chrome"))
  })

  it("is any other field text is typed into", () => {
    const root = view()
    expect(editableAt(byId("edit-in-place"), root)).toBe(byId("edit-in-place"))
    expect(editableAt(byId("search"), root)).toBe(byId("search"))
  })

  it("is not the transcript, a read-only box, or a field outside the surface", () => {
    const root = view()
    expect(editableAt(byId("text"), root)).toBe(null)
    expect(editableAt(byId("ro"), root)).toBe(null)
    // A reply's task-list checkbox takes no typing.
    expect(editableAt(byId("task"), root)).toBe(null)
    expect(editableAt(byId("outside"), root)).toBe(null)
    expect(editableAt(null, root)).toBe(null)
  })
})
