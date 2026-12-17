//! Bypass permissions for Google Antigravity, as a row of its Mode selector.
//!
//! `agy acp` has no session mode that skips its permission prompts. Probed on
//! the wire against 1.5.25 and 1.5.30 (isolated HOME, a local stand-in model
//! gateway): `session/new` lists `default`, `accept-edits`, `auto` and `plan`,
//! and both `session/set_mode` and `session/set_config_option` answer `yolo`
//! and `bypassPermissions` with `-32602 Unknown mode`. Its one bypass is the
//! launch flag `--dangerously-skip-permissions`, which the Antigravity
//! settings turn on for every session (their Turbo permission mode). Settings
//! are read once, at start: no ACP request changes them.
//!
//! So codeg adds the row itself and applies it by restarting the session's
//! agent process with or without the flag, resuming the same session — the
//! connection's in-place restart, the one a Claude Code sign-in retry uses.
//! A pick made while a turn runs waits for that turn to end, unless the user
//! asks for the restart now ([`SessionBypass::request_restart_now`]): then the
//! turn is stopped, the agent restarted, and the conversation continued.
//!
//! The choice belongs to the conversation: its selector record keeps it under
//! [`PICK_KEY`], and every later launch of the conversation takes the flag from
//! it, whatever the settings say. A conversation that never picked follows the
//! settings, and a pick is never a new chat's default.
//!
//! A conversation the standalone `agy_acp_server` ran in its `yolo` mode comes
//! back in Bypass permissions: `yolo` was that server's bypass, and `agy acp`
//! does not offer it, so the saved value used to be dropped on connect and the
//! conversation fell back to asking for everything.
//!
//! SUB-AGENTS. Each agy sub-agent keeps the permission setting it was created
//! with, also when it is woken later by a process launched otherwise (1.5.30,
//! probed: a sub-agent made in `default` mode asks under the flag; one made
//! under the flag runs a command unasked after a launch without it). The flag
//! reaches only the main agent and the sub-agents created after the launch.
//! codeg closes both gaps:
//!
//! * In the bypass, a prompt that still arrives from a sub-agent (one made
//!   before the switch) is answered with allow by codeg ([`AutoAllow`]); a
//!   prompt of the main agent is left to the user, as agy only asks it then
//!   for the user's own `ask` rules. While a switch INTO the bypass waits for
//!   its turn to end, codeg answers every prompt of the connection, the cards
//!   already up when it is picked included.
//! * After the bypass, a conversation in which a turn ran under the flag
//!   ([`RAN_KEY`]) and that has sub-agents launches with the ask guard: agy
//!   reads a settings folder of codeg's (`--cli_dir_name`
//!   [`ASK_GUARD_CLI_DIR`]), the user's own settings plus wildcard `ask`
//!   rules ([`ASK_GUARD_RULES`]). Permission rules are checked live for every
//!   conversation, so the sub-agents made under the bypass ask again. Without
//!   a settings folder of its own, agy reads none of the user's settings
//!   (1.5.30: a `deny` rule in `<home>/antigravity-cli/settings.json` is not
//!   applied under `--cli_dir_name`), so the guard's file is a merge.
//!
//! The bypass itself adds no `allow` rules: a sub-agent created while wildcard
//! `allow` rules are in effect keeps them, and `ask` rules never reach it again
//! (probed with the rules in the user's file and in a settings folder alike).
//! The flag alone leaves the sub-agent reachable.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::{Map, Value};

use crate::acp::types::{
    AntigravityBypassInfo, AntigravityBypassPendingInfo, SessionConfigKindInfo,
    SessionConfigOptionInfo, SessionConfigSelectOptionInfo,
};

/// The id of `agy acp`'s Mode selector.
pub(crate) const MODE_OPTION_ID: &str = "mode";

/// The row codeg adds to it: the id Claude Code's bypass mode has, so every
/// client already knows what it is.
pub(crate) const BYPASS: &str = "bypassPermissions";

/// The standalone server's bypass mode, as older selector records hold it.
const LEGACY_YOLO: &str = "yolo";

/// Where a conversation's selector record keeps its own choice: `on` / `off`.
/// Not an option id any agent uses, and dropped before a launch replays the
/// record.
pub(crate) const PICK_KEY: &str = "codeg:skipPermissions";
const PICK_ON: &str = "on";
const PICK_OFF: &str = "off";

/// Where a conversation's selector record notes that a turn ran while its
/// agent had `--dangerously-skip-permissions` (`on`), so a sub-agent of it may
/// skip its prompts for good (see the module docs). Never cleared: such a
/// sub-agent can be woken at any later turn. Dropped before a launch replays
/// the record, like [`PICK_KEY`].
pub(crate) const RAN_KEY: &str = "codeg:bypassRan";

/// The per-launch override of the settings' Turbo switch: `1` launches with
/// `--dangerously-skip-permissions`, `0` without, whatever the settings say.
/// codeg-side only; `agy` reads no such variable.
pub(crate) const LAUNCH_OVERRIDE_ENV: &str = "CODEG_AGY_SKIP_PERMISSIONS";

/// `1` when a launch without the bypass gets the ask guard (see the module
/// docs). codeg-side only; `agy` reads no such variable.
pub(crate) const ASK_GUARD_ENV: &str = "CODEG_AGY_ASK_GUARD";

