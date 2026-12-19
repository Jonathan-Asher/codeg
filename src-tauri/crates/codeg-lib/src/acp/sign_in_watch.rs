//! Claude Code's sign-in on this server: an alarm the moment it breaks, and a
//! check that finds it broken before a turn has to.
//!
//! Every Claude Code session a server runs uses that server's one CLI
//! sign-in. When it dies — a claude.ai login whose refresh fails (about every
//! 30 days), a long-lived token past its year — every Claude turn on the
//! server fails until someone signs in again. On 2026-12-08 that went on for
//! about three hours before anyone noticed. This module tells the user at once,
//! along the critical alerts' paths (`acp::critical_watch`): a system
//! notification and a banner in every connected window, a push to the
//! registered iPhones (`crate::push`) and a message to the chat channels.
//!
//! # What raises the alarm
//!
//! * **A Claude Code turn that fails for its sign-in.** It ends with the
//!   `auth_required` stop reason (claude-agent-acp rejects the prompt with
//!   ACP's `authRequired`; see `connection::PromptRejection`). A refusal of
//!   the provider's safety classifier that arrives dressed as a sign-in
//!   failure ends as `refusal` instead (`safeguard_refusal`) and is not
//!   counted. The module then asks the CLI itself ([`check_sign_in`]): signed
//!   out, or no answer, raises the alarm at once. A CLI that says it is signed
//!   in may still be refused upstream, so then the second such failure raises
//!   it, unless a Claude turn succeeded in between (one session's own trouble
//!   is not the server's).
//! * **The sign-in check** ([`check_sign_in`]): at start-up, every 30 minutes
//!   (every 5 while the alarm is up) and right after a sign-in from codeg's
//!   Settings. It runs `claude auth status --json` through the adapter, with
//!   the environment a new session launches with, so it reads the sign-in the
//!   agents use. That spends no model quota and changes nothing: no login, no
//!   logout, no refresh, no copy. Signed out raises the alarm, as long as
//!   Claude Code is in use here (enabled, with a conversation in the last 30
//!   days, or a session open now). A long-lived token (`CLAUDE_CODE_OAUTH_TOKEN`, from `claude
//!   setup-token`) always reads as signed in and carries no expiry, so its
//!   year is counted from the first check that saw it: about 30 days before
//!   that year ends, a warning asks to renew it. Only a short hash of the
//!   token is kept, to tell a new token from the old one; the token itself is
//!   never stored, logged or sent anywhere.
//! * **Pool accounts.** When requests go through a local account pool
//!   (`commands::usage_pool`, which already reads it every minute), an
//!   enabled account whose sign-in can no longer be refreshed, or that the
//!   pool marks as failing, raises an alert naming it. An account switched
//!   off never does, whatever its sign-in: switching it off, like signing it
//!   in again, ends its alert quietly.
//!
//! # How loud
//!
//! An alarm about the CLI is **critical** only while Claude work is affected
//! here: a Claude turn failed for the sign-in, or a Claude Code session is
//! open or connecting. It then goes along all the paths above, with the
//! tone. A CLI found signed out while Claude is idle here is a **notice**:
//! one quiet system notification and the banner, with no tone, no push, no
//! chat message and no reminder. The notice becomes critical, with a new
//! alert, the moment a Claude session opens or a turn fails. (Before this,
//! an idle Mac whose CLI was signed out raised a critical alert every 30
//! minutes all night.)
//!
//! # One alert per outage
//!
//! The first failure fires the alert; later failures only raise the count it
//! shows. While a critical outage lasts, reminders back off: 30 minutes after
//! the first alert, 2 hours after that, then once a day. A reminder that
//! comes due while nothing is affected any more (no session open, no turn
//! failed since the last alert) is not sent: the outage calms down to a
//! notice until a session opens or a turn fails again. A pool account
//! reminds 2 hours after its first alert, then once a day, as long as it
//! stays enabled and dropped out. Only the first alert, an escalation and
//! these reminders reach the iPhones.
//!
//! A Claude turn that succeeds ends the outage, and so does a check that
//! finds the CLI signed in again — except for an outage raised while the CLI
//! said it was signed in, which only a working turn ends. An outage that a
//! turn ended comes back as the same outage, with no new alert, if another
//! failure follows within 10 minutes.
//!
//! Dismissing an alert hides its banner and holds its reminders until
//! something changes: another failed turn, or a notice turning critical.
//! Another pool account is an alert of its own.
//!
//! A sign-out the check finds has no known start: the CLI doesn't say when
//! it was signed out. Its alert says when codeg found it ("found signed out
//! at 14:09"), never "signed out since".
//!
//! The alerts already announced are remembered in `app_metadata`
//! ([`ANNOUNCED_KEY`]), so a restart resumes them, dismissed or not, with
//! their reminders where they were and the time they began (or were found),
//! instead of announcing them again. The
//! CLI's are resumed once the first check finds it still signed out; a pool
//! account's until the pool's next reading. The record of one goes once its
//! trouble ends.
//!
//! The decisions live in [`SignInAlarm`], a pure state machine fed with
//! observations and instants, so they are tested without a clock or a CLI;
//! [`sign_in_watch_task`] gathers the observations and delivers what it fires.

use std::collections::BTreeMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex as StdMutex};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc, Notify};

use crate::acp::claude_auth::{self, ClaudeAuthMethod, ClaudeCli};
use crate::acp::critical_watch;
use crate::acp::manager::ConnectionManager;
use crate::acp::types::{AcpEvent, ConnectionStatus};
use crate::acp::InternalEventBus;
use crate::chat_channel::i18n::Lang;
use crate::chat_channel::types::{MessageLevel, RichMessage};
use crate::db::service::{agent_setting_service, app_metadata_service, conversation_service};
use crate::models::AgentType;
use crate::push::payload::{PushKind, PushMessage};
use crate::web::event_bridge::{emit_event, EventEmitter};

/// Fired once per alert (the first one and every reminder): raise a system
/// notification now. Payload: [`SignInAlert`].
pub const SIGN_IN_ALERT_EVENT: &str = "app://sign-in-alert";

/// The alerts on show changed. Payload: [`SignInAlertsSnapshot`].
pub const SIGN_IN_ALERTS_EVENT: &str = "app://sign-in-alerts";

/// `app_metadata` key of the long-lived token's first sighting
/// ([`TokenSeen`]).
pub const TOKEN_SEEN_KEY: &str = "claude_sign_in_token_seen";

/// `app_metadata` key of the alerts already announced
/// ([`AnnouncedRecord`]): a restart resumes them instead of announcing them
/// again.
pub const ANNOUNCED_KEY: &str = "claude_sign_in_announced";

/// How often the watch looks at its timers, the sessions and the pool's
/// latest reading.
const TICK: Duration = Duration::from_secs(15);
/// The first check waits this long after start-up: time for the windows to
/// connect and hear it.
const STARTUP_DELAY: Duration = Duration::from_secs(20);
/// How often the sign-in is checked.
const CHECK_INTERVAL: Duration = Duration::from_secs(30 * 60);
/// How often while the alarm is up, so it clears soon after a sign-in made
/// outside codeg.
const BROKEN_CHECK_INTERVAL: Duration = Duration::from_secs(5 * 60);
/// A check this recent answers a failed turn instead of a new one.
const CHECK_REUSE: Duration = Duration::from_secs(60);
/// A check that has not answered by then is given up.
const CHECK_TIMEOUT: Duration = Duration::from_secs(60);

const HOUR: u64 = 60 * 60;
/// The reminders of a sign-in that breaks Claude work: 30 minutes after the
/// first alert, 2 hours after the second, then once a day.
const REMIND_FAILED: [Duration; 3] = [
    Duration::from_secs(HOUR / 2),
    Duration::from_secs(2 * HOUR),
    Duration::from_secs(24 * HOUR),
];
/// The reminders of a sign-in about to expire: once a day.
const REMIND_EXPIRING: [Duration; 1] = [Duration::from_secs(24 * HOUR)];
/// The reminders of a pool account that dropped out: 2 hours after the
/// first alert, then once a day.
const REMIND_POOL: [Duration; 2] = [
    Duration::from_secs(2 * HOUR),
    Duration::from_secs(24 * HOUR),
];
/// After a restart, nothing remembered reminds sooner than this: time for
/// the first check, the pool's first reading and the sessions to reconnect.
const RESTORE_GRACE: Duration = Duration::from_secs(5 * 60);
/// A failure this soon after a working turn ended the outage resumes it.
const REOPEN_WINDOW: Duration = Duration::from_secs(10 * 60);
/// A failure seen while the CLI said it was signed in waits this long for a
/// second one.
const SUSPECT_WINDOW: Duration = Duration::from_secs(60 * 60);

/// What `claude setup-token` grants.
const TOKEN_LIFETIME_DAYS: i64 = 365;
/// The warning comes this long before a long-lived token's year ends.
const TOKEN_WARN_DAYS: i64 = 30;
/// Claude Code counts as in use with a conversation this recent.
const IN_USE_DAYS: i64 = 30;
/// The longest `settings.json` read for the token's hash.
const SETTINGS_MAX_BYTES: u64 = 1024 * 1024;

const OAUTH_TOKEN_ENV: &str = "CLAUDE_CODE_OAUTH_TOKEN";
const CONFIG_DIR_ENV: &str = "CLAUDE_CONFIG_DIR";

// ── The state machine ──

/// What an alert is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SignInAlertKind {
    /// Claude can't sign in: turns fail for it, or the CLI is signed out.
    SignInFailed,
    /// The sign-in still works, but expires around `expires_at`.
    SignInExpiring,
    /// A pool account dropped out (`account`).
    PoolAccountFailed,
}

/// How far an alert goes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SignInAlertSeverity {
    /// The CLI is signed out but Claude is idle here: one quiet system
    /// notification and the banner, and nothing more. No tone, no push, no
    /// chat channel, no reminder.
    Notice,
    /// Claude work is affected: the critical alerts' paths (the tone, the
    /// iPhones, the chat channels), with reminders that back off.
    #[default]
    Critical,
}

/// One alert, as clients see it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SignInAlert {
    /// Unique per firing (process instance, outage, firing): the windows of
    /// one machine claim it to post one system notification.
    pub id: String,
    /// Stable for the outage: what Dismiss names.
    pub key: String,
    pub kind: SignInAlertKind,
    /// This server's name (`instance_identity`).
    pub server: String,
    /// When the outage began: the first failed turn, or the check that found
    /// it (with no failed turn, the sign-out itself may be older: the wording
    /// says "found signed out at", not "since").
    pub since: DateTime<Utc>,
    /// Claude turns that failed for the sign-in since then.
    pub failed_turns: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// 1 for the first alert, 2+ for reminders.
    pub count: u32,
    pub fired_at: DateTime<Utc>,
    /// Play the alert tone (the critical sessions' setting). Never for a
    /// notice, so a window that predates `severity` stays quiet too.
    pub sound: bool,
    /// `notice`: nothing is failing yet, so the alert goes no further than
    /// this server's windows.
    pub severity: SignInAlertSeverity,
}

/// Payload of [`SIGN_IN_ALERTS_EVENT`] and of `get_sign_in_alerts`.
#[derive(Debug, Clone, Serialize)]
pub struct SignInAlertsSnapshot {
    pub alerts: Vec<SignInAlert>,
}

/// Whether a fired alert also goes to the iPhones and the chat channels:
/// only a critical one. A notice stays in the windows.
pub fn reaches_beyond_windows(alert: &SignInAlert) -> bool {
    alert.severity == SignInAlertSeverity::Critical
}

/// When a sign-in stops working, as far as it can be known.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Expiry {
    pub at: DateTime<Utc>,
    /// The warning is due from then on.
    pub warn_from: DateTime<Utc>,
}

/// What a sign-in check found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Health {
    /// The CLI reports a sign-in.
    SignedIn { expiry: Option<Expiry> },
    /// The CLI reports none.
    SignedOut,
    /// The CLI could not be asked, or gave no answer.
    Unknown,
}

/// An alert already announced, as remembered across a restart.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Announced {
    pub since: DateTime<Utc>,
    pub fired_at: DateTime<Utc>,
    #[serde(default)]
    pub severity: SignInAlertSeverity,
    #[serde(default)]
    pub firings: u32,
    #[serde(default)]
    pub count: u32,
    #[serde(default)]
    pub failed_turns: u32,
    #[serde(default)]
    pub dismissed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
}

/// The alerts already announced, by key ([`ANNOUNCED_KEY`]).
pub type AnnouncedRecord = BTreeMap<String, Announced>;

const KEY_FAILED: &str = "sign_in";
const KEY_EXPIRING: &str = "expiring";
const POOL_KEY_PREFIX: &str = "pool:";

