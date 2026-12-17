//! Mistral Vibe (`vibe-acp`): the parts of its install, sign-in and billing
//! codeg relies on. Verified against mistral-vibe 3.2.4.
//!
//! * **Install.** The PyPI package `mistral-vibe`, installed with
//!   `uv tool install mistral-vibe` (Python 3.12+), puts `vibe`, `vibe-acp`
//!   and `vibe-app-server` in uv's tool bin directory (`~/.local/bin`). codeg
//!   launches that `vibe-acp`, the same install the user's terminal runs, and
//!   installs or upgrades it through uv ([`uv_tool_args`]). Below
//!   [`MIN_VERSION`] the connect gate refuses with an upgrade message.
//! * **Sign-in** is Vibe's own: `vibe --setup` in a terminal (browser sign-in
//!   to Mistral, or a key it stores in the OS keyring / `~/.vibe/.env`).
//!   `vibe-acp` answers an extension method, `_auth/status`, without a session
//!   (`{"authenticated": false, "authState": "signed_out", …}`), and a
//!   signed-out `session/new` fails with `-32000 "Sign in to Mistral to
//!   continue."` (ACP `authRequired`), which codeg already reports as "sign in
//!   from Settings". It also offers ACP `authenticate` methods (`browser-auth`,
//!   and a terminal method on request); codeg calls none of them.
//! * **Billing.** Since Mistral's 2026-12-01 change, a `MISTRAL_API_KEY` in
//!   the environment bills turns to the API allowance, while Vibe's own login
//!   draws on the Vibe allowance. So every launch strips the Mistral key
//!   variables from the child's environment ([`scrub_env`],
//!   [`apply_scrubbed_env`]) and codeg never injects a key.
//! * **Allowance.** `_account/read {sessionId}` returns the account Vibe's own
//!   `/usage` screen draws: `plan.kind` (`chat` is a Vibe plan, `api` a key
//!   billed per use), and `budget.usage_percentage` (0-100) / `reset_at` /
//!   `payg_enabled` from Mistral's billing API. Reading it opens an empty
//!   session but runs no model, so it spends nothing ([`ask`]).
//! * **Models.** Choosing a model or thinking level over ACP writes the shared
//!   `~/.vibe/config.toml` (`active_model`), so it changes the CLI's default
//!   too; modes (approval policies) are per session.

use std::path::{Path, PathBuf};
use std::time::Duration;

use chrono::{DateTime, NaiveDateTime};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::commands::plan_usage::grok::{AcpPipe, RpcError};

/// The ACP server's command (uv's tool bin directory, `~/.local/bin`).
pub(crate) const ACP_CMD: &str = "vibe-acp";
/// The PyPI package uv installs and upgrades.
pub(crate) const UV_PACKAGE: &str = "mistral-vibe";
/// The oldest Vibe codeg launches: 3.2.0 is the first release whose
/// `vibe-acp` sessions are served on the Vibe allowance and that answers
/// `_auth/status` and `_account/read`.
pub(crate) const MIN_VERSION: &str = "3.2.0";
/// Mistral's guide to running Vibe from another client.
pub(crate) const INSTALL_URL: &str = "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides";
/// What the user runs, in a terminal on the machine codeg runs on, to sign in.
pub(crate) const SIGN_IN_COMMAND: &str = "vibe --setup";
/// The key Vibe reads for Mistral's own API. Removed even when codeg's own
/// environment lacks it, so nothing an agent setting adds can bring it back.
const API_KEY_VAR: &str = "MISTRAL_API_KEY";

/// Whether `name` is a variable that can hand Vibe a Mistral API key:
/// `MISTRAL_API_KEY`, and any other `MISTRAL_*` variable naming a key, token
/// or secret (`MISTRAL_API_KEY_ENV` picks the variable the key is read from).
/// `MISTRAL_PROJECT_ID` and `MISTRAL_VIBE_SESSION_ROOT` are not credentials
/// and pass through.
pub(crate) fn is_api_key_var(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    upper == API_KEY_VAR
        || (upper.starts_with("MISTRAL_")
            && ["KEY", "TOKEN", "SECRET", "PASSWORD", "CREDENTIAL"]
                .iter()
                .any(|word| upper.contains(word)))
}