/// The ask guard's settings folder, under `<gemini home>/antigravity-cli/`,
/// which `--cli_dir_name` points agy at.
pub(crate) const ASK_GUARD_CLI_DIR: &str = "codeg-ask-guard";

/// The `ask` rules the guard adds: every command, file write, web and MCP
/// call. File reads are left out — a workspace read would ask every time in
/// every mode, and a read changes nothing.
pub(crate) const ASK_GUARD_RULES: &[&str] = &[
    "command(*)",
    "write_file(*)",
    "read_url(*)",
    "execute_url(*)",
    "download_url(*)",
    "mcp(*)",
];

/// What agy's sign-in and project cache holds that a settings folder of its
/// own would otherwise start without: `--cli_dir_name` moves `cache/` into the
/// folder (the credential itself stays shared). The auth method agy last used
/// is the one that matters — the handshake decides whether to `authenticate`
/// from the main cache's copy.
const SEEDED_CACHE_FILES: &[&str] = &[
    "acp-auth-state.json",
    "default_project_id.txt",
    "onboarding.json",
];

/// What continues a conversation whose turn a "Restart now" stopped: the
/// prompt a stopped session's Continue sends (the frontend's `CONTINUE_PROMPT`),
/// so the transcript draws it the same way.
pub(crate) const RESTART_CONTINUE_PROMPT: &str = "continue";

/// English, for the clients that do not localize the row by its id.
const BYPASS_NAME: &str = "Bypass permissions";
const BYPASS_DESCRIPTION: &str =
    "Accepts all permissions without asking. Switching restarts this chat's agent.";

/// Whether a Mode value asks for the bypass: the row's own id, or the
/// standalone server's `yolo`.
pub(crate) fn is_bypass_value(value: &str) -> bool {
    value == BYPASS || value == LEGACY_YOLO
}

/// A switch across the bypass, waiting for the restart that applies it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Switch {
    /// Whether the next launch gets `--dangerously-skip-permissions`.
    pub skip: bool,
    /// The agent's own mode to set once the restarted session is open, when
    /// the switch leaves the bypass.
    pub mode: Option<String>,
    /// The conversation's choice before this switch, restored if a later pick
    /// makes the restart unnecessary.
    previous_pick: Option<bool>,
    /// The user asked for the restart now: the running turn is being stopped,
    /// and the conversation continues once the agent is back.
    pub restart_now: bool,
}

/// One connection's bypass state (`SessionState::antigravity_bypass`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionBypass {
    /// The running process was launched with `--dangerously-skip-permissions`.
    pub launched: bool,
    /// The conversation's own choice; `None` follows the settings.
    pub pick: Option<bool>,
    /// A switch the next restart applies.
    pub pending: Option<Switch>,
    /// A turn ran while the process had the flag: in this launch, or in an
    /// earlier one the selector record remembers ([`RAN_KEY`]).
    pub ran: bool,
    /// The running process reads the ask guard's settings.
    pub ask_guard: bool,
    /// How many times this connection's process was restarted for a switch.
    pub relaunches: u64,
}

/// What a Mode pick asks of the connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PickOutcome {
    /// Not about the bypass: the agent takes it as usual.
    Forward,
    /// As [`Self::Forward`], and it called off a switch into the bypass that
    /// was still waiting — which clients say, so it is not lost silently.
    Cancelled,
    /// The bypass is what the process already runs with; nothing to send.
    Holds,
    /// The process has to restart (see [`SessionBypass::pending`]).
    Restart,
}

/// What a launch reads off the conversation's selector record.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LaunchRecord {
    /// The conversation's own Bypass permissions choice.
    pub pick: Option<bool>,
    /// A turn of it ran under the flag before ([`RAN_KEY`]).
    pub ran: bool,
}

/// Why codeg answers a permission prompt itself (see the module docs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoAllow {
    /// A switch into the bypass waits for the running turn to end.
    PendingBypass,
    /// The process has the flag; the prompt is a sub-agent's made before it.
    OlderSubagent,
}

impl AutoAllow {
    pub fn describe(self) -> &'static str {
        match self {
            Self::PendingBypass => "Bypass permissions waits for the running turn",
            Self::OlderSubagent => "a sub-agent made before Bypass permissions",
        }
    }
}

impl SessionBypass {
    /// The state a launch starts in.
    pub fn at_launch(runtime_env: &BTreeMap<String, String>, record: LaunchRecord) -> Self {
        Self {
            launched: skip_permissions_for_launch(runtime_env),
            pick: record.pick,
            pending: None,
            ran: record.ran,
            ask_guard: ask_guard_for_launch(runtime_env),
            relaunches: 0,
        }
    }

    /// Whether the selector shows the bypass: what the pending switch asks
    /// for, else what the process runs with.
    pub fn shows_bypass(&self) -> bool {
        match &self.pending {
            Some(switch) => switch.skip,
            None => self.launched,
        }
    }