#[derive(Debug, Clone)]
struct Episode {
    kind: SignInAlertKind,
    account: Option<String>,
    seq: u64,
    since: DateTime<Utc>,
    failed_turns: u32,
    /// Raised while the CLI said it was signed in: a check finding it signed
    /// in proves nothing, only a working turn ends it.
    turns_only: bool,
    expires_at: Option<DateTime<Utc>>,
    severity: SignInAlertSeverity,
    /// Alerts fired, each its own system notification.
    firings: u32,
    /// Critical alerts fired: where the reminders stand. 0 while only a
    /// notice went out.
    count: u32,
    /// `failed_turns` when it last fired: more since then means Claude work
    /// is still breaking.
    turns_at_fire: u32,
    /// When the next reminder is due; none for a notice.
    next_due: Option<Instant>,
    fired_at: DateTime<Utc>,
    /// The banner is hidden, and the reminders held, until something
    /// changes.
    dismissed: bool,
}

/// Who this alarm speaks for.
#[derive(Debug, Clone)]
struct Ctx {
    instance: String,
    server: String,
    sound: bool,
}

impl Episode {
    fn new(
        kind: SignInAlertKind,
        seq: u64,
        since: DateTime<Utc>,
        severity: SignInAlertSeverity,
    ) -> Self {
        Self {
            kind,
            account: None,
            seq,
            since,
            failed_turns: 0,
            turns_only: false,
            expires_at: None,
            severity,
            firings: 0,
            count: 0,
            turns_at_fire: 0,
            next_due: None,
            fired_at: since,
            dismissed: false,
        }
    }

    /// An alert announced before a restart, picked up where it was: no new
    /// announcement, and the next reminder as far after the last alert as it
    /// would have been (but not before [`RESTORE_GRACE`]).
    fn resumed(
        kind: SignInAlertKind,
        account: Option<String>,
        seq: u64,
        record: &Announced,
        now: Instant,
        wall: DateTime<Utc>,
    ) -> Self {
        let mut ep = Self::new(kind, seq, record.since, record.severity);
        ep.account = account;
        ep.failed_turns = record.failed_turns;
        ep.turns_at_fire = record.failed_turns;
        ep.expires_at = record.expires_at;
        ep.firings = record.firings.max(1);
        ep.count = record.count;
        ep.fired_at = record.fired_at;
        ep.dismissed = record.dismissed;
        ep.next_due = ep.reminder_after().map(|after| {
            let left = chrono::Duration::from_std(after)
                .ok()
                .and_then(|after| record.fired_at.checked_add_signed(after))
                .and_then(|due| (due - wall).to_std().ok())
                .unwrap_or(Duration::ZERO);
            now + left.max(RESTORE_GRACE)
        });
        ep
    }

    fn announced(&self) -> Announced {
        Announced {
            since: self.since,
            fired_at: self.fired_at,
            severity: self.severity,
            firings: self.firings,
            count: self.count,
            failed_turns: self.failed_turns,
            dismissed: self.dismissed,
            expires_at: self.expires_at,
        }
    }

    fn key(&self) -> String {
        match self.kind {
            SignInAlertKind::SignInFailed => KEY_FAILED.to_string(),
            SignInAlertKind::SignInExpiring => KEY_EXPIRING.to_string(),
            SignInAlertKind::PoolAccountFailed => format!(
                "{POOL_KEY_PREFIX}{}",
                self.account.as_deref().unwrap_or_default()
            ),
        }
    }

    /// How long after the latest critical alert the next one is due: the
    /// reminders back off, step by step. None for a notice.
    fn reminder_after(&self) -> Option<Duration> {
        if self.severity == SignInAlertSeverity::Notice || self.count == 0 {
            return None;
        }
        let ladder: &[Duration] = match self.kind {
            SignInAlertKind::SignInFailed => &REMIND_FAILED,
            SignInAlertKind::SignInExpiring => &REMIND_EXPIRING,
            SignInAlertKind::PoolAccountFailed => &REMIND_POOL,
        };
        let step = (self.count as usize - 1).min(ladder.len() - 1);
        Some(ladder[step])
    }

    fn due(&self, now: Instant) -> bool {
        self.next_due.is_some_and(|due| now >= due)
    }

    fn fire(&mut self, ctx: &Ctx, now: Instant, wall: DateTime<Utc>) -> SignInAlert {
        self.firings = self.firings.saturating_add(1);
        if self.severity == SignInAlertSeverity::Critical {
            self.count = self.count.saturating_add(1);
        }
        self.turns_at_fire = self.failed_turns;
        self.fired_at = wall;
        self.dismissed = false;
        self.next_due = self.reminder_after().map(|after| now + after);
        self.alert(ctx)
    }

    /// Claude work is affected now: a critical alert, at once.
    fn escalate(&mut self, ctx: &Ctx, now: Instant, wall: DateTime<Utc>) -> SignInAlert {
        self.severity = SignInAlertSeverity::Critical;
        self.fire(ctx, now, wall)
    }

    /// Another Claude turn failed for the sign-in during this outage: it is
    /// counted, the banner shows again, and a notice becomes critical.
    fn turn_failed(
        &mut self,
        signed_out: bool,
        ctx: &Ctx,
        now: Instant,
        wall: DateTime<Utc>,
    ) -> Option<SignInAlert> {
        self.failed_turns = self.failed_turns.saturating_add(1);
        self.turns_only &= !signed_out;
        self.dismissed = false;
        (self.severity == SignInAlertSeverity::Notice).then(|| self.escalate(ctx, now, wall))
    }

    /// The alert as it last fired, with what is known now (the count of
    /// failed turns keeps rising between reminders).
    fn alert(&self, ctx: &Ctx) -> SignInAlert {
        SignInAlert {
            id: format!("{}-signin-{}-{}", ctx.instance, self.seq, self.firings),
            key: self.key(),
            kind: self.kind,
            server: ctx.server.clone(),
            since: self.since,
            failed_turns: self.failed_turns,
            expires_at: self.expires_at,
            account: self.account.clone(),
            count: self.count.max(1),
            fired_at: self.fired_at,
            sound: ctx.sound && self.severity == SignInAlertSeverity::Critical,
            severity: self.severity,
        }
    }

    fn shown(&self) -> bool {
        self.firings > 0 && !self.dismissed
    }
}

/// The alerting state of this server's sign-in. One per process (see
/// [`with_alarm`]); tests build their own.
#[derive(Debug)]
pub struct SignInAlarm {
    ctx: Ctx,
    seq: u64,
    failed: Option<Episode>,
    /// The outage a working turn ended, and when: a failure soon after
    /// resumes it.
    closed: Option<(Episode, Instant)>,
    expiring: Option<Episode>,
    pool: BTreeMap<String, Episode>,
    /// A sign-in failure seen while the CLI said it was signed in, waiting
    /// for a second one: when (wall clock, and for the window).
    suspect: Option<(DateTime<Utc>, Instant)>,
    /// A Claude Code session is open or connecting here.
    active: bool,
    /// The CLI's alerts announced before a restart, waiting for a check to
    /// say whether their trouble goes on (pool accounts resume at once: the
    /// pool's next reading settles them).
    pending: AnnouncedRecord,
}

impl SignInAlarm {
    pub fn new(instance: impl Into<String>, server: impl Into<String>) -> Self {
        Self {
            ctx: Ctx {
                instance: instance.into(),
                server: server.into(),
                sound: true,
            },
            seq: 0,
            failed: None,
            closed: None,
            expiring: None,
            pool: BTreeMap::new(),
            suspect: None,
            active: false,
            pending: AnnouncedRecord::new(),
        }
    }

    pub fn set_server(&mut self, server: impl Into<String>) {
        self.ctx.server = server.into();
    }

    pub fn set_sound(&mut self, sound: bool) {
        self.ctx.sound = sound;
    }

    fn next_seq(&mut self) -> u64 {
        self.seq += 1;
        self.seq
    }

    /// Whether the sign-in is known to be broken.
    pub fn broken(&self) -> bool {
        self.failed.is_some()
    }

    /// Whether the watch needs to know about the sessions: an outage is up.
    pub fn watching_sessions(&self) -> bool {
        self.failed.is_some()
    }

    /// Whether a notice is up, which a session starting would make critical.
    pub fn notice_up(&self) -> bool {
        self.failed
            .as_ref()
            .is_some_and(|ep| ep.severity == SignInAlertSeverity::Notice)
    }

    /// Whether a Claude Code session is open or connecting here: then Claude
    /// work hangs on the sign-in, and a notice becomes critical the moment
    /// one is. Returns the alert to raise now, if any.
    pub fn set_active(
        &mut self,
        active: bool,
        now: Instant,
        wall: DateTime<Utc>,
    ) -> Option<SignInAlert> {
        self.active = active;
        if !active {
            return None;
        }
        let ep = self
            .failed
            .as_mut()
            .filter(|ep| ep.severity == SignInAlertSeverity::Notice)?;
        Some(ep.escalate(&self.ctx, now, wall))
    }

    /// What the CLI says settles the alerts a restart left pending: signed
    /// out resumes the outage, signed in ends it.
    fn settle_pending(&mut self, cli: Health, now: Instant, wall: DateTime<Utc>) {
        if self.pending.is_empty() {
            return;
        }
        match cli {
            Health::Unknown => {}
            Health::SignedOut => {
                if let Some(record) = self.pending.remove(KEY_FAILED) {
                    if self.failed.is_none() {
                        let seq = self.next_seq();
                        self.failed = Some(Episode::resumed(
                            SignInAlertKind::SignInFailed,
                            None,
                            seq,
                            &record,
                            now,
                            wall,
                        ));
                    }
                }
                self.pending.remove(KEY_EXPIRING);
            }
            // The expiry's record waits for `health_checked` to see whether
            // the warning is still due.
            Health::SignedIn { .. } => {
                self.pending.remove(KEY_FAILED);
            }
        }
    }

    /// A Claude turn failed for its sign-in; `cli` is what the CLI said about
    /// it. Returns the alert to raise now, if any.
    pub fn turn_failed(
        &mut self,
        cli: Health,
        now: Instant,
        wall: DateTime<Utc>,
    ) -> Option<SignInAlert> {
        self.settle_pending(cli, now, wall);
        let signed_out = cli == Health::SignedOut;
        if let Some(ep) = self.failed.as_mut() {
            return ep.turn_failed(signed_out, &self.ctx, now, wall);
        }
        if let Some((mut ep, closed_at)) = self.closed.take() {
            if now.saturating_duration_since(closed_at) < REOPEN_WINDOW {
                let fired = ep.turn_failed(signed_out, &self.ctx, now, wall);
                self.failed = Some(ep);
                return fired;
            }
        }
        let signed_in = matches!(cli, Health::SignedIn { .. });
        let earlier = self
            .suspect
            .take()
            .filter(|(_, seen)| now.saturating_duration_since(*seen) < SUSPECT_WINDOW);
        let (since, failed_turns) = match earlier {
            Some((at, _)) => (at, 2),
            None if signed_in => {
                self.suspect = Some((wall, now));
                return None;
            }
            None => (wall, 1),
        };
        let seq = self.next_seq();
        let mut ep = Episode::new(
            SignInAlertKind::SignInFailed,
            seq,
            since,
            SignInAlertSeverity::Critical,
        );
        ep.failed_turns = failed_turns;
        ep.turns_only = signed_in;
        let alert = ep.fire(&self.ctx, now, wall);
        self.failed = Some(ep);
        Some(alert)
    }

    /// A Claude turn succeeded: the sign-in works.
    pub fn turn_succeeded(&mut self, now: Instant) {
        self.suspect = None;
        if let Some(ep) = self.failed.take() {
            self.closed = Some((ep, now));
        }
    }

    /// A sign-in check answered. `in_use`: Claude Code is used on this
    /// server, so a broken sign-in found with no failed turn is worth an
    /// alert — a notice while Claude is idle here, a critical alert while a
    /// session is open ([`Self::set_active`]). Returns the alerts to raise
    /// now.
    pub fn health_checked(
        &mut self,
        health: Health,
        in_use: bool,
        now: Instant,
        wall: DateTime<Utc>,
    ) -> Vec<SignInAlert> {
        self.settle_pending(health, now, wall);
        let mut fired = Vec::new();
        match health {
            Health::Unknown => {}
            Health::SignedOut => {
                self.expiring = None;
                let active = self.active;
                if let Some(ep) = self.failed.as_mut() {
                    ep.turns_only = false;
                    if active && ep.severity == SignInAlertSeverity::Notice {
                        fired.push(ep.escalate(&self.ctx, now, wall));
                    }
                } else if in_use || active {
                    let (since, failed_turns) = match self.suspect.take() {
                        Some((at, seen))
                            if now.saturating_duration_since(seen) < SUSPECT_WINDOW =>
                        {
                            (at, 1)
                        }
                        _ => (wall, 0),
                    };
                    self.closed = None;
                    // Nothing failing and nobody using Claude here: a notice.
                    let severity = if active || failed_turns > 0 {
                        SignInAlertSeverity::Critical
                    } else {
                        SignInAlertSeverity::Notice
                    };
                    let seq = self.next_seq();
                    let mut ep = Episode::new(SignInAlertKind::SignInFailed, seq, since, severity);
                    ep.failed_turns = failed_turns;
                    fired.push(ep.fire(&self.ctx, now, wall));
                    self.failed = Some(ep);
                }
            }
            Health::SignedIn { expiry } => {
                if self.failed.as_ref().is_some_and(|ep| !ep.turns_only) {
                    // Signed in again.
                    self.failed = None;
                    self.closed = None;
                }
                match expiry.filter(|e| in_use && wall >= e.warn_from) {
                    None => {
                        self.expiring = None;
                        self.pending.remove(KEY_EXPIRING);
                    }
                    Some(e) => {
                        if let Some(ep) = self.expiring.as_mut() {
                            ep.expires_at = Some(e.at);
                        } else {
                            let seq = self.next_seq();
                            let ep = match self.pending.remove(KEY_EXPIRING) {
                                // Announced before a restart.
                                Some(record) => {
                                    let mut ep = Episode::resumed(
                                        SignInAlertKind::SignInExpiring,
                                        None,
                                        seq,
                                        &record,
                                        now,
                                        wall,
                                    );
                                    ep.expires_at = Some(e.at);
                                    ep
                                }
                                None => {
                                    let mut ep = Episode::new(
                                        SignInAlertKind::SignInExpiring,
                                        seq,
                                        wall,
                                        SignInAlertSeverity::Critical,
                                    );
                                    ep.expires_at = Some(e.at);
                                    // A broken sign-in says more: the warning
                                    // waits for it to end (see `tick`).
                                    if self.failed.is_none() {
                                        fired.push(ep.fire(&self.ctx, now, wall));
                                    }
                                    ep
                                }
                            };
                            self.expiring = Some(ep);
                        }
                    }
                }
            }
        }
        fired
    }

