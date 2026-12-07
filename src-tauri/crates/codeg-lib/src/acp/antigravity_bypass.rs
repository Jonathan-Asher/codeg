//! Bypass permissions for Google Antigravity, as a row of its Mode selector.
//!
//! `agy acp` has no session mode that skips its permission prompts. Probed on
//! the wire against 1.5.25 (isolated HOME, a local stand-in model gateway):
//! `session/new` lists `default`, `accept-edits` and `plan` (plus `auto` where
//! the account has it), and both `session/set_mode` and
//! `session/set_config_option` answer `yolo` and `bypassPermissions` with
//! `-32602 Unknown mode`. Its one bypass is the launch flag
//! `--dangerously-skip-permissions`, which the Antigravity settings turn on
//! for every session (their Turbo permission mode).
//!
//! So codeg adds the row itself and applies it by restarting the session's
//! agent process with or without the flag, resuming the same session — the
//! connection's in-place restart, the one a Claude Code sign-in retry uses.
//! A pick made while a turn runs waits for that turn to end.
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

use std::collections::BTreeMap;

use crate::acp::types::{
    SessionConfigKindInfo, SessionConfigOptionInfo, SessionConfigSelectOptionInfo,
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

/// The per-launch override of the settings' Turbo switch: `1` launches with
/// `--dangerously-skip-permissions`, `0` without, whatever the settings say.
/// codeg-side only; `agy` reads no such variable.
pub(crate) const LAUNCH_OVERRIDE_ENV: &str = "CODEG_AGY_SKIP_PERMISSIONS";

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
}

/// What a Mode pick asks of the connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PickOutcome {
    /// Not about the bypass: the agent takes it as usual.
    Forward,
    /// The bypass is what the process already runs with; nothing to send.
    Holds,
    /// The process has to restart (see [`SessionBypass::pending`]).
    Restart,
}

impl SessionBypass {
    /// The state a launch starts in.
    pub fn at_launch(runtime_env: &BTreeMap<String, String>, pick: Option<bool>) -> Self {
        Self {
            launched: skip_permissions_for_launch(runtime_env),
            pick,
            pending: None,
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
            if let Some(switch) = self.pending.take() {
                self.pick = switch.previous_pick;
            }
            if wants {
                self.pick = Some(true);
                return PickOutcome::Holds;
            }
            return PickOutcome::Forward;
        }
        let previous_pick = match self.pending.take() {
            Some(switch) => switch.previous_pick,
            None => self.pick,
        };
        self.pick = Some(wants);
        self.pending = Some(Switch {
            skip: wants,
            mode: (!wants).then(|| value.to_string()),
            previous_pick,
        });
        PickOutcome::Restart
    }