/// The names in codeg's own environment, which a launched child inherits.
pub(crate) fn inherited_var_names() -> Vec<String> {
    std::env::vars_os()
        .filter_map(|(key, _)| key.into_string().ok())
        .collect()
}

/// Blank every Mistral key variable in a launch environment, adding a blank
/// entry for each one the child would otherwise inherit from `inherited`
/// (and for `MISTRAL_API_KEY` always). The spawn layer `env_remove`s a
/// variable whose value is empty (`acp::agent_process`), so none reaches
/// `vibe-acp`, whatever codeg's environment or the agent's settings hold.
pub(crate) fn scrub_env(env: &mut Vec<(String, String)>, inherited: &[String]) {
    for (key, value) in env.iter_mut() {
        if is_api_key_var(key) {
            value.clear();
        }
    }
    let wanted = inherited
        .iter()
        .map(String::as_str)
        .filter(|key| is_api_key_var(key))
        .chain(std::iter::once(API_KEY_VAR));
    for key in wanted {
        if !env.iter().any(|(k, _)| k.eq_ignore_ascii_case(key)) {
            env.push((key.to_string(), String::new()));
        }
    }
}

/// [`scrub_env`] for a command codeg spawns itself (the sign-in and
/// allowance reads): apply `env` the way the spawn layer does, then remove
/// every Mistral key variable.
pub(crate) fn apply_scrubbed_env(command: &mut tokio::process::Command, env: &[(String, String)]) {
    let mut env = env.to_vec();
    scrub_env(&mut env, &inherited_var_names());
    for (key, value) in &env {
        if value.is_empty() {
            command.env_remove(key);
        } else {
            command.env(key, value);
        }
    }
}

/// `(major, minor, patch)` of a version string such as `3.2.4` or
/// `vibe-acp 3.2.4`.
fn parse_version(raw: &str) -> Option<(u32, u32, u32)> {
    raw.split_whitespace()
        .find_map(crate::acp::preflight::parse_node_version)
}

/// Whether `version` is at least [`MIN_VERSION`]; `None` when it does not
/// parse (an unknown version is not refused).
pub(crate) fn meets_minimum(version: &str) -> Option<bool> {
    let current = parse_version(version)?;
    let minimum = parse_version(MIN_VERSION)?;
    Some(current >= minimum)
}

/// The refusal for an install older than [`MIN_VERSION`].
pub(crate) fn outdated_message(version: &str) -> String {
    format!(
        "Mistral Vibe {version} is older than {MIN_VERSION}, the first version whose sessions \
         run on the Vibe allowance. Upgrade it in Settings → Agents → Mistral Vibe \
         (it runs `uv tool upgrade {UV_PACKAGE}`), then reopen this conversation."
    )
}

/// The `uv` arguments that install Vibe, or upgrade the install that is
/// there. uv picks a Python that satisfies the package (3.12+), downloading a
/// managed one when the machine has none.
pub(crate) fn uv_tool_args(installed: bool) -> [&'static str; 3] {
    if installed {
        ["tool", "upgrade", UV_PACKAGE]
    } else {
        ["tool", "install", UV_PACKAGE]
    }
}

/// The `uv` binary: PATH (the user's own), then codeg's managed uv, then the
/// installer's usual directories. A desktop app's PATH often lacks the last
/// two.
pub(crate) fn resolve_uv() -> Option<PathBuf> {
    if let Some(path) = crate::commands::acp::resolve_command_on_path("uv") {
        return Some(path);
    }
    if let Some(path) = crate::acp::binary_cache::find_cached_uv_tool("uv") {
        return Some(path);
    }
    let exe = if cfg!(windows) { "uv.exe" } else { "uv" };
    let home = dirs::home_dir()?;
    [
        home.join(".local").join("bin"),
        home.join(".cargo").join("bin"),
    ]
    .into_iter()
    .map(|dir| dir.join(exe))
    .find(|candidate| candidate.is_file())
}