    /// A fresh reading of the account pool: the accounts that dropped out
    /// (none with no pool). An account switched off is never among them
    /// (`PoolAccount::dropped_out`), so switching one off, like signing it
    /// in again, ends its alert quietly. Returns the alerts to raise now.
    pub fn pool_read(
        &mut self,
        failing: &[String],
        now: Instant,
        wall: DateTime<Utc>,
    ) -> Vec<SignInAlert> {
        self.pool.retain(|name, _| failing.contains(name));
        let mut fired = Vec::new();
        for name in failing {
            if self.pool.contains_key(name) {
                continue;
            }
            let seq = self.next_seq();
            let mut ep = Episode::new(
                SignInAlertKind::PoolAccountFailed,
                seq,
                wall,
                SignInAlertSeverity::Critical,
            );
            ep.account = Some(name.clone());
            fired.push(ep.fire(&self.ctx, now, wall));
            self.pool.insert(name.clone(), ep);
        }
        fired
    }

    /// The reminders due by `now`. A broken sign-in reminds only while Claude
    /// work is still affected — a session open here, or a turn failed since
    /// the last alert; otherwise it calms down to a notice, which a session
    /// starting or a turn failing makes critical again. A dismissed alert
    /// holds its reminders until something changes.
    pub fn tick(&mut self, now: Instant, wall: DateTime<Utc>) -> Vec<SignInAlert> {
        let mut fired = Vec::new();
        let ctx = &self.ctx;
        if let Some(ep) = self.failed.as_mut() {
            if ep.due(now) {
                if !self.active && ep.failed_turns == ep.turns_at_fire {
                    ep.severity = SignInAlertSeverity::Notice;
                    ep.next_due = None;
                } else if !ep.dismissed {
                    fired.push(ep.fire(ctx, now, wall));
                }
            }
        } else if let Some(ep) = self.expiring.as_mut() {
            // Held back while the sign-in was broken: due at once after.
            if ep.firings == 0 || (ep.due(now) && !ep.dismissed) {
                fired.push(ep.fire(ctx, now, wall));
            }
        }
        for ep in self.pool.values_mut() {
            if ep.due(now) && !ep.dismissed {
                fired.push(ep.fire(ctx, now, wall));
            }
        }
        if self
            .closed
            .as_ref()
            .is_some_and(|(_, at)| now.saturating_duration_since(*at) >= REOPEN_WINDOW)
        {
            self.closed = None;
        }
        fired
    }

    /// Hide an alert's banner, and hold its reminders, until something
    /// changes: another failed turn, an escalation to critical. Another
    /// account is another alert. Returns whether it was on show.
    pub fn dismiss(&mut self, key: &str) -> bool {
        let ep = match key {
            KEY_FAILED => self.failed.as_mut(),
            KEY_EXPIRING => self.expiring.as_mut(),
            _ => key
                .strip_prefix(POOL_KEY_PREFIX)
                .and_then(|name| self.pool.get_mut(name)),
        };
        match ep {
            Some(ep) if ep.shown() => {
                ep.dismissed = true;
                true
            }
            _ => false,
        }
    }

    /// The alerts on show: what the banner lists.
    pub fn active(&self) -> Vec<SignInAlert> {
        let mut alerts = Vec::new();
        if let Some(ep) = self.failed.as_ref() {
            if ep.shown() {
                alerts.push(ep.alert(&self.ctx));
            }
        } else if let Some(ep) = self.expiring.as_ref() {
            if ep.shown() {
                alerts.push(ep.alert(&self.ctx));
            }
        }
        alerts.extend(
            self.pool
                .values()
                .filter(|ep| ep.shown())
                .map(|ep| ep.alert(&self.ctx)),
        );
        alerts
    }

    /// What to remember across a restart: every alert already announced and
    /// still up, with those a restart left pending.
    pub fn record(&self) -> AnnouncedRecord {
        let mut record = self.pending.clone();
        let announced = self
            .failed
            .iter()
            .chain(self.expiring.iter())
            .chain(self.pool.values())
            .filter(|ep| ep.firings > 0);
        for ep in announced {
            record.insert(ep.key(), ep.announced());
        }
        record
    }

    /// Pick up the alerts announced before a restart ([`Self::record`]):
    /// they are not announced again. A pool account's shows at once, until
    /// the pool's next reading says otherwise; the CLI's wait for the first
    /// check.
    pub fn restore(&mut self, record: AnnouncedRecord, now: Instant, wall: DateTime<Utc>) {
        for (key, announced) in record {
            if let Some(name) = key.strip_prefix(POOL_KEY_PREFIX).map(str::to_string) {
                if name.is_empty() || self.pool.contains_key(&name) {
                    continue;
                }
                let seq = self.next_seq();
                let ep = Episode::resumed(
                    SignInAlertKind::PoolAccountFailed,
                    Some(name.clone()),
                    seq,
                    &announced,
                    now,
                    wall,
                );
                self.pool.insert(name, ep);
            } else if key == KEY_FAILED || key == KEY_EXPIRING {
                self.pending.insert(key, announced);
            }
        }
    }
}

// ── Wording (the push and the chat channels) ──

/// The desktop's wording (`SignInAlerts` in `src/i18n/messages/*.json`),
/// copied for the push and the chat channels. A test holds the two together.
struct Templates {
    title_failed: &'static str,
    title_expiring: &'static str,
    title_pool: &'static str,
    failed_one: &'static str,
    failed_many: &'static str,
    signed_out: &'static str,
    expiring: &'static str,
    pool_account: &'static str,
}

fn templates(lang: Lang) -> Templates {
    match lang {
        Lang::En => Templates {
            title_failed: "Claude can't sign in",
            title_expiring: "Claude's sign-in expires soon",
            title_pool: "A pool account dropped out",
            failed_one: "Claude can't sign in on {server}: 1 turn failed since {time}. Sign in again.",
            failed_many: "Claude can't sign in on {server}: {count} turns failed since {time}. Sign in again.",
            signed_out: "Claude can't sign in on {server}: found signed out at {time}. Sign in again.",
            expiring: "Claude's sign-in on {server} expires around {date}. Renew it before then.",
            pool_account: "Pool account {account} on {server} dropped out: its sign-in failed. Sign it in again.",
        },
        Lang::ZhCn => Templates {
            title_failed: "Claude 无法登录",
            title_expiring: "Claude 的登录即将过期",
            title_pool: "账号池中有账号掉线",
            failed_one: "Claude 无法在 {server} 上登录：自 {time} 起已有 1 个回合失败。请重新登录。",
            failed_many: "Claude 无法在 {server} 上登录：自 {time} 起已有 {count} 个回合失败。请重新登录。",
            signed_out: "Claude 无法在 {server} 上登录：于 {time} 发现处于未登录状态。请重新登录。",
            expiring: "Claude 在 {server} 上的登录将于 {date} 前后过期。请在此之前续期。",
            pool_account: "{server} 上的账号池账号 {account} 已掉线：登录失败。请重新登录该账号。",
        },
        Lang::ZhTw => Templates {
            title_failed: "Claude 無法登入",
            title_expiring: "Claude 的登入即將過期",
            title_pool: "帳號池中有帳號離線",
            failed_one: "Claude 無法在 {server} 上登入：自 {time} 起已有 1 個回合失敗。請重新登入。",
            failed_many: "Claude 無法在 {server} 上登入：自 {time} 起已有 {count} 個回合失敗。請重新登入。",
            signed_out: "Claude 無法在 {server} 上登入：於 {time} 發現處於未登入狀態。請重新登入。",
            expiring: "Claude 在 {server} 上的登入將於 {date} 前後過期。請在此之前續期。",
            pool_account: "{server} 上的帳號池帳號 {account} 已離線：登入失敗。請重新登入該帳號。",
        },
        Lang::Ja => Templates {
            title_failed: "Claude にサインインできません",
            title_expiring: "Claude のサインインがまもなく期限切れになります",
            title_pool: "アカウントプールのアカウントが離脱しました",
            failed_one: "{server} で Claude にサインインできません：{time} 以降、1 件のターンが失敗しました。もう一度サインインしてください。",
            failed_many: "{server} で Claude にサインインできません：{time} 以降、{count} 件のターンが失敗しました。もう一度サインインしてください。",
            signed_out: "{server} で Claude にサインインできません：{time} にサインアウト状態であることを確認しました。もう一度サインインしてください。",
            expiring: "{server} の Claude のサインインは {date} ごろに期限切れになります。それまでに更新してください。",
            pool_account: "{server} のプールアカウント {account} が離脱しました：サインインに失敗しています。もう一度サインインしてください。",
        },
        Lang::Ko => Templates {
            title_failed: "Claude에 로그인할 수 없습니다",
            title_expiring: "Claude 로그인이 곧 만료됩니다",
            title_pool: "계정 풀의 계정이 이탈했습니다",
            failed_one: "{server}에서 Claude에 로그인할 수 없습니다: {time} 이후 턴 1개가 실패했습니다. 다시 로그인하세요.",
            failed_many: "{server}에서 Claude에 로그인할 수 없습니다: {time} 이후 턴 {count}개가 실패했습니다. 다시 로그인하세요.",
            signed_out: "{server}에서 Claude에 로그인할 수 없습니다: {time}에 로그아웃 상태로 확인되었습니다. 다시 로그인하세요.",
            expiring: "{server}의 Claude 로그인이 {date}쯤 만료됩니다. 그 전에 갱신하세요.",
            pool_account: "{server}의 풀 계정 {account}이(가) 이탈했습니다: 로그인에 실패했습니다. 다시 로그인하세요.",
        },
        Lang::Es => Templates {
            title_failed: "Claude no puede iniciar sesión",
            title_expiring: "La sesión de Claude caduca pronto",
            title_pool: "Una cuenta del grupo dejó de funcionar",
            failed_one: "Claude no puede iniciar sesión en {server}: 1 turno ha fallado desde {time}. Vuelve a iniciar sesión.",
            failed_many: "Claude no puede iniciar sesión en {server}: {count} turnos han fallado desde {time}. Vuelve a iniciar sesión.",
            signed_out: "Claude no puede iniciar sesión en {server}: sin sesión (detectado: {time}). Vuelve a iniciar sesión.",
            expiring: "La sesión de Claude en {server} caduca hacia el {date}. Renuévala antes.",
            pool_account: "La cuenta {account} del grupo de cuentas en {server} dejó de funcionar: falló su inicio de sesión. Vuelve a iniciar sesión con ella.",
        },
        Lang::De => Templates {
            title_failed: "Claude kann sich nicht anmelden",
            title_expiring: "Claudes Anmeldung läuft bald ab",
            title_pool: "Ein Pool-Konto ist ausgefallen",
            failed_one: "Claude kann sich auf {server} nicht anmelden: seit {time} ist 1 Runde fehlgeschlagen. Melde dich erneut an.",
            failed_many: "Claude kann sich auf {server} nicht anmelden: seit {time} sind {count} Runden fehlgeschlagen. Melde dich erneut an.",
            signed_out: "Claude kann sich auf {server} nicht anmelden: abgemeldet vorgefunden ({time}). Melde dich erneut an.",
            expiring: "Claudes Anmeldung auf {server} läuft um den {date} ab. Erneuere sie vorher.",
            pool_account: "Das Pool-Konto {account} auf {server} ist ausgefallen: seine Anmeldung ist fehlgeschlagen. Melde es erneut an.",
        },
        Lang::Fr => Templates {
            title_failed: "Claude ne peut pas se connecter",
            title_expiring: "La connexion de Claude expire bientôt",
            title_pool: "Un compte du pool est hors service",
            failed_one: "Claude ne peut pas se connecter sur {server} : 1 tour a échoué depuis {time}. Reconnectez-vous.",
            failed_many: "Claude ne peut pas se connecter sur {server} : {count} tours ont échoué depuis {time}. Reconnectez-vous.",
            signed_out: "Claude ne peut pas se connecter sur {server} : déconnexion constatée ({time}). Reconnectez-vous.",
            expiring: "La connexion de Claude sur {server} expire vers le {date}. Renouvelez-la avant.",
            pool_account: "Le compte {account} du pool de comptes sur {server} est hors service : sa connexion a échoué. Reconnectez-le.",
        },
        Lang::Pt => Templates {
            title_failed: "O Claude não consegue entrar",
            title_expiring: "O login do Claude expira em breve",
            title_pool: "Uma conta do pool parou de funcionar",
            failed_one: "O Claude não consegue entrar em {server}: 1 turno falhou desde {time}. Entre novamente.",
            failed_many: "O Claude não consegue entrar em {server}: {count} turnos falharam desde {time}. Entre novamente.",
            signed_out: "O Claude não consegue entrar em {server}: encontrado sem login ({time}). Entre novamente.",
            expiring: "O login do Claude em {server} expira por volta de {date}. Renove antes disso.",
            pool_account: "A conta {account} do pool de contas em {server} parou de funcionar: o login dela falhou. Entre nela novamente.",
        },
        Lang::Ar => Templates {
            title_failed: "يتعذر على Claude تسجيل الدخول",
            title_expiring: "ينتهي تسجيل دخول Claude قريبًا",
            title_pool: "توقف حساب في مجموعة الحسابات",
            failed_one: "يتعذر على Claude تسجيل الدخول على {server}: فشلت جولة واحدة منذ {time}. سجّل الدخول من جديد.",
            failed_many: "يتعذر على Claude تسجيل الدخول على {server}: فشلت {count} جولات منذ {time}. سجّل الدخول من جديد.",
            signed_out: "يتعذر على Claude تسجيل الدخول على {server}: وُجد مسجَّل الخروج ({time}). سجّل الدخول من جديد.",
            expiring: "ينتهي تسجيل دخول Claude على {server} في حدود {date}. جدّده قبل ذلك.",
            pool_account: "توقف الحساب {account} في مجموعة الحسابات على {server}: فشل تسجيل دخوله. سجّل دخوله من جديد.",
        },
    }
}

