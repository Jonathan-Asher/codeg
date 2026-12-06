import { describe, expect, it } from "vitest"
import { tabSwipeFrame } from "./frame"

const W = 800

describe("the two pages of a tab swipe", () => {
  it("stay put at rest, the incoming page just out of sight on its side", () => {
    const back = tabSwipeFrame(0, true, W, false, -1)
    expect(back.current.transform).toBe("none")
    expect(back.revealed.transform).toBe("translate3d(-800px, 0, 0)")
    const forward = tabSwipeFrame(0, true, W, false, 1)
    expect(forward.revealed.transform).toBe("translate3d(800px, 0, 0)")
  })

  it("follow the fingers going back: the view slides right, the previous page comes in from the left", () => {
    const f = tabSwipeFrame(-0.25, true, W, false)
    expect(f.current.transform).toBe("translate3d(200px, 0, 0)")
    expect(f.revealed.transform).toBe("translate3d(-600px, 0, 0)")
    expect(f.revealed.opacity).toBe("1")
  })

  it("follow the fingers going forward the other way", () => {
    const f = tabSwipeFrame(0.5, true, W, false)
    expect(f.current.transform).toBe("translate3d(-400px, 0, 0)")
    expect(f.revealed.transform).toBe("translate3d(400px, 0, 0)")
  })

  it("land with the incoming page where the view was", () => {
    const f = tabSwipeFrame(-1, true, W, false)
    expect(f.current.transform).toBe("translate3d(800px, 0, 0)")
    expect(f.revealed.transform).toBe("translate3d(0px, 0, 0)")
  })

  it("show nothing coming in when there is no page that way", () => {
    const f = tabSwipeFrame(-0.1, false, W, false)
    expect(f.current.transform).toBe("translate3d(80px, 0, 0)")
    expect(f.revealed.opacity).toBe("0")
  })

  it("cross-fade instead of sliding with Reduce Motion", () => {
    const f = tabSwipeFrame(-0.4, true, W, true)
    expect(f.current.transform).toBe("none")
    expect(f.revealed.transform).toBe("none")
    expect(Number(f.current.opacity)).toBeCloseTo(0.6)
    expect(Number(f.revealed.opacity)).toBeCloseTo(0.4)
    // Nowhere to go: nothing fades.
    expect(tabSwipeFrame(-0.1, false, W, true).current.opacity).toBe("1")
  })

  it("never goes past a page's width", () => {
    const f = tabSwipeFrame(-3, true, W, false)
    expect(f.current.transform).toBe("translate3d(800px, 0, 0)")
  })
})
