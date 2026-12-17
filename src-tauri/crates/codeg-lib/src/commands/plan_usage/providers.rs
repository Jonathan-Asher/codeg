//! The Subscription usage page's providers beyond Claude Code and Codex.
//!
//! * **Grok** is asked ([`super::grok`]): the page asks when it opens and on
//!   Refresh. Asking starts Grok for a moment, so an answer is reused for
//!   [`GROK_TTL`] and only one ask runs at a time; the status bar never asks,
//!   it shows the newest answer from the report.
//! * **Google Antigravity** is asked too ([`super::antigravity`]): its CLI's
//!   own `usage` command, run once when the page opens and then at most every
//!   [`ANTIGRAVITY_TTL`] — never on a timer. An Antigravity session's
//!   composer reads the same cached answer ([`get_antigravity_quota_core`]).
//! * **Mistral** (through Pi) is estimated ([`super::mistral`]): the month's
//!   Mistral calls in Pi's own logs, priced, against the plan's credits.
//! * **Mistral Vibe** is asked ([`crate::acp::mistral_vibe`]): `vibe-acp`'s
//!   own `_account/read`, the monthly Vibe allowance its `/usage` screen
//!   shows, read through an empty session (no prompt, nothing billed). Asked
//!   when the page opens and on Refresh, reused for [`VIBE_TTL`].
//! * **Every other agent** codeg ran lately reports no limits anywhere codeg
//!   may read them (Pi's provider keys, Gemini CLI, OpenCode, …). Each gets a
//!   row saying so, with what codeg itself counted from its session logs, so
//!   an unknown balance never reads as an empty one.

use std::path::Path;
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::{Deserialize, Serialize};

use super::antigravity::{self, AntigravityQuotaRead, AntigravityReadState};
use super::grok::{self, GrokReadError};
use super::mistral::{self, MistralPlanRead, MistralPlanSettings};
use super::{now_secs, observe_grok_snapshot, PlanUsageSnapshot};
use crate::acp::mistral_vibe::{self as vibe, VibeAllowance};
use crate::app_error::AppCommandError;
use crate::db::service::agent_setting_service;
use crate::db::service::token_usage_accounts_service as accounts_service;
use crate::db::AppDatabase;
use crate::models::AgentType;
use crate::web::event_bridge::EventEmitter;

/// How long a Grok answer is reused before the page asks again.
const GROK_TTL: Duration = Duration::from_secs(120);
/// How long a Mistral Vibe answer is reused: asking starts `vibe-acp` (about
/// 200 MB for a few seconds) and opens a session.
const VIBE_TTL: Duration = Duration::from_secs(300);
/// How long an Antigravity answer with numbers stands: asking is a start of
/// the whole CLI, and the limits move in hours. Refresh doesn't shorten it.
pub(crate) const ANTIGRAVITY_TTL: Duration = Duration::from_secs(10 * 60);
/// How long an Antigravity answer without numbers stands (not signed in, a
/// failure): a sign-in or a fix should show up soon.
pub(crate) const ANTIGRAVITY_RETRY_AFTER: Duration = Duration::from_secs(60);
/// The window the unreported agents' token counts cover.
const UNREPORTED_DAYS: i64 = 30;
/// The recent part of it.
const UNREPORTED_RECENT_DAYS: i64 = 7;

/// Agents whose limits the page reads itself.
const REPORTED_AGENTS: &[&str] = &["claude_code", "codex", "grok"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderReadState {
    /// Numbers came back.
    Ok,
    /// The agent isn't installed here.
    NotInstalled,
    /// Installed, but it has no sign-in to read with.
    NotSignedIn,
    /// The account's team or deployment meters its own use.
    TeamManaged,
    /// This version of the agent has no way to ask.
    Unsupported,
    /// The ask failed (timeout, error, empty answer).
    Failed,
}

/// The newest ask of Grok.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GrokUsageRead {
    pub state: ProviderReadState,
    /// The agent's own words for a state other than `ok`.
    #[serde(default)]
    pub message: Option<String>,
    /// Epoch seconds of the ask.
    pub checked_at: i64,
    /// The answer, on `ok`.
    #[serde(default)]
    pub snapshot: Option<PlanUsageSnapshot>,
}