/// Fill `{name}` placeholders in one pass, so a value that happens to hold a
/// placeholder (a server named "{count}") stays as it is.
fn fill(template: &str, args: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(template.len() + 64);
    let mut rest = template;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let Some(end) = after.find('}') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let name = &after[..end];
        match args.iter().find(|(key, _)| *key == name) {
            Some((_, value)) => out.push_str(value),
            None => out.push_str(&rest[start..start + end + 2]),
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

/// When, in this server's time zone: the time alone on the same day, else
/// with the date.
fn local_time(at: DateTime<Utc>, now: DateTime<Utc>) -> String {
    let at = at.with_timezone(&chrono::Local);
    if at.date_naive() == now.with_timezone(&chrono::Local).date_naive() {
        at.format("%H:%M").to_string()
    } else {
        at.format("%Y-%m-%d %H:%M").to_string()
    }
}

fn local_date(at: DateTime<Utc>) -> String {
    at.with_timezone(&chrono::Local)
        .format("%Y-%m-%d")
        .to_string()
}

/// An alert's title and sentence, as the desktop words them.
pub fn alert_text(lang: Lang, alert: &SignInAlert, now: DateTime<Utc>) -> (String, String) {
    let t = templates(lang);
    let (title, template) = match alert.kind {
        SignInAlertKind::SignInFailed => (
            t.title_failed,
            match alert.failed_turns {
                0 => t.signed_out,
                1 => t.failed_one,
                _ => t.failed_many,
            },
        ),
        SignInAlertKind::SignInExpiring => (t.title_expiring, t.expiring),
        SignInAlertKind::PoolAccountFailed => (t.title_pool, t.pool_account),
    };
    let count = alert.failed_turns.to_string();
    let time = local_time(alert.since, now);
    let date = alert.expires_at.map(local_date).unwrap_or_default();
    let body = fill(
        template,
        &[
            ("server", alert.server.as_str()),
            ("count", count.as_str()),
            ("time", time.as_str()),
            ("date", date.as_str()),
            ("account", alert.account.as_deref().unwrap_or_default()),
        ],
    );
    (title.to_string(), body)
}

/// The iPhone notification. A critical alert, so the devices' "critical
/// alerts" preference governs it and it breaks through Focus; it names no
/// session, so it carries no Ack or Snooze button.
pub fn push_message(lang: Lang, alert: &SignInAlert, now: DateTime<Utc>) -> PushMessage {
    let (title, body) = alert_text(lang, alert, now);
    PushMessage {
        kind: PushKind::Critical,
        title,
        body,
        conversation_id: None,
        folder_id: None,
        agent_type: Some(AgentType::ClaudeCode.as_wire().into_owned()),
        alert_id: alert.id.clone(),
        critical_kind: None,
        needs: None,
        permission: None,
        sound: alert.sound,
        badge: None,
        pending: None,
    }
}

/// The chat-channel message.
pub fn channel_message(lang: Lang, alert: &SignInAlert, now: DateTime<Utc>) -> RichMessage {
    let (title, body) = alert_text(lang, alert, now);
    let mut message = RichMessage::info(body).with_title(format!("⚠ {title}"));
    message.level = match alert.kind {
        SignInAlertKind::SignInFailed => MessageLevel::Error,
        _ => MessageLevel::Warning,
    };
    message
}

// ── The sign-in check ──

/// What a turn's end says about Claude Code's sign-in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnOutcome {
    /// It failed for the sign-in (`auth_required`).
    SignInFailed,
    /// It ended normally: the sign-in works.
    Succeeded,
}

/// Read a bus event: a Claude Code turn ending. A safety-classifier refusal
/// ends as `refusal` and is neither.
pub fn turn_outcome(event: &AcpEvent) -> Option<TurnOutcome> {
    let AcpEvent::TurnComplete {
        stop_reason,
        agent_type,
        ..
    } = event
    else {
        return None;
    };
    if *agent_type != AgentType::ClaudeCode.to_string() {
        return None;
    }
    match stop_reason.as_str() {
        "auth_required" => Some(TurnOutcome::SignInFailed),
        "end_turn" => Some(TurnOutcome::Succeeded),
        _ => None,
    }
}

/// The first sighting of a long-lived token, by a hash of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenSeen {
    pub fingerprint: String,
    pub first_seen: DateTime<Utc>,
}

/// The record after a check that found the token with `fingerprint`: the
/// stored one while it is the same token, else a new one from `now`. `true`
/// when it changed and needs storing.
pub fn next_token_seen(
    stored: Option<TokenSeen>,
    fingerprint: &str,
    now: DateTime<Utc>,
) -> (TokenSeen, bool) {
    match stored {
        Some(seen) if seen.fingerprint == fingerprint => (seen, false),
        _ => (
            TokenSeen {
                fingerprint: fingerprint.to_string(),
                first_seen: now,
            },
            true,
        ),
    }
}

/// A long-lived token's year, counted from its first sighting, and when to
/// warn.
pub fn token_expiry_from(first_seen: DateTime<Utc>) -> Expiry {
    let at = first_seen + chrono::Duration::days(TOKEN_LIFETIME_DAYS);
    Expiry {
        at,
        warn_from: at - chrono::Duration::days(TOKEN_WARN_DAYS),
    }
}

/// 16 hex digits of the token's SHA-256: tells one token from another and
/// gives nothing of it away.
fn fingerprint(token: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(token.trim().as_bytes())
        .iter()
        .take(8)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// `env.CLAUDE_CODE_OAUTH_TOKEN` of a Claude Code `settings.json`.
fn settings_env_token(raw: &[u8]) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(raw).ok()?;
    value
        .get("env")?
        .get(OAUTH_TOKEN_ENV)?
        .as_str()
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .map(str::to_string)
}

async fn settings_token(path: &Path) -> Option<String> {
    let meta = tokio::fs::metadata(path).await.ok()?;
    if !meta.is_file() || meta.len() > SETTINGS_MAX_BYTES {
        return None;
    }
    settings_env_token(&tokio::fs::read(path).await.ok()?)
}

/// The hash of the long-lived token the CLI runs with: the one in Claude
/// Code's own settings (which it applies over its environment), else the
/// launch environment's. `None` when codeg can see it nowhere. The token is
/// dropped as soon as it is hashed.
async fn token_fingerprint(cli: &ClaudeCli) -> Option<String> {
    let config_dir = cli
        .env_value(CONFIG_DIR_ENV)
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".claude")));
    let from_settings = match config_dir {
        Some(dir) => settings_token(&dir.join("settings.json")).await,
        None => None,
    };
    let token = from_settings.or_else(|| cli.env_value(OAUTH_TOKEN_ENV))?;
    Some(fingerprint(&token))
}

async fn load_token_seen(db: &DatabaseConnection) -> Option<TokenSeen> {
    let raw = app_metadata_service::get_value(db, TOKEN_SEEN_KEY)
        .await
        .ok()
        .flatten()?;
    serde_json::from_str(&raw).ok()
}

async fn store_token_seen(db: &DatabaseConnection, seen: &TokenSeen) {
    let Ok(raw) = serde_json::to_string(seen) else {
        return;
    };
    if let Err(e) = app_metadata_service::upsert_value(db, TOKEN_SEEN_KEY, &raw).await {
        tracing::warn!("[sign-in] could not store the token's first sighting: {e}");
    }
}

/// When a long-lived token runs out, as far as codeg can tell.
async fn token_expiry(db: &DatabaseConnection, cli: &ClaudeCli) -> Option<Expiry> {
    let fingerprint = token_fingerprint(cli).await?;
    let (seen, changed) = next_token_seen(load_token_seen(db).await, &fingerprint, Utc::now());
    if changed {
        tracing::info!("[sign-in] a new long-lived Claude token; its year counts from now");
        store_token_seen(db, &seen).await;
    }
    Some(token_expiry_from(seen.first_seen))
}

/// What `cli` says about its sign-in (`claude auth status`), and for a
/// long-lived token, when it runs out. Read-only.
pub(crate) async fn health_of(cli: &ClaudeCli, db: &DatabaseConnection) -> Health {
    match claude_auth::read_status(cli).await {
        Ok(status) if !status.logged_in => Health::SignedOut,
        Ok(status) if status.method == ClaudeAuthMethod::OauthToken => Health::SignedIn {
            expiry: token_expiry(db, cli).await,
        },
        Ok(_) => Health::SignedIn { expiry: None },
        Err(e) => {
            tracing::warn!("[sign-in] could not read Claude Code's sign-in: {e}");
            Health::Unknown
        }
    }
}

/// Ask the CLI the agents run with — the adapter's own, with the environment
/// a new Claude Code session launches with — whether it is signed in.
pub async fn check_sign_in(db: &DatabaseConnection, data_dir: &Path) -> Health {
    let app_db = crate::db::AppDatabase { conn: db.clone() };
    match crate::commands::claude_auth::claude_cli(&app_db, data_dir).await {
        Ok(cli) => health_of(&cli, db).await,
        Err(e) => {
            tracing::debug!("[sign-in] no Claude Code CLI to ask: {e}");
            Health::Unknown
        }
    }
}

/// Claude Code is in use on this server: switched on, with a conversation
/// in the last [`IN_USE_DAYS`]. A sign-in nobody uses is no alarm.
async fn claude_in_use(db: &DatabaseConnection) -> bool {
    let enabled = match agent_setting_service::get_by_agent_type(db, AgentType::ClaudeCode).await {
        Ok(setting) => setting.is_none_or(|setting| setting.enabled),
        Err(_) => true,
    };
    let since = Utc::now() - chrono::Duration::days(IN_USE_DAYS);
    enabled
        && conversation_service::agent_used_since(db, AgentType::ClaudeCode, since)
            .await
            .unwrap_or(true)
}

/// A Claude Code session is open or connecting here, so its work hangs on
/// the sign-in. An open Claude tab keeps its connection, so it counts.
async fn claude_session_open(manager: &ConnectionManager) -> bool {
    manager.list_connections().await.iter().any(|connection| {
        connection.agent_type == AgentType::ClaudeCode
            && matches!(
                connection.status,
                ConnectionStatus::Connecting
                    | ConnectionStatus::Connected
                    | ConnectionStatus::Prompting
            )
    })
}

/// A bus event that may be a Claude Code session starting.
fn session_starting(event: &AcpEvent) -> bool {
    matches!(
        event,
        AcpEvent::StatusChanged {
            status: ConnectionStatus::Connecting
        }
    )
}