    /// The process was relaunched for the pending switch, with this
    /// environment.
    pub fn relaunched(&mut self, runtime_env: &BTreeMap<String, String>) {
        self.launched = skip_permissions_for_launch(runtime_env);
        self.pending = None;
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

/// Read the conversation's choice out of the selection a launch replays, and
/// drop what the agent cannot take from it: the record's [`PICK_KEY`], and a
/// bypass Mode value, which `agy acp` refuses. A record without the key that
/// names the bypass as its Mode (the composer row, `yolo`, a task's saved
/// selection, `codeg run --mode`) chose it. Under the bypass the agent's own
/// mode is not replayed either: it would only move the selector off the row.
pub(crate) fn take_launch_pick(
    mode_id: &mut Option<String>,
    config_values: &mut BTreeMap<String, String>,
) -> Option<bool> {
    let recorded = match config_values.remove(PICK_KEY).as_deref() {
        Some(PICK_ON) => Some(true),
        Some(PICK_OFF) => Some(false),
        _ => None,
    };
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
    pick
}

/// Drop the bypass from a new chat's default selection: it is always that one
/// chat's own pick.
pub(crate) fn strip_client_picks(values: &mut BTreeMap<String, String>) {
    values.remove(PICK_KEY);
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
/// on following the settings.
pub(crate) fn record_values(
    config_values: &mut BTreeMap<String, String>,
    bypass: &SessionBypass,
    agent_mode: Option<&str>,
) {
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

    #[test]
    fn the_row_is_added_once_and_shows_what_the_process_runs() {
        let mut options = vec![mode_option("accept-edits")];
        decorate(&mut options, &SessionBypass::default());
        let rows: Vec<_> = select(&options[0]).options.iter().map(|r| r.value.clone()).collect();
        assert_eq!(rows, ["default", "accept-edits", "auto", "plan", BYPASS]);
        assert_eq!(select(&options[0]).current_value, "accept-edits");
        assert_eq!(select(&options[0]).options[4].name, "Bypass permissions");

        let launched = SessionBypass {
            launched: true,
            ..SessionBypass::default()
        };
        decorate(&mut options, &launched);
        assert_eq!(select(&options[0]).options.len(), 5, "added once");
        assert_eq!(select(&options[0]).current_value, BYPASS);
    }

    #[test]
    fn other_selectors_are_left_alone() {
        let mut model = mode_option("default");
        model.id = "model".to_string();
        let mut options = vec![model.clone()];
        decorate(
            &mut options,
            &SessionBypass {
                launched: true,
                ..SessionBypass::default()
            },
        );
        assert_eq!(options, vec![model]);
    }

    #[test]
    fn a_pending_switch_shows_where_it_goes() {
        let mut bypass = SessionBypass {
            launched: true,
            ..SessionBypass::default()
        };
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

        // Changed back before the restart ran: no restart, and no choice.
        assert_eq!(bypass.pick("default"), PickOutcome::Forward);
        assert_eq!(bypass.pending, None);
        assert_eq!(bypass.pick, None);

        bypass.pick(BYPASS);
        bypass.relaunched(&env(&[(LAUNCH_OVERRIDE_ENV, "1")]));
        assert!(bypass.launched);
        assert_eq!(bypass.pending, None);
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
        // Recorded on: neither the key nor a mode reaches the agent.
        let mut mode = Some("default".to_string());
        let mut values = env(&[
            (PICK_KEY, "on"),
            (MODE_OPTION_ID, BYPASS),
            ("model", "gemini-4-neon"),
        ]);
        assert_eq!(take_launch_pick(&mut mode, &mut values), Some(true));
        assert_eq!(mode, None);
        assert_eq!(values, env(&[("model", "gemini-4-neon")]));

        // Recorded off: the agent's own mode is replayed.
        let mut mode = Some("accept-edits".to_string());
        let mut values = env(&[(PICK_KEY, "off"), (MODE_OPTION_ID, "accept-edits")]);
        assert_eq!(take_launch_pick(&mut mode, &mut values), Some(false));
        assert_eq!(mode.as_deref(), Some("accept-edits"));
        assert_eq!(values, env(&[(MODE_OPTION_ID, "accept-edits")]));

        // No record of a choice, the row as the Mode (a task, `codeg run`).
        let mut mode = None;
        let mut values = env(&[(MODE_OPTION_ID, BYPASS)]);
        assert_eq!(take_launch_pick(&mut mode, &mut values), Some(true));
        assert!(values.is_empty());

        // The standalone server's `yolo`, as a config value or a legacy mode.
        let mut mode = Some("default".to_string());
        let mut values = env(&[(MODE_OPTION_ID, "yolo"), ("model", "m")]);
        assert_eq!(take_launch_pick(&mut mode, &mut values), Some(true));
        assert_eq!(mode, None);
        assert_eq!(values, env(&[("model", "m")]));
        let mut mode = Some("yolo".to_string());
        let mut values = BTreeMap::new();
        assert_eq!(take_launch_pick(&mut mode, &mut values), Some(true));
        assert_eq!(mode, None);

        // Nothing about the bypass: untouched, the settings decide.
        let mut mode = Some("plan".to_string());
        let mut values = env(&[(MODE_OPTION_ID, "plan")]);
        assert_eq!(take_launch_pick(&mut mode, &mut values), None);
        assert_eq!(mode.as_deref(), Some("plan"));
        assert_eq!(values, env(&[(MODE_OPTION_ID, "plan")]));
    }

    #[test]
    fn a_new_chat_never_starts_from_another_chats_bypass() {
        let mut values = env(&[(MODE_OPTION_ID, BYPASS), (PICK_KEY, "on"), ("model", "m")]);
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
            pending: None,
        };
        record_values(&mut values, &chosen, Some("default"));
        assert_eq!(values, env(&[(MODE_OPTION_ID, BYPASS), (PICK_KEY, "on")]));

        // Left under the settings' Turbo: kept as off.
        let mut values = env(&[(MODE_OPTION_ID, "plan")]);
        let left = SessionBypass {
            launched: false,
            pick: Some(false),
            pending: None,
        };
        record_values(&mut values, &left, Some("plan"));
        assert_eq!(values, env(&[(MODE_OPTION_ID, "plan"), (PICK_KEY, "off")]));

        // The settings' Turbo, never chosen here: the agent's own mode.
        let mut values = env(&[(MODE_OPTION_ID, BYPASS)]);
        let settings = SessionBypass {
            launched: true,
            pick: None,
            pending: None,
        };
        record_values(&mut values, &settings, Some("accept-edits"));
        assert_eq!(values, env(&[(MODE_OPTION_ID, "accept-edits")]));
    }

    #[test]
    fn a_restart_replays_the_session_with_the_mode_it_leaves_for() {
        let current = env(&[
            (MODE_OPTION_ID, BYPASS),
            ("model", "gemini-4-neon"),
            ("thought_level", "high"),
        ]);
        let mut bypass = SessionBypass {
            launched: true,
            ..SessionBypass::default()
        };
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
}