    /// Take a Mode pick.
    pub fn pick(&mut self, value: &str) -> PickOutcome {
        let wants = is_bypass_value(value);
        if wants == self.launched {
            // Back to what the process runs with: a switch still waiting is
            // dropped, and the choice it recorded with it.
            let dropped = self.pending.take();
            if let Some(switch) = &dropped {
                self.pick = switch.previous_pick;
            }
            if wants {
                self.pick = Some(true);
                return PickOutcome::Holds;
            }
            return match dropped {
                Some(switch) if switch.skip => PickOutcome::Cancelled,
                _ => PickOutcome::Forward,
            };
        }
        // A switch always crosses the bypass, so one still waiting goes the
        // same way: this pick only changes the mode it leaves for.
        let (previous_pick, restart_now) = match self.pending.take() {
            Some(switch) => (switch.previous_pick, switch.restart_now),
            None => (self.pick, false),
        };
        self.pick = Some(wants);
        self.pending = Some(Switch {
            skip: wants,
            mode: (!wants).then(|| value.to_string()),
            previous_pick,
            restart_now,
        });
        PickOutcome::Restart
    }

    /// The user asked for a waiting switch to apply now. Whether one waits.
    pub fn request_restart_now(&mut self) -> bool {
        match self.pending.as_mut() {
            Some(switch) => {
                switch.restart_now = true;
                true
            }
            None => false,
        }
    }

    /// The process was relaunched for the pending switch, with this
    /// environment.
    pub fn relaunched(&mut self, runtime_env: &BTreeMap<String, String>) {
        self.launched = skip_permissions_for_launch(runtime_env);
        self.ask_guard = ask_guard_for_launch(runtime_env);
        self.pending = None;
        self.relaunches += 1;
    }

    /// A turn of this connection ended.
    pub fn turn_completed(&mut self) {
        if self.launched {
            self.ran = true;
        }
    }

    /// Whether codeg answers a permission prompt of this connection itself,
    /// and why. `from_subagent`: the prompt is for a sub-agent's tool call.
    pub fn auto_allow(&self, from_subagent: bool) -> Option<AutoAllow> {
        match &self.pending {
            Some(switch) if switch.skip => Some(AutoAllow::PendingBypass),
            // Leaving: the user wants to be asked again.
            Some(_) => None,
            None if self.launched && from_subagent => Some(AutoAllow::OlderSubagent),
            None => None,
        }
    }

    /// What clients show of the state: a waiting switch, and the ask guard.
    /// `None` when there is neither.
    pub fn info(&self) -> Option<AntigravityBypassInfo> {
        if self.pending.is_none() && !self.ask_guard {
            return None;
        }
        Some(AntigravityBypassInfo {
            pending: self.pending.as_ref().map(|switch| AntigravityBypassPendingInfo {
                entering: switch.skip,
                restart_now: switch.restart_now,
            }),
            ask_guard: self.ask_guard,
        })
    }
}

/// Whether a launch with this environment gets `--dangerously-skip-permissions`:
/// the conversation's override when it carries one, else the settings' Turbo
/// switch.
pub(crate) fn skip_permissions_for_launch(runtime_env: &BTreeMap<String, String>) -> bool {
    if let Some(value) = runtime_env.get(LAUNCH_OVERRIDE_ENV) {
        return crate::acp::connection::antigravity_skip_permissions_enabled(Some(value.as_str()));
    }
    crate::acp::connection::antigravity_skip_permissions_enabled(
        runtime_env
            .get(crate::acp::connection::ANTIGRAVITY_SKIP_PERMISSIONS_ENV)
            .map(String::as_str),
    )
}

/// Write the conversation's choice into a launch's environment: an override
/// when it has one, and none (the settings decide) when it has not.
pub(crate) fn stamp_launch(runtime_env: &mut BTreeMap<String, String>, pick: Option<bool>) {
    match pick {
        Some(skip) => {
            runtime_env.insert(
                LAUNCH_OVERRIDE_ENV.to_string(),
                if skip { "1" } else { "0" }.to_string(),
            );
        }
        None => {
            runtime_env.remove(LAUNCH_OVERRIDE_ENV);
        }
    }
}

/// Whether a launch gets the ask guard: it runs without the bypass, a turn of
/// the conversation ran under it, and the conversation has sub-agents
/// (`has_subagents`, read only when the rest holds).
pub(crate) fn wants_ask_guard(skip: bool, ran: bool, has_subagents: impl FnOnce() -> bool) -> bool {
    !skip && ran && has_subagents()
}

/// Mark a launch's environment with the ask guard, or clear the mark.
pub(crate) fn stamp_ask_guard(runtime_env: &mut BTreeMap<String, String>, on: bool) {
    if on {
        runtime_env.insert(ASK_GUARD_ENV.to_string(), "1".to_string());
    } else {
        runtime_env.remove(ASK_GUARD_ENV);
    }
}

/// Whether a launch with this environment reads the ask guard's settings: it
/// is marked, and runs without the bypass (which needs no guard).
pub(crate) fn ask_guard_for_launch(runtime_env: &BTreeMap<String, String>) -> bool {
    runtime_env.get(ASK_GUARD_ENV).map(String::as_str) == Some("1")
        && !skip_permissions_for_launch(runtime_env)
}

