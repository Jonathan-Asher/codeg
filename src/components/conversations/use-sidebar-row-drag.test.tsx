import { act, cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CHAT_DROP_TARGET_ATTR } from "@/lib/chat-drop-target"
import {
  ATTACH_SESSIONS_TO_SESSION_EVENT,
  type AttachSessionsToSessionDetail,
} from "@/lib/session-attachment-events"
import type { DbConversationSummary } from "@/lib/types"
import {
  clearSidebarSelection,
  setSidebarSelection,
  useSidebarSelectionStore,
} from "@/stores/sidebar-selection-store"
import { useTabStore } from "@/stores/tab-store"
import { PINNED_ROW_ATTR } from "./pinned-reorder"
import type { ConversationRow } from "./sidebar-conversation-grouping"
import { sessionRowKey } from "./sidebar-selection"
import {
  isBesideSidebar,
  ROW_DRAGGING_ATTR,
  useSidebarRowDrag,
} from "./use-sidebar-row-drag"
import { SESSION_ROW_ATTR } from "./use-sidebar-selection"

vi.mock("./session-drag-ghost", () => ({
  sessionDragGhost: {
    show: vi.fn(),
    move: vi.fn(),
    over: vi.fn(),
    hide: vi.fn(),
  },
}))

describe("isBesideSidebar", () => {
  const left = { left: 0, right: 280 }
  const right = { left: 720, right: 1000 }

  it("is the window beside the sidebar, on whichever side that is", () => {
    expect(isBesideSidebar(left, 100, 1000)).toBe(false)
    expect(isBesideSidebar(left, 281, 1000)).toBe(true)
    expect(isBesideSidebar(right, 900, 1000)).toBe(false)
    expect(isBesideSidebar(right, 700, 1000)).toBe(true)
  })

  it("is not past the window's edge the sidebar sits on", () => {
    expect(isBesideSidebar(left, -20, 1000)).toBe(false)
    expect(isBesideSidebar(right, 1020, 1000)).toBe(false)
    // Out of the window across the chat still is.
    expect(isBesideSidebar(left, 1200, 1000)).toBe(true)
  })
})

// 10–40 are pinned, 50 and 60 are not; 32px rows from y=0 in a 200px sidebar.
const PINNED = [10, 20, 30, 40]
const rows = [...PINNED, 50, 60].map<ConversationRow>((id) => ({
  kind: "conversation",
  conversation: {
    id,
    title: `Session ${id}`,
    agent_type: "codex",
    folder_id: 1,
  } as DbConversationSummary,
  depth: 0,
  ...(PINNED.includes(id) && { pinned: true }),
}))
const rowsRef = { current: rows }
const SIDEBAR_WIDTH = 200

const onCommitPinOrder = vi.fn()
const opened = vi.fn()
let pin: { id: number | null; dropIndex: number | null }
let renders = 0

function List() {
  renders++
  const { draggingPinId, pinDropIndex, onPointerDown } = useSidebarRowDrag({
    rowsRef,
    pinnedIds: PINNED,
    onCommitPinOrder,
  })
  // eslint-disable-next-line react-hooks/globals -- what the hook says, for the test
  pin = { id: draggingPinId, dropIndex: pinDropIndex }
  return (
    <aside>
      <div data-testid="surface" onPointerDown={onPointerDown}>
        {rows.map((row) => (
          <div
            key={row.conversation.id}
            {...{ [SESSION_ROW_ATTR]: sessionRowKey(row) }}
          >
            <div
              {...(row.pinned && { [PINNED_ROW_ATTR]: row.conversation.id })}
            >
              <button
                data-conversation-id={row.conversation.id}
                onClick={() => opened(row.conversation.id)}
              />
              <button data-control={row.conversation.id} />
            </div>
          </div>
        ))}
      </div>
    </aside>
  )
}

// jsdom has no PointerEvent and no layout, so the gesture is driven with plain
// events carrying the pointer fields over mocked boxes.
function fire(
  target: EventTarget,
  type: string,
  x: number,
  y: number,
  props: object = {}
) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(event, {
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
    clientX: x,
    clientY: y,
    ...props,
  })
  act(() => void target.dispatchEvent(event))
}
const body = (id: number) =>
  document.querySelector<HTMLElement>(`[data-conversation-id="${id}"]`)!
const surface = () =>
  document.querySelector<HTMLElement>('[data-testid="surface"]')!
const press = (id: number, props?: object) =>
  fire(body(id), "pointerdown", 20, 16, props)
