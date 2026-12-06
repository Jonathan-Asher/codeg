/**
 * When the window moves to another tab set (a space switched in place), only
 * the arriving set's views on screen mount with the switch; its hidden tabs
 * mount theirs a moment later, one at a time.
 *
 * Every open tab keeps a mounted view (that is what keeps a background
 * session's stream and scroll state alive), and a view is heavy to mount:
 * mounting all of a space's tabs in the frame of the switch made the switch
 * cost grow with the number of tabs, for views nobody looks at yet. The ones
 * held back mount as soon as one is shown (a tab switch), and otherwise in
 * the quiet after the switch, so a later tab switch still finds them warm.
 *
 * The window's first tab set (startup) mounts everything at once, as before.
 */

import { useEffect, useRef, useState } from "react"
import { create } from "zustand"

interface MountGateState {
  /** Hidden views of the set on screen are still being held back. */
  deferring: boolean
  /** Bumped on each move to another set: a held-back queue starts over. */
  generation: number
}

export const useTabViewMountGate = create<MountGateState>()(() => ({
  deferring: false,
  generation: 0,
}))

/** The window is moving to another tab set: hold its hidden views back. */
export function deferHiddenTabViews(): void {
  const { generation } = useTabViewMountGate.getState()
  useTabViewMountGate.setState({ deferring: true, generation: generation + 1 })
}

/** Test-only. */
export function __resetTabViewMountGateForTests(): void {
  useTabViewMountGate.setState({ deferring: false, generation: 0 })
}

/** Wait before the first held-back view mounts: the views on screen paint
 *  their content first. */
export const DEFERRED_VIEW_FIRST_DELAY_MS = 300
/** Between held-back views: one per frame or so, so none of it stalls. */
export const DEFERRED_VIEW_STEP_MS = 32

/**
 * The tabs of `openTabIds` whose views may be mounted now. `onScreen` lists
 * the ones shown (and the one in front), which always may. A view that has
 * mounted stays mounted for as long as its tab is open, whatever is shown
 * later (unmounting it would drop its session). `ready` is false while the
 * arriving set is still loading: nothing held back mounts before it is in.
 *
 * `parked` lists the tabs of sets the window left whose views it keeps
 * (`parked-tab-views-store.ts`): one stays mounted if it was, and is never
 * mounted for the first time while parked. Back in `openTabIds`, it is
 * mounted already, so it is not held back.
 */
export function useTabViewMountFilter(
  openTabIds: readonly string[],
  onScreen: ReadonlySet<string>,
  ready: boolean,
  parked: readonly string[] = NO_TAB_IDS
): ReadonlySet<string> {
  const deferring = useTabViewMountGate((s) => s.deferring)
  const generation = useTabViewMountGate((s) => s.generation)
  // The tabs whose views are mounted. A tab hidden after it mounted is still
  // in it, so it stays mounted; a closed one drops out with the first render
  // without it. Kept as state derived during render (React re-renders at once,
  // before committing), so the render that hides a tab already finds it.
  const [mounted, setMounted] = useState<ReadonlySet<string>>(NO_TABS)
  const allowed = new Set<string>()
  const heldBack: string[] = []
  for (const id of openTabIds) {
    if (!deferring || onScreen.has(id) || mounted.has(id)) allowed.add(id)
    else heldBack.push(id)
  }
  for (const id of parked) {
    if (mounted.has(id)) allowed.add(id)
  }
  if (
    allowed.size !== mounted.size ||
    [...allowed].some((id) => !mounted.has(id))
  ) {
    setMounted(allowed)
  }
  const heldBackKey = heldBack.join("\n")
  // Read by the step's timer: the tabs held back by the last render.
  const lastHeldBack = useRef<string[]>([])
  // The generation whose held-back views have started mounting, and the step
  // waiting to mount the next one (one at a time; the panel's own renders do
  // not put it off).
  const started = useRef<number | null>(null)
  const pending = useRef<{
    generation: number
    timer: ReturnType<typeof setTimeout>
  } | null>(null)

  useEffect(() => {
    lastHeldBack.current = heldBackKey ? heldBackKey.split("\n") : []
    if (!deferring || !ready) return
    if (!heldBackKey) {
      useTabViewMountGate.setState({ deferring: false })
      return
    }
    if (pending.current?.generation === generation) return
    const first = started.current !== generation
    const step = {
      generation,
      timer: setTimeout(
        () => {
          if (pending.current === step) pending.current = null
          const gate = useTabViewMountGate.getState()
          if (!gate.deferring || gate.generation !== generation) return
          started.current = generation
          setMounted((prev) => {
            const next = lastHeldBack.current.find((id) => !prev.has(id))
            return next == null ? prev : new Set(prev).add(next)
          })
        },
        first ? DEFERRED_VIEW_FIRST_DELAY_MS : DEFERRED_VIEW_STEP_MS
      ),
    }
    pending.current = step
  }, [deferring, ready, generation, heldBackKey])

  useEffect(
    () => () => {
      if (pending.current) clearTimeout(pending.current.timer)
      pending.current = null
    },
    []
  )

  return allowed
}

const NO_TABS: ReadonlySet<string> = new Set()
const NO_TAB_IDS: readonly string[] = []