/// The alerts announced before the last restart ([`ANNOUNCED_KEY`]).
async fn load_announced(db: &DatabaseConnection) -> AnnouncedRecord {
    app_metadata_service::get_value(db, ANNOUNCED_KEY)
        .await
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Remember the alerts announced; none removes the record. Whether it was
/// stored.
async fn store_announced(db: &DatabaseConnection, record: &AnnouncedRecord) -> bool {
    let result = if record.is_empty() {
        app_metadata_service::delete_value(db, ANNOUNCED_KEY).await
    } else {
        match serde_json::to_string(record) {
            Ok(raw) => app_metadata_service::upsert_value(db, ANNOUNCED_KEY, &raw).await,
            Err(_) => return false,
        }
    };
    match result {
        Ok(()) => true,
        Err(e) => {
            tracing::warn!("[sign-in] could not store the announced alerts: {e}");
            false
        }
    }
}

// ── Runtime ──

static ALARM: LazyLock<StdMutex<SignInAlarm>> = LazyLock::new(|| {
    StdMutex::new(SignInAlarm::new(
        uuid::Uuid::new_v4().simple().to_string()[..8].to_string(),
        "codeg",
    ))
});

/// Wakes the watch for a check now.
static CHECK_NOW: LazyLock<Notify> = LazyLock::new(Notify::new);

/// Run `f` on the process-wide alarm. Never held across an `.await`.
fn with_alarm<R>(f: impl FnOnce(&mut SignInAlarm) -> R) -> R {
    let mut guard = ALARM.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut guard)
}

fn publish(emitter: &EventEmitter, alerts: Vec<SignInAlert>) {
    emit_event(
        emitter,
        SIGN_IN_ALERTS_EVENT,
        SignInAlertsSnapshot { alerts },
    );
}

/// Run `f` on the alarm and publish the alerts on show if they changed.
fn mutate_and_publish<R>(emitter: &EventEmitter, f: impl FnOnce(&mut SignInAlarm) -> R) -> R {
    let (out, changed) = with_alarm(|alarm| {
        let before = alarm.active();
        let out = f(alarm);
        let after = alarm.active();
        (out, (before != after).then_some(after))
    });
    if let Some(alerts) = changed {
        publish(emitter, alerts);
    }
    out
}

/// Check the sign-in now: a sign-in or sign-out from codeg just finished.
pub fn request_check() {
    CHECK_NOW.notify_one();
}

/// The alerts on show, for a client that just connected.
pub fn sign_in_alerts() -> SignInAlertsSnapshot {
    SignInAlertsSnapshot {
        alerts: with_alarm(|alarm| alarm.active()),
    }
}

/// Hide an alert's banner, and hold its reminders, until something changes.
pub fn dismiss_sign_in_alert_core(emitter: &EventEmitter, key: &str) -> SignInAlertsSnapshot {
    SignInAlertsSnapshot {
        alerts: mutate_and_publish(emitter, |alarm| {
            alarm.dismiss(key);
            alarm.active()
        }),
    }
}

/// Push what fired to the iPhones, then to the chat channels: the first alert
/// of an outage always (it is the one nobody may be watching for), the rest
/// as the critical alerts go (`critical_watch::channel_wants`). Only critical
/// alerts come here ([`reaches_beyond_windows`]).
async fn deliver_fired(
    manager: ConnectionManager,
    db: DatabaseConnection,
    fired: Vec<SignInAlert>,
    send_to_channel: bool,
) {
    let looking = crate::presence::snapshot();
    let push_lang = if crate::push::has_devices(&db).await {
        let settings = crate::push::load_push_settings(&db).await;
        Some(crate::push::push_lang(&db, &settings).await)
    } else {
        None
    };
    let channels = match manager.chat_channel() {
        Some(channels) => {
            let configured = !channels.get_status().await.is_empty();
            configured.then_some(channels)
        }
        None => None,
    };
    let channel_lang = critical_watch::channel_lang(&db).await;
    for alert in &fired {
        let now = Utc::now();
        let pushed = match push_lang {
            Some(lang) => {
                crate::push::deliver(&db, &push_message(lang, alert, now), &looking)
                    .await
                    .delivered
                    > 0
            }
            None => false,
        };
        let first_of_outage = alert.kind == SignInAlertKind::SignInFailed && alert.count == 1;
        if let Some(channels) = &channels {
            if first_of_outage
                || critical_watch::channel_wants(send_to_channel, looking.anyone, pushed)
            {
                channels
                    .send_to_all(&channel_message(channel_lang, alert, now))
                    .await;
            }
        }
    }
}

/// The watch's own state, around the process-wide alarm.
struct Runner {
    manager: ConnectionManager,
    db: DatabaseConnection,
    emitter: EventEmitter,
    data_dir: PathBuf,
    answers: mpsc::Sender<Health>,
    started: Instant,
    /// A check is out since then.
    checking_since: Option<Instant>,
    next_check: Instant,
    /// The last answer, and when.
    last: Option<(Instant, Health)>,
    /// Failed turns waiting for the check they started (wall clock).
    waiting: Vec<DateTime<Utc>>,
    /// The pool reading already read.
    pool_seen: Option<Instant>,
    /// The announced alerts as last stored.
    stored: Option<AnnouncedRecord>,
}

impl Runner {
    fn checking(&self) -> bool {
        self.checking_since
            .is_some_and(|at| at.elapsed() < CHECK_TIMEOUT + TICK)
    }

    fn start_check(&mut self) {
        if self.checking() {
            return;
        }
        self.checking_since = Some(Instant::now());
        let db = self.db.clone();
        let data_dir = self.data_dir.clone();
        let answers = self.answers.clone();
        tokio::spawn(async move {
            let health = tokio::time::timeout(CHECK_TIMEOUT, check_sign_in(&db, &data_dir))
                .await
                .unwrap_or(Health::Unknown);
            let _ = answers.send(health).await;
        });
    }

    /// Raise what fired: the notification event to every window now (a
    /// notice's is a quiet one), and a critical alert to the iPhones and the
    /// chat channels off the watch's loop.
    fn raise(&self, fired: Vec<SignInAlert>) {
        if fired.is_empty() {
            return;
        }
        for alert in &fired {
            tracing::warn!(
                "[sign-in] alert {} ({:?}, {:?}, #{}, {} failed turn(s))",
                alert.id,
                alert.kind,
                alert.severity,
                alert.count,
                alert.failed_turns
            );
            emit_event(&self.emitter, SIGN_IN_ALERT_EVENT, alert);
        }
        let critical: Vec<SignInAlert> = fired.into_iter().filter(reaches_beyond_windows).collect();
        if critical.is_empty() {
            return;
        }
        let send_to_channel = critical_watch::current_settings().send_to_channel;
        tokio::spawn(deliver_fired(
            self.manager.clone_ref(),
            self.db.clone(),
            critical,
            send_to_channel,
        ));
    }

    /// Remember the alerts announced, when that changed.
    async fn persist(&mut self) {
        let record = with_alarm(|alarm| alarm.record());
        if self.stored.as_ref() == Some(&record) {
            return;
        }
        if store_announced(&self.db, &record).await {
            self.stored = Some(record);
        }
    }

    /// Look at the sessions now: a Claude Code session opening makes a
    /// notice critical at once.
    async fn on_session_starting(&mut self) {
        if !with_alarm(|alarm| alarm.notice_up()) {
            return;
        }
        let active = claude_session_open(&self.manager).await;
        let (now, wall) = (Instant::now(), Utc::now());
        let fired = mutate_and_publish(&self.emitter, |alarm| alarm.set_active(active, now, wall));
        self.raise(fired.into_iter().collect());
    }

    fn on_turn(&mut self, outcome: TurnOutcome) {
        let now = Instant::now();
        match outcome {
            TurnOutcome::Succeeded => {
                mutate_and_publish(&self.emitter, |alarm| alarm.turn_succeeded(now));
            }
            TurnOutcome::SignInFailed => {
                let wall = Utc::now();
                let recent = self
                    .last
                    .filter(|(at, _)| now.saturating_duration_since(*at) < CHECK_REUSE);
                match recent {
                    Some((_, health)) => {
                        let fired = mutate_and_publish(&self.emitter, |alarm| {
                            alarm.turn_failed(health, now, wall)
                        });
                        self.raise(fired.into_iter().collect());
                    }
                    None => {
                        if self.waiting.len() < 10_000 {
                            self.waiting.push(wall);
                        }
                        self.start_check();
                    }
                }
            }
        }
    }

    async fn on_answer(&mut self, health: Health) {
        self.checking_since = None;
        let in_use = claude_in_use(&self.db).await;
        let active = claude_session_open(&self.manager).await;
        let now = Instant::now();
        self.last = Some((now, health));
        let failures = std::mem::take(&mut self.waiting);
        let wall = Utc::now();
        let (fired, broken) = mutate_and_publish(&self.emitter, |alarm| {
            let mut fired: Vec<SignInAlert> =
                alarm.set_active(active, now, wall).into_iter().collect();
            fired.extend(
                failures
                    .iter()
                    .filter_map(|at| alarm.turn_failed(health, now, *at)),
            );
            fired.extend(alarm.health_checked(health, in_use, now, wall));
            (fired, alarm.broken())
        });
        // Poll every 5 min only while an open Claude session is actively
        // affected by a broken sign-in. A quiet SignedOut notice with zero
        // open Claude sessions checks on the normal 30-min cadence (starting
        // a Claude session or signing in triggers an immediate check anyway).
        self.next_check = now
            + if broken && active {
                BROKEN_CHECK_INTERVAL
            } else {
                CHECK_INTERVAL
            };
        if !matches!(health, Health::SignedIn { .. }) {
            tracing::info!("[sign-in] check: {health:?}");
        }
        self.raise(fired);
        self.persist().await;
    }

    async fn on_tick(&mut self) {
        if Instant::now() >= self.next_check && !self.checking() {
            // Set again by the answer.
            self.next_check = Instant::now() + CHECK_INTERVAL;
            self.start_check();
        }
        // Whether Claude work hangs on a broken sign-in decides how loud it
        // is: asked only while one is up.
        let active = if with_alarm(|alarm| alarm.watching_sessions()) {
            Some(claude_session_open(&self.manager).await)
        } else {
            None
        };
        let now = Instant::now();
        // The pool's reading, as the usage screen's poll left it: no ask of
        // the pool here. Not before the windows had time to connect.
        let pool = if now.saturating_duration_since(self.started) >= STARTUP_DELAY {
            crate::commands::usage_pool::dropped_out_since(self.pool_seen)
        } else {
            None
        };
        if let Some((at, _)) = &pool {
            self.pool_seen = Some(*at);
        }
        let failing = pool.and_then(|(_, failing)| failing);
        let sound = critical_watch::current_settings().sound;
        let wall = Utc::now();
        let fired = mutate_and_publish(&self.emitter, |alarm| {
            alarm.set_sound(sound);
            let mut fired: Vec<SignInAlert> = active
                .and_then(|active| alarm.set_active(active, now, wall))
                .into_iter()
                .collect();
            if let Some(failing) = failing {
                fired.extend(alarm.pool_read(&failing, now, wall));
            }
            fired.extend(alarm.tick(now, wall));
            fired
        });
        self.raise(fired);
        self.persist().await;
    }
}