/// Read the conversation's choices out of the selection a launch replays, and
/// drop what the agent cannot take from it: the record's [`PICK_KEY`] and
/// [`RAN_KEY`], and a bypass Mode value, which `agy acp` refuses. A record
/// without the key that names the bypass as its Mode (the composer row,
/// `yolo`, a task's saved selection, `codeg run --mode`) chose it. Under the
/// bypass the agent's own mode is not replayed either: it would only move the
/// selector off the row.
pub(crate) fn take_launch_record(
    mode_id: &mut Option<String>,
    config_values: &mut BTreeMap<String, String>,
) -> LaunchRecord {
    let recorded = match config_values.remove(PICK_KEY).as_deref() {
        Some(PICK_ON) => Some(true),
        Some(PICK_OFF) => Some(false),
        _ => None,
    };
    let ran = config_values.remove(RAN_KEY).as_deref() == Some(PICK_ON);
    let mode_bypass = config_values
        .get(MODE_OPTION_ID)
        .is_some_and(|value| is_bypass_value(value.as_str()));
    if mode_bypass {
        config_values.remove(MODE_OPTION_ID);
    }
    let legacy_mode_bypass = mode_id.as_deref().is_some_and(is_bypass_value);
    if legacy_mode_bypass {
        *mode_id = None;
    }
    let pick = recorded.or((mode_bypass || legacy_mode_bypass).then_some(true));
    if pick == Some(true) {
        config_values.remove(MODE_OPTION_ID);
        *mode_id = None;
    }
    LaunchRecord { pick, ran }
}

/// Drop the bypass from a new chat's default selection: it is always that one
/// chat's own pick, and so is the record that a turn ran under it.
pub(crate) fn strip_client_picks(values: &mut BTreeMap<String, String>) {
    values.remove(PICK_KEY);
    values.remove(RAN_KEY);
    if values
        .get(MODE_OPTION_ID)
        .is_some_and(|value| is_bypass_value(value.as_str()))
    {
        values.remove(MODE_OPTION_ID);
    }
}

/// What the conversation's selector record keeps of the bypass. With a choice
/// of its own, that choice. Without one, a bypass the settings launched the
/// process with is recorded as the agent's own mode, so the conversation goes
/// on following the settings. Either way, whether a turn ran under it.
pub(crate) fn record_values(
    config_values: &mut BTreeMap<String, String>,
    bypass: &SessionBypass,
    agent_mode: Option<&str>,
) {
    if bypass.ran {
        config_values.insert(RAN_KEY.to_string(), PICK_ON.to_string());
    }
    match bypass.pick {
        Some(skip) => {
            config_values.insert(
                PICK_KEY.to_string(),
                if skip { PICK_ON } else { PICK_OFF }.to_string(),
            );
        }
        None => {
            if config_values.get(MODE_OPTION_ID).map(String::as_str) == Some(BYPASS) {
                match agent_mode {
                    Some(mode) => {
                        config_values.insert(MODE_OPTION_ID.to_string(), mode.to_string());
                    }
                    None => {
                        config_values.remove(MODE_OPTION_ID);
                    }
                }
            }
        }
    }
}

/// The selection a session restarted for `switch` replays: what it runs with
/// now, its Mode the one the switch leaves for, or none under the bypass.
pub(crate) fn restart_values(
    mut current: BTreeMap<String, String>,
    switch: &Switch,
) -> BTreeMap<String, String> {
    current.remove(PICK_KEY);
    current.remove(RAN_KEY);
    match &switch.mode {
        Some(mode) => {
            current.insert(MODE_OPTION_ID.to_string(), mode.clone());
        }
        None => {
            current.remove(MODE_OPTION_ID);
        }
    }
    current
}

/// The ask guard's settings: the user's own (`user`, the object of
/// `<gemini home>/antigravity-cli/settings.json`) with [`ASK_GUARD_RULES`]
/// added to `permissions.ask`. Everything else is kept as it is — the user's
/// `deny` rules still win over the guard (agy: deny > ask > allow), and every
/// other setting (model provider, agent mode, …) reads the same.
pub(crate) fn ask_guard_settings(user: Map<String, Value>) -> Value {
    let mut root = user;
    let permissions = root
        .entry("permissions")
        .or_insert_with(|| Value::Object(Map::new()));
    if !permissions.is_object() {
        *permissions = Value::Object(Map::new());
    }
    let ask = permissions
        .as_object_mut()
        .expect("an object")
        .entry("ask")
        .or_insert_with(|| Value::Array(Vec::new()));
    if !ask.is_array() {
        *ask = Value::Array(Vec::new());
    }
    let rules = ask.as_array_mut().expect("an array");
    for rule in ASK_GUARD_RULES {
        if !rules.iter().any(|existing| existing.as_str() == Some(rule)) {
            rules.push(Value::String((*rule).to_string()));
        }
    }
    Value::Object(root)
}

