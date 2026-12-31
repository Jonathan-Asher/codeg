import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"

const h = vi.hoisted(() => ({
  listSpaces: vi.fn(),
  reorderSpaces: vi.fn(),
  switchWindowToSpace: vi.fn(async () => ({ kind: "switched" })),
  switchWindowToTabSet: vi.fn(async () => ({ kind: "switched" })),
}))

vi.mock("@/lib/spaces-api", () => ({
  listSpaces: h.listSpaces,
  createSpace: vi.fn(),
  updateSpace: vi.fn(),
  reorderSpaces: h.reorderSpaces,
  deleteSpace: vi.fn(),
  listSpaceTabs: vi.fn(async () => ({ version: 0, items: [] })),
  saveSpaceTabs: vi.fn(),
  appendSpaceTabs: vi.fn(),
}))
vi.mock("@/lib/api", () => ({
  listOpenedTabs: vi.fn(),
  saveOpenedTabs: vi.fn(),
  getFolderConversation: vi.fn(),
}))
vi.mock("@/lib/space-switch", () => ({
  switchWindowToSpace: h.switchWindowToSpace,
  switchWindowToTabSet: h.switchWindowToTabSet,
  saveWindowAsSpace: vi.fn(),
  leaveDeletedSpace: vi.fn(),
}))

// jsdom has no PointerEvent: a MouseEvent with the pointer fields stands in.
if (typeof window !== "undefined" && !("PointerEvent" in window)) {
  class PointerEventStandIn extends MouseEvent {
    pointerId: number
    constructor(type: string, init: MouseEventInit & { pointerId?: number }) {
      super(type, init)
      this.pointerId = init.pointerId ?? 0
    }
  }
  ;(window as unknown as { PointerEvent: unknown }).PointerEvent =
    PointerEventStandIn
}

import { SpaceBar } from "./space-bar"
import { moveItem, neighbourShift, reorderIndex } from "./use-space-reorder"
import type { Space } from "@/lib/spaces-api"
import { resetSpacesStore, useSpacesStore } from "@/stores/spaces-store"
import { useSpaceSwipeView } from "@/lib/space-swipe/controller"
import {
  __resetWorkspaceWindowForTests,
  setCurrentTabSet,
} from "@/lib/workspace-window"

function spaceRow(id: number, over: Partial<Space> = {}): Space {
  return {
    id,
    name: `Space ${id}`,
    color: null,
    icon: null,
    sortOrder: id,
    isDefault: false,
    tabsVersion: 0,
    ...over,
  }
}

function renderBar() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SpaceBar />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  localStorage.clear()
  resetSpacesStore()
  h.listSpaces.mockReset()
  h.reorderSpaces.mockReset()
  h.switchWindowToSpace.mockClear()
  h.switchWindowToTabSet.mockClear()
  __resetWorkspaceWindowForTests(null, { kind: "default" })
})

afterEach(() => {
  cleanup()
  __resetWorkspaceWindowForTests()
})

