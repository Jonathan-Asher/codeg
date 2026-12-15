/**
 * The server's sign-in alarm — the client half.
 *
 * The backend (`src-tauri/crates/codeg-lib/src/acp/sign_in_watch.rs`) raises
 * an alert when Claude Code can't sign in on the server (a turn failed for
 * it, or the periodic check found it signed out), when a long-lived sign-in
 * token nears the end of its year, and when an enabled account of the local
 * account pool drops out. A signed-out CLI that nothing is using yet is a
 * quiet notice; once Claude work is affected the alert is critical and
 * reminds, less and less often, while the trouble lasts. It clears once a
 * Claude turn works again. The alerts travel like the critical sessions'
 * ones: every connected window hears each one as it fires (one window per
 * machine posts the system notification) and shows the banner for those
 * still on show. This module holds what the windows share: the event names,
 * which words an alert takes, and where its action leads.
 */

import { claimOncePerMachine } from "@/lib/critical-sessions"
import { getDesktopNotificationPrefs } from "@/lib/desktop-notification-prefs"
import {
  deliverSystemNotification,
  getNotificationPermission,
} from "@/lib/notification"
import type { SignInAlert, SignInAlertKind } from "@/lib/types"

/** Fired once per alert (first and every reminder): notify now. */
export const SIGN_IN_ALERT_EVENT = "app://sign-in-alert"

/** The alerts on show changed (the banner). */
export const SIGN_IN_ALERTS_EVENT = "app://sign-in-alerts"

/** Title per alert kind, under `SignInAlerts`. Literal on purpose: next-intl
 *  keys are typed. */
export const SIGN_IN_ALERT_TITLE_KEYS = {
  sign_in_failed: "titleFailed",
  sign_in_expiring: "titleExpiring",
  pool_account_failed: "titlePool",
} as const satisfies Record<SignInAlertKind, string>

/** A notice: the CLI is signed out (or was, and nothing is affected now), so
 *  no tone and no "reminder" mark. An alert from a server that predates
 *  `severity` is critical. */
export function isSignInNotice(alert: SignInAlert): boolean {
  return alert.severity === "notice"
}

/** Signed out with nothing failed yet, and nobody using Claude there. */
function signedOutIdle(alert: SignInAlert): boolean {
  return (
    alert.kind === "sign_in_failed" &&
    isSignInNotice(alert) &&
    alert.failed_turns <= 0
  )
}

/** The title an alert takes, under `SignInAlerts`. */
export function signInAlertTitleKey(
  alert: SignInAlert
): (typeof SIGN_IN_ALERT_TITLE_KEYS)[SignInAlertKind] | "titleSignedOut" {
  if (signedOutIdle(alert)) return "titleSignedOut"
  return SIGN_IN_ALERT_TITLE_KEYS[alert.kind]
}

/** The sentence an alert reads as, under `SignInAlerts`: how many turns
 *  failed (none when the check found it signed out), the expiry, or the
 *  pool account. The backend words its push and chat messages the same; a
 *  notice reaches neither, so only the windows word it. */
export function signInAlertBodyKey(
  alert: SignInAlert
):
  | "failedOne"
  | "failedMany"
  | "signedOut"
  | "signedOutIdle"
  | "expiring"
  | "poolAccount" {
  switch (alert.kind) {
    case "sign_in_expiring":
      return "expiring"
    case "pool_account_failed":
      return "poolAccount"
    default:
      if (signedOutIdle(alert)) return "signedOutIdle"
      if (alert.failed_turns <= 0) return "signedOut"
      return alert.failed_turns === 1 ? "failedOne" : "failedMany"
  }
}

/** Where an alert's button leads: Claude Code's sign-in in Settings, or the
 *  account pool on the usage page. */
export type SignInAlertAction = "sign_in" | "open_pool"

export function signInAlertAction(alert: SignInAlert): SignInAlertAction {
  return alert.kind === "pool_account_failed" ? "open_pool" : "sign_in"
}

/** When the outage began, in the viewer's time: the time alone today, with
 *  the day otherwise. Empty for a value that is no date. */
export function formatSignInTime(
  iso: string,
  now: number = Date.now(),
  locale?: string
): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ""
  const time = at.toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
  })
  if (at.toDateString() === new Date(now).toDateString()) return time
  const day = at.toLocaleDateString(locale, { month: "short", day: "numeric" })
  return `${day} ${time}`
}

/** The day a sign-in runs out. Empty for a value that is no date. */
export function formatSignInDate(iso: string, locale?: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ""
  return at.toLocaleDateString(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  })
}

/** The values an alert's sentence fills in. */
export function signInAlertValues(
  alert: SignInAlert,
  now: number = Date.now(),
  locale?: string
): {
  server: string
  count: number
  time: string
  date: string
  account: string
} {
  return {
    server: alert.server,
    count: alert.failed_turns,
    time: formatSignInTime(alert.since, now, locale),
    date: alert.expires_at ? formatSignInDate(alert.expires_at, locale) : "",
    account: alert.account ?? "",
  }
}

const CLAIM_LOCK = "codeg-sign-in-alert-claim"
const CLAIM_PREFIX = "codeg:sign-in-alert-notified:"

/** Claim the system notification for one alert on this machine: the first
 *  window to claim its id posts it, the others only show the banner. */
export async function claimSignInAlert(alertId: string): Promise<boolean> {
  return claimOncePerMachine(CLAIM_LOCK, CLAIM_PREFIX, alertId)
}

/**
 * Post the system notification for an alert. Honours the desktop
 * notifications' master switch and permission, but not their "when" rule:
 * like a critical alert, it is one to be interrupted for. Names no session,
 * so a click only brings the app forward. Resolves to whether one was posted.
 */
export async function postSignInNotification(
  title: string,
  body: string
): Promise<boolean> {
  const prefs = getDesktopNotificationPrefs()
  if (!prefs.enabled) return false
  const permission = getNotificationPermission()
  if (permission !== "granted" && permission !== "managed_by_os") return false
  try {
    await deliverSystemNotification(title, body)
    return true
  } catch {
    return false
  }
}
