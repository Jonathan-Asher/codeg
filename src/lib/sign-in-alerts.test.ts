import { createTranslator } from "next-intl"
import { describe, expect, it } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { SignInAlert } from "@/lib/types"

import {
  SIGN_IN_ALERT_TITLE_KEYS,
  formatSignInDate,
  formatSignInTime,
  signInAlertAction,
  signInAlertBodyKey,
  signInAlertValues,
} from "./sign-in-alerts"

const NOW = Date.parse("2026-12-08T12:00:00")

function alert(over: Partial<SignInAlert> = {}): SignInAlert {
  return {
    id: "inst-signin-1-1",
    key: "sign_in",
    kind: "sign_in_failed",
    server: "box",
    since: new Date(Date.parse("2026-12-08T10:24:00")).toISOString(),
    failed_turns: 3,
    count: 1,
    fired_at: new Date(NOW).toISOString(),
    sound: true,
    ...over,
  }
}

const t = createTranslator({
  locale: "en",
  messages: enMessages,
  namespace: "SignInAlerts",
})

function sentence(a: SignInAlert): string {
  return t(signInAlertBodyKey(a), signInAlertValues(a, NOW, "en-GB"))
}

describe("sign-in alert wording", () => {
  it("counts the failed turns since the outage began", () => {
    expect(sentence(alert())).toBe(
      "Claude can't sign in on box: 3 turns failed since 10:24. Sign in again."
    )
    expect(sentence(alert({ failed_turns: 1 }))).toBe(
      "Claude can't sign in on box: 1 turn failed since 10:24. Sign in again."
    )
  })

  it("says signed out when the check found it before any turn failed", () => {
    expect(signInAlertBodyKey(alert({ failed_turns: 0 }))).toBe("signedOut")
    expect(sentence(alert({ failed_turns: 0 }))).toBe(
      "Claude can't sign in on box: signed out since 10:24. Sign in again."
    )
  })

  it("names the expiry date and the pool account", () => {
    const expiring = alert({
      kind: "sign_in_expiring",
      key: "expiring",
      failed_turns: 0,
      expires_at: new Date(Date.parse("2027-12-08T10:00:00")).toISOString(),
    })
    expect(signInAlertBodyKey(expiring)).toBe("expiring")
    expect(sentence(expiring)).toContain("expires around")
    expect(sentence(expiring)).toContain("2027")
    const pool = alert({
      kind: "pool_account_failed",
      key: "pool:backup",
      account: "backup",
      failed_turns: 0,
    })
    expect(sentence(pool)).toBe(
      "Pool account backup on box dropped out: its sign-in failed. Sign it in again."
    )
  })

  it("has a title for every kind", () => {
    expect(t(SIGN_IN_ALERT_TITLE_KEYS.sign_in_failed)).toBe(
      "Claude can't sign in"
    )
    expect(t(SIGN_IN_ALERT_TITLE_KEYS.sign_in_expiring)).toBe(
      "Claude's sign-in expires soon"
    )
    expect(t(SIGN_IN_ALERT_TITLE_KEYS.pool_account_failed)).toBe(
      "A pool account dropped out"
    )
  })
})

describe("sign-in alert actions", () => {
  it("signs Claude in, or opens the pool for a pool account", () => {
    expect(signInAlertAction(alert())).toBe("sign_in")
    expect(signInAlertAction(alert({ kind: "sign_in_expiring" }))).toBe(
      "sign_in"
    )
    expect(signInAlertAction(alert({ kind: "pool_account_failed" }))).toBe(
      "open_pool"
    )
  })
})

describe("sign-in alert times", () => {
  it("shows the time alone today and the day otherwise", () => {
    const today = new Date(Date.parse("2026-12-08T10:24:00")).toISOString()
    expect(formatSignInTime(today, NOW, "en-GB")).toBe("10:24")
    const yesterday = new Date(Date.parse("2026-12-07T23:05:00")).toISOString()
    expect(formatSignInTime(yesterday, NOW, "en-GB")).toBe("7 Dec 23:05")
  })

  it("reads a value that is no date as empty", () => {
    expect(formatSignInTime("soon", NOW)).toBe("")
    expect(formatSignInDate("soon")).toBe("")
  })
})