describe("against a server without spaces", () => {
  it("shows no Spaces UI at all", async () => {
    // What codeg-server answers for a command it does not have.
    h.listSpaces.mockRejectedValue({
      code: "not_implemented",
      message: "Unknown command list_spaces",
    })
    await useSpacesStore.getState().load()
    expect(useSpacesStore.getState().supported).toBe(false)
    renderBar()
    expect(document.querySelector("[data-space-bar]")).toBeNull()
  })

  it("stays unknown, not unsupported, when the server is out of reach", async () => {
    h.listSpaces.mockRejectedValue(new TypeError("Failed to fetch"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    await useSpacesStore.getState().load()
    warn.mockRestore()
    expect(useSpacesStore.getState().supported).toBeNull()
    renderBar()
    expect(document.querySelector("[data-space-bar]")).toBeNull()
    cleanup()
    // The next try (a reconnect) brings it.
    h.listSpaces.mockResolvedValue([spaceRow(1, { isDefault: true })])
    await useSpacesStore.getState().load()
    expect(useSpacesStore.getState().supported).toBe(true)
  })

  it("also when the desktop proxy reports the remote's 501", async () => {
    h.listSpaces.mockRejectedValue({
      code: "network_error",
      message: "Remote returned HTTP 501 Not Implemented",
    })
    await useSpacesStore.getState().load()
    expect(useSpacesStore.getState().supported).toBe(false)
  })
})

describe("the space bar", () => {
  beforeEach(() => {
    useSpacesStore
      .getState()
      .applyList([
        spaceRow(3, { name: "Clients", icon: "💼", sortOrder: 1 }),
        spaceRow(1, { name: "Default", isDefault: true, sortOrder: 0 }),
        spaceRow(5, { name: "Infra", color: "blue", sortOrder: 2 }),
      ])
  })

  it("lists the spaces in the server's order, the one on screen marked", () => {
    renderBar()
    const dots = Array.from(
      document.querySelectorAll<HTMLElement>("[data-space-dot]")
    )
    expect(dots.map((d) => d.getAttribute("data-space-dot"))).toEqual([
      "1",
      "3",
      "5",
    ])
    expect(dots[0].getAttribute("aria-pressed")).toBe("true")
    expect(dots[1].textContent).toBe("💼")
    expect(dots[1].getAttribute("title")).toContain("Clients")
    expect(screen.getByRole("button", { name: "New space" })).toBeTruthy()
    // A primary window has no untitled set.
    expect(document.querySelector('[data-space-dot="loose"]')).toBeNull()
  })

  it("names the space just switched to, but not again after a swipe on from it", () => {
    renderBar()
    const flash = () => document.querySelector("[data-space-flash]")
    act(() => void setCurrentTabSet({ kind: "space", spaceId: 3 }))
    expect(flash()?.textContent).toContain("Clients")
    act(() => useSpaceSwipeView.setState({ active: true, labels: true }))
    expect(flash()).toBeNull()
    act(() => useSpaceSwipeView.setState({ active: false, labels: false }))
    expect(flash()).toBeNull()
  })

  it("switches the window on a click", () => {
    renderBar()
    fireEvent.click(
      document.querySelector('[data-space-dot="5"]') as HTMLElement
    )
    expect(h.switchWindowToSpace).toHaveBeenCalledWith(
      expect.objectContaining({ id: 5 })
    )
  })

  it("shows an extra window's untitled set as a dashed dot", () => {
    __resetWorkspaceWindowForTests(41)
    renderBar()
    const loose = document.querySelector(
      '[data-space-dot="loose"]'
    ) as HTMLElement
    expect(loose.getAttribute("aria-pressed")).toBe("true")
    expect(
      document
        .querySelector('[data-space-dot="1"]')
        ?.getAttribute("aria-pressed")
    ).toBe("false")
  })
})

/** Give the bar's dots a box each, 28 px apart (jsdom lays nothing out). */
function layoutDots() {
  const dots = Array.from(
    document.querySelectorAll<HTMLElement>("[data-space-dot]")
  )
  dots.forEach((dot, index) => {
    const left = 8 + index * 28
    dot.getBoundingClientRect = () =>
      ({
        left,
        right: left + 24,
        width: 24,
        top: 0,
        bottom: 24,
        height: 24,
        x: left,
        y: 0,
        toJSON() {},
      }) as DOMRect
  })
}

function dot(key: string): HTMLElement {
  return document.querySelector(`[data-space-dot="${key}"]`) as HTMLElement
}

describe("dragging a space's dot", () => {
  beforeEach(() => {
    useSpacesStore
      .getState()
      .applyList([
        spaceRow(1, { name: "Default", isDefault: true, sortOrder: 0 }),
        spaceRow(3, { name: "Clients", sortOrder: 1 }),
        spaceRow(5, { name: "Infra", sortOrder: 2 }),
      ])
    h.reorderSpaces.mockImplementation(async (ids: number[]) =>
      ids.map((id, sortOrder) =>
        spaceRow(id, { sortOrder, isDefault: id === 1 })
      )
    )
  })

  it("puts the space where it is dropped and saves the order", async () => {
    renderBar()
    layoutDots()
    const first = dot("1")
    fireEvent.pointerDown(first, { button: 0, pointerId: 7, clientX: 20 })
    // Past the second dot's center (48), short of the third's (76).
    fireEvent.pointerMove(window, { pointerId: 7, clientX: 20 + 40 })
    // The neighbour it passed made room.
    expect(dot("3").style.transform).toContain("-28px")
    expect(dot("5").style.transform).toBe("")
    fireEvent.pointerUp(window, { pointerId: 7, clientX: 60 })
    // The click that ends a drag switches nothing.
    fireEvent.click(first)
    expect(h.switchWindowToSpace).not.toHaveBeenCalled()
    expect(h.reorderSpaces).toHaveBeenCalledWith([3, 1, 5])
    // At once, before the server answers, and the offsets are gone.
    expect(useSpacesStore.getState().spaces.map((s) => s.id)).toEqual([3, 1, 5])
    expect(dot("3").style.transform).toBe("")
  })

  it("works on a bar that shows up once the spaces are listed", () => {
    resetSpacesStore()
    renderBar()
    expect(document.querySelector("[data-space-bar]")).toBeNull()
    act(() => {
      useSpacesStore
        .getState()
        .applyList([
          spaceRow(1, { name: "Default", isDefault: true, sortOrder: 0 }),
          spaceRow(3, { name: "Clients", sortOrder: 1 }),
        ])
    })
    layoutDots()
    fireEvent.pointerDown(dot("3"), { button: 0, pointerId: 9, clientX: 48 })
    fireEvent.pointerMove(window, { pointerId: 9, clientX: 10 })
    fireEvent.pointerUp(window, { pointerId: 9, clientX: 10 })
    expect(h.reorderSpaces).toHaveBeenCalledWith([3, 1])
  })

  it("is a click when the pointer barely moves", () => {
    renderBar()
    layoutDots()
    const target = dot("5")
    fireEvent.pointerDown(target, { button: 0, pointerId: 2, clientX: 76 })
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 78 })
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 78 })
    fireEvent.click(target)
    expect(h.reorderSpaces).not.toHaveBeenCalled()
    expect(h.switchWindowToSpace).toHaveBeenCalledWith(
      expect.objectContaining({ id: 5 })
    )
  })

  it("changes nothing when dropped back in place, or called off", () => {
    renderBar()
    layoutDots()
    fireEvent.pointerDown(dot("3"), { button: 0, pointerId: 3, clientX: 48 })
    fireEvent.pointerMove(window, { pointerId: 3, clientX: 58 })
    fireEvent.pointerUp(window, { pointerId: 3, clientX: 50 })
    fireEvent.pointerDown(dot("3"), { button: 0, pointerId: 4, clientX: 48 })
    fireEvent.pointerMove(window, { pointerId: 4, clientX: 100 })
    fireEvent.keyDown(window, { key: "Escape" })
    fireEvent.pointerUp(window, { pointerId: 4, clientX: 100 })
    expect(h.reorderSpaces).not.toHaveBeenCalled()
    expect(dot("3").style.transform).toBe("")
  })

  it("leaves the untitled window's dot and right clicks alone", () => {
    __resetWorkspaceWindowForTests(41)
    renderBar()
    layoutDots()
    fireEvent.pointerDown(dot("loose"), {
      button: 0,
      pointerId: 5,
      clientX: 20,
    })
    fireEvent.pointerMove(window, { pointerId: 5, clientX: 120 })
    fireEvent.pointerUp(window, { pointerId: 5, clientX: 120 })
    fireEvent.pointerDown(dot("1"), { button: 2, pointerId: 6, clientX: 48 })
    fireEvent.pointerMove(window, { pointerId: 6, clientX: 120 })
    fireEvent.pointerUp(window, { pointerId: 6, clientX: 120 })
    expect(h.reorderSpaces).not.toHaveBeenCalled()
  })
})

describe("the reorder arithmetic", () => {
  const centers = [12, 40, 68, 96]

  it("lands where the dot passed its neighbours' centers", () => {
    expect(reorderIndex(0, 0, centers)).toBe(0)
    expect(reorderIndex(0, 27, centers)).toBe(0)
    expect(reorderIndex(0, 29, centers)).toBe(1)
    expect(reorderIndex(0, 90, centers)).toBe(3)
    expect(reorderIndex(3, -60, centers)).toBe(1)
  })

  it("moves one item and shifts those between", () => {
    expect(moveItem([1, 2, 3, 4], 0, 2)).toEqual([2, 3, 1, 4])
    expect(moveItem([1, 2, 3, 4], 3, 0)).toEqual([4, 1, 2, 3])
    expect(neighbourShift(1, 0, 2, 28)).toBe(-28)
    expect(neighbourShift(3, 0, 2, 28)).toBe(0)
    expect(neighbourShift(1, 3, 0, 28)).toBe(28)
    expect(neighbourShift(3, 3, 0, 28)).toBe(0)
  })
})
