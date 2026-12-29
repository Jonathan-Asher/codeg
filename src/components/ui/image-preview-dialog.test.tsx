import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ImagePreviewDialog } from "./image-preview-dialog"

afterEach(() => cleanup())

const gallery = (over = {}) => ({
  position: "2 of 3",
  previousLabel: "Previous",
  nextLabel: "Next",
  onPrevious: vi.fn(),
  onNext: vi.fn(),
  ...over,
})

describe("ImagePreviewDialog", () => {
  it("stays as it was for a single picture", () => {
    const close = vi.fn()
    render(<ImagePreviewDialog src="a.png" alt="a" open onOpenChange={close} />)
    expect(screen.queryByText("2 of 3")).toBeNull()
    fireEvent.click(screen.getByAltText("a"))
    expect(close).not.toHaveBeenCalled()
    expect(screen.getByAltText("a").style.width).toBe("")
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowRight" })
    fireEvent.click(screen.getByRole("dialog"))
    expect(close).toHaveBeenCalledWith(false)
  })

  it("goes on by key and button, and not past an end", () => {
    const close = vi.fn()
    const last = gallery({ onNext: undefined })
    render(
      <ImagePreviewDialog
        src="a.png"
        alt="a"
        open
        onOpenChange={close}
        gallery={last}
      />
    )
    const dialog = screen.getByRole("dialog")
    fireEvent.keyDown(dialog, { key: "ArrowLeft" })
    fireEvent.click(screen.getByRole("button", { name: "Previous" }))
    expect(last.onPrevious).toHaveBeenCalledTimes(2)
    fireEvent.keyDown(dialog, { key: "ArrowRight" })
    fireEvent.click(screen.getByRole("button", { name: "Next" }))
    fireEvent.keyDown(dialog, { key: "ArrowLeft", metaKey: true })
    expect(last.onPrevious).toHaveBeenCalledTimes(2)
    expect(close).not.toHaveBeenCalled()
  })

  it("enlarges a picture on a click, and starts the next one fitted", () => {
    const labels = { zoomIn: "Zoom in", zoomOut: "Zoom out" }
    const dialog = (src: string) => (
      <ImagePreviewDialog
        src={src}
        alt="a"
        open
        onOpenChange={() => {}}
        zoomLabels={labels}
      />
    )
    const { rerender } = render(dialog("a.png"))
    const picture = () => screen.getByAltText("a") as HTMLImageElement
    Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", {
      configurable: true,
      value: 2400,
    })
    const box = { left: 0, top: 0, width: 800, height: 500 }
    HTMLImageElement.prototype.getBoundingClientRect = () => box as DOMRect
    expect(picture().title).toBe("Zoom in")
    fireEvent.click(picture())
    expect(picture().style.width).toBe("2400px")
    expect(picture().title).toBe("Zoom out")
    fireEvent.click(picture())
    expect(picture().style.width).toBe("")
    fireEvent.click(picture())
    rerender(dialog("b.png"))
    expect(picture().style.width).toBe("")
  })
})
