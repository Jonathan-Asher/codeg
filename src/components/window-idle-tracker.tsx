"use client"

import { useEffect } from "react"

import { startWindowIdleTracking } from "@/lib/window-idle"

/** Keeps `data-window-idle` on `<html>` current (see `lib/window-idle`). */
export function WindowIdleTracker() {
  useEffect(() => startWindowIdleTracking(), [])
  return null
}