/// The newest ask of Mistral Vibe.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MistralVibeUsageRead {
    pub state: ProviderReadState,
    /// Why there are no numbers, for a state other than `ok`.
    #[serde(default)]
    pub message: Option<String>,
    /// Epoch seconds of the ask.
    pub checked_at: i64,
    /// What Vibe reported, when it reported an account (also for a plan
    /// without an allowance, so the card can say which plan it is).
    #[serde(default)]
    pub allowance: Option<VibeAllowance>,
}

impl MistralVibeUsageRead {
    fn without_numbers(state: ProviderReadState, message: Option<String>, checked_at: i64) -> Self {
        Self {
            state,
            message,
            checked_at,
            allowance: None,
        }
    }
}

/// An agent codeg ran lately whose limits nothing reports.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UnreportedAgentUsage {
    pub agent_type: String,
    /// Tokens in the last [`UNREPORTED_RECENT_DAYS`] days, from codeg's own
    /// reading of the session logs.
    pub tokens_7d: u64,
    /// Tokens in the last [`UNREPORTED_DAYS`] days.
    pub tokens_30d: u64,
    /// Sessions with any of those tokens.
    pub sessions_30d: u64,
    /// Epoch seconds of the newest counted turn.
    pub last_used_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProviderUsageReport {
    pub grok: GrokUsageRead,
    pub antigravity: AntigravityQuotaRead,
    pub mistral: MistralPlanRead,
    pub mistral_vibe: MistralVibeUsageRead,
    pub unreported: Vec<UnreportedAgentUsage>,
}

static GROK_CACHE: std::sync::Mutex<Option<(Instant, GrokUsageRead)>> = std::sync::Mutex::new(None);
/// One ask at a time: a page opened in two windows asks once.
static GROK_ASKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn cached_grok() -> Option<GrokUsageRead> {
    let guard = GROK_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard
        .as_ref()
        .filter(|(at, _)| at.elapsed() < GROK_TTL)
        .map(|(_, read)| read.clone())
}

fn remember_grok(read: &GrokUsageRead) {
    *GROK_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some((Instant::now(), read.clone()));
}

/// The read a finished ask comes to.
pub(crate) fn grok_read_of(
    asked: Result<PlanUsageSnapshot, GrokReadError>,
    checked_at: i64,
) -> GrokUsageRead {
    let (state, message, snapshot) = match asked {
        Ok(snapshot) => (ProviderReadState::Ok, None, Some(snapshot)),
        Err(GrokReadError::NotInstalled(m)) => (ProviderReadState::NotInstalled, Some(m), None),
        Err(GrokReadError::NotSignedIn(m)) => (ProviderReadState::NotSignedIn, Some(m), None),
        Err(GrokReadError::TeamManaged(m)) => (ProviderReadState::TeamManaged, Some(m), None),
        Err(GrokReadError::Unsupported) => (ProviderReadState::Unsupported, None, None),
        Err(GrokReadError::Failed(m)) => (ProviderReadState::Failed, Some(m), None),
    };
    GrokUsageRead {
        state,
        message,
        checked_at,
        snapshot,
    }
}

/// The environment a Grok session launches with. Grok switched off in
/// settings still has a sign-in, so that case falls back to the stored
/// settings alone.
async fn grok_launch_env(db: &AppDatabase, data_dir: &Path) -> Vec<(String, String)> {
    let agent = AgentType::Grok;
    let runtime_env =
        match crate::commands::acp::build_session_runtime_env(db, agent, None, data_dir).await {
            Ok(env) => env,
            Err(_) => {
                let setting = agent_setting_service::get_by_agent_type(&db.conn, agent)
                    .await
                    .ok()
                    .flatten();
                let local = crate::commands::acp::load_agent_local_config_json(agent);
                crate::commands::acp::build_runtime_env_from_setting(
                    agent,
                    setting.as_ref(),
                    local.as_deref(),
                )
            }
        };
    let meta = crate::acp::registry::get_agent_meta(agent);
    let static_env: &[(&'static str, &'static str)] = match meta.distribution {
        crate::acp::registry::AgentDistribution::Npx { env, .. } => env,
        _ => &[],
    };
    crate::acp::connection::merge_agent_env(static_env, &runtime_env, None)
}