const move = (x: number, y: number, props?: object) =>
  fire(window, "pointermove", x, y, props)
const release = (x: number, y: number) => fire(window, "pointerup", x, y)
const frame = () =>
  act(() => new Promise<void>((done) => requestAnimationFrame(() => done())))
const escape = () => {
  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  })
  act(() => void document.body.dispatchEvent(event))
  return event
}
const select = (...ids: number[]) =>
  act(() =>
    setSidebarSelection({
      sessions: rows
        .map((row) => row.conversation)
        .filter((c) => ids.includes(c.id)),
      anchor: null,
    })
  )
const selected = () =>
  useSidebarSelectionStore.getState().sessions.map((s) => s.id)

describe("useSidebarRowDrag", () => {
  let chat: HTMLElement
  let composer: HTMLElement
  let under: Element | null
  let accepts = true
  const dropped: AttachSessionsToSessionDetail[] = []
  const onDrop = (event: Event) => {
    const { detail } = event as CustomEvent<AttachSessionsToSessionDetail>
    dropped.push(detail)
    detail.accepted = accepts
  }

  beforeEach(() => {
    chat = document.createElement("div")
    chat.setAttribute("data-composer-scope", "")
    composer = document.createElement("div")
    composer.setAttribute("data-tree-drop-composer", "tab-1")
    chat.append(document.createElement("p"), composer)
    document.body.append(chat)
    // The transcript, not the composer itself.
    under = chat.firstElementChild
    accepts = true
    dropped.length = 0
    renders = 0
    document.elementFromPoint = () => under
    window.addEventListener(ATTACH_SESSIONS_TO_SESSION_EVENT, onDrop)
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const index = PINNED.indexOf(Number(this.getAttribute(PINNED_ROW_ATTR)))
        const top = index * 32
        return {
          top,
          height: 32,
          left: 0,
          right: SIDEBAR_WIDTH,
        } as DOMRect
      }
    )
    useTabStore.setState({ activeTabId: "tab-1", switchTab: vi.fn() })
    render(<List />)
  })

  afterEach(() => {
    // A finished drag leaves a one-shot click swallower on window until the
    // next task; drain it so it cannot eat a later test's click.
    window.dispatchEvent(new MouseEvent("click"))
    window.removeEventListener(ATTACH_SESSIONS_TO_SESSION_EVENT, onDrop)
    cleanup()
    clearSidebarSelection()
    vi.restoreAllMocks()
    onCommitPinOrder.mockClear()
    opened.mockClear()
    chat.remove()
    useTabStore.setState(useTabStore.getInitialState(), true)
  })

  describe("a pinned row in the sidebar", () => {
    it("moves past the threshold and commits the new order on release", () => {
      press(10)
      // Under the 4px threshold it is still just a press.
      move(20, 19)
      expect(pin.id).toBeNull()
      // Below the midpoints of 20 and 30: the drop slot is 3.
      move(20, 90)
      expect(pin).toEqual({ id: 10, dropIndex: 3 })
      release(20, 90)
      expect(onCommitPinOrder).toHaveBeenCalledExactlyOnceWith([20, 30, 10, 40])
      expect(pin).toEqual({ id: null, dropIndex: null })
      expect(dropped).toEqual([])
    })

    it("does not commit a drop that leaves the order unchanged", () => {
      press(20)
      move(20, 60)
      release(20, 60)
      expect(onCommitPinOrder).not.toHaveBeenCalled()
    })

    it("is a reference outside the sidebar, and a reorder again back in it", async () => {
      press(10)
      move(20, 90)
      move(500, 90)
      await frame()
      expect(pin).toEqual({ id: 10, dropIndex: null })
      expect(composer.hasAttribute(CHAT_DROP_TARGET_ATTR)).toBe(true)
      move(20, 60)
      expect(pin).toEqual({ id: 10, dropIndex: 2 })
      expect(composer.hasAttribute(CHAT_DROP_TARGET_ATTR)).toBe(false)
      release(20, 60)
      expect(onCommitPinOrder).toHaveBeenCalledExactlyOnceWith([20, 10, 30, 40])

      press(10)
      move(500, 90)
      release(500, 90)
      expect(onCommitPinOrder).toHaveBeenCalledTimes(1)
      expect(dropped).toHaveLength(1)
    })

    it("never reorders with others selected", () => {
      select(10, 20)
      press(10)
      move(20, 90)
      expect(pin.id).toBeNull()
      release(20, 90)
      expect(onCommitPinOrder).not.toHaveBeenCalled()
      expect(selected()).toEqual([10, 20])
    })
  })

  it("mentions the pressed row's session in the chat it is dropped on", () => {
    select(10, 50)
    press(60)
    move(500, 300)
    release(500, 300)
    expect(dropped).toHaveLength(1)
    expect(dropped[0].tabId).toBe("tab-1")
    expect(dropped[0].conversations.map((c) => c.id)).toEqual([60])
    expect(dropped[0].point).toEqual({ x: 500, y: 300 })
    // It was not part of the selection, which stays.
    expect(selected()).toEqual([10, 50])
  })

  it("takes the whole selection along, and lets it go once dropped", () => {
    select(10, 50, 60)
    press(50)
    move(500, 300)
    release(500, 300)
    expect(dropped[0].conversations.map((c) => c.id)).toEqual([10, 50, 60])
    expect(selected()).toEqual([])
  })

  it("keeps the selection when no composer took it", () => {
    accepts = false
    select(50, 60)
    press(50)
    move(500, 300)
    release(500, 300)
    expect(dropped).toHaveLength(1)
    expect(selected()).toEqual([50, 60])
  })

  it("brings the pane it was dropped on to the front", () => {
    const { switchTab } = useTabStore.getState()
    press(50)
    move(500, 300)
    release(500, 300)
    expect(switchTab).not.toHaveBeenCalled()
    act(() => useTabStore.setState({ activeTabId: "tab-2" }))
    press(50)
    move(500, 300)
    release(500, 300)
    expect(switchTab).toHaveBeenCalledExactlyOnceWith("tab-1")
  })

  it("does nothing dropped elsewhere", () => {
    select(50, 60)
    press(50)
    move(100, 300)
    release(100, 300)
    under = document.body
    press(50)
    move(500, 300)
    release(500, 300)
    expect(dropped).toEqual([])
    expect(selected()).toEqual([50, 60])
  })

  it("renders nothing while the pointer moves", async () => {
    press(50)
    move(500, 300)
    const before = renders
    for (let i = 0; i < 20; i++) move(500 + i, 300)
    await frame()
    expect(composer.hasAttribute(CHAT_DROP_TARGET_ATTR)).toBe(true)
    expect(renders).toBe(before)
    release(500, 300)
    expect(composer.hasAttribute(CHAT_DROP_TARGET_ATTR)).toBe(false)
  })

  it("swallows the click that ends a drag, but not a plain click", () => {
    press(50)
    move(22, 17)
    release(22, 17)
    body(50).click()
    expect(opened).toHaveBeenCalledTimes(1)

    press(50)
    move(500, 300)
    release(500, 300)
    body(50).click()
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it("ends on Escape, the click of its release included", () => {
    select(50, 60)
    press(50)
    move(500, 300)
    expect(surface().hasAttribute(ROW_DRAGGING_ATTR)).toBe(true)
    const event = escape()
    // The drag's alone: nothing else in the app acts on it.
    expect(event.defaultPrevented).toBe(true)
    expect(surface().hasAttribute(ROW_DRAGGING_ATTR)).toBe(false)
    move(20, 16)
    release(20, 16)
    body(50).click()
    expect(opened).not.toHaveBeenCalled()
    expect(dropped).toEqual([])
    expect(selected()).toEqual([50, 60])
  })

  it.each([
    ["the pointer is cancelled", () => fire(window, "pointercancel", 0, 0)],
    ["a menu opens", () => fire(document.body, "contextmenu", 0, 0)],
    ["the window loses the focus", () => fire(window, "blur", 0, 0)],
    ["the release went unseen", () => move(500, 300, { buttons: 0 })],
    ["the list goes away", () => cleanup()],
  ])("ends without a drop when %s", (_name, interrupt) => {
    press(10)
    move(500, 300)
    interrupt()
    move(510, 300)
    release(510, 300)
    expect(dropped).toEqual([])
    expect(onCommitPinOrder).not.toHaveBeenCalled()
  })

  it("starts only from a primary mouse or pen press on the row body", () => {
    press(50, { pointerType: "touch" })
    move(500, 300, { pointerType: "touch" })
    release(500, 300)
    press(50, { button: 2 })
    move(500, 300)
    release(500, 300)
    // One of the row's own controls (pin, status, expand).
    fire(document.querySelector('[data-control="50"]')!, "pointerdown", 20, 16)
    move(500, 300)
    release(500, 300)
    expect(dropped).toEqual([])
  })
})