/// Codeg's MCP assignments for Vibe, forwarded over ACP `session/new` and
/// `session/load`. Vibe also loads the servers in its own config; this file
/// is codeg's and never Vibe's.
pub(crate) fn mcp_json_path() -> PathBuf {
    crate::paths::codeg_acp_transcripts_root()
        .with_file_name("mcp")
        .join("mistral_vibe.json")
}

/// What the picker says under Vibe's model and thinking selectors: in 3.2.x
/// a pick is not per session but saved to Vibe's shared config.
pub(crate) const SHARED_CONFIG_NOTE: &str =
    "Saved to Vibe's shared ~/.vibe/config.toml: also changes the default for the vibe CLI \
     and new Vibe sessions.";

/// Give Vibe's model and thinking selectors [`SHARED_CONFIG_NOTE`] as their
/// description (vibe-acp sends none), so the picker says a pick is global.
pub(crate) fn note_shared_config(options: &mut [crate::acp::types::SessionConfigOptionInfo]) {
    for option in options.iter_mut() {
        let shared = matches!(option.category.as_deref(), Some("model" | "thought_level"))
            || matches!(option.id.as_str(), "model" | "thinking");
        if shared && option.description.as_deref().is_none_or(str::is_empty) {
            option.description = Some(SHARED_CONFIG_NOTE.to_string());
        }
    }
}

// ─── Asking vibe-acp ────────────────────────────────────────────────────

/// How long `vibe-acp` gets to start and answer `initialize` (it imports a
/// large Python tree; 2 s warm on an M1).
const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(45);
/// `_auth/status` reads local files only.
const AUTH_STATUS_TIMEOUT: Duration = Duration::from_secs(15);
/// An empty session: Vibe loads its config, tools and MCP servers.
const SESSION_NEW_TIMEOUT: Duration = Duration::from_secs(60);
/// The account read waits on Mistral's whoami and billing endpoints.
const ACCOUNT_TIMEOUT: Duration = Duration::from_secs(20);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a closed `vibe-acp` gets to exit before it is killed.
const EXIT_GRACE: Duration = Duration::from_secs(3);

/// `_auth/status`: whether Vibe has a credential it can use.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VibeAuthStatus {
    pub authenticated: bool,
    /// Vibe's own word for where the credential is (`signed_out`,
    /// `cli_oidc`, `os_keyring`, `vibe_home_env_file`, …).
    pub state: String,
    /// Why Vibe's config is degraded, when it is.
    pub config_error: Option<String>,
}

/// The Vibe allowance, from `_account/read`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VibeAllowance {
    /// Vibe's account status (`ready`, `missing_key`, `unauthorized`,
    /// `unavailable`).
    pub account_status: Option<String>,
    /// `chat` (a Vibe plan), `api` (a key billed per use) or `mistral_code`.
    pub plan_kind: Option<String>,
    pub plan_name: Option<String>,
    pub plan_title: Option<String>,
    /// Share of the month's Vibe allowance used, 0-100 (past 100 with
    /// pay-as-you-go on). `None` when Mistral reported no allowance.
    pub used_percent: Option<f64>,
    /// Epoch seconds the allowance resets.
    pub resets_at: Option<i64>,
    /// Usage past 100% is billed instead of paused.
    pub payg_enabled: bool,
}

impl VibeAllowance {
    /// Whether turns draw on a Vibe plan's allowance: a `chat` plan with a
    /// reported allowance. `false` for a key billed per use.
    pub fn on_vibe_allowance(&self) -> bool {
        self.plan_kind.as_deref() == Some("chat") && self.used_percent.is_some()
    }
}

