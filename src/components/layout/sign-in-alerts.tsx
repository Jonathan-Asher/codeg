"use client"

/**
 * The server's sign-in alarm in this window: the banner, the system
 * notification and the tone.
 *
 * The backend (`src-tauri/crates/codeg-lib/src/acp/sign_in_watch.rs`) decides
 * when Claude Code can't sign in on the server, when its sign-in is about to
 * run out, and when a pool account dropped out, and how loud each is; this
 * component only reports. Every connected window shows the banner for each
 * alert on show (read on mount and after a reconnect, then kept live); for
 * each alert as it fires, one window of this machine — whichever claims its
 * id first — posts the system notification, and for a critical alert plays
 * the tone. A notice (signed out, nothing failing yet) is a quiet amber
 * banner with no tone.
 *
 * "Sign in" opens Claude Code's sign-in in Settings (on the server this
 * window shows); a pool account's alert opens the account pool instead.
 * Dismiss hides the banner until something changes (another failed turn, a
 * notice turning critical). The alert clears by itself once a Claude turn
 * works again.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { KeyRound, X } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { useOptionalWorkbenchRoute } from "@/contexts/workbench-route-context"
import {
  dismissSignInAlert,
  getSignInAlerts,
  openSettingsWindow,
} from "@/lib/api"
import { playCriticalAlertSound } from "@/lib/notification-sound"
import { onTransportReconnect, subscribe } from "@/lib/platform"
import {
  SIGN_IN_ALERT_EVENT,
  SIGN_IN_ALERTS_EVENT,
  claimSignInAlert,
  isSignInNotice,
  postSignInNotification,
  signInAlertAction,
  signInAlertBodyKey,
  signInAlertTitleKey,
  signInAlertValues,
} from "@/lib/sign-in-alerts"
import type { SignInAlert, SignInAlertsSnapshot } from "@/lib/types"

type Translate = ReturnType<typeof useTranslations<"SignInAlerts">>

/** The words of an alert: its title and its one sentence. */
export function signInAlertText(
  t: Translate,
  alert: SignInAlert,
  now: number = Date.now(),
  locale?: string
): { title: string; body: string } {
  return {
    title: t(signInAlertTitleKey(alert)),
    body: t(signInAlertBodyKey(alert), signInAlertValues(alert, now, locale)),
  }
}

