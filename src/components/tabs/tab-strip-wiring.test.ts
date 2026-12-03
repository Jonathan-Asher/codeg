import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, it, expect } from "vitest"

const tabBar = readFileSync(
  resolve(process.cwd(), "src/components/tabs/tab-bar.tsx"),
  "utf8"
)
const tabItem = readFileSync(
  resolve(process.cwd(), "src/components/tabs/tab-item.tsx"),
  "utf8"
)

/**
 * Wiring the store's guarantees cannot enforce on its own.
 *
 * `moveTabToGroup` / `splitTab` reject a draft's cross-group move (unit-tested
 * in tab-context.test.tsx), but a rejected drop still looks broken — the tab
 * lifts, the ghost appears, and nothing happens. The strip must not offer the
 * affordance in the first place.
 */
describe("tab strip draft gating", () => {
  it("keeps drafts out of every cross-group affordance", () => {
    expect(tabBar).toContain("const isDraft = tab.conversationId == null")
    // A split tab with a draft in a pane is bound to its group like the draft.
    expect(tabBar).toMatch(/const groupBound =\s*isDraft \|\|/)
    expect(tabBar).toContain("canSplitMove={canSplitMove && !groupBound}")
    expect(tabBar).toContain("canMoveToGroup={!groupBound}")
    // A draft's drag is tracked (a drop on its own view's right half splits
    // it), but it never resolves a cross-group target: no ghost over another
    // group, no highlight, no move.
    expect(tabBar).toMatch(
      /const crossTargetFor = useCallback\([\s\S]{0,200}if \(isDraftTab\(tab\) \|\| tab\.isAnchored === true\) return null/
    )
  })

  it("gates only the move items, so a draft keeps the group-management menu", () => {
    expect(tabItem).toContain("{canMoveToGroup &&")
    // `moveTargets` still drives the Unsplit All gate — passing an empty array
    // for drafts (instead of this flag) would have hidden that item too.
    expect(tabItem).toContain("{moveTargets.length >= 2 && (")
  })
})

describe("tab drag wiring", () => {
  const stripDrag = readFileSync(
    resolve(process.cwd(), "src/components/tabs/use-strip-drag.ts"),
    "utf8"
  )

  it("keeps text from being selected during EVERY strip drag, without restyling the page", () => {
    // Held from the drag's start to its end (and on unmount), whatever is
    // lifted: a selectstart guard, not a class on <body> (a style flip on the
    // whole document re-lays it out in WebKit).
    expect(stripDrag).toContain(
      'document.addEventListener("selectstart", preventSelect, true)'
    )
    expect(stripDrag).toContain(
      'document.removeEventListener("selectstart", preventSelect, true)'
    )
    expect(stripDrag).toContain("dispose()")
    expect(tabItem).not.toContain("acquireDragSelectionGuard")
  })

  it("moves things on screen only in animation frames, by transform", () => {
    expect(stripDrag).toContain("requestAnimationFrame(this.frame)")
    expect(stripDrag).toMatch(/style\.transform = `translate3d\(/)
    // The tab itself takes no part in the drag: no motion element, no
    // per-tab drag state to re-render.
    expect(tabItem).not.toContain("motion/react")
    expect(tabBar).not.toContain("motion/react")
  })
})
