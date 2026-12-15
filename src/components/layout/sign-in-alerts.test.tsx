import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { SignInAlert, SignInAlertsSnapshot } from "@/lib/types"

const h = vi.hoisted(() => ({
  handlers: new Map<string, (payload: unknown) => void>(),
  getSignInAlerts: vi.fn(),
  dismissSignInAlert: vi.fn(),
  openSettingsWindow: vi.fn(),
  deliverSystemNotification: vi.fn(),
  playCriticalAlertSound: vi.fn(),
  setRoute: vi.fn(),
}))

vi.mock("@/lib/api", () => ({
  getSignInAlerts: h.getSignInAlerts,
  dismissSignInAlert: h.dismissSignInAlert,
  openSettingsWindow: h.openSettingsWindow,
  updateConversationCritical: vi.fn(),
}))
vi.mock("@/lib/platform", () => ({
  subscribe: vi.fn(async (event: string, handler: (p: unknown) => void) => {
    h.handlers.set(event, handler)
    return () => h.handlers.delete(event)
  }),
  onTransportReconnect: () => null,
  isDesktop: () => false,
}))
vi.mock("@/lib/notification", () => ({
  deliverSystemNotification: h.deliverSystemNotification,
  getNotificationPermission: () => "granted",
}))
vi.mock("@/lib/notification-sound", () => ({
  playCriticalAlertSound: h.playCriticalAlertSound,
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useOptionalWorkbenchRoute: () => ({ setRoute: h.setRoute }),
}))

import { SignInAlerts } from "./sign-in-alerts"
import { SIGN_IN_ALERT_EVENT, SIGN_IN_ALERTS_EVENT } from "@/lib/sign-in-alerts"

/** Today, 10:24 local: the banner shows the time alone. */
const SINCE = (() => {
  const at = new Date()
  at.setHours(10, 24, 0, 0)
  return at.toISOString()
})()

function alert(over: Partial<SignInAlert> = {}): SignInAlert {
  return {
    id: "inst-signin-1-1",
    key: "sign_in",
    kind: "sign_in_failed",
    server: "box",
    since: SINCE,
    failed_turns: 3,
    count: 1,
    fired_at: new Date().toISOString(),
    sound: true,
    ...over,
  }
}

const snapshot = (alerts: SignInAlert[]): SignInAlertsSnapshot => ({ alerts })

function renderAlerts() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SignInAlerts />
    </NextIntlClientProvider>
  )
}

async function emit(event: string, payload: unknown) {
  await waitFor(() => expect(h.handlers.has(event)).toBe(true))
  await act(async () => {
    h.handlers.get(event)!(payload)
  })
}

beforeEach(() => {
  window.localStorage.clear()
  h.handlers.clear()
  h.getSignInAlerts.mockReset().mockResolvedValue(snapshot([]))
  h.dismissSignInAlert.mockReset().mockResolvedValue(snapshot([]))
  h.openSettingsWindow.mockReset().mockResolvedValue(undefined)
  h.deliverSystemNotification.mockReset().mockResolvedValue(undefined)
  h.playCriticalAlertSound.mockReset()
  h.setRoute.mockReset()
})

afterEach(() => {
  cleanup()
})

describe("SignInAlerts", () => {
  it("shows the outage on mount, in one plain sentence", async () => {
    h.getSignInAlerts.mockResolvedValue(snapshot([alert()]))
    renderAlerts()
    expect(await screen.findByText("Claude can't sign in")).toBeTruthy()
    const banner = screen.getByRole("alert")
    expect(banner.textContent).toMatch(
      /Claude can't sign in on box: 3 turns failed since .*10.24.*\. Sign in again\./
    )
  })

  it("follows the live set and says which reminder it is", async () => {
    renderAlerts()
    await emit(SIGN_IN_ALERTS_EVENT, snapshot([alert({ count: 3 })]))
    expect(screen.getByText("(reminder 3)")).toBeTruthy()
    await emit(SIGN_IN_ALERTS_EVENT, snapshot([]))
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("posts one system notification per alert per machine, with the tone", async () => {
    renderAlerts()
    await emit(SIGN_IN_ALERT_EVENT, alert())
    await waitFor(() =>
      expect(h.deliverSystemNotification).toHaveBeenCalledTimes(1)
    )
    const [title, body] = h.deliverSystemNotification.mock.calls[0]
    expect(title).toBe("Claude can't sign in")
    expect(body).toMatch(/^Claude can't sign in on box: 3 turns failed since/)
    expect(h.playCriticalAlertSound).toHaveBeenCalledTimes(1)

    // Another window of this machine hears the same firing: already claimed.
    await emit(SIGN_IN_ALERT_EVENT, alert())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.deliverSystemNotification).toHaveBeenCalledTimes(1)

    // The next reminder is a new firing.
    await emit(SIGN_IN_ALERT_EVENT, alert({ id: "inst-signin-1-2", count: 2 }))
    await waitFor(() =>
      expect(h.deliverSystemNotification).toHaveBeenCalledTimes(2)
    )
  })

  it("opens Claude Code's sign-in in Settings", async () => {
    h.getSignInAlerts.mockResolvedValue(snapshot([alert()]))
    renderAlerts()
    fireEvent.click(await screen.findByRole("button", { name: "Sign in" }))
    expect(h.openSettingsWindow).toHaveBeenCalledWith("agents", {
      agentType: "claude_code",
    })
  })

  it("opens the account pool for a pool account", async () => {
    h.getSignInAlerts.mockResolvedValue(
      snapshot([
        alert({
          kind: "pool_account_failed",
          key: "pool:backup",
          account: "backup",
          failed_turns: 0,
        }),
      ])
    )
    renderAlerts()
    expect(
      await screen.findByText(
        "Pool account backup on box dropped out: its sign-in failed. Sign it in again."
      )
    ).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Open account pool" }))
    expect(h.setRoute).toHaveBeenCalledWith("planUsage")
    expect(h.openSettingsWindow).not.toHaveBeenCalled()
  })

  it("dismisses until something changes", async () => {
    h.getSignInAlerts.mockResolvedValue(snapshot([alert()]))
    renderAlerts()
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }))
    expect(h.dismissSignInAlert).toHaveBeenCalledWith("sign_in")
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull())
  })
})

