import { describe, it, expect, afterEach, vi } from "vitest"
import { act, render } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import enMessages from "@/i18n/messages/en.json"
import { TabDragGhost } from "./tab-drag-ghost"
import {
  GHOST_WIDTH,
  ghostPlacement,
  tabDetachGhost,
  tabInsertMarker,
  type TabDetachGhostContent,
} from "./tab-detach-ghost"
import { useTabStore } from "@/contexts/tab-context"

const TAB: TabDetachGhostContent = {
  kind: "tab",
  count: 1,
  tab: {
    title: "Refactor the parser",
    agentType: "codex",
    agentLabel: "Codex",
    status: "in_progress",
    folderName: "alpha-repo",
  },
}

function renderGhost() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <TabDragGhost />
    </NextIntlClientProvider>
  )
}

const ghostEl = () =>
  document.querySelector<HTMLElement>("[data-tab-detach-ghost]")

afterEach(() => {
  act(() => {
    tabDetachGhost.hide()
    tabInsertMarker.hide()
  })
})

describe("the card of a tab pulled off the strip", () => {
  it("shows the tab, its agent and its folder only while it is off the strip", () => {
    renderGhost()
    expect(ghostEl()).toBeNull()

    act(() => tabDetachGhost.show(TAB, { x: 30, y: 17 }))
    const card = ghostEl()!
    expect(card).toHaveAttribute("data-tab-detach-ghost", "tab")
    expect(card.textContent).toContain("Refactor the parser")
    expect(card.querySelector("[data-tab-detach-preview]")!.textContent).toBe(
      "Codex · alpha-repo"
    )
    // One tab: no stack, no count.
    expect(card.querySelector("[data-tab-detach-stack]")).toBeNull()
    expect(card.querySelector("[data-tab-detach-count-pill]")).toBeNull()

    act(() => tabDetachGhost.hide())
    expect(ghostEl()).toBeNull()
  })

  it("follows the pointer in both directions, held where the tab was", () => {
    renderGhost()
    act(() => tabDetachGhost.show(TAB, { x: 30, y: 17 }))
    act(() => tabDetachGhost.move(300, 200, 1200, 800))
    expect(ghostEl()!.style.transform).toBe("translate3d(270px, 183px, 0)")
    act(() => tabDetachGhost.move(520, 460, 1200, 800))
    expect(ghostEl()!.style.transform).toBe("translate3d(490px, 443px, 0)")
  })

  it("moves without rendering anything or writing the tab store", () => {
    renderGhost()
    act(() => tabDetachGhost.show(TAB, { x: 30, y: 17 }))
    const card = ghostEl()!
    const writes = vi.fn()
    const unsubscribe = useTabStore.subscribe(writes)
    try {
      for (const [x, y] of [
        [100, 100],
        [140, 180],
        [400, 300],
      ]) {
        tabDetachGhost.move(x, y, 1200, 800)
      }
      // The very same element, moved by a transform.
      expect(ghostEl()).toBe(card)
      expect(card.style.transform).toBe("translate3d(370px, 283px, 0)")
      expect(writes).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })

  it("stays inside the window when the pointer leaves it", () => {
    const card = { width: GHOST_WIDTH, height: 90 }
    const view = { width: 1200, height: 800 }
    const grab = { x: 30, y: 17 }
    expect(ghostPlacement({ x: -300, y: 400 }, grab, card, view)).toEqual({
      x: 4,
      y: 383,
    })
    expect(ghostPlacement({ x: 1600, y: -50 }, grab, card, view)).toEqual({
      x: 1200 - GHOST_WIDTH - 4,
      y: 4,
    })
    expect(ghostPlacement({ x: 600, y: 2000 }, grab, card, view)).toEqual({
      x: 570,
      y: 800 - 90 - 4,
    })
  })

  it("stacks the cards of tabs that go together, with how many", () => {
    renderGhost()
    act(() => tabDetachGhost.show({ ...TAB, count: 3 }, { x: 30, y: 17 }))
    const card = ghostEl()!
    expect(card).toHaveAttribute("data-tab-detach-count", "3")
    expect(card.querySelectorAll("[data-tab-detach-stack]")).toHaveLength(2)
    expect(
      card.querySelector("[data-tab-detach-count-pill]")!.textContent
    ).toBe("3 tabs")

    act(() => tabDetachGhost.hide())
    act(() => tabDetachGhost.show({ ...TAB, count: 2 }, { x: 30, y: 17 }))
    expect(ghostEl()!.querySelectorAll("[data-tab-detach-stack]")).toHaveLength(
      1
    )
  })

  it("shows a tab group by its name and how many tabs it has", () => {
    renderGhost()
    act(() =>
      tabDetachGhost.show(
        { kind: "group", name: "Work", count: 4 },
        { x: 10, y: 10 }
      )
    )
    const card = ghostEl()!
    expect(card).toHaveAttribute("data-tab-detach-ghost", "group")
    expect(card.querySelector("[data-tab-detach-title]")!.textContent).toBe(
      "Work"
    )
    expect(
      card.querySelector("[data-tab-detach-count-pill]")!.textContent
    ).toBe("4 tabs")
  })

  it("says what a release would do, re-rendering only when that changes", () => {
    renderGhost()
    act(() => tabDetachGhost.show(TAB, { x: 30, y: 17 }))
    const badge = () =>
      ghostEl()!.querySelector<HTMLElement>("[data-tab-detach-badge]")
    expect(badge()).toBeNull()

    act(() => tabDetachGhost.badge({ kind: "new-window" }))
    expect(badge()).toHaveAttribute("data-tab-detach-badge", "new-window")
    expect(badge()!.textContent).toBe("Open in new window")
    const shown = badge()

    // The same again: nothing rendered (the very same element).
    act(() => tabDetachGhost.badge({ kind: "new-window" }))
    expect(badge()).toBe(shown)

    act(() => tabDetachGhost.badge({ kind: "window", name: "Research" }))
    expect(badge()!.textContent).toBe("Move to Research")
    act(() => tabDetachGhost.badge({ kind: "other-server", name: "Box" }))
    expect(badge()!.textContent).toBe("Stays here: Box shows another server")
    act(() => tabDetachGhost.badge({ kind: "out" }))
    expect(badge()!.textContent).toBe("Move out of this window")
    act(() => tabDetachGhost.badge(null))
    expect(badge()).toBeNull()
  })

  it("leaves text-selection suppression to the strip's drag", () => {
    renderGhost()
    act(() => tabDetachGhost.show(TAB, { x: 30, y: 17 }))
    expect(document.body.classList.contains("select-none")).toBe(false)
  })
})

describe("the insert marker on another group's strip", () => {
  it("appears where a drop would land, moved by a transform", () => {
    renderGhost()
    const marker = () =>
      document.querySelector<HTMLElement>("[data-tab-insert-marker]")
    expect(marker()).toBeNull()
    act(() => tabInsertMarker.show({ x: 300, top: 10, height: 26 }))
    const el = marker()!
    expect(el.style.transform).toBe("translate3d(299px, 10px, 0)")
    expect(el.style.height).toBe("26px")
    act(() => tabInsertMarker.show({ x: 400, top: 10, height: 26 }))
    expect(marker()).toBe(el)
    expect(el.style.transform).toBe("translate3d(399px, 10px, 0)")
    act(() => tabInsertMarker.hide())
    expect(marker()).toBeNull()
  })
})