async fn ask_grok_now(db: &AppDatabase, data_dir: &Path) -> GrokUsageRead {
    let checked_at = now_secs();
    let meta = crate::acp::registry::get_agent_meta(AgentType::Grok);
    let cmd = match meta.distribution {
        crate::acp::registry::AgentDistribution::Npx { cmd, .. } => cmd,
        _ => "grok",
    };
    let Some(program) = crate::commands::acp::resolve_npx_command_for(AgentType::Grok, cmd).await
    else {
        return grok_read_of(
            Err(GrokReadError::NotInstalled("Grok isn't installed.".into())),
            checked_at,
        );
    };
    let env = grok_launch_env(db, data_dir).await;
    let cwd = dirs::home_dir().unwrap_or_else(|| data_dir.to_path_buf());
    grok_read_of(
        grok::ask_grok(&program, &env, &cwd, checked_at).await,
        checked_at,
    )
}

/// Grok's read: the cached one within [`GROK_TTL`] unless `force`, else a
/// fresh ask. A fresh answer is kept for the report and pushed to every
/// window, so the status bar picks it up too.
async fn grok_read(
    db: &AppDatabase,
    data_dir: &Path,
    emitter: &EventEmitter,
    force: bool,
) -> GrokUsageRead {
    if !force {
        if let Some(read) = cached_grok() {
            return read;
        }
    }
    let _asking = GROK_ASKING.lock().await;
    // Whoever held the lock may have just asked.
    if !force {
        if let Some(read) = cached_grok() {
            return read;
        }
    }
    let read = ask_grok_now(db, data_dir).await;
    if let Some(snapshot) = read.snapshot.clone() {
        observe_grok_snapshot(emitter, snapshot);
    }
    remember_grok(&read);
    read
}

// ─── Mistral Vibe ───────────────────────────────────────────────────────

static VIBE_CACHE: std::sync::Mutex<Option<(Instant, MistralVibeUsageRead)>> =
    std::sync::Mutex::new(None);
/// One ask at a time: a page opened in two windows asks once.
static VIBE_ASKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn cached_vibe() -> Option<MistralVibeUsageRead> {
    VIBE_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .as_ref()
        .filter(|(at, _)| at.elapsed() < VIBE_TTL)
        .map(|(_, read)| read.clone())
}

/// The read one answer comes to. Vibe's own `/usage` wording for an account
/// without an allowance.
pub(crate) fn vibe_read_of(
    answer: Result<vibe::VibeAnswer, vibe::AskError>,
    checked_at: i64,
) -> MistralVibeUsageRead {
    let answer = match answer {
        Ok(answer) => answer,
        Err(vibe::AskError::NotStarted(m)) => {
            return MistralVibeUsageRead::without_numbers(
                ProviderReadState::NotInstalled,
                Some(m),
                checked_at,
            )
        }
        Err(vibe::AskError::Failed(m)) => {
            return MistralVibeUsageRead::without_numbers(
                ProviderReadState::Failed,
                Some(m),
                checked_at,
            )
        }
    };
    if !answer.auth.authenticated {
        return MistralVibeUsageRead::without_numbers(
            ProviderReadState::NotSignedIn,
            Some(format!(
                "Mistral Vibe isn't signed in. Run `{}` in a terminal on this machine.",
                vibe::SIGN_IN_COMMAND
            )),
            checked_at,
        );
    }
    let allowance = match answer.allowance {
        Some(Ok(allowance)) => allowance,
        Some(Err(message)) => {
            return MistralVibeUsageRead::without_numbers(
                ProviderReadState::Failed,
                Some(message),
                checked_at,
            )
        }
        None => {
            return MistralVibeUsageRead::without_numbers(
                ProviderReadState::Failed,
                None,
                checked_at,
            )
        }
    };
    let (state, message) = if allowance.used_percent.is_some() {
        (ProviderReadState::Ok, None)
    } else if matches!(
        allowance.account_status.as_deref(),
        Some("unauthorized" | "missing_key")
    ) {
        (
            ProviderReadState::NotSignedIn,
            Some("Mistral refused Vibe's sign-in. Run `vibe --setup` again.".to_string()),
        )
    } else {
        match allowance.plan_kind.as_deref() {
            Some("api") => (
                ProviderReadState::Unsupported,
                Some(
                    "Vibe is signed in with an API key billed per use, so there is no Vibe \
                     allowance. Sign in with your Mistral account (`vibe --setup`) to use it."
                        .to_string(),
                ),
            ),
            Some("mistral_code") => (
                ProviderReadState::Unsupported,
                Some("Codestral keys have no Vibe allowance.".to_string()),
            ),
            _ if [&allowance.plan_name, &allowance.plan_title]
                .iter()
                .any(|v| v.as_deref().is_some_and(|v| v.eq_ignore_ascii_case("team"))) =>
            {
                (
                    ProviderReadState::TeamManaged,
                    Some("Your admin can see the Team plan's usage.".to_string()),
                )
            }
            _ => (
                ProviderReadState::Failed,
                Some("Mistral didn't report the Vibe allowance this time.".to_string()),
            ),
        }
    };
    MistralVibeUsageRead {
        state,
        message,
        checked_at,
        allowance: Some(allowance),
    }
}

