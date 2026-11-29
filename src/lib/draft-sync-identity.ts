/**
 * Who this client is to draft sync (`lib/draft-sync.ts`):
 *
 * - **client id**: one composer of one window, so a client tells its own
 *   saves from everyone else's when they come back as events. New on every
 *   page load.
 * - **device id**: this browser profile or desktop app, kept in
 *   localStorage. A draft this device saved earlier is an older copy of the
 *   one in its own composer, not another device's.
 * - **device name**: what the other devices call this one in "Draft changed
 *   on …". The desktop app says its computer's name (the name the app's own
 *   backend gives itself, also in a remote window); a browser sends none and
 *   is called "a browser" by whoever shows it.
 */

import type { DraftDeviceKind } from "./types"
import type { DraftSyncIdentity } from "./draft-sync"
import { getShellTransport, isDesktop } from "./transport"
import { randomUUID } from "./utils"

const DEVICE_ID_KEY = "codeg:draft-sync:device-id"

let pageId: string | null = null
let composerSeq = 0
let deviceId: string | null = null
let deviceName: string | null = null
let nameAsked = false

/** A new client id for one composer. */
export function newDraftSyncClientId(): string {
  pageId ??= randomUUID()
  composerSeq += 1
  return `${pageId}.${composerSeq}`
}

export function draftSyncDeviceId(): string {
  if (deviceId) return deviceId
  try {
    const stored = localStorage.getItem(DEVICE_ID_KEY)
    if (stored && stored.trim()) {
      deviceId = stored
      return deviceId
    }
    deviceId = randomUUID()
    localStorage.setItem(DEVICE_ID_KEY, deviceId)
  } catch {
    // No storage: this page load is its own device.
    deviceId ??= randomUUID()
  }
  return deviceId
}

export function draftSyncDeviceKind(): DraftDeviceKind {
  return isDesktop() ? "desktop" : "web"
}

/** This device's name, once the desktop backend said it; null until then and
 *  in a browser. Asks once, in the background. */
export function draftSyncDeviceName(): string | null {
  if (!nameAsked) {
    nameAsked = true
    if (isDesktop()) {
      void getShellTransport()
        .call<unknown>("get_instance_identity")
        .then((raw) => {
          const name =
            raw && typeof raw === "object"
              ? (raw as { name?: unknown }).name
              : null
          if (typeof name === "string" && name.trim()) deviceName = name.trim()
        })
        .catch(() => {
          nameAsked = false
        })
    }
  }
  return deviceName
}

/** The whole identity for one composer's client id. */
export function draftSyncIdentity(clientId: string): DraftSyncIdentity {
  return {
    clientId,
    deviceId: draftSyncDeviceId(),
    deviceName: draftSyncDeviceName(),
    deviceKind: draftSyncDeviceKind(),
  }
}

/** Test-only: forget everything learned. */
export function __resetDraftSyncIdentityForTests(): void {
  pageId = null
  composerSeq = 0
  deviceId = null
  deviceName = null
  nameAsked = false
}