describe("SignInAlerts notices", () => {
  const notice = (over: Partial<SignInAlert> = {}) =>
    alert({ severity: "notice", failed_turns: 0, sound: false, ...over })

  it("shows a signed-out CLI nobody uses as a quiet status, not an alert", async () => {
    h.getSignInAlerts.mockResolvedValue(snapshot([notice()]))
    const { container } = renderAlerts()
    expect(await screen.findByText("Claude is signed out")).toBeTruthy()
    const banner = screen.getByRole("status")
    expect(banner.getAttribute("data-sign-in-alert-severity")).toBe("notice")
    expect(banner.textContent).toMatch(
      /Claude has been signed out on box since .*10.24.*\. Nothing has failed yet/
    )
    expect(screen.queryByRole("alert")).toBeNull()
    expect(
      container
        .querySelector("[data-sign-in-alerts]")
        ?.getAttribute("aria-live")
    ).toBe("polite")
    // Its Sign in button still leads to Settings.
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }))
    expect(h.openSettingsWindow).toHaveBeenCalledWith("agents", {
      agentType: "claude_code",
    })
  })

  it("posts one quiet system notification, with no tone", async () => {
    renderAlerts()
    await emit(SIGN_IN_ALERT_EVENT, notice())
    await waitFor(() =>
      expect(h.deliverSystemNotification).toHaveBeenCalledTimes(1)
    )
    const [title, body] = h.deliverSystemNotification.mock.calls[0]
    expect(title).toBe("Claude is signed out")
    expect(body).toMatch(/^Claude has been signed out on box since/)
    expect(h.playCriticalAlertSound).not.toHaveBeenCalled()
  })

  it("plays no tone for a notice even if a server says sound", async () => {
    renderAlerts()
    await emit(SIGN_IN_ALERT_EVENT, notice({ sound: true }))
    await waitFor(() =>
      expect(h.deliverSystemNotification).toHaveBeenCalledTimes(1)
    )
    expect(h.playCriticalAlertSound).not.toHaveBeenCalled()
  })

  it("marks no reminder on a notice", async () => {
    renderAlerts()
    await emit(
      SIGN_IN_ALERTS_EVENT,
      snapshot([notice({ count: 3, failed_turns: 2 })])
    )
    expect(screen.getByRole("status")).toBeTruthy()
    expect(screen.queryByText("(reminder 3)")).toBeNull()
  })

  it("turns into an alert, with the tone, when it becomes critical", async () => {
    h.getSignInAlerts.mockResolvedValue(snapshot([notice()]))
    renderAlerts()
    await screen.findByRole("status")
    const critical = alert({
      id: "inst-signin-1-2",
      severity: "critical",
      failed_turns: 0,
    })
    await emit(SIGN_IN_ALERTS_EVENT, snapshot([critical]))
    expect(screen.getByRole("alert")).toBeTruthy()
    expect(screen.queryByRole("status")).toBeNull()
    expect(screen.getByText("Claude can't sign in")).toBeTruthy()
    await emit(SIGN_IN_ALERT_EVENT, critical)
    await waitFor(() =>
      expect(h.playCriticalAlertSound).toHaveBeenCalledTimes(1)
    )
  })
})
