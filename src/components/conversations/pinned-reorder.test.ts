import { describe, expect, it } from "vitest"
import { pinInsertionIndex, reorderedPinIds } from "./pinned-reorder"

describe("reorderedPinIds", () => {
  const ids = [10, 20, 30, 40]

  it("moves a row up to the drop slot", () => {
    expect(reorderedPinIds(ids, 30, 0)).toEqual([30, 10, 20, 40])
  })

  it("moves a row down: the slot index counts the row being moved", () => {
    // Slot 3 sits between 30 and 40, so 10 lands after 30.
    expect(reorderedPinIds(ids, 10, 3)).toEqual([20, 30, 10, 40])
    // Past the end.
    expect(reorderedPinIds(ids, 10, 4)).toEqual([20, 30, 40, 10])
  })

  it("reports no change for a drop right above or below the row itself", () => {
    expect(reorderedPinIds(ids, 20, 1)).toBeNull()
    expect(reorderedPinIds(ids, 20, 2)).toBeNull()
  })

  it("ignores an id that is not pinned", () => {
    expect(reorderedPinIds(ids, 99, 0)).toBeNull()
  })
})

describe("pinInsertionIndex", () => {
  const ids = [10, 20, 30, 40]

  it("counts the mounted rows whose midpoint is above the pointer", () => {
    // 32px rows stacked from y=0: midpoints 16, 48, 80, 112.
    const rows = ids.map((id, index) => ({ id, midY: index * 32 + 16 }))
    expect(pinInsertionIndex(ids, rows, 0)).toBe(0)
    expect(pinInsertionIndex(ids, rows, 60)).toBe(2)
    expect(pinInsertionIndex(ids, rows, 500)).toBe(4)
  })

  it("stays true to the full order when leading rows are virtualized away", () => {
    // Only 30 and 40 are mounted; 10 and 20 are scrolled far above.
    const rows = [
      { id: 30, midY: 16 },
      { id: 40, midY: 48 },
    ]
    expect(pinInsertionIndex(ids, rows, 0)).toBe(2)
    expect(pinInsertionIndex(ids, rows, 30)).toBe(3)
    expect(pinInsertionIndex(ids, rows, 60)).toBe(4)
  })

  it("is null when no pinned row is mounted", () => {
    expect(pinInsertionIndex(ids, [], 10)).toBeNull()
    expect(pinInsertionIndex(ids, [{ id: 99, midY: 16 }], 10)).toBeNull()
  })
})
