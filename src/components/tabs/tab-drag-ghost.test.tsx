import { describe, it, expect, afterEach, vi } from "vitest"
import { act, render, screen } from "@testing-library/react"
import { TabDragGhost, moveTabDragGhost } from "./tab-drag-ghost"
import { useTabStore } from "@/contexts/tab-context"

const dragTo = (overGroupId: string | null, x = 120, y = 64) =>
  act(() => {
    moveTabDragGhost(x, y)
    useTabStore.getState().updateTabDrag({
      tabId: "conv-1-codex-9",
      title: "Refactor the parser",
      overGroupId,
    })
  })

const release = () =>
  act(() => {
    useTabStore.getState().endTabDrag()
  })

describe("TabDragGhost", () => {
  afterEach(() => {
    release()
  })

  it("shows the floating chip only while hovering a FOREIGN group", () => {
    render(<TabDragGhost />)
    expect(screen.queryByText("Refactor the parser")).toBeNull()

    // Dragging over the tab's own strip: no chip (the real tab is visible).
    dragTo(null)
    expect(screen.queryByText("Refactor the parser")).toBeNull()

    dragTo("g-2")
    expect(screen.getByText("Refactor the parser")).toBeTruthy()

    dragTo(null)
    expect(screen.queryByText("Refactor the parser")).toBeNull()
  })

  it("follows the pointer without writing the store again", () => {
    render(<TabDragGhost />)
    dragTo("g-2", 120, 64)
    const chip = document.querySelector<HTMLElement>("[data-tab-drag-ghost]")!
    expect(chip.style.transform).toBe("translate3d(130px, 76px, 0)")

    const writes = vi.fn()
    const unsubscribe = useTabStore.subscribe(writes)
    try {
      // The same target, the pointer elsewhere: the chip moves, the store
      // hears nothing.
      dragTo("g-2", 300, 90)
      expect(chip.style.transform).toBe("translate3d(310px, 102px, 0)")
      expect(writes).not.toHaveBeenCalled()
      // A new target is written.
      dragTo("g-3", 300, 90)
      expect(writes).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
    }
  })

  it("leaves text-selection suppression to the dragged tab itself", () => {
    // The guard covers EVERY tab drag (within-group sorting, the unsplit strip),
    // not just the cross-group ones that produce a ghost — so it lives in
    // TabItem via drag-selection-guard, not here. See
    // src/lib/drag-selection-guard.test.ts.
    render(<TabDragGhost />)
    dragTo("g-2")
    expect(document.body.classList.contains("select-none")).toBe(false)
  })
})
