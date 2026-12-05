"use client"

import { useSyncExternalStore } from "react"
import {
  currentTabSet,
  subscribeTabSet,
  type TabSetRef,
} from "@/lib/workspace-window"

/** The tab set this window shows (see `workspace-window.ts`); re-renders when
 *  the window moves to another one. */
export function useCurrentTabSet(): TabSetRef {
  return useSyncExternalStore(subscribeTabSet, currentTabSet, currentTabSet)
}