function SignInAlertBanner({
  alert,
  now,
  canOpenPool,
  onAction,
  onDismiss,
}: {
  alert: SignInAlert
  /** When the set was read: whether "since" is today. */
  now: number
  canOpenPool: boolean
  onAction: (alert: SignInAlert) => void
  onDismiss: (alert: SignInAlert) => void
}) {
  const t = useTranslations("SignInAlerts")
  const locale = useLocale()
  const text = signInAlertText(t, alert, now, locale)
  const action = signInAlertAction(alert)
  const notice = isSignInNotice(alert)
  const broken = alert.kind === "sign_in_failed" && !notice
  return (
    <div
      role={notice ? "status" : "alert"}
      data-sign-in-alert={alert.key}
      data-sign-in-alert-kind={alert.kind}
      data-sign-in-alert-severity={notice ? "notice" : "critical"}
      className={
        broken
          ? "pointer-events-auto w-[480px] max-w-[calc(100vw-2rem)] rounded-lg border border-red-500/60 bg-popover p-3 text-popover-foreground shadow-lg"
          : "pointer-events-auto w-[480px] max-w-[calc(100vw-2rem)] rounded-lg border border-amber-500/60 bg-popover p-3 text-popover-foreground shadow-lg"
      }
    >
      <div className="flex items-start gap-2">
        <KeyRound
          className={
            broken
              ? "mt-0.5 h-4 w-4 shrink-0 text-red-500"
              : "mt-0.5 h-4 w-4 shrink-0 text-amber-500"
          }
          aria-hidden
        />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium leading-snug">{text.title}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {text.body}
            {alert.count > 1 && !notice ? (
              <span className="ml-1">
                {t("reminder", { count: alert.count })}
              </span>
            ) : null}
          </p>
        </div>
        <button
          type="button"
          aria-label={t("dismiss")}
          title={t("dismiss")}
          onClick={() => onDismiss(alert)}
          className="shrink-0 rounded text-muted-foreground transition-colors hover:text-foreground"
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>
      {action === "sign_in" || canOpenPool ? (
        <div className="mt-2 flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => onAction(alert)}
          >
            {action === "sign_in" ? t("signIn") : t("openPool")}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

/** The banners of the sign-in alarm, for the stack below the tab bar. */
export function SignInAlerts() {
  const t = useTranslations("SignInAlerts")
  const locale = useLocale()
  const workbench = useOptionalWorkbenchRoute()
  const [alerts, setAlerts] = useState<SignInAlert[]>([])
  const [now, setNow] = useState(() => Date.now())
  const textRef = useRef({ t, locale })

  useEffect(() => {
    textRef.current = { t, locale }
  }, [t, locale])

  const applySnapshot = useCallback((snapshot: SignInAlertsSnapshot) => {
    // A malformed snapshot (or none) reads as "no alerts".
    setAlerts(Array.isArray(snapshot?.alerts) ? snapshot.alerts : [])
    setNow(Date.now())
  }, [])

  // The alerts on show: on mount, live, and again after a reconnect (events
  // fired while disconnected are gone). Plus each alert as it fires, for the
  // notification and the tone.
  useEffect(() => {
    let disposed = false
    const disposers: Array<() => void> = []
    const load = () => {
      getSignInAlerts()
        .then((snapshot) => {
          if (!disposed) applySnapshot(snapshot)
        })
        .catch((err) => {
          console.error("[sign-in] load alerts failed:", err)
        })
    }
    const keep = (dispose: () => void) => {
      if (disposed) dispose()
      else disposers.push(dispose)
    }
    load()
    subscribe<SignInAlertsSnapshot>(SIGN_IN_ALERTS_EVENT, (snapshot) =>
      applySnapshot(snapshot)
    )
      .then(keep)
      .catch((err) => console.error("[sign-in] subscribe failed:", err))
    subscribe<SignInAlert>(SIGN_IN_ALERT_EVENT, (alert) => {
      void (async () => {
        if (!(await claimSignInAlert(alert.id))) return
        const { t: translate, locale: lang } = textRef.current
        const text = signInAlertText(translate, alert, Date.now(), lang)
        if (alert.sound && !isSignInNotice(alert)) playCriticalAlertSound()
        await postSignInNotification(text.title, text.body)
      })()
    })
      .then(keep)
      .catch((err) => console.error("[sign-in] subscribe failed:", err))
    const offReconnect = onTransportReconnect(load)
    return () => {
      disposed = true
      disposers.forEach((dispose) => dispose())
      offReconnect?.()
    }
  }, [applySnapshot])

  const dismiss = useCallback(
    (alert: SignInAlert) => {
      // Gone at once here; the backend's answer (and its event) follows.
      setAlerts((current) => current.filter((a) => a.key !== alert.key))
      dismissSignInAlert(alert.key)
        .then(applySnapshot)
        .catch((err) => {
          console.error("[sign-in] dismiss failed:", err)
        })
    },
    [applySnapshot]
  )

  const act = useCallback(
    (alert: SignInAlert) => {
      if (signInAlertAction(alert) === "open_pool") {
        workbench?.setRoute("planUsage")
        return
      }
      openSettingsWindow("agents", { agentType: "claude_code" }).catch(
        (err) => {
          console.error("[sign-in] open settings failed:", err)
        }
      )
    },
    [workbench]
  )

  if (alerts.length === 0) return null
  const urgent = alerts.some((alert) => !isSignInNotice(alert))
  return (
    <div
      data-sign-in-alerts
      aria-live={urgent ? "assertive" : "polite"}
      className="pointer-events-none flex w-full flex-col items-center gap-2"
    >
      {alerts.map((alert) => (
        <SignInAlertBanner
          key={alert.key}
          alert={alert}
          now={now}
          canOpenPool={workbench != null}
          onAction={act}
          onDismiss={dismiss}
        />
      ))}
    </div>
  )
}