async fn ask_vibe_now(db: &AppDatabase) -> MistralVibeUsageRead {
    let checked_at = now_secs();
    let Some(program) = crate::commands::acp::resolve_system_agent_binary_for(
        AgentType::MistralVibe,
        vibe::ACP_CMD,
    ) else {
        return MistralVibeUsageRead::without_numbers(
            ProviderReadState::NotInstalled,
            None,
            checked_at,
        );
    };
    if let Some(version) =
        crate::commands::acp::system_probed_version(AgentType::MistralVibe, &program, None).await
    {
        if vibe::meets_minimum(&version) == Some(false) {
            return MistralVibeUsageRead::without_numbers(
                ProviderReadState::Unsupported,
                Some(vibe::outdated_message(&version)),
                checked_at,
            );
        }
    }
    let scratch = match vibe::scratch_cwd() {
        Ok(dir) => dir,
        Err(e) => {
            return MistralVibeUsageRead::without_numbers(
                ProviderReadState::Failed,
                Some(e.to_string()),
                checked_at,
            )
        }
    };
    let env = vibe::launch_env(db).await;
    vibe_read_of(
        vibe::ask(&program, &env, scratch.path(), true).await,
        checked_at,
    )
}

/// Mistral Vibe's read: the cached one within [`VIBE_TTL`] unless `force`.
async fn vibe_read(db: &AppDatabase, force: bool) -> MistralVibeUsageRead {
    if !force {
        if let Some(read) = cached_vibe() {
            return read;
        }
    }
    let _asking = VIBE_ASKING.lock().await;
    if !force {
        if let Some(read) = cached_vibe() {
            return read;
        }
    }
    let read = ask_vibe_now(db).await;
    *VIBE_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some((Instant::now(), read.clone()));
    read
}

// ─── Antigravity ────────────────────────────────────────────────────────

static ANTIGRAVITY_CACHE: std::sync::Mutex<Option<(Instant, AntigravityQuotaRead)>> =
    std::sync::Mutex::new(None);
/// One ask at a time: the page and a session opening together ask once.
static ANTIGRAVITY_ASKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Whether a caller may start the CLI.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AntigravityAsk {
    /// Only the last answer, however old; never start the CLI.
    CachedOnly,
    /// The last answer while it stands, else a new ask.
    IfStale,
}

/// How long `read` stands before an ask may replace it.
pub(crate) fn antigravity_stands_for(read: &AntigravityQuotaRead) -> Duration {
    if read.state == AntigravityReadState::Ok {
        ANTIGRAVITY_TTL
    } else {
        ANTIGRAVITY_RETRY_AFTER
    }
}

/// Whether to start the CLI, given the last answer and its age.
pub(crate) fn antigravity_should_ask(
    cached: Option<(Duration, &AntigravityQuotaRead)>,
    ask: AntigravityAsk,
) -> bool {
    match (ask, cached) {
        (AntigravityAsk::CachedOnly, _) => false,
        (AntigravityAsk::IfStale, None) => true,
        (AntigravityAsk::IfStale, Some((age, read))) => age >= antigravity_stands_for(read),
    }
}

