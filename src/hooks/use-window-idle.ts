"use client"

import { useSyncExternalStore } from "react"

import { getWindowIdle, subscribeWindowIdle } from "@/lib/window-idle"

/** Whether this window is out of the user's way: another app in front, or
 *  the window hidden (see `lib/window-idle`). */
export function useWindowIdle(): boolean {
  return useSyncExternalStore(subscribeWindowIdle, getWindowIdle, () => false)
}
