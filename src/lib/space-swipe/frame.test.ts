import { describe, expect, it } from "vitest"
import { LABEL_SLIDE_PX, layerStyle, type FrameGeometry } from "./frame"

const geometry: FrameGeometry = {
  reduced: false,
  stripWidth: 800,
  bandWidth: 250,
  indicator: { from: 40, next: 68, prev: 12 },
}

const reduced: FrameGeometry = { ...geometry, reduced: true }

const x = (transform: string) => {
  const match = /translate3d\((-?[0-9.]+)px/.exec(transform)
  return match ? Number(match[1]) : 0
}

describe("a frame of the space transition", () => {
  it("slides the strip out and the next space's strip in, with the fingers", () => {
    const out = layerStyle("strip", 0.25, 1, true, geometry)
    const incoming = layerStyle("preview", 0.25, 1, true, geometry)
    expect(x(out.transform)).toBe(-200)
    expect(x(incoming.transform)).toBe(600)
    // Toward the previous space they go the other way.
    expect(x(layerStyle("strip", -0.5, -1, true, geometry).transform)).toBe(400)
    expect(x(layerStyle("preview", -0.5, -1, true, geometry).transform)).toBe(
      -400
    )
    // At the end the picture is where the strip was.
    expect(x(layerStyle("preview", 1, 1, true, geometry).transform)).toBe(0)
  })

  it("fades the next space's color in on the frame", () => {
    expect(layerStyle("wash", 0, 1, true, geometry).opacity).toBe("0")
    expect(layerStyle("wash", -0.4, -1, true, geometry).opacity).toBe("0.4")
    expect(layerStyle("wash", 1, 1, true, geometry).opacity).toBe("1")
  })

  it("moves the ring from the space shown to the next one", () => {
    expect(x(layerStyle("indicator", 0, 1, true, geometry).transform)).toBe(40)
    expect(x(layerStyle("indicator", 0.5, 1, true, geometry).transform)).toBe(
      54
    )
    expect(x(layerStyle("indicator", -1, -1, true, geometry).transform)).toBe(
      12
    )
  })

  it("crosses the names over", () => {
    const from = layerStyle("label-from", 0.5, 1, true, geometry)
    const to = layerStyle("label-to", 0.5, 1, true, geometry)
    expect(x(from.transform)).toBe(-LABEL_SLIDE_PX / 2)
    expect(x(to.transform)).toBe(LABEL_SLIDE_PX / 2)
    expect(Number(layerStyle("label-to", 1, 1, true, geometry).opacity)).toBe(1)
    expect(Number(layerStyle("label-from", 1, 1, true, geometry).opacity)).toBe(
      0
    )
  })

  it("only stretches toward an edge with no space past it", () => {
    // A rubber band: the strip moves by the band's share of the sidebar.
    const strip = layerStyle("strip", 0.1, 1, false, geometry)
    expect(x(strip.transform)).toBe(-25)
    expect(layerStyle("preview", 0.1, 1, false, geometry).opacity).toBe("0")
    expect(layerStyle("wash", 0.1, 1, false, geometry).opacity).toBe("0")
    expect(layerStyle("label-to", 0.1, 1, false, geometry).opacity).toBe("0")
    // The ring leans toward the edge.
    expect(x(layerStyle("indicator", 0.1, 1, false, geometry).transform)).toBe(
      44
    )
  })

  it("fades instead of sliding with reduced motion", () => {
    const strip = layerStyle("strip", 0.5, 1, true, reduced)
    const preview = layerStyle("preview", 0.5, 1, true, reduced)
    expect(strip.transform).toBe("none")
    expect(preview.transform).toBe("none")
    expect(strip.opacity).toBe("0.5")
    expect(preview.opacity).toBe("0.5")
    expect(layerStyle("label-to", 0.5, 1, true, reduced).transform).toBe("none")
    // The ring jumps rather than travels.
    expect(x(layerStyle("indicator", 0.4, 1, true, reduced).transform)).toBe(40)
    expect(x(layerStyle("indicator", 0.6, 1, true, reduced).transform)).toBe(68)
  })
})