fn str_field<'a>(object: &'a Value, camel: &str, snake: &str) -> Option<&'a str> {
    object
        .get(camel)
        .or_else(|| object.get(snake))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub(crate) fn auth_status_from(result: &Value) -> VibeAuthStatus {
    VibeAuthStatus {
        authenticated: result
            .get("authenticated")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        state: str_field(result, "authState", "auth_state")
            .unwrap_or("unknown")
            .to_string(),
        config_error: str_field(result, "configError", "config_error").map(str::to_string),
    }
}

/// An ISO 8601 time, with or without an offset (one without is UTC).
fn epoch_of(raw: &str) -> Option<i64> {
    let raw = raw.trim();
    DateTime::parse_from_rfc3339(raw)
        .map(|t| t.timestamp())
        .ok()
        .or_else(|| {
            NaiveDateTime::parse_from_str(raw, "%Y-%m-%dT%H:%M:%S%.f")
                .ok()
                .map(|t| t.and_utc().timestamp())
        })
        .or_else(|| {
            chrono::NaiveDate::parse_from_str(raw, "%Y-%m-%d")
                .ok()
                .and_then(|d| d.and_hms_opt(0, 0, 0))
                .map(|t| t.and_utc().timestamp())
        })
}

/// The allowance one `_account/read` answer describes (the account itself,
/// or wrapped as `{"account": …}`).
pub(crate) fn allowance_from_account(result: &Value) -> VibeAllowance {
    let account = result
        .get("account")
        .filter(|a| a.is_object())
        .unwrap_or(result);
    let plan = account.get("plan").filter(|p| p.is_object());
    let budget = account.get("budget").filter(|b| b.is_object());
    let used_percent = budget
        .and_then(|b| {
            b.get("usagePercentage")
                .or_else(|| b.get("usage_percentage"))
        })
        .and_then(Value::as_f64)
        .filter(|p| p.is_finite())
        .map(|p| p.max(0.0));
    VibeAllowance {
        account_status: str_field(account, "status", "status").map(str::to_string),
        plan_kind: plan
            .and_then(|p| str_field(p, "kind", "kind"))
            .map(str::to_ascii_lowercase),
        plan_name: plan
            .and_then(|p| str_field(p, "name", "name"))
            .map(str::to_string),
        plan_title: plan
            .and_then(|p| str_field(p, "title", "title"))
            .map(str::to_string),
        used_percent,
        resets_at: budget
            .and_then(|b| str_field(b, "resetAt", "reset_at"))
            .and_then(epoch_of),
        payg_enabled: budget
            .and_then(|b| b.get("paygEnabled").or_else(|| b.get("payg_enabled")))
            .and_then(Value::as_bool)
            .unwrap_or(false),
    }
}

/// Why an ask came back without an answer.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum AskError {
    /// `vibe-acp` could not be started.
    NotStarted(String),
    /// It started but did not answer.
    Failed(String),
}

impl AskError {
    pub(crate) fn message(&self) -> &str {
        match self {
            AskError::NotStarted(m) | AskError::Failed(m) => m,
        }
    }
}

fn rpc_message(error: &RpcError) -> String {
    match error {
        RpcError::Server { message, .. } => message.clone(),
        RpcError::Timeout => "Mistral Vibe didn't answer in time.".into(),
        RpcError::Closed => "Mistral Vibe stopped before it answered.".into(),
        RpcError::Io(e) => e.clone(),
    }
}

/// What one ask learned.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct VibeAnswer {
    /// `agentInfo.version` from `initialize`.
    pub version: Option<String>,
    pub auth: VibeAuthStatus,
    /// Only when asked for and signed in; `Err` carries Vibe's own words.
    pub allowance: Option<Result<VibeAllowance, String>>,
}