fn cached_antigravity() -> Option<(Duration, AntigravityQuotaRead)> {
    ANTIGRAVITY_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .as_ref()
        .map(|(at, read)| (at.elapsed(), read.clone()))
}

/// One ask of the CLI a session would launch, with a session's environment.
async fn ask_antigravity_now(db: &AppDatabase) -> AntigravityQuotaRead {
    let checked_at = now_secs();
    let meta = crate::acp::registry::get_agent_meta(AgentType::Antigravity);
    let cmd = match meta.distribution {
        crate::acp::registry::AgentDistribution::Binary { cmd, .. }
        | crate::acp::registry::AgentDistribution::System { cmd, .. } => cmd,
        _ => "agy",
    };
    let program =
        match crate::commands::acp::resolve_launchable_binary_for(AgentType::Antigravity, cmd) {
            Ok(Some(program)) => program,
            _ => {
                return AntigravityQuotaRead::without_numbers(
                    AntigravityReadState::NotInstalled,
                    None,
                    checked_at,
                )
            }
        };
    let runtime_env = match crate::commands::acp::antigravity_runtime_env(db).await {
        Ok(env) => env,
        Err(e) => {
            return AntigravityQuotaRead::without_numbers(
                AntigravityReadState::Failed,
                Some(e.to_string()),
                checked_at,
            )
        }
    };
    let env = crate::acp::connection::antigravity_launch_env(&runtime_env);
    let cwd = dirs::home_dir().unwrap_or_else(std::env::temp_dir);
    let run = antigravity::run_usage(&program, &env, &cwd).await;
    antigravity::read_run(&run, checked_at)
}

/// Antigravity's read under `ask`'s rule. `None` only for
/// [`AntigravityAsk::CachedOnly`] before any ask.
pub(crate) async fn antigravity_read(
    db: &AppDatabase,
    ask: AntigravityAsk,
) -> Option<AntigravityQuotaRead> {
    let cached = cached_antigravity();
    if !antigravity_should_ask(cached.as_ref().map(|(age, r)| (*age, r)), ask) {
        return cached.map(|(_, read)| read);
    }
    let _asking = ANTIGRAVITY_ASKING.lock().await;
    // Whoever held the lock may have just asked.
    let cached = cached_antigravity();
    if !antigravity_should_ask(cached.as_ref().map(|(age, r)| (*age, r)), ask) {
        return cached.map(|(_, read)| read);
    }
    let read = ask_antigravity_now(db).await;
    *ANTIGRAVITY_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some((Instant::now(), read.clone()));
    Some(read)
}

/// The rows for agents with no limits to read: every agent with turn facts
/// in the window except the ones the page reads, largest first.
pub(crate) fn unreported_rows(
    rows: Vec<accounts_service::AgentRecentUsage>,
) -> Vec<UnreportedAgentUsage> {
    rows.into_iter()
        .filter(|r| !REPORTED_AGENTS.contains(&r.agent_type.as_str()))
        .filter(|r| r.tokens > 0)
        .map(|r| UnreportedAgentUsage {
            agent_type: r.agent_type,
            tokens_7d: r.recent_tokens.max(0) as u64,
            tokens_30d: r.tokens.max(0) as u64,
            sessions_30d: r.conversations.max(0) as u64,
            last_used_at: crate::commands::token_usage_accounts::assemble::parse_stored_time(
                r.last_at.as_deref(),
            )
            .map(|t| t.timestamp()),
        })
        .collect()
}