/// Write the ask guard's settings folder under `gemini_home` for a launch:
/// its `settings.json` ([`ask_guard_settings`] over the user's file, read as
/// agy reads it — comments allowed), and the cache files agy keeps per
/// folder, copied from its main cache ([`SEEDED_CACHE_FILES`]). A user file
/// that cannot be parsed counts as empty, as agy then applies none of it.
pub(crate) fn prepare_ask_guard_dir(gemini_home: &Path) -> std::io::Result<()> {
    let cli_dir = gemini_home.join("antigravity-cli");
    let guard_dir = cli_dir.join(ASK_GUARD_CLI_DIR);
    let user = match std::fs::read_to_string(cli_dir.join("settings.json")) {
        Ok(text) => crate::acp::opencode_config::parse_object(&text).unwrap_or_else(|error| {
            tracing::warn!(
                "[ACP] Google Antigravity settings.json does not parse ({error}); the ask guard \
                 starts from empty settings"
            );
            Map::new()
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Map::new(),
        Err(error) => return Err(error),
    };
    let settings = serde_json::to_string_pretty(&ask_guard_settings(user))
        .map_err(std::io::Error::other)?;
    crate::commands::mcp_engine::fsio::write_atomic(
        &guard_dir.join("settings.json"),
        format!("{settings}\n").as_bytes(),
    )?;
    let cache = cli_dir.join("cache");
    let guard_cache = guard_dir.join("cache");
    for name in SEEDED_CACHE_FILES {
        match std::fs::read(cache.join(name)) {
            Ok(bytes) => {
                crate::commands::mcp_engine::fsio::write_atomic(&guard_cache.join(name), &bytes)?
            }
            // Nothing to carry over: a copy an earlier launch left would make
            // agy use another method than the handshake expects.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                match std::fs::remove_file(guard_cache.join(name)) {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error),
                }
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

fn bypass_row() -> SessionConfigSelectOptionInfo {
    SessionConfigSelectOptionInfo {
        value: BYPASS.to_string(),
        name: BYPASS_NAME.to_string(),
        description: Some(BYPASS_DESCRIPTION.to_string()),
        reasoning_efforts: None,
    }
}

/// Add the row to the agent's Mode selector, and point the selector at what
/// the connection runs (or is about to): the row under the bypass, the mode a
/// pending switch leaves for otherwise. A list without the selector is left
/// alone.
pub(crate) fn decorate(options: &mut [SessionConfigOptionInfo], bypass: &SessionBypass) {
    let Some(SessionConfigKindInfo::Select(select)) = options
        .iter_mut()
        .find(|option| option.id == MODE_OPTION_ID)
        .map(|option| &mut option.kind)
    else {
        return;
    };
    if !select.options.iter().any(|row| row.value == BYPASS) {
        select.options.push(bypass_row());
    }
    if bypass.shows_bypass() {
        select.current_value = BYPASS.to_string();
        return;
    }
    let leaving_for = bypass
        .pending
        .as_ref()
        .and_then(|switch| switch.mode.as_deref())
        .filter(|mode| select.options.iter().any(|row| row.value == *mode));
    if let Some(mode) = leaving_for {
        select.current_value = mode.to_string();
    } else if select.current_value == BYPASS {
        // A list built while the bypass was on, for a process that runs
        // without it now: the agent's own value is gone, so the first row.
        if let Some(first) = select.options.first() {
            select.current_value = first.value.clone();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::types::SessionConfigSelectInfo;

    fn mode_option(current: &str) -> SessionConfigOptionInfo {
        let row = |value: &str| SessionConfigSelectOptionInfo {
            value: value.to_string(),
            name: value.to_string(),
            description: None,
            reasoning_efforts: None,
        };
        SessionConfigOptionInfo {
            id: MODE_OPTION_ID.to_string(),
            name: "Mode".to_string(),
            description: None,
            category: Some("mode".to_string()),
            kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                current_value: current.to_string(),
                options: vec![row("default"), row("accept-edits"), row("auto"), row("plan")],
                groups: Vec::new(),
            }),
            recommended_value: None,
        }
    }

    fn select(option: &SessionConfigOptionInfo) -> &SessionConfigSelectInfo {
        match &option.kind {
            SessionConfigKindInfo::Select(select) => select,
            _ => panic!("a select"),
        }
    }

    fn env(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn launched() -> SessionBypass {
        SessionBypass {
            launched: true,
            ..SessionBypass::default()
        }
    }

    #[test]
    fn the_row_is_added_once_and_shows_what_the_process_runs() {
        let mut options = vec![mode_option("accept-edits")];
        decorate(&mut options, &SessionBypass::default());
        let rows: Vec<_> = select(&options[0]).options.iter().map(|r| r.value.clone()).collect();
        assert_eq!(rows, ["default", "accept-edits", "auto", "plan", BYPASS]);
        assert_eq!(select(&options[0]).current_value, "accept-edits");
        assert_eq!(select(&options[0]).options[4].name, "Bypass permissions");

        decorate(&mut options, &launched());
        assert_eq!(select(&options[0]).options.len(), 5, "added once");
        assert_eq!(select(&options[0]).current_value, BYPASS);
    }

    #[test]
    fn other_selectors_are_left_alone() {
        let mut model = mode_option("default");
        model.id = "model".to_string();
        let mut options = vec![model.clone()];
        decorate(&mut options, &launched());
        assert_eq!(options, vec![model]);
    }

    #[test]
    fn a_pending_switch_shows_where_it_goes() {
        let mut bypass = launched();
        assert_eq!(bypass.pick("plan"), PickOutcome::Restart);
        let mut options = vec![mode_option("default")];
        decorate(&mut options, &bypass);
        assert_eq!(select(&options[0]).current_value, "plan");

        let mut entering = SessionBypass::default();
        assert_eq!(entering.pick(BYPASS), PickOutcome::Restart);
        let mut options = vec![mode_option("default")];
        decorate(&mut options, &entering);
        assert_eq!(select(&options[0]).current_value, BYPASS);
    }

    #[test]
    fn picks_restart_only_across_the_bypass() {
        let mut bypass = SessionBypass::default();
        assert_eq!(bypass.pick("auto"), PickOutcome::Forward);
        assert_eq!(bypass.pick, None, "a mode of the agent's is not a bypass choice");

        assert_eq!(bypass.pick(BYPASS), PickOutcome::Restart);
        assert_eq!(bypass.pick, Some(true));
        assert_eq!(
            bypass.pending.as_ref().map(|s| (s.skip, s.mode.clone())),
            Some((true, None))
        );

        // Changed back before the restart ran: no restart, and no choice —
        // and the pick says it called the bypass off.
        assert_eq!(bypass.pick("default"), PickOutcome::Cancelled);
        assert_eq!(bypass.pending, None);
        assert_eq!(bypass.pick, None);
        assert_eq!(bypass.pick("default"), PickOutcome::Forward, "nothing left to call off");

        bypass.pick(BYPASS);
        bypass.relaunched(&env(&[(LAUNCH_OVERRIDE_ENV, "1")]));
        assert!(bypass.launched);
        assert_eq!(bypass.pending, None);
        assert_eq!(bypass.relaunches, 1);
        assert_eq!(bypass.pick(BYPASS), PickOutcome::Holds);

        assert_eq!(bypass.pick("accept-edits"), PickOutcome::Restart);
        assert_eq!(bypass.pick, Some(false));
        assert_eq!(
            bypass.pending.as_ref().map(|s| (s.skip, s.mode.clone())),
            Some((false, Some("accept-edits".to_string())))
        );
        // Another mode before the restart: still one restart, to that mode.
        assert_eq!(bypass.pick("plan"), PickOutcome::Restart);
        assert_eq!(
            bypass.pending.as_ref().and_then(|s| s.mode.clone()).as_deref(),
            Some("plan")
        );
        // And back to the bypass: the process already has it.
        assert_eq!(bypass.pick(BYPASS), PickOutcome::Holds);
        assert_eq!(bypass.pending, None);
        assert_eq!(bypass.pick, Some(true));
    }

    #[test]
    fn a_restart_asked_for_now_is_kept_across_picks_of_the_same_direction() {
        let mut bypass = launched();
        assert!(!bypass.request_restart_now(), "nothing waits");
        bypass.pick("accept-edits");
        assert!(bypass.request_restart_now());
        bypass.pick("plan");
        let switch = bypass.pending.clone().expect("a switch");
        assert!(switch.restart_now);
        assert_eq!(switch.mode.as_deref(), Some("plan"));
    }

    #[test]
    fn the_settings_decide_unless_the_conversation_chose() {
        assert!(!skip_permissions_for_launch(&env(&[])));
        assert!(skip_permissions_for_launch(&env(&[(
            crate::acp::connection::ANTIGRAVITY_SKIP_PERMISSIONS_ENV,
            "1"
        )])));
        assert!(!skip_permissions_for_launch(&env(&[
            (crate::acp::connection::ANTIGRAVITY_SKIP_PERMISSIONS_ENV, "1"),
            (LAUNCH_OVERRIDE_ENV, "0"),
        ])));
        assert!(skip_permissions_for_launch(&env(&[(LAUNCH_OVERRIDE_ENV, "1")])));

        let mut launch = env(&[(LAUNCH_OVERRIDE_ENV, "1")]);
        stamp_launch(&mut launch, None);
        assert!(launch.is_empty(), "no choice, no override");
        stamp_launch(&mut launch, Some(false));
        assert_eq!(launch.get(LAUNCH_OVERRIDE_ENV).map(String::as_str), Some("0"));
        stamp_launch(&mut launch, Some(true));
        assert_eq!(launch.get(LAUNCH_OVERRIDE_ENV).map(String::as_str), Some("1"));
    }

    #[test]
    fn a_launch_reads_the_choice_and_keeps_it_from_the_agent() {
        // Recorded on: neither the keys nor a mode reach the agent.
        let mut mode = Some("default".to_string());
        let mut values = env(&[
            (PICK_KEY, "on"),
            (RAN_KEY, "on"),
            (MODE_OPTION_ID, BYPASS),
            ("model", "gemini-4-neon"),
        ]);
        assert_eq!(
            take_launch_record(&mut mode, &mut values),
            LaunchRecord {
                pick: Some(true),
                ran: true
            }
        );
        assert_eq!(mode, None);
        assert_eq!(values, env(&[("model", "gemini-4-neon")]));

        // Recorded off: the agent's own mode is replayed.
        let mut mode = Some("accept-edits".to_string());
        let mut values = env(&[(PICK_KEY, "off"), (MODE_OPTION_ID, "accept-edits")]);
        assert_eq!(
            take_launch_record(&mut mode, &mut values),
            LaunchRecord {
                pick: Some(false),
                ran: false
            }
        );
        assert_eq!(mode.as_deref(), Some("accept-edits"));
        assert_eq!(values, env(&[(MODE_OPTION_ID, "accept-edits")]));

        // No record of a choice, the row as the Mode (a task, `codeg run`).
        let mut mode = None;
        let mut values = env(&[(MODE_OPTION_ID, BYPASS)]);
        assert_eq!(take_launch_record(&mut mode, &mut values).pick, Some(true));
        assert!(values.is_empty());

        // The standalone server's `yolo`, as a config value or a legacy mode.
        let mut mode = Some("default".to_string());
        let mut values = env(&[(MODE_OPTION_ID, "yolo"), ("model", "m")]);
        assert_eq!(take_launch_record(&mut mode, &mut values).pick, Some(true));
        assert_eq!(mode, None);
        assert_eq!(values, env(&[("model", "m")]));
        let mut mode = Some("yolo".to_string());
        let mut values = BTreeMap::new();
        assert_eq!(take_launch_record(&mut mode, &mut values).pick, Some(true));
        assert_eq!(mode, None);

        // Nothing about the bypass: untouched, the settings decide.
        let mut mode = Some("plan".to_string());
        let mut values = env(&[(MODE_OPTION_ID, "plan")]);
        assert_eq!(take_launch_record(&mut mode, &mut values), LaunchRecord::default());
        assert_eq!(mode.as_deref(), Some("plan"));
        assert_eq!(values, env(&[(MODE_OPTION_ID, "plan")]));
    }

    #[test]
    fn a_new_chat_never_starts_from_another_chats_bypass() {
        let mut values = env(&[
            (MODE_OPTION_ID, BYPASS),
            (PICK_KEY, "on"),
            (RAN_KEY, "on"),
            ("model", "m"),
        ]);
        strip_client_picks(&mut values);
        assert_eq!(values, env(&[("model", "m")]));
        let mut values = env(&[(MODE_OPTION_ID, "auto")]);
        strip_client_picks(&mut values);
        assert_eq!(values, env(&[(MODE_OPTION_ID, "auto")]));
    }

    #[test]
    fn the_record_keeps_only_the_conversations_own_choice() {
        // Chosen: kept with the row.
        let mut values = env(&[(MODE_OPTION_ID, BYPASS)]);
        let chosen = SessionBypass {
            launched: true,
            pick: Some(true),
            ..SessionBypass::default()
        };
        record_values(&mut values, &chosen, Some("default"));
        assert_eq!(values, env(&[(MODE_OPTION_ID, BYPASS), (PICK_KEY, "on")]));

        // Left under the settings' Turbo: kept as off.
        let mut values = env(&[(MODE_OPTION_ID, "plan")]);
        let left = SessionBypass {
            pick: Some(false),
            ..SessionBypass::default()
        };
        record_values(&mut values, &left, Some("plan"));
        assert_eq!(values, env(&[(MODE_OPTION_ID, "plan"), (PICK_KEY, "off")]));

        // The settings' Turbo, never chosen here: the agent's own mode.
        let mut values = env(&[(MODE_OPTION_ID, BYPASS)]);
        record_values(&mut values, &launched(), Some("accept-edits"));
        assert_eq!(values, env(&[(MODE_OPTION_ID, "accept-edits")]));
    }

    #[test]
    fn a_turn_under_the_flag_is_remembered_for_good() {
        let mut bypass = SessionBypass::default();
        bypass.turn_completed();
        assert!(!bypass.ran, "no flag, nothing to remember");

        let mut bypass = launched();
        bypass.turn_completed();
        assert!(bypass.ran);
        let mut values = BTreeMap::new();
        record_values(&mut values, &bypass, None);
        assert_eq!(values, env(&[(RAN_KEY, "on")]));

        // Left again: still remembered, and read back by the next launch.
        bypass.pick("default");
        bypass.relaunched(&env(&[(LAUNCH_OVERRIDE_ENV, "0")]));
        let mut values = BTreeMap::new();
        record_values(&mut values, &bypass, Some("default"));
        assert_eq!(values.get(RAN_KEY).map(String::as_str), Some("on"));
        let mut mode = None;
        assert!(take_launch_record(&mut mode, &mut values).ran);
    }

    #[test]
    fn a_restart_replays_the_session_with_the_mode_it_leaves_for() {
        let current = env(&[
            (MODE_OPTION_ID, BYPASS),
            ("model", "gemini-4-neon"),
            ("thought_level", "high"),
        ]);
        let mut bypass = launched();
        bypass.pick("accept-edits");
        let switch = bypass.pending.clone().expect("a switch");
        assert_eq!(
            restart_values(current.clone(), &switch),
            env(&[
                (MODE_OPTION_ID, "accept-edits"),
                ("model", "gemini-4-neon"),
                ("thought_level", "high"),
            ])
        );

        let mut entering = SessionBypass::default();
        entering.pick(BYPASS);
        let switch = entering.pending.clone().expect("a switch");
        assert_eq!(
            restart_values(current, &switch),
            env(&[("model", "gemini-4-neon"), ("thought_level", "high")])
        );
    }

    /// While a switch into the bypass waits, every prompt is answered; in the
    /// bypass, only a sub-agent's (the main agent then asks only for the
    /// user's own `ask` rules); leaving it, none.
    #[test]
    fn codeg_answers_only_what_the_bypass_should_have_covered() {
        let idle = SessionBypass::default();
        assert_eq!(idle.auto_allow(false), None);
        assert_eq!(idle.auto_allow(true), None);

        let mut entering = SessionBypass::default();
        entering.pick(BYPASS);
        assert_eq!(entering.auto_allow(false), Some(AutoAllow::PendingBypass));
        assert_eq!(entering.auto_allow(true), Some(AutoAllow::PendingBypass));

        let running = launched();
        assert_eq!(running.auto_allow(false), None, "the user's own ask rules");
        assert_eq!(running.auto_allow(true), Some(AutoAllow::OlderSubagent));

        let mut leaving = launched();
        leaving.pick("default");
        assert_eq!(leaving.auto_allow(false), None);
        assert_eq!(leaving.auto_allow(true), None);
    }

    #[test]
    fn clients_see_a_waiting_switch_and_the_guard() {
        assert_eq!(SessionBypass::default().info(), None);
        assert_eq!(launched().info(), None, "running in the bypass is the selector's to show");

        let mut entering = SessionBypass::default();
        entering.pick(BYPASS);
        assert_eq!(
            entering.info(),
            Some(AntigravityBypassInfo {
                pending: Some(AntigravityBypassPendingInfo {
                    entering: true,
                    restart_now: false
                }),
                ask_guard: false,
            })
        );
        entering.request_restart_now();
        assert!(entering.info().unwrap().pending.unwrap().restart_now);

        let guarded =
            SessionBypass::at_launch(&env(&[(ASK_GUARD_ENV, "1")]), LaunchRecord::default());
        assert_eq!(
            guarded.info(),
            Some(AntigravityBypassInfo {
                pending: None,
                ask_guard: true
            })
        );
    }

    #[test]
    fn the_guard_needs_a_turn_under_the_flag_and_sub_agents() {
        assert!(wants_ask_guard(false, true, || true));
        assert!(!wants_ask_guard(true, true, || true), "the bypass needs no guard");
        assert!(!wants_ask_guard(false, false, || panic!("not read")));
        assert!(!wants_ask_guard(false, true, || false), "no sub-agent to guard against");

        let mut launch = BTreeMap::new();
        stamp_ask_guard(&mut launch, true);
        assert!(ask_guard_for_launch(&launch));
        // A launch that gets the bypass anyway reads no guard.
        launch.insert(LAUNCH_OVERRIDE_ENV.to_string(), "1".to_string());
        assert!(!ask_guard_for_launch(&launch));
        stamp_ask_guard(&mut launch, false);
        assert!(!launch.contains_key(ASK_GUARD_ENV));
    }

    #[test]
    fn the_guard_settings_add_ask_rules_and_keep_the_users_own() {
        let user = serde_json::json!({
            "agentMode": "auto",
            "modelProvider": "gemini",
            "permissions": {
                "deny": ["command(rm)"],
                "allow": ["command(git status)"],
                "ask": ["command(*)", "read_file(/etc)"],
            },
        });
        let merged = ask_guard_settings(user.as_object().unwrap().clone());
        assert_eq!(merged["agentMode"], "auto");
        assert_eq!(merged["modelProvider"], "gemini");
        assert_eq!(merged["permissions"]["deny"], serde_json::json!(["command(rm)"]));
        assert_eq!(
            merged["permissions"]["allow"],
            serde_json::json!(["command(git status)"])
        );
        let ask: Vec<&str> = merged["permissions"]["ask"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(
            ask,
            [
                "command(*)",
                "read_file(/etc)",
                "write_file(*)",
                "read_url(*)",
                "execute_url(*)",
                "download_url(*)",
                "mcp(*)"
            ],
            "the user's rules first, each guard rule once"
        );

        let empty = ask_guard_settings(Map::new());
        assert_eq!(
            empty,
            serde_json::json!({ "permissions": { "ask": ASK_GUARD_RULES } })
        );
        // A malformed `permissions` is replaced, not trusted.
        let odd = ask_guard_settings(
            serde_json::json!({ "permissions": ["x"] }).as_object().unwrap().clone(),
        );
        assert_eq!(odd["permissions"]["ask"].as_array().unwrap().len(), ASK_GUARD_RULES.len());
    }

    #[test]
    fn the_guard_folder_merges_the_users_file_and_carries_the_sign_in_over() {
        let home = tempfile::tempdir().unwrap();
        let cli = home.path().join("antigravity-cli");
        std::fs::create_dir_all(cli.join("cache")).unwrap();
        std::fs::write(
            cli.join("settings.json"),
            "// the user's notes\n{\"permissions\": {\"deny\": [\"command(rm)\"],},}\n",
        )
        .unwrap();
        std::fs::write(cli.join("cache/acp-auth-state.json"), r#"{"methodId":"oauth-personal"}"#)
            .unwrap();
        // Left by an earlier launch, gone from the main cache since.
        let guard = cli.join(ASK_GUARD_CLI_DIR);
        std::fs::create_dir_all(guard.join("cache")).unwrap();
        std::fs::write(guard.join("cache/onboarding.json"), "{}").unwrap();

        prepare_ask_guard_dir(home.path()).unwrap();

        let written: Value =
            serde_json::from_str(&std::fs::read_to_string(guard.join("settings.json")).unwrap())
                .unwrap();
        assert_eq!(written["permissions"]["deny"], serde_json::json!(["command(rm)"]));
        assert_eq!(
            written["permissions"]["ask"].as_array().unwrap().len(),
            ASK_GUARD_RULES.len()
        );
        assert_eq!(
            std::fs::read_to_string(guard.join("cache/acp-auth-state.json")).unwrap(),
            r#"{"methodId":"oauth-personal"}"#
        );
        assert!(!guard.join("cache/onboarding.json").exists());
        assert!(!cli.join("settings.json.bak").exists(), "the user's file is only read");

        // No user file at all: the guard's rules alone.
        let bare = tempfile::tempdir().unwrap();
        prepare_ask_guard_dir(bare.path()).unwrap();
        let written: Value = serde_json::from_str(
            &std::fs::read_to_string(
                bare.path()
                    .join("antigravity-cli")
                    .join(ASK_GUARD_CLI_DIR)
                    .join("settings.json"),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(written, serde_json::json!({ "permissions": { "ask": ASK_GUARD_RULES } }));
    }
}