/// The `initialize` this client sends: no client tools, and the opt-in that
/// lets `_auth/status` name a browser (OIDC) sign-in as such.
fn initialize_params() -> Value {
    json!({
        "protocolVersion": 1,
        "clientCapabilities": {
            "fs": { "readTextFile": false, "writeTextFile": false },
            "terminal": false,
            "_meta": { "auth-status-cli-oidc": true },
        },
        "clientInfo": { "name": "codeg", "version": env!("CARGO_PKG_VERSION") },
    })
}

/// Talk to a started `vibe-acp`: `initialize`, `_auth/status`, and with
/// `account`, when signed in, an empty session in `cwd`, `_account/read` and
/// `session/close`. No prompt is sent, so nothing is billed.
pub(crate) async fn converse<R, W>(
    pipe: &mut AcpPipe<R, W>,
    cwd: &Path,
    account: bool,
) -> Result<VibeAnswer, AskError>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let init = pipe
        .request("initialize", initialize_params(), INITIALIZE_TIMEOUT)
        .await
        .map_err(|e| AskError::Failed(rpc_message(&e)))?;
    let version = init
        .get("agentInfo")
        .and_then(|info| info.get("version"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let status = pipe
        .request("_auth/status", json!({}), AUTH_STATUS_TIMEOUT)
        .await
        .map_err(|e| AskError::Failed(rpc_message(&e)))?;
    let auth = auth_status_from(&status);
    let allowance = if account && auth.authenticated {
        Some(read_allowance(pipe, cwd).await)
    } else {
        None
    };
    Ok(VibeAnswer {
        version,
        auth,
        allowance,
    })
}

async fn read_allowance<R, W>(pipe: &mut AcpPipe<R, W>, cwd: &Path) -> Result<VibeAllowance, String>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let session = pipe
        .request(
            "session/new",
            json!({ "cwd": cwd.to_string_lossy(), "mcpServers": [] }),
            SESSION_NEW_TIMEOUT,
        )
        .await
        .map_err(|e| rpc_message(&e))?;
    let session_id = session
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| "Mistral Vibe opened no session.".to_string())?
        .to_string();
    let read = pipe
        .request(
            "_account/read",
            json!({ "sessionId": session_id }),
            ACCOUNT_TIMEOUT,
        )
        .await
        .map(|answer| allowance_from_account(&answer))
        .map_err(|e| rpc_message(&e));
    let _ = pipe
        .request(
            "session/close",
            json!({ "sessionId": session_id }),
            CLOSE_TIMEOUT,
        )
        .await;
    read
}

/// Start `vibe-acp` with `env` (Mistral keys stripped), ask, and stop it.
pub(crate) async fn ask(
    program: &Path,
    env: &[(String, String)],
    cwd: &Path,
    account: bool,
) -> Result<VibeAnswer, AskError> {
    let mut command = crate::process::tokio_command(program);
    apply_scrubbed_env(&mut command, env);
    command
        .current_dir(cwd)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|e| AskError::NotStarted(format!("Couldn't start Mistral Vibe: {e}")))?;
    let (Some(stdout), Some(stdin)) = (child.stdout.take(), child.stdin.take()) else {
        let _ = child.kill().await;
        return Err(AskError::Failed("Couldn't talk to Mistral Vibe.".into()));
    };
    let mut pipe = AcpPipe::new(stdout, stdin);
    let answer = converse(&mut pipe, cwd, account).await;
    // End of input ends `vibe-acp`; kill it if it lingers.
    drop(pipe);
    if tokio::time::timeout(EXIT_GRACE, child.wait())
        .await
        .is_err()
    {
        let _ = child.kill().await;
    }
    answer
}