/// The watch. Subscribes to the bus synchronously (so no turn's end between
/// spawn and the first poll is lost) and returns the future to spawn — in the
/// desktop setup and in `codeg-server`, next to the critical watchdog.
pub fn sign_in_watch_task(
    bus: Arc<InternalEventBus>,
    manager: ConnectionManager,
    db: DatabaseConnection,
    emitter: EventEmitter,
    data_dir: PathBuf,
) -> impl Future<Output = ()> + Send + 'static {
    let mut rx = bus.subscribe();
    tracing::Instrument::instrument(
        async move {
            let server = crate::instance_identity::current()
                .map(|identity| identity.name.trim().to_string())
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| "codeg".to_string());
            with_alarm(|alarm| alarm.set_server(server));
            // What was announced before the restart is not announced again.
            let announced = load_announced(&db).await;
            if !announced.is_empty() {
                let (now, wall) = (Instant::now(), Utc::now());
                let restored = announced.clone();
                mutate_and_publish(&emitter, |alarm| alarm.restore(restored, now, wall));
            }
            let (answers, mut answered) = mpsc::channel::<Health>(4);
            let started = Instant::now();
            let mut runner = Runner {
                manager,
                db,
                emitter,
                data_dir,
                answers,
                started,
                checking_since: None,
                next_check: started + STARTUP_DELAY,
                last: None,
                waiting: Vec::new(),
                pool_seen: None,
                stored: Some(announced),
            };
            let mut tick = tokio::time::interval(TICK);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    msg = rx.recv() => match msg {
                        Ok(envelope) => {
                            if let Some(outcome) = turn_outcome(&envelope.payload) {
                                runner.on_turn(outcome);
                            } else if session_starting(&envelope.payload) {
                                runner.on_session_starting().await;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {}
                        Err(broadcast::error::RecvError::Closed) => break,
                    },
                    Some(health) = answered.recv() => runner.on_answer(health).await,
                    _ = CHECK_NOW.notified() => runner.start_check(),
                    _ = tick.tick() => runner.on_tick().await,
                }
            }
        },
        tracing::info_span!("bg", task = "sign-in-watch"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secs(n: u64) -> Duration {
        Duration::from_secs(n)
    }

    fn alarm() -> SignInAlarm {
        SignInAlarm::new("inst", "box")
    }

    fn wall(t0: DateTime<Utc>, s: i64) -> DateTime<Utc> {
        t0 + chrono::Duration::seconds(s)
    }

    const IN: Health = Health::SignedIn { expiry: None };
    const OUT: Health = Health::SignedOut;

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn one_alert_per_outage_while_the_count_rises() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        let first = a
            .turn_failed(OUT, t0, w0)
            .expect("the first failure alerts");
        assert_eq!(first.kind, SignInAlertKind::SignInFailed);
        assert_eq!((first.count, first.failed_turns), (1, 1));
        assert_eq!(first.since, w0);
        assert_eq!(first.server, "box");
        assert_eq!(first.key, "sign_in");
        for n in 1..5 {
            assert_eq!(a.turn_failed(OUT, t0 + secs(n), wall(w0, n as i64)), None);
        }
        let shown = a.active();
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].failed_turns, 5);
        assert_eq!(shown[0].id, first.id, "still the first alert");
        assert!(a.tick(t0 + secs(60), wall(w0, 60)).is_empty());
    }

    #[test]
    fn critical_reminders_back_off_to_once_a_day() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        // A session stays open here: Claude work stays affected.
        assert_eq!(a.set_active(true, t0, w0), None, "nothing to raise yet");
        let first = a.turn_failed(OUT, t0, w0).unwrap();
        assert_eq!(first.severity, SignInAlertSeverity::Critical);
        let mut ids = vec![first.id.clone()];
        let mut at = 0;
        for (gap, count) in [(30 * 60, 2), (2 * 3600, 3), (24 * 3600, 4), (24 * 3600, 5)] {
            let early = at + gap - 1;
            assert!(
                a.tick(t0 + secs(early), wall(w0, early as i64)).is_empty(),
                "nothing before {gap} s"
            );
            at += gap;
            let fired = a.tick(t0 + secs(at), wall(w0, at as i64));
            assert_eq!(fired.len(), 1, "a reminder after {gap} s");
            assert_eq!(fired[0].count, count);
            assert_eq!(fired[0].since, w0, "the same outage");
            assert_eq!(fired[0].severity, SignInAlertSeverity::Critical);
            assert!(!ids.contains(&fired[0].id), "each its own notification");
            ids.push(fired[0].id.clone());
        }
    }

    /// 2026-12-08 on the box: every Claude turn failed for the sign-in.
    #[test]
    fn failing_turns_are_critical_at_once_and_keep_reminding() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        let first = a.turn_failed(OUT, t0, w0).expect("at once");
        assert_eq!(first.severity, SignInAlertSeverity::Critical);
        assert!(first.sound);
        assert!(
            reaches_beyond_windows(&first),
            "the iPhones and the chat channels"
        );
        // No session left open, but turns keep failing: still affected.
        a.turn_failed(OUT, t0 + secs(600), wall(w0, 600));
        let again = a.tick(t0 + secs(1800), wall(w0, 1800));
        assert_eq!(again.len(), 1);
        assert_eq!(again[0].severity, SignInAlertSeverity::Critical);
        assert_eq!(again[0].failed_turns, 2);
    }

    #[test]
    fn a_working_turn_ends_the_outage() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        let first = a.turn_failed(OUT, t0, w0).unwrap();
        a.turn_succeeded(t0 + secs(10));
        assert!(a.active().is_empty());
        assert!(!a.broken());
        assert!(
            a.tick(t0 + secs(3600), wall(w0, 3600)).is_empty(),
            "no reminder"
        );
        // A new outage later is a new alert.
        let t1 = t0 + secs(3600);
        let second = a
            .turn_failed(OUT, t1, wall(w0, 3600))
            .expect("a new outage");
        assert_eq!(second.count, 1);
        assert_ne!(second.id, first.id);
    }

    #[test]
    fn a_failure_soon_after_a_working_turn_resumes_the_same_outage() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        let first = a.turn_failed(OUT, t0, w0).unwrap();
        a.turn_failed(OUT, t0 + secs(1), wall(w0, 1));
        // Some turn got through (a session on another provider, a local
        // command), then the failures go on.
        a.turn_succeeded(t0 + secs(60));
        assert_eq!(a.turn_failed(OUT, t0 + secs(120), wall(w0, 120)), None);
        let shown = a.active();
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].id, first.id);
        assert_eq!(shown[0].failed_turns, 3);
        assert_eq!(shown[0].since, w0);
    }

    #[test]
    fn a_cli_that_says_it_is_signed_in_needs_a_second_failure() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        assert_eq!(
            a.turn_failed(IN, t0, w0),
            None,
            "maybe one session's trouble"
        );
        assert!(a.active().is_empty());
        let alert = a
            .turn_failed(IN, t0 + secs(30), wall(w0, 30))
            .expect("two in a row are the server's");
        assert_eq!(alert.failed_turns, 2);
        assert_eq!(alert.since, w0, "counted from the first");
    }

    #[test]
    fn a_working_turn_in_between_clears_the_first_failure() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        assert_eq!(a.turn_failed(IN, t0, w0), None);
        a.turn_succeeded(t0 + secs(10));
        assert_eq!(a.turn_failed(IN, t0 + secs(20), wall(w0, 20)), None);
        // …and a lone failure long ago does not count.
        assert_eq!(
            a.turn_failed(IN, t0 + secs(20) + SUSPECT_WINDOW, wall(w0, 7200)),
            None
        );
    }

    #[test]
    fn a_cli_that_cannot_be_asked_counts_as_broken() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        assert!(a.turn_failed(Health::Unknown, t0, w0).is_some());
    }

    /// 2026-12-13/15 on the Mac: signed out, nobody using Claude there, a
    /// critical alert every 30 minutes all night.
    #[test]
    fn an_idle_signed_out_cli_is_one_quiet_notice() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        assert!(
            a.health_checked(OUT, false, t0, w0).is_empty(),
            "not in use here: no alarm"
        );
        let fired = a.health_checked(OUT, true, t0, w0);
        assert_eq!(fired.len(), 1, "one notification");
        let notice = &fired[0];
        assert_eq!(notice.kind, SignInAlertKind::SignInFailed);
        assert_eq!(notice.severity, SignInAlertSeverity::Notice);
        assert_eq!((notice.count, notice.failed_turns), (1, 0));
        assert!(!notice.sound, "no tone");
        assert!(!reaches_beyond_windows(notice), "no push, no chat channel");
        assert_eq!(a.active(), std::slice::from_ref(notice), "the banner shows it");
        // The checks every 5 minutes and the ticks, for three days: nothing.
        for minutes in (5..=3 * 24 * 60).step_by(5) {
            let (t, w) = (t0 + secs(minutes * 60), wall(w0, minutes as i64 * 60));
            assert!(a.health_checked(OUT, true, t, w).is_empty());
            assert!(a.tick(t, w).is_empty(), "no reminder at {minutes} min");
        }
        assert_eq!(a.active().len(), 1);
    }

    #[test]
    fn a_notice_turns_critical_the_moment_a_session_opens() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        let notice = a.health_checked(OUT, true, t0, w0).remove(0);
        assert_eq!(a.set_active(false, t0 + secs(60), wall(w0, 60)), None);
        let critical = a
            .set_active(true, t0 + secs(120), wall(w0, 120))
            .expect("escalates at once");
        assert_eq!(critical.severity, SignInAlertSeverity::Critical);
        assert!(critical.sound);
        assert!(reaches_beyond_windows(&critical));
        assert_eq!(critical.count, 1, "the first critical alert, no reminder");
        assert_ne!(critical.id, notice.id, "a notification of its own");
        assert_eq!(critical.since, w0, "the same outage");
        assert_eq!(
            a.set_active(true, t0 + secs(135), wall(w0, 135)),
            None,
            "once"
        );
        assert!(a.tick(t0 + secs(120 + 1799), wall(w0, 1919)).is_empty());
        assert_eq!(a.tick(t0 + secs(120 + 1800), wall(w0, 1920)).len(), 1);
    }

    #[test]
    fn a_notice_turns_critical_when_a_turn_fails() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        a.health_checked(OUT, true, t0, w0);
        let critical = a
            .turn_failed(OUT, t0 + secs(60), wall(w0, 60))
            .expect("escalates at once");
        assert_eq!(critical.severity, SignInAlertSeverity::Critical);
        assert_eq!(critical.failed_turns, 1);
        assert_eq!(
            a.turn_failed(OUT, t0 + secs(70), wall(w0, 70)),
            None,
            "then only counted"
        );
        assert_eq!(a.active()[0].failed_turns, 2);
    }

    #[test]
    fn a_check_with_a_session_open_is_critical_at_once() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        a.set_active(true, t0, w0);
        let fired = a.health_checked(OUT, true, t0, w0);
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].severity, SignInAlertSeverity::Critical);
        // Claude Code with no recent conversation, but a session open now.
        let mut b = alarm();
        b.set_active(true, t0, w0);
        assert_eq!(
            b.health_checked(OUT, false, t0, w0)[0].severity,
            SignInAlertSeverity::Critical
        );
    }

    #[test]
    fn reminders_stop_once_claude_goes_idle_and_go_on_when_it_is_used() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        a.health_checked(OUT, true, t0, w0);
        a.set_active(true, t0 + secs(10), wall(w0, 10)).unwrap();
        // The session is closed again.
        a.set_active(false, t0 + secs(20), wall(w0, 20));
        assert!(
            a.tick(t0 + secs(10 + 1800), wall(w0, 1810)).is_empty(),
            "nothing affected: no reminder"
        );
        assert_eq!(a.active()[0].severity, SignInAlertSeverity::Notice);
        assert!(!a.active()[0].sound);
        assert!(a
            .tick(t0 + secs(3 * 86_400), wall(w0, 3 * 86_400))
            .is_empty());
        let day = 4 * 86_400;
        let again = a
            .set_active(true, t0 + secs(day), wall(w0, day as i64))
            .expect("a session opens: critical again");
        assert_eq!(again.count, 2, "the reminders go on where they were");
        assert!(
            a.tick(t0 + secs(day + 1800), wall(w0, day as i64 + 1800))
                .is_empty(),
            "two hours now, not thirty minutes"
        );
        assert_eq!(
            a.tick(t0 + secs(day + 7200), wall(w0, day as i64 + 7200))
                .len(),
            1
        );
    }

    #[test]
    fn a_passing_check_ends_a_sign_out_but_not_a_refusal_it_cannot_see() {
        let (t0, w0) = (Instant::now(), Utc::now());
        // Raised with the CLI signed out: signing in again ends it.
        let mut a = alarm();
        a.turn_failed(OUT, t0, w0).unwrap();
        a.health_checked(IN, true, t0 + secs(60), wall(w0, 60));
        assert!(a.active().is_empty());
        assert!(!a.broken());

        // Raised while the CLI said it was signed in: only a working turn
        // ends it.
        let mut b = alarm();
        b.turn_failed(IN, t0, w0);
        b.turn_failed(IN, t0 + secs(1), wall(w0, 1)).unwrap();
        b.health_checked(IN, true, t0 + secs(60), wall(w0, 60));
        assert!(b.broken());
        b.turn_succeeded(t0 + secs(120));
        assert!(!b.broken());

        // Unless a check finds it signed out after all.
        let mut c = alarm();
        c.turn_failed(IN, t0, w0);
        c.turn_failed(IN, t0 + secs(1), wall(w0, 1)).unwrap();
        c.health_checked(OUT, true, t0 + secs(30), wall(w0, 30));
        c.health_checked(IN, true, t0 + secs(60), wall(w0, 60));
        assert!(!c.broken());
    }

    #[test]
    fn an_unknown_check_changes_nothing() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        a.turn_failed(OUT, t0, w0).unwrap();
        assert!(a
            .health_checked(Health::Unknown, true, t0 + secs(60), wall(w0, 60))
            .is_empty());
        assert!(a.broken());
    }

    #[test]
    fn a_token_is_warned_about_thirty_days_before_its_year_ends() {
        let first_seen = Utc::now();
        let expiry = token_expiry_from(first_seen);
        assert_eq!(expiry.at, first_seen + chrono::Duration::days(365));
        assert_eq!(expiry.warn_from, first_seen + chrono::Duration::days(335));
        let health = Health::SignedIn {
            expiry: Some(expiry),
        };
        let t0 = Instant::now();
        let mut a = alarm();
        let early = first_seen + chrono::Duration::days(334);
        assert!(a.health_checked(health, true, t0, early).is_empty());
        let due = first_seen + chrono::Duration::days(336);
        let fired = a.health_checked(health, true, t0 + secs(1), due);
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].kind, SignInAlertKind::SignInExpiring);
        assert_eq!(fired[0].expires_at, Some(expiry.at));
        assert!(
            a.health_checked(health, true, t0 + secs(1800), due)
                .is_empty(),
            "one warning, then a daily reminder"
        );
        assert!(a.tick(t0 + secs(3600), due).is_empty());
        assert_eq!(a.tick(t0 + secs(24 * 3600 + 1), due).len(), 1);
        // A new token (no expiry yet in sight) ends the warning.
        a.health_checked(IN, true, t0 + secs(25 * 3600), due);
        assert!(a.active().is_empty());
    }

    #[test]
    fn the_expiry_warning_waits_while_the_sign_in_is_broken() {
        let first_seen = Utc::now() - chrono::Duration::days(340);
        let health = Health::SignedIn {
            expiry: Some(token_expiry_from(first_seen)),
        };
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        a.turn_failed(IN, t0, w0);
        a.turn_failed(IN, t0 + secs(1), wall(w0, 1)).unwrap();
        assert!(a
            .health_checked(health, true, t0 + secs(2), wall(w0, 2))
            .is_empty());
        assert_eq!(a.active().len(), 1, "only the outage shows");
        a.turn_succeeded(t0 + secs(10));
        let fired = a.tick(t0 + secs(15), wall(w0, 15));
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].kind, SignInAlertKind::SignInExpiring);
    }

    #[test]
    fn a_new_token_counts_its_year_from_its_own_first_sighting() {
        let t1 = Utc::now();
        let (seen, changed) = next_token_seen(None, "aaaa", t1);
        assert!(changed);
        assert_eq!(seen.first_seen, t1);
        let later = t1 + chrono::Duration::days(100);
        let (same, changed) = next_token_seen(Some(seen.clone()), "aaaa", later);
        assert!(!changed);
        assert_eq!(same.first_seen, t1);
        let (renewed, changed) = next_token_seen(Some(seen), "bbbb", later);
        assert!(changed);
        assert_eq!(renewed.first_seen, later);
    }

    #[test]
    fn the_token_is_kept_only_as_a_short_hash() {
        let token = "sk-ant-oat01-not-a-real-token";
        let hash = fingerprint(token);
        assert_eq!(hash.len(), 16);
        assert!(hash.chars().all(|c| c.is_ascii_hexdigit()));
        assert!(!hash.contains("sk-ant"));
        assert_eq!(hash, fingerprint(&format!("  {token}\n")));
        assert_ne!(hash, fingerprint("sk-ant-oat01-another-one"));
        assert_eq!(
            settings_env_token(br#"{"env": {"CLAUDE_CODE_OAUTH_TOKEN": " t1 ", "X": "y"}}"#),
            Some("t1".to_string())
        );
        assert_eq!(settings_env_token(br#"{"env": {"X": "y"}}"#), None);
        assert_eq!(settings_env_token(b"not json"), None);
    }

    #[test]
    fn pool_accounts_alert_once_each_and_clear_when_back() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        let fired = a.pool_read(&names(&["backup"]), t0, w0);
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].kind, SignInAlertKind::PoolAccountFailed);
        assert_eq!(fired[0].account.as_deref(), Some("backup"));
        assert_eq!(fired[0].key, "pool:backup");
        assert!(a
            .pool_read(&names(&["backup"]), t0 + secs(60), wall(w0, 60))
            .is_empty());
        let more = a.pool_read(
            &names(&["backup", "primary"]),
            t0 + secs(120),
            wall(w0, 120),
        );
        assert_eq!(more.len(), 1);
        assert_eq!(more[0].account.as_deref(), Some("primary"));
        assert_eq!(a.pool_read(&[], t0 + secs(180), wall(w0, 180)), Vec::new());
        assert!(a.active().is_empty());
        assert!(a.tick(t0 + secs(5 * 3600), wall(w0, 5 * 3600)).is_empty());
    }

    #[test]
    fn a_pool_account_reminds_after_two_hours_then_once_a_day() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        let first = a.pool_read(&names(&["backup"]), t0, w0);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].severity, SignInAlertSeverity::Critical);
        // The pool is read every minute: still out, no new alert.
        for minute in 1..120 {
            let (t, w) = (t0 + secs(minute * 60), wall(w0, minute as i64 * 60));
            assert!(a.pool_read(&names(&["backup"]), t, w).is_empty());
            assert!(a.tick(t, w).is_empty(), "nothing at {minute} min");
        }
        let hour = |h: u64| (t0 + secs(h * 3600), wall(w0, h as i64 * 3600));
        let (t, w) = hour(2);
        assert_eq!(a.tick(t, w)[0].count, 2);
        let (t, w) = hour(25);
        assert!(a.tick(t, w).is_empty());
        let (t, w) = hour(26);
        assert_eq!(a.tick(t, w)[0].count, 3);
        let (t, w) = hour(50);
        assert_eq!(a.tick(t, w)[0].count, 4);
    }

    /// 2026-12-14 on the box: two accounts with dead sign-ins, switched off
    /// from codeg, alerted every 2 hours all night. Switched off, an account
    /// is no longer among those that dropped out (`PoolAccount::dropped_out`).
    #[test]
    fn switching_a_pool_account_off_ends_its_alert_quietly() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        a.pool_read(&names(&["eliamarlaw", "eliamarlawoffice"]), t0, w0);
        assert_eq!(a.active().len(), 2);
        // Both switched off.
        assert!(a.pool_read(&[], t0 + secs(60), wall(w0, 60)).is_empty());
        assert!(a.active().is_empty());
        assert!(a.record().is_empty(), "nothing left to remember");
        for hour in 1..=72u64 {
            let (t, w) = (t0 + secs(hour * 3600), wall(w0, hour as i64 * 3600));
            assert!(a.pool_read(&[], t, w).is_empty());
            assert!(a.tick(t, w).is_empty(), "no reminder at {hour} h");
        }
        // Switched on again while still dead: an enabled account that dropped
        // out, announced once.
        let t = t0 + secs(73 * 3600);
        let back = a.pool_read(&names(&["eliamarlaw"]), t, wall(w0, 73 * 3600));
        assert_eq!(back.len(), 1);
        assert_eq!(back[0].count, 1);
    }

    #[test]
    fn dismissing_holds_the_alert_until_something_changes() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        a.set_active(true, t0, w0);
        a.turn_failed(OUT, t0, w0).unwrap();
        assert!(!a.dismiss("pool:nobody"));
        assert!(a.dismiss("sign_in"));
        assert!(a.active().is_empty());
        assert!(a.broken(), "still broken");
        assert!(!a.dismiss("sign_in"), "already hidden");
        for hour in 1..=72u64 {
            let (t, w) = (t0 + secs(hour * 3600), wall(w0, hour as i64 * 3600));
            assert!(a.tick(t, w).is_empty(), "no reminder at {hour} h");
        }
        assert!(a.active().is_empty(), "still hidden");
        // Another failed turn: the banner is back, and the reminder that was
        // held goes out.
        let t = t0 + secs(73 * 3600);
        assert_eq!(a.turn_failed(OUT, t, wall(w0, 73 * 3600)), None);
        assert_eq!(a.active().len(), 1);
        assert_eq!(a.active()[0].failed_turns, 2);
        let reminder = a.tick(t + TICK, wall(w0, 73 * 3600 + 15));
        assert_eq!(reminder.len(), 1);
        assert_eq!(reminder[0].count, 2);
    }

    #[test]
    fn a_dismissed_notice_comes_back_when_it_turns_critical() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        a.health_checked(OUT, true, t0, w0);
        assert!(a.dismiss("sign_in"));
        assert!(a
            .health_checked(OUT, true, t0 + secs(300), wall(w0, 300))
            .is_empty());
        assert!(a.active().is_empty(), "the checks leave it hidden");
        let critical = a
            .set_active(true, t0 + secs(600), wall(w0, 600))
            .expect("an escalation");
        assert_eq!(a.active(), [critical]);
    }

    #[test]
    fn a_dismissed_pool_account_stays_quiet_and_another_still_alerts() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        a.pool_read(&names(&["backup"]), t0, w0);
        assert!(a.dismiss("pool:backup"));
        for hour in 1..=72u64 {
            let (t, w) = (t0 + secs(hour * 3600), wall(w0, hour as i64 * 3600));
            assert!(a.pool_read(&names(&["backup"]), t, w).is_empty());
            assert!(a.tick(t, w).is_empty(), "no reminder at {hour} h");
        }
        let t = t0 + secs(73 * 3600);
        let other = a.pool_read(&names(&["backup", "primary"]), t, wall(w0, 73 * 3600));
        assert_eq!(other.len(), 1);
        assert_eq!(other[0].account.as_deref(), Some("primary"));
        let shown: Vec<_> = a.active().into_iter().map(|alert| alert.key).collect();
        assert_eq!(shown, ["pool:primary"]);
    }

    #[test]
    fn a_restart_does_not_announce_a_pool_account_again() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut before = alarm();
        before.pool_read(&names(&["backup"]), t0, w0);
        let record = before.record();
        assert_eq!(record.keys().collect::<Vec<_>>(), ["pool:backup"]);
        // Kept as JSON in app_metadata.
        let stored: AnnouncedRecord =
            serde_json::from_str(&serde_json::to_string(&record).unwrap()).unwrap();
        assert_eq!(stored, record);
        // An hour later, codeg restarts.
        let (t1, w1) = (t0 + secs(3600), wall(w0, 3600));
        let mut after = SignInAlarm::new("inst2", "box");
        after.restore(stored, t1, w1);
        let shown = after.active();
        assert_eq!(shown.len(), 1, "the banner shows it");
        assert_eq!(shown[0].since, w0);
        assert!(
            after
                .pool_read(&names(&["backup"]), t1 + secs(20), wall(w1, 20))
                .is_empty(),
            "not announced again"
        );
        // The reminder keeps its time: two hours after the first alert.
        assert!(after.tick(t1 + secs(3599), wall(w1, 3599)).is_empty());
        let reminder = after.tick(t1 + secs(3600), wall(w1, 3600));
        assert_eq!(reminder.len(), 1);
        assert_eq!(reminder[0].count, 2);
        // Back in service: its record goes.
        after.pool_read(&[], t1 + secs(4000), wall(w1, 4000));
        assert!(after.record().is_empty());
    }

    #[test]
    fn a_restart_keeps_a_dismissed_alert_hidden() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut before = alarm();
        before.pool_read(&names(&["backup"]), t0, w0);
        before.dismiss("pool:backup");
        let mut after = SignInAlarm::new("inst2", "box");
        let (t1, w1) = (t0 + secs(60), wall(w0, 60));
        after.restore(before.record(), t1, w1);
        assert!(after.active().is_empty());
        for hour in 1..=48u64 {
            let (t, w) = (t1 + secs(hour * 3600), wall(w1, hour as i64 * 3600));
            assert!(after.pool_read(&names(&["backup"]), t, w).is_empty());
            assert!(after.tick(t, w).is_empty());
        }
    }

    #[test]
    fn a_restart_resumes_the_notice_once_the_check_confirms_it() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut before = alarm();
        before.health_checked(OUT, true, t0, w0);
        let record = before.record();
        assert_eq!(record["sign_in"].severity, SignInAlertSeverity::Notice);
        let (t1, w1) = (t0 + secs(3 * 3600), wall(w0, 3 * 3600));
        let mut after = SignInAlarm::new("inst2", "box");
        after.restore(record.clone(), t1, w1);
        assert!(after.active().is_empty(), "not before a check says so");
        assert_eq!(after.record(), record, "still remembered meanwhile");
        assert!(after
            .health_checked(Health::Unknown, true, t1 + secs(20), wall(w1, 20))
            .is_empty());
        assert!(
            after
                .health_checked(OUT, true, t1 + secs(40), wall(w1, 40))
                .is_empty(),
            "not announced again"
        );
        let shown = after.active();
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].severity, SignInAlertSeverity::Notice);
        assert_eq!(shown[0].since, w0);
        // It still turns critical when a session opens.
        assert!(after
            .set_active(true, t1 + secs(60), wall(w1, 60))
            .is_some());
    }

    #[test]
    fn a_restart_forgets_an_outage_that_ended_meanwhile() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut before = alarm();
        before.health_checked(OUT, true, t0, w0);
        let mut after = SignInAlarm::new("inst2", "box");
        let (t1, w1) = (t0 + secs(3600), wall(w0, 3600));
        after.restore(before.record(), t1, w1);
        assert!(after
            .health_checked(IN, true, t1 + secs(20), wall(w1, 20))
            .is_empty());
        assert!(after.active().is_empty());
        assert!(after.record().is_empty());
    }

    #[test]
    fn a_restarted_critical_outage_keeps_its_reminders_where_they_were() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut before = alarm();
        before.set_active(true, t0, w0);
        before.turn_failed(OUT, t0, w0).unwrap();
        assert_eq!(before.tick(t0 + secs(1800), wall(w0, 1800))[0].count, 2);
        // codeg restarts; the sessions come back.
        let (t1, w1) = (t0 + secs(2000), wall(w0, 2000));
        let mut after = SignInAlarm::new("inst2", "box");
        after.restore(before.record(), t1, w1);
        assert_eq!(after.set_active(true, t1 + secs(20), wall(w1, 20)), None);
        assert!(after
            .health_checked(OUT, true, t1 + secs(20), wall(w1, 20))
            .is_empty());
        assert_eq!(after.active()[0].severity, SignInAlertSeverity::Critical);
        // The next reminder, two hours after the second alert.
        assert!(after.tick(t0 + secs(8999), wall(w0, 8999)).is_empty());
        assert_eq!(after.tick(t0 + secs(9000), wall(w0, 9000))[0].count, 3);
    }

    #[tokio::test]
    async fn the_announced_alerts_are_kept_in_app_metadata() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        assert!(load_announced(&db.conn).await.is_empty());
        let mut a = alarm();
        a.pool_read(&names(&["backup"]), Instant::now(), Utc::now());
        let record = a.record();
        assert!(store_announced(&db.conn, &record).await);
        assert_eq!(load_announced(&db.conn).await, record);
        assert!(store_announced(&db.conn, &AnnouncedRecord::new()).await);
        assert_eq!(
            app_metadata_service::get_value(&db.conn, ANNOUNCED_KEY)
                .await
                .unwrap(),
            None,
            "an empty record is removed"
        );
    }

    #[test]
    fn the_alert_payload_only_gains_fields() {
        let (t0, w0) = (Instant::now(), Utc::now());
        let mut a = alarm();
        let notice = a.health_checked(OUT, true, t0, w0).remove(0);
        let json = serde_json::to_value(&notice).unwrap();
        for field in [
            "id",
            "key",
            "kind",
            "server",
            "since",
            "failed_turns",
            "count",
            "fired_at",
            "sound",
        ] {
            assert!(json.get(field).is_some(), "{field}");
        }
        assert_eq!(json["kind"], "sign_in_failed");
        assert_eq!(json["key"], "sign_in");
        assert_eq!(json["count"], 1);
        assert_eq!(json["severity"], "notice");
        assert_eq!(
            json["sound"], false,
            "a window that predates severity plays no tone for a notice"
        );
        let critical = a.set_active(true, t0, w0).unwrap();
        assert_eq!(
            serde_json::to_value(&critical).unwrap()["severity"],
            "critical"
        );
    }

    fn turn_end(agent: AgentType, stop_reason: &str) -> AcpEvent {
        AcpEvent::TurnComplete {
            origin: Default::default(),
            session_id: "s1".into(),
            stop_reason: stop_reason.into(),
            agent_type: agent.to_string(),
        }
    }

    #[test]
    fn only_claude_turn_ends_say_anything_about_its_sign_in() {
        assert_eq!(
            turn_outcome(&turn_end(AgentType::ClaudeCode, "auth_required")),
            Some(TurnOutcome::SignInFailed)
        );
        assert_eq!(
            turn_outcome(&turn_end(AgentType::ClaudeCode, "end_turn")),
            Some(TurnOutcome::Succeeded)
        );
        // A safety refusal dressed as a sign-in failure ends as a refusal.
        assert_eq!(
            turn_outcome(&turn_end(AgentType::ClaudeCode, "refusal")),
            None
        );
        assert_eq!(
            turn_outcome(&turn_end(AgentType::ClaudeCode, "cancelled")),
            None
        );
        assert_eq!(
            turn_outcome(&turn_end(AgentType::Codex, "auth_required")),
            None
        );
        assert_eq!(turn_outcome(&turn_end(AgentType::Codex, "end_turn")), None);
    }

    fn sample(kind: SignInAlertKind, failed_turns: u32) -> SignInAlert {
        let since = Utc::now();
        SignInAlert {
            id: "i".into(),
            key: "k".into(),
            kind,
            server: "box".into(),
            since,
            failed_turns,
            expires_at: Some(since + chrono::Duration::days(20)),
            account: Some("backup".into()),
            count: 1,
            fired_at: since,
            sound: true,
            severity: SignInAlertSeverity::Critical,
        }
    }

    #[test]
    fn the_alert_reads_as_one_plain_sentence() {
        let now = Utc::now();
        let time = local_time(now, now);
        let (title, body) = alert_text(Lang::En, &sample(SignInAlertKind::SignInFailed, 7), now);
        assert_eq!(title, "Claude can't sign in");
        assert_eq!(
            body,
            format!("Claude can't sign in on box: 7 turns failed since {time}. Sign in again.")
        );
        let (_, one) = alert_text(Lang::En, &sample(SignInAlertKind::SignInFailed, 1), now);
        assert!(one.contains(": 1 turn failed since"), "{one}");
        let (_, out) = alert_text(Lang::En, &sample(SignInAlertKind::SignInFailed, 0), now);
        assert_eq!(
            out,
            format!("Claude can't sign in on box: found signed out at {time}. Sign in again.")
        );
        let (_, pool) = alert_text(
            Lang::En,
            &sample(SignInAlertKind::PoolAccountFailed, 0),
            now,
        );
        assert_eq!(
            pool,
            "Pool account backup on box dropped out: its sign-in failed. Sign it in again."
        );
        let (_, soon) = alert_text(Lang::En, &sample(SignInAlertKind::SignInExpiring, 0), now);
        assert!(
            soon.starts_with("Claude's sign-in on box expires around 20"),
            "{soon}"
        );
        // A placeholder inside a value stays as written.
        let mut odd = sample(SignInAlertKind::PoolAccountFailed, 0);
        odd.account = Some("{server}".into());
        assert!(alert_text(Lang::En, &odd, now)
            .1
            .contains("account {server} on box"));
    }

    /// The CLI doesn't say when it was signed out: the alert says when the
    /// check found it, and keeps that time across a restart.
    #[test]
    fn a_found_sign_out_says_when_it_was_found_even_after_a_restart() {
        let (t0, w0) = (Instant::now(), Utc::now() - chrono::Duration::days(2));
        let mut before = alarm();
        let fired = before.health_checked(OUT, true, t0, w0);
        assert_eq!(fired.len(), 1);
        let record = before.record();
        let (t1, w1) = (t0 + secs(3600), Utc::now());
        let mut after = SignInAlarm::new("inst2", "box");
        after.restore(record, t1, w1);
        after.health_checked(OUT, true, t1 + secs(20), wall(w1, 20));
        let shown = after.active();
        assert_eq!(shown[0].since, w0, "the first finding, not the restart");
        for lang in [Lang::En, Lang::De, Lang::Ja] {
            let (_, body) = alert_text(lang, &shown[0], w1);
            assert!(body.contains(&local_time(w0, w1)), "{body}");
        }
        let (_, body) = alert_text(Lang::En, &shown[0], w1);
        assert!(body.contains(": found signed out at "), "{body}");
        assert!(!body.contains("since"), "{body}");
    }

    #[test]
    fn the_push_names_no_session_and_carries_no_ack_button() {
        let alert = sample(SignInAlertKind::SignInFailed, 2);
        let message = push_message(Lang::En, &alert, Utc::now());
        assert_eq!(message.kind, PushKind::Critical);
        assert_eq!(message.conversation_id, None);
        assert_eq!(message.alert_id, alert.id);
        assert_eq!(
            message.category(),
            crate::push::payload::CATEGORY_SESSION,
            "Ack and Snooze answer a session; there is none"
        );
        assert!(message.time_sensitive());
        let channel = channel_message(Lang::En, &alert, Utc::now());
        assert_eq!(channel.level, MessageLevel::Error);
        assert_eq!(channel.title.as_deref(), Some("⚠ Claude can't sign in"));
    }

    const LANGS: [(Lang, &str, &str); 10] = [
        (
            Lang::En,
            "en",
            include_str!("../../../../../src/i18n/messages/en.json"),
        ),
        (
            Lang::ZhCn,
            "zh-CN",
            include_str!("../../../../../src/i18n/messages/zh-CN.json"),
        ),
        (
            Lang::ZhTw,
            "zh-TW",
            include_str!("../../../../../src/i18n/messages/zh-TW.json"),
        ),
        (
            Lang::Ja,
            "ja",
            include_str!("../../../../../src/i18n/messages/ja.json"),
        ),
        (
            Lang::Ko,
            "ko",
            include_str!("../../../../../src/i18n/messages/ko.json"),
        ),
        (
            Lang::Es,
            "es",
            include_str!("../../../../../src/i18n/messages/es.json"),
        ),
        (
            Lang::De,
            "de",
            include_str!("../../../../../src/i18n/messages/de.json"),
        ),
        (
            Lang::Fr,
            "fr",
            include_str!("../../../../../src/i18n/messages/fr.json"),
        ),
        (
            Lang::Pt,
            "pt",
            include_str!("../../../../../src/i18n/messages/pt.json"),
        ),
        (
            Lang::Ar,
            "ar",
            include_str!("../../../../../src/i18n/messages/ar.json"),
        ),
    ];

    /// The push and the chat channels say what the banner says.
    #[test]
    fn the_wording_matches_the_desktop_messages() {
        for (lang, name, raw) in LANGS {
            let messages: serde_json::Value = serde_json::from_str(raw).unwrap();
            let m = &messages["SignInAlerts"];
            let t = templates(lang);
            assert_eq!(m["titleFailed"], t.title_failed, "{name}");
            assert_eq!(m["titleExpiring"], t.title_expiring, "{name}");
            assert_eq!(m["titlePool"], t.title_pool, "{name}");
            assert_eq!(m["failedOne"], t.failed_one, "{name}");
            assert_eq!(m["failedMany"], t.failed_many, "{name}");
            assert_eq!(m["signedOut"], t.signed_out, "{name}");
            assert_eq!(m["expiring"], t.expiring, "{name}");
            assert_eq!(m["poolAccount"], t.pool_account, "{name}");
        }
    }

    /// The check against a stand-in CLI: never the real one, never the real
    /// login.
    #[cfg(unix)]
    mod check {
        use super::*;
        use crate::pty_flow::tests::script;

        fn cli(dir: &Path, answer: &str, env: Vec<(String, String)>) -> ClaudeCli {
            ClaudeCli::direct(script(dir, "claude", &format!("echo '{answer}'")), env)
        }

        fn env(config_dir: &Path, token: Option<&str>) -> Vec<(String, String)> {
            let mut env = vec![(
                CONFIG_DIR_ENV.to_string(),
                config_dir.to_string_lossy().into_owned(),
            )];
            if let Some(token) = token {
                env.push((OAUTH_TOKEN_ENV.to_string(), token.to_string()));
            }
            env
        }

        #[tokio::test]
        async fn signed_out_signed_in_and_unreadable() {
            let db = crate::db::test_helpers::fresh_in_memory_db().await;
            let dir = tempfile::tempdir().unwrap();
            let config = tempfile::tempdir().unwrap();
            let out = cli(
                dir.path(),
                r#"{"loggedIn": false, "authMethod": "none"}"#,
                env(config.path(), None),
            );
            assert_eq!(health_of(&out, &db.conn).await, Health::SignedOut);
            let login = cli(
                dir.path(),
                r#"{"loggedIn": true, "authMethod": "claude.ai"}"#,
                env(config.path(), None),
            );
            assert_eq!(
                health_of(&login, &db.conn).await,
                Health::SignedIn { expiry: None }
            );
            let garbage = cli(dir.path(), "Error: something", env(config.path(), None));
            assert_eq!(health_of(&garbage, &db.conn).await, Health::Unknown);
        }

        #[tokio::test]
        async fn a_long_lived_token_gets_a_year_from_its_first_sighting() {
            let db = crate::db::test_helpers::fresh_in_memory_db().await;
            let dir = tempfile::tempdir().unwrap();
            let config = tempfile::tempdir().unwrap();
            let answer = r#"{"loggedIn": true, "authMethod": "oauth_token"}"#;
            let before = Utc::now();
            let first = cli(dir.path(), answer, env(config.path(), Some("tok-one")));
            let Health::SignedIn { expiry: Some(e1) } = health_of(&first, &db.conn).await else {
                panic!("a token in the environment has a knowable year");
            };
            assert!(e1.at >= before + chrono::Duration::days(365));
            let stored = load_token_seen(&db.conn).await.expect("stored");
            assert_eq!(stored.fingerprint, fingerprint("tok-one"));
            // The same token later: the same year.
            let Health::SignedIn { expiry: Some(e2) } = health_of(&first, &db.conn).await else {
                panic!("still signed in");
            };
            assert_eq!(e2, e1);
            // Claude Code's own settings win over the environment.
            std::fs::write(
                config.path().join("settings.json"),
                r#"{"env": {"CLAUDE_CODE_OAUTH_TOKEN": "tok-two"}}"#,
            )
            .unwrap();
            health_of(&first, &db.conn).await;
            assert_eq!(
                load_token_seen(&db.conn).await.unwrap().fingerprint,
                fingerprint("tok-two")
            );
        }
    }

    #[tokio::test]
    async fn claude_counts_as_in_use_with_a_recent_conversation() {
        use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
        let db = fresh_in_memory_db().await;
        assert!(!claude_in_use(&db.conn).await, "no conversation yet");
        let folder = seed_folder(&db, "/tmp/p").await;
        seed_conversation(&db, folder, AgentType::Codex).await;
        assert!(!claude_in_use(&db.conn).await, "only another agent's");
        seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        assert!(claude_in_use(&db.conn).await);
    }
}