pub async fn get_provider_usage_core(
    db: &AppDatabase,
    data_dir: &Path,
    emitter: &EventEmitter,
    force: bool,
) -> Result<ProviderUsageReport, AppCommandError> {
    let now = Utc::now();
    let (grok, antigravity, mistral, mistral_vibe, rows) = tokio::join!(
        grok_read(db, data_dir, emitter, force),
        antigravity_read(db, AntigravityAsk::IfStale),
        mistral::mistral_read(db, force),
        vibe_read(db, force),
        accounts_service::agent_recent_usage(
            &db.conn,
            now - chrono::Duration::days(UNREPORTED_DAYS),
            now - chrono::Duration::days(UNREPORTED_RECENT_DAYS),
        )
    );
    let mut antigravity = antigravity.unwrap_or_else(|| {
        AntigravityQuotaRead::without_numbers(AntigravityReadState::Failed, None, now_secs())
    });
    antigravity.agent_enabled =
        agent_setting_service::get_by_agent_type(&db.conn, AgentType::Antigravity)
            .await
            .ok()
            .flatten()
            .is_some_and(|row| row.enabled);
    let mut unreported = unreported_rows(rows.map_err(AppCommandError::from)?);
    // Antigravity has its own card once its CLI is here.
    if antigravity.state != AntigravityReadState::NotInstalled {
        unreported.retain(|row| row.agent_type != "antigravity");
    }
    // So does Mistral Vibe.
    if mistral_vibe.state != ProviderReadState::NotInstalled {
        unreported.retain(|row| row.agent_type != "mistral_vibe");
    }
    Ok(ProviderUsageReport {
        grok,
        antigravity,
        mistral,
        mistral_vibe,
        unreported,
    })
}

/// Antigravity's last answer for a session's composer: `ask` lets it start
/// the CLI when that answer no longer stands ([`ANTIGRAVITY_TTL`]); without
/// it nothing is started. `None` before any ask.
pub async fn get_antigravity_quota_core(
    db: &AppDatabase,
    ask: bool,
) -> Option<AntigravityQuotaRead> {
    antigravity_read(
        db,
        if ask {
            AntigravityAsk::IfStale
        } else {
            AntigravityAsk::CachedOnly
        },
    )
    .await
}