/// The launch environment a Vibe session gets from codeg's settings (its
/// `env_json`), for the reads codeg makes outside a session.
pub(crate) async fn launch_env(db: &crate::db::AppDatabase) -> Vec<(String, String)> {
    let agent = crate::models::AgentType::MistralVibe;
    let setting = crate::db::service::agent_setting_service::get_by_agent_type(&db.conn, agent)
        .await
        .ok()
        .flatten();
    let runtime_env =
        crate::commands::acp::build_runtime_env_from_setting(agent, setting.as_ref(), None);
    let mut env = crate::acp::connection::merge_agent_env(&[], &runtime_env, None);
    scrub_env(&mut env, &inherited_var_names());
    env
}

/// A fresh empty directory for the session an allowance read opens, so Vibe
/// never looks at (or trusts) one of the user's projects.
pub(crate) fn scratch_cwd() -> std::io::Result<tempfile::TempDir> {
    tempfile::Builder::new()
        .prefix("codeg-vibe-account-")
        .tempdir()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    #[test]
    fn mistral_vibe_strips_every_mistral_key_variable_and_nothing_else() {
        for key in [
            "MISTRAL_API_KEY",
            "mistral_api_key",
            "MISTRAL_API_KEY_ENV",
            "MISTRAL_CODESTRAL_API_KEY",
            "MISTRAL_ACCESS_TOKEN",
            "MISTRAL_CLIENT_SECRET",
        ] {
            assert!(is_api_key_var(key), "{key}");
        }
        for key in [
            "MISTRAL_PROJECT_ID",
            "MISTRAL_VIBE_SESSION_ROOT",
            "VIBE_HOME",
            "OPENAI_API_KEY",
            "PATH",
        ] {
            assert!(!is_api_key_var(key), "{key}");
        }
    }

    #[test]
    fn mistral_vibe_scrub_blanks_set_keys_and_adds_inherited_ones() {
        let mut env = vec![
            ("MISTRAL_API_KEY".to_string(), "from-settings".to_string()),
            ("VIBE_HOME".to_string(), "/v".to_string()),
            ("MISTRAL_PROJECT_ID".to_string(), "p".to_string()),
        ];
        let inherited = vec![
            "PATH".to_string(),
            "MISTRAL_API_KEY_ENV".to_string(),
            "MISTRAL_PROJECT_ID".to_string(),
        ];
        scrub_env(&mut env, &inherited);
        let get = |k: &str| {
            env.iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(get("MISTRAL_API_KEY"), Some(""));
        assert_eq!(get("MISTRAL_API_KEY_ENV"), Some(""));
        assert_eq!(get("VIBE_HOME"), Some("/v"));
        assert_eq!(get("MISTRAL_PROJECT_ID"), Some("p"));
        assert_eq!(get("PATH"), None, "non-key variables are not touched");

        // The API key is removed even when nothing names it.
        let mut bare = Vec::new();
        scrub_env(&mut bare, &[]);
        assert_eq!(bare, vec![("MISTRAL_API_KEY".to_string(), String::new())]);
    }

    #[test]
    fn mistral_vibe_minimum_version_is_3_2_0() {
        assert_eq!(meets_minimum("3.2.0"), Some(true));
        assert_eq!(meets_minimum("3.2.4"), Some(true));
        assert_eq!(meets_minimum("vibe-acp 3.10.1"), Some(true));
        assert_eq!(meets_minimum("3.1.9"), Some(false));
        assert_eq!(meets_minimum("2.9.0"), Some(false));
        assert_eq!(meets_minimum("unknown"), None);
        assert!(outdated_message("3.1.0").contains("uv tool upgrade mistral-vibe"));
    }

    #[test]
    fn mistral_vibe_model_and_thinking_say_they_are_shared() {
        let options: Vec<agent_client_protocol::schema::v1::SessionConfigOption> =
            serde_json::from_value(json!([
                {"id": "mode", "name": "Session Mode", "category": "mode", "type": "select",
                 "currentValue": "smart-approve",
                 "options": [{"value": "smart-approve", "name": "Smart approve"}]},
                {"id": "model", "name": "Model", "category": "model", "type": "select",
                 "currentValue": "devstral-2", "options": [{"value": "devstral-2", "name": "Devstral 2"}]},
                {"id": "thinking", "name": "Thinking", "category": "thought_level",
                 "type": "select", "currentValue": "high",
                 "options": [{"value": "high", "name": "High"}]}
            ]))
            .unwrap();
        let mut mapped = crate::acp::connection::map_session_config_options(&options);
        note_shared_config(&mut mapped);
        let description = |id: &str| {
            mapped
                .iter()
                .find(|o| o.id == id)
                .and_then(|o| o.description.clone())
        };
        assert_eq!(description("mode"), None);
        assert_eq!(description("model").as_deref(), Some(SHARED_CONFIG_NOTE));
        assert_eq!(description("thinking").as_deref(), Some(SHARED_CONFIG_NOTE));
    }

    #[test]
    fn mistral_vibe_installs_and_upgrades_through_uv() {
        assert_eq!(uv_tool_args(false), ["tool", "install", "mistral-vibe"]);
        assert_eq!(uv_tool_args(true), ["tool", "upgrade", "mistral-vibe"]);
        assert!(mcp_json_path().ends_with("mcp/mistral_vibe.json"));
    }

    /// The answer 3.2.4 gave signed out (2026-12-17).
    #[test]
    fn mistral_vibe_auth_status_reads_vibes_own_answer() {
        let status = auth_status_from(&json!({
            "authenticated": false, "authState": "signed_out",
            "signOutAvailable": false, "customDomain": null,
            "customDomainLocked": false, "configError": null
        }));
        assert!(!status.authenticated);
        assert_eq!(status.state, "signed_out");
        assert_eq!(status.config_error, None);

        let status = auth_status_from(&json!({"authenticated": true, "authState": "cli_oidc"}));
        assert!(status.authenticated);
        assert_eq!(status.state, "cli_oidc");
        assert_eq!(auth_status_from(&json!(null)).state, "unknown");
    }

    #[test]
    fn mistral_vibe_allowance_reads_the_account_view() {
        let a = allowance_from_account(&json!({
            "status": "ready",
            "plan": {"kind": "chat", "name": "PRO", "title": "Pro"},
            "budget": {"usage_percentage": 37.5, "reset_at": "2027-01-01T00:00:00Z",
                       "payg_enabled": false}
        }));
        assert_eq!(a.account_status.as_deref(), Some("ready"));
        assert_eq!(a.plan_kind.as_deref(), Some("chat"));
        assert_eq!(a.plan_title.as_deref(), Some("Pro"));
        assert_eq!(a.used_percent, Some(37.5));
        assert_eq!(a.resets_at, Some(1_798_761_600));
        assert!(!a.payg_enabled);
        assert!(a.on_vibe_allowance());

        // camelCase, wrapped, no offset on the reset time.
        let a = allowance_from_account(&json!({"account": {
            "status": "ready", "plan": {"kind": "CHAT", "name": "PRO"},
            "budget": {"usagePercentage": 104.0, "resetAt": "2027-01-01T00:00:00",
                       "paygEnabled": true}
        }}));
        assert_eq!(a.used_percent, Some(104.0));
        assert_eq!(a.resets_at, Some(1_798_761_600));
        assert!(a.payg_enabled);

        // A key billed per use has a plan and no allowance.
        let a = allowance_from_account(&json!({
            "status": "ready", "plan": {"kind": "api", "name": "SCALE"}
        }));
        assert_eq!(a.used_percent, None);
        assert!(!a.on_vibe_allowance());
    }

    /// A scripted `vibe-acp`: signed in, one empty session, one account read,
    /// and notifications in between, as 3.2.4 sends them.
    #[tokio::test]
    async fn mistral_vibe_conversation_reads_the_allowance_without_a_prompt() {
        let (client_side, agent_side) = tokio::io::duplex(64 * 1024);
        let (client_read, client_write) = tokio::io::split(client_side);
        let (agent_read, mut agent_write) = tokio::io::split(agent_side);

        let agent = tokio::spawn(async move {
            let mut lines = BufReader::new(agent_read).lines();
            let mut methods = Vec::new();
            while let Ok(Some(line)) = lines.next_line().await {
                let request: Value = serde_json::from_str(&line).unwrap();
                let method = request["method"].as_str().unwrap_or_default().to_string();
                methods.push(method.clone());
                let result = match method.as_str() {
                    "initialize" => {
                        assert_eq!(
                            request["params"]["clientCapabilities"]["_meta"]
                                ["auth-status-cli-oidc"],
                            true
                        );
                        json!({"protocolVersion": 1,
                               "agentInfo": {"name": "@mistralai/mistral-vibe",
                                             "version": "3.2.4"}})
                    }
                    "_auth/status" => json!({"authenticated": true, "authState": "cli_oidc"}),
                    "session/new" => {
                        let note = json!({"jsonrpc": "2.0", "method": "session/update",
                            "params": {"sessionId": "s1", "update": {
                                "sessionUpdate": "available_commands_update",
                                "availableCommands": []}}});
                        agent_write
                            .write_all(format!("{note}\n").as_bytes())
                            .await
                            .unwrap();
                        json!({"sessionId": "s1"})
                    }
                    "_account/read" => {
                        assert_eq!(request["params"]["sessionId"], "s1");
                        json!({"status": "ready", "plan": {"kind": "chat", "name": "PRO"},
                               "budget": {"usage_percentage": 12.0}})
                    }
                    "session/close" => json!({}),
                    other => panic!("unexpected {other}"),
                };
                let reply = json!({"jsonrpc": "2.0", "id": request["id"], "result": result});
                agent_write
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .unwrap();
            }
            methods
        });

        let mut pipe = AcpPipe::new(client_read, client_write);
        let answer = converse(&mut pipe, Path::new("/tmp"), true)
            .await
            .expect("answer");
        assert_eq!(answer.version.as_deref(), Some("3.2.4"));
        assert!(answer.auth.authenticated);
        let allowance = answer.allowance.unwrap().unwrap();
        assert_eq!(allowance.used_percent, Some(12.0));
        drop(pipe);
        let methods = agent.await.unwrap();
        assert_eq!(
            methods,
            [
                "initialize",
                "_auth/status",
                "session/new",
                "_account/read",
                "session/close"
            ]
        );
        assert!(!methods
            .iter()
            .any(|m| m == "session/prompt" || m == "authenticate"));
    }

    /// Signed out: no session is opened.
    #[tokio::test]
    async fn mistral_vibe_signed_out_opens_no_session() {
        let (client_side, agent_side) = tokio::io::duplex(16 * 1024);
        let (client_read, client_write) = tokio::io::split(client_side);
        let (agent_read, mut agent_write) = tokio::io::split(agent_side);
        let agent = tokio::spawn(async move {
            let mut lines = BufReader::new(agent_read).lines();
            let mut methods = Vec::new();
            while let Ok(Some(line)) = lines.next_line().await {
                let request: Value = serde_json::from_str(&line).unwrap();
                methods.push(request["method"].as_str().unwrap().to_string());
                let result = if request["method"] == "initialize" {
                    json!({"protocolVersion": 1})
                } else {
                    json!({"authenticated": false, "authState": "signed_out"})
                };
                let reply = json!({"jsonrpc": "2.0", "id": request["id"], "result": result});
                agent_write
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .unwrap();
            }
            methods
        });
        let mut pipe = AcpPipe::new(client_read, client_write);
        let answer = converse(&mut pipe, Path::new("/tmp"), true).await.unwrap();
        assert!(!answer.auth.authenticated);
        assert!(answer.allowance.is_none());
        drop(pipe);
        assert_eq!(agent.await.unwrap(), ["initialize", "_auth/status"]);
    }
}
