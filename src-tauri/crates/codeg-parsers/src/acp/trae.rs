use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::OnceLock;

use crate::models::AgentType;
use crate::parsers::AgentEnv;

/// Overrides the `~/.trae` directory (config, skills, sessions).
pub const TRAE_HOME_ENV: &str = "TRAE_HOME";

/// Overrides TRAE CLI's runtime directory below [`TRAE_HOME_ENV`].
pub const TRAECLI_HOME_ENV: &str = "TRAECLI_HOME";

static CUSTOM_TRAE_MATCHER: OnceLock<fn(&str) -> bool> = OnceLock::new();

/// Register the custom-registry callback that checks whether a user-registered
/// custom agent id launches `traecli` / `traex`.
pub fn register_custom_trae_matcher(matcher: fn(&str) -> bool) {
    let _ = CUSTOM_TRAE_MATCHER.set(matcher);
}

/// `TRAE_HOME` if set (and non-empty), else `~/.trae`.
pub fn resolve_trae_home_dir() -> PathBuf {
    resolve_trae_home_dir_for_env(&AgentEnv::inherited())
}

/// The `.trae` directory of the TRAE CLI launched with `env`.
pub fn resolve_trae_home_dir_for_env(env: &AgentEnv) -> PathBuf {
    resolve_trae_home_dir_from(env.var_os(TRAE_HOME_ENV), dirs::home_dir())
}

/// The runtime directory that owns TRAE's native session rollouts.
pub fn resolve_trae_cli_home_dir_for_env(env: &AgentEnv) -> PathBuf {
    env.var_os(TRAECLI_HOME_ENV)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| resolve_trae_home_dir_for_env(env).join("cli"))
}

/// `<TRAECLI_HOME>/sessions`, where `token_usage_record` rows are written.
pub fn resolve_trae_sessions_dir_for_env(env: &AgentEnv) -> PathBuf {
    resolve_trae_cli_home_dir_for_env(env).join("sessions")
}

pub fn resolve_trae_home_dir_from(trae_home: Option<OsString>, home: Option<PathBuf>) -> PathBuf {
    if let Some(dir) = trae_home.filter(|value| !value.is_empty()) {
        return PathBuf::from(dir);
    }
    home.unwrap_or_default().join(".trae")
}

/// Whether this agent is backed by TRAE CLI's native rollout store.
///
/// Besides the built-in, this recognizes installations created before TRAE
/// became built in, when users registered `traecli` as a custom ACP agent.
pub fn uses_trae_rollouts(agent_type: AgentType) -> bool {
    match agent_type {
        AgentType::Trae => true,
        AgentType::Custom(id) => {
            matches!(
                id.to_ascii_lowercase().as_str(),
                "trae" | "traecli" | "trae-cli"
            ) || CUSTOM_TRAE_MATCHER
                .get()
                .is_some_and(|matcher| matcher(id))
        }
        _ => false,
    }
}