/// Save the Mistral plan's credits and billing day, and count again.
pub async fn set_mistral_plan_settings_core(
    db: &AppDatabase,
    settings: MistralPlanSettings,
) -> Result<MistralPlanRead, AppCommandError> {
    mistral::save_settings(db, settings).await?;
    mistral::forget_cached();
    Ok(mistral::mistral_read(db, false).await)
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_provider_usage(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    force: Option<bool>,
) -> Result<ProviderUsageReport, AppCommandError> {
    use tauri::Manager;
    let data_dir = app
        .path()
        .app_data_dir()
        .map(|p| crate::paths::resolve_effective_data_dir(&p))
        .map_err(|e| AppCommandError::io_error(e.to_string()))?;
    get_provider_usage_core(
        &db,
        &data_dir,
        &EventEmitter::from_app(&app),
        force.unwrap_or(false),
    )
    .await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_antigravity_quota(
    db: tauri::State<'_, AppDatabase>,
    ask: Option<bool>,
) -> Result<Option<AntigravityQuotaRead>, AppCommandError> {
    Ok(get_antigravity_quota_core(&db, ask.unwrap_or(false)).await)
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn set_mistral_plan_settings(
    db: tauri::State<'_, AppDatabase>,
    settings: MistralPlanSettings,
) -> Result<MistralPlanRead, AppCommandError> {
    set_mistral_plan_settings_core(&db, settings).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::service::token_usage_service::{self as usage_service, UsageFact};
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use chrono::DateTime;

    fn fact(key: &str, at: DateTime<Utc>, tokens: i64) -> UsageFact {
        UsageFact {
            turn_key: key.into(),
            occurred_at: at,
            model: None,
            input_tokens: tokens,
            output_tokens: 0,
            cache_creation_tokens: 0,
            cache_read_tokens: 0,
            duration_ms: 0,
        }
    }

    #[tokio::test]
    async fn unreported_agents_are_the_ones_used_lately_without_a_reading() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/w").await;
        let now = Utc::now();
        let pi = seed_conversation(&db, folder, AgentType::Pi).await;
        let pi_old = seed_conversation(&db, folder, AgentType::Pi).await;
        let gemini = seed_conversation(&db, folder, AgentType::Gemini).await;
        let grok = seed_conversation(&db, folder, AgentType::Grok).await;
        let claude = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        let write = |id: i32, facts: Vec<UsageFact>| {
            let conn = db.conn.clone();
            async move {
                usage_service::replace_conversation_facts(&conn, id, Utc::now(), &facts)
                    .await
                    .unwrap();
            }
        };
        write(
            pi,
            vec![
                fact("a", now - chrono::Duration::days(2), 1_000),
                fact("b", now - chrono::Duration::days(20), 500),
            ],
        )
        .await;
        // Outside the 30 days: not counted at all.
        write(
            pi_old,
            vec![fact("c", now - chrono::Duration::days(45), 9_999)],
        )
        .await;
        write(
            gemini,
            vec![fact("d", now - chrono::Duration::days(10), 300)],
        )
        .await;
        write(
            grok,
            vec![fact("e", now - chrono::Duration::days(1), 50_000)],
        )
        .await;
        write(
            claude,
            vec![fact("f", now - chrono::Duration::days(1), 70_000)],
        )
        .await;

        let rows = accounts_service::agent_recent_usage(
            &db.conn,
            now - chrono::Duration::days(UNREPORTED_DAYS),
            now - chrono::Duration::days(UNREPORTED_RECENT_DAYS),
        )
        .await
        .unwrap();
        let unreported = unreported_rows(rows);
        assert_eq!(
            unreported
                .iter()
                .map(|u| u.agent_type.as_str())
                .collect::<Vec<_>>(),
            ["pi", "gemini"]
        );
        let pi_row = &unreported[0];
        assert_eq!(pi_row.tokens_7d, 1_000);
        assert_eq!(pi_row.tokens_30d, 1_500);
        assert_eq!(pi_row.sessions_30d, 1);
        let last = pi_row.last_used_at.expect("last used");
        assert!((last - (now - chrono::Duration::days(2)).timestamp()).abs() <= 1);
        let gemini_row = &unreported[1];
        assert_eq!(gemini_row.tokens_7d, 0);
        assert_eq!(gemini_row.tokens_30d, 300);
    }

    #[test]
    fn a_read_says_why_it_has_no_numbers() {
        let read = grok_read_of(Err(GrokReadError::Unsupported), 7);
        assert_eq!(read.state, ProviderReadState::Unsupported);
        assert_eq!(read.checked_at, 7);
        assert!(read.snapshot.is_none());
        let read = grok_read_of(Err(GrokReadError::NotSignedIn("sign in".into())), 7);
        assert_eq!(read.state, ProviderReadState::NotSignedIn);
        assert_eq!(read.message.as_deref(), Some("sign in"));
    }

    #[test]
    fn mistral_vibe_reads_come_to_the_states_the_card_shows() {
        use crate::acp::mistral_vibe::{AskError, VibeAnswer, VibeAuthStatus};
        let signed_in = |allowance: Option<Result<VibeAllowance, String>>| {
            Ok(VibeAnswer {
                version: Some("3.2.4".into()),
                auth: VibeAuthStatus {
                    authenticated: true,
                    state: "cli_oidc".into(),
                    config_error: None,
                },
                allowance,
            })
        };
        let account = |plan: &str, used: Option<f64>| VibeAllowance {
            account_status: Some("ready".into()),
            plan_kind: Some(plan.into()),
            plan_name: Some("PRO".into()),
            plan_title: Some("Pro".into()),
            used_percent: used,
            resets_at: Some(10),
            payg_enabled: false,
        };

        let ok = vibe_read_of(signed_in(Some(Ok(account("chat", Some(40.0))))), 7);
        assert_eq!(ok.state, ProviderReadState::Ok);
        assert_eq!(ok.allowance.unwrap().used_percent, Some(40.0));

        let api = vibe_read_of(signed_in(Some(Ok(account("api", None)))), 7);
        assert_eq!(api.state, ProviderReadState::Unsupported);
        assert!(api.message.unwrap().contains("API key"));
        assert!(api.allowance.is_some(), "the plan still shows");

        let out = vibe_read_of(
            Ok(VibeAnswer {
                version: None,
                auth: VibeAuthStatus {
                    authenticated: false,
                    state: "signed_out".into(),
                    config_error: None,
                },
                allowance: None,
            }),
            7,
        );
        assert_eq!(out.state, ProviderReadState::NotSignedIn);
        assert!(out.message.unwrap().contains("vibe --setup"));

        let failed = vibe_read_of(signed_in(Some(Err("whoami failed".into()))), 7);
        assert_eq!(failed.state, ProviderReadState::Failed);
        assert_eq!(failed.message.as_deref(), Some("whoami failed"));

        let missing = vibe_read_of(Err(AskError::NotStarted("no".into())), 7);
        assert_eq!(missing.state, ProviderReadState::NotInstalled);
    }

    #[test]
    fn the_report_serializes_in_the_shape_the_frontend_reads() {
        let snapshot = grok::snapshot_from_billing(
            &serde_json::json!({"config": {"creditUsagePercent": 25.0}}),
            3,
        )
        .unwrap();
        let start = Utc::now();
        let mut value = serde_json::to_value(ProviderUsageReport {
            grok: grok_read_of(Ok(snapshot), 3),
            antigravity: AntigravityQuotaRead::without_numbers(
                AntigravityReadState::NotSignedIn,
                Some("Please sign in".into()),
                3,
            ),
            mistral: mistral::summarize(
                &[],
                MistralPlanSettings::default(),
                false,
                start - chrono::Duration::days(60),
                start - chrono::Duration::days(30),
                start,
                3,
            ),
            mistral_vibe: MistralVibeUsageRead::without_numbers(
                ProviderReadState::NotInstalled,
                None,
                3,
            ),
            unreported: vec![UnreportedAgentUsage {
                agent_type: "pi".into(),
                tokens_7d: 1,
                tokens_30d: 2,
                sessions_30d: 1,
                last_used_at: Some(4),
            }],
        })
        .unwrap();
        assert_eq!(
            value["antigravity"],
            serde_json::json!({
                "state": "not_signed_in",
                "message": "Please sign in",
                "checked_at": 3,
                "groups": [],
                "raw_lines": [],
                "command": "agy usage --output-format json",
                "agent_enabled": false,
            })
        );
        assert_eq!(value["mistral"]["status"], "ok");
        assert_eq!(
            value["mistral_vibe"],
            serde_json::json!({
                "state": "not_installed",
                "message": null,
                "checked_at": 3,
                "allowance": null,
            })
        );
        let object = value.as_object_mut().unwrap();
        object.remove("antigravity");
        object.remove("mistral");
        object.remove("mistral_vibe");
        assert_eq!(
            value,
            serde_json::json!({
                "grok": {
                    "state": "ok",
                    "message": null,
                    "checked_at": 3,
                    "snapshot": {
                        "agent": "grok",
                        "windows": [{
                            "id": "period",
                            "kind": "other",
                            "label": "",
                            "used_percent": 25.0,
                            "resets_at": null,
                            "window_minutes": null,
                            "observed_at": 3,
                        }],
                        "plan_label": null,
                        "status": "ok",
                        "observed_at": 3,
                        "source": "asked",
                    },
                },
                "unreported": [{
                    "agent_type": "pi",
                    "tokens_7d": 1,
                    "tokens_30d": 2,
                    "sessions_30d": 1,
                    "last_used_at": 4,
                }],
            })
        );
    }

    #[test]
    fn antigravity_is_asked_at_most_every_ten_minutes() {
        let ok = AntigravityQuotaRead::without_numbers(AntigravityReadState::Ok, None, 0);
        let signed_out =
            AntigravityQuotaRead::without_numbers(AntigravityReadState::NotSignedIn, None, 0);
        let minutes = |m: u64| Duration::from_secs(m * 60);
        use AntigravityAsk::*;
        // Nothing yet: the page asks, a cached-only read doesn't.
        assert!(antigravity_should_ask(None, IfStale));
        assert!(!antigravity_should_ask(None, CachedOnly));
        // An answer stands ten minutes, whoever asks.
        assert!(!antigravity_should_ask(Some((minutes(9), &ok)), IfStale));
        assert!(antigravity_should_ask(Some((minutes(10), &ok)), IfStale));
        assert!(!antigravity_should_ask(
            Some((minutes(60), &ok)),
            CachedOnly
        ));
        // One without numbers is asked again after a minute.
        assert!(!antigravity_should_ask(
            Some((Duration::from_secs(30), &signed_out)),
            IfStale
        ));
        assert!(antigravity_should_ask(
            Some((minutes(1), &signed_out)),
            IfStale
        ));
    }
}
