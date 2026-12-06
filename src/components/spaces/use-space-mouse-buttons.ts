"use client"

/**
 * The mouse's back and forward buttons switch this window to the previous
 * and next space, with the space transition (see
 * `lib/space-swipe/mouse-buttons.ts`): from the page's own mouse events, and
 * in the desktop app on macOS from the native side, which takes the press
 * from the page. Over a frame or a built-in browser page the buttons are
 * left to it. Settings › Shortcuts turns them off.
 */

import { useEffect } from "react"
import { requestSpaceStep } from "@/lib/space-swipe/controller"
import {
  SPACE_MOUSE_BUTTONS_EVENT,
  SPACE_MOUSE_BUTTONS_KEY,
  createMouseButtonDedupe,
  isMouseNavPassthrough,
  readSpaceMouseButtons,
  spaceStepForMouseButton,
} from "@/lib/space-swipe/mouse-buttons"
import {
  SPACE_NAV_BUTTON_EVENT,
  setNativeMouseButtons,
  subscribeNative,
  type NativeButtonPayload,
} from "@/lib/space-swipe/native"

export function useSpaceMouseButtons(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return
    let on = readSpaceMouseButtons()
    const dedupe = createMouseButtonDedupe()
    const step = (button: number) => {
      const delta = spaceStepForMouseButton(button)
      if (delta == null) return
      if (!dedupe.accept(button, performance.now())) return
      requestSpaceStep(delta, { wrap: false })
    }
    const sync = () => {
      on = readSpaceMouseButtons()
      void setNativeMouseButtons(on)
    }
    sync()

    // The page's own events: a browser, and wherever the native side does
    // not take the press.
    const ours = (event: MouseEvent) =>
      on &&
      spaceStepForMouseButton(event.button) != null &&
      !isMouseNavPassthrough(event.target)
    const onDown = (event: MouseEvent) => {
      if (!ours(event)) return
      event.preventDefault()
      step(event.button)
    }
    // Nothing else may read the press: a browser's own back / forward, a
    // middle-click handler.
    const swallow = (event: MouseEvent) => {
      if (ours(event)) event.preventDefault()
    }
    window.addEventListener("mousedown", onDown, true)
    window.addEventListener("mouseup", swallow, true)
    window.addEventListener("auxclick", swallow, true)

    // The native side (macOS app).
    const offNative = subscribeNative<NativeButtonPayload>(
      SPACE_NAV_BUTTON_EVENT,
      (payload) => {
        if (!on) return
        const under = document.elementFromPoint(payload.x, payload.y)
        if (isMouseNavPassthrough(under)) return
        step(payload.button)
      }
    )

    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === SPACE_MOUSE_BUTTONS_KEY) sync()
    }
    window.addEventListener(SPACE_MOUSE_BUTTONS_EVENT, sync)
    window.addEventListener("storage", onStorage)
    // The native side reads positions in the page's pixels: a zoom changes
    // them.
    let resizeFrame: number | null = null
    const onResize = () => {
      if (resizeFrame != null) return
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = null
        sync()
      })
    }
    window.addEventListener("resize", onResize)
    return () => {
      window.removeEventListener("mousedown", onDown, true)
      window.removeEventListener("mouseup", swallow, true)
      window.removeEventListener("auxclick", swallow, true)
      window.removeEventListener(SPACE_MOUSE_BUTTONS_EVENT, sync)
      window.removeEventListener("storage", onStorage)
      window.removeEventListener("resize", onResize)
      if (resizeFrame != null) cancelAnimationFrame(resizeFrame)
      offNative()
      void setNativeMouseButtons(false)
    }
  }, [enabled])
}
