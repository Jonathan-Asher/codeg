import type { useStickToBottomContext } from "use-stick-to-bottom"

type BottomLockState = ReturnType<typeof useStickToBottomContext>["state"]

/**
 * Lets a thread follow its bottom again once the view gets near it, after the
 * reader scrolled up (`released`, see patches/README.md): they scroll down, or
 * ask for something further down.
 */
export function handBackBottomLock(state: BottomLockState | undefined): void {
  // `undefined`: test doubles of the stick-to-bottom context carry no state.
  if (state) state.released = false
}
