//! Keeping a conversation's own config choice when codeg cannot put it back.
//!
//! On every attach codeg replays the conversation's stored selection
//! (`connection::apply_preferred_session_options`). The agent opens the session
//! on its own defaults first, so a replay that fails leaves the session on
//! those. Some failures pass on their own: Claude Code checks a model it does
//! not ship with a live request, and while the API (or a proxy in front of it)
//! does not answer, it refuses the switch — "Couldn't confirm model … with the
//! API, so the model was not changed". Recording what the agent then runs as
//! the conversation's choice turns a minute's outage into a permanent model
//! change, and hands it to every fork made later.
//!
//! So such a value becomes a pending restore (`SessionState::config_restores`,
//! a [`ConfigRestoreInfo`] each):
//!
//! - the stored selection and a fork keep the conversation's choice
//!   ([`overlay_wanted_values`]);
//! - the connection retries on a short backoff ([`RetrySchedule`]), and once
//!   more just before the next prompt goes out;
//! - once codeg stops retrying on its own, clients show a notice with Try
//!   again and Keep <what the session runs>;
//! - the session reaching the choice, the user picking a value themselves, a
//!   `/model` typed in chat, or Keep ends it ([`reconcile`]).
//!
//! A failure that cannot pass (the agent no longer offers the value, refuses
//! it outright) is not a restore: as before, the session's own value stands.

use std::collections::BTreeMap;
use std::time::Duration;

use tokio::time::Instant;

use crate::acp::types::{ConfigRestoreInfo, SessionConfigKindInfo, SessionConfigOptionInfo};

/// The waits before each retry codeg makes on its own: the first counted from
/// the failed attach, each later one from the failure before it. With an agent
/// that takes ~15 s to give up per try, the last try ends about a minute and a
/// half after the attach.
pub(crate) const RETRY_DELAYS: [Duration; 3] = [
    Duration::from_secs(5),
    Duration::from_secs(15),
    Duration::from_secs(30),
];

/// How long one retry waits for the agent's answer. Only a safety net, well
/// past the agent's own give-up time: the connection loop waits on the retry,
/// and an agent that never answers must not hold it.
pub(crate) const ATTEMPT_TIMEOUT: Duration = Duration::from_secs(45);

/// Whether an agent's refusal to set a value may pass if asked again: the
/// agent could not confirm it with its API, or the request met a timeout, a
/// network failure or an overloaded upstream. Anything else (an unknown value,
/// invalid params) is the agent's verdict, not an outage.
pub(crate) fn failure_is_retryable(text: &str) -> bool {
    const PASSING: &[&str] = &[
        // Claude Code, for a model outside its own list: "Couldn't confirm
        // model "…" with the API, so the model was not changed."
        "couldn't confirm",
        "couldn\u{2019}t confirm",
        "could not confirm",
        "timed out",
        "timeout",
        "network",
        "fetch failed",
        "socket hang up",
        "econnrefused",
        "econnreset",
        "etimedout",
        "enotfound",
        "eai_again",
        "ehostunreach",
        "enetunreach",
        "connection refused",
        "connection reset",
        "connection error",
        "service unavailable",
        "bad gateway",
        "gateway timeout",
        "overloaded",
        "too many requests",
        "rate limit",
        " 429",
        " 502",
        " 503",
        " 504",
        " 529",
    ];
    let text = text.to_lowercase();
    PASSING.iter().any(|needle| text.contains(needle))
}

/// An option's current value, in the string form the selection stores.
fn current_value(option: &SessionConfigOptionInfo) -> String {
    match &option.kind {
        SessionConfigKindInfo::Select(select) => select.current_value.clone(),
        SessionConfigKindInfo::Boolean(boolean) => boolean.current_value.to_string(),
    }
}

/// The name the option lists `value` under, or the value itself.
fn value_label(option: &SessionConfigOptionInfo, value: &str) -> String {
    let SessionConfigKindInfo::Select(select) = &option.kind else {
        return value.to_string();
    };
    select
        .options
        .iter()
        .chain(select.groups.iter().flat_map(|group| group.options.iter()))
        .find(|row| row.value == value)
        .map(|row| row.name.clone())
        .unwrap_or_else(|| value.to_string())
}

/// The restore to record when setting `config_id` to `wanted` failed and
/// `options` is what the session runs: `None` when the option is not listed
/// (nothing to stand in for it) or already holds `wanted`.
pub(crate) fn pending_restore(
    options: &[SessionConfigOptionInfo],
    config_id: &str,
    wanted: &str,
    error: Option<String>,
    since_turn: u64,
) -> Option<ConfigRestoreInfo> {
    let option = options.iter().find(|o| o.id == config_id)?;
    let actual = current_value(option);
    if actual == wanted {
        return None;
    }
    Some(ConfigRestoreInfo {
        config_id: config_id.to_string(),
        option_name: option.name.clone(),
        wanted_value: wanted.to_string(),
        wanted: value_label(option, wanted),
        actual: value_label(option, &actual),
        actual_value: actual,
        retrying: true,
        error,
        since_turn,
    })
}

/// The pending restores once the session shows `options`.
///
/// - The option holds the wanted value: restored, so it ends.
/// - It still holds the value the restore stands in for: unchanged.
/// - It moved to a third value during or after a turn begun since the
///   restore was recorded: the user's doing (a `/model` in chat), so it ends
///   and the new value is the conversation's.
/// - It moved before that: the agent still settling its own default (Claude
///   applies the user's settings model after the resume answer), so the
///   restore now stands in for the new value.
///
/// An option the list leaves out keeps its restore: an agent may stop listing
/// an option for a while.
pub(crate) fn reconcile(
    restores: &[ConfigRestoreInfo],
    options: &[SessionConfigOptionInfo],
    turn_in_flight: bool,
    turns_completed: u64,
) -> Vec<ConfigRestoreInfo> {
    restores
        .iter()
        .filter_map(|restore| {
            let Some(option) = options.iter().find(|o| o.id == restore.config_id) else {
                return Some(restore.clone());
            };
            let current = current_value(option);
            if current == restore.wanted_value {
                return None;
            }
            if current == restore.actual_value {
                return Some(restore.clone());
            }
            if turn_in_flight || turns_completed > restore.since_turn {
                return None;
            }
            Some(ConfigRestoreInfo {
                actual: value_label(option, &current),
                actual_value: current,
                ..restore.clone()
            })
        })
        .collect()
}

/// Put each pending restore's wanted value over `values` — what the session
/// runs — so that what is stored for the conversation, or handed to a fork,
/// is still its own choice.
pub(crate) fn overlay_wanted_values(
    values: &mut BTreeMap<String, String>,
    restores: &[ConfigRestoreInfo],
) {
    for restore in restores {
        values.insert(restore.config_id.clone(), restore.wanted_value.clone());
    }
}

/// When the connection retries its pending restores on its own: after each
/// of [`RETRY_DELAYS`], and once more just before the next prompt. Kept by the
/// connection loop, which starts it from the restores an attach left.
#[derive(Debug, Default)]
pub(crate) struct RetrySchedule {
    /// Index into [`RETRY_DELAYS`] of the retry `due` is for.
    next: usize,
    due: Option<Instant>,
    before_prompt: bool,
}

impl RetrySchedule {
    pub(crate) fn start(pending: bool, now: Instant) -> Self {
        if !pending {
            return Self::default();
        }
        Self {
            next: 0,
            due: Some(now + RETRY_DELAYS[0]),
            before_prompt: true,
        }
    }

    /// When the next retry is due, if one is.
    pub(crate) fn due(&self) -> Option<Instant> {
        self.due
    }

    /// Whether the retry now due is the last one codeg makes on its own.
    pub(crate) fn is_last(&self) -> bool {
        self.next + 1 >= RETRY_DELAYS.len()
    }

    /// A due retry ran; `settled` = nothing is pending any more.
    pub(crate) fn attempted(&mut self, settled: bool, now: Instant) {
        self.next += 1;
        self.due = match RETRY_DELAYS.get(self.next) {
            Some(delay) if !settled => Some(now + *delay),
            _ => None,
        };
        if settled {
            self.before_prompt = false;
        }
    }

    /// Whether to retry before the prompt about to go out. Only once.
    pub(crate) fn take_before_prompt(&mut self) -> bool {
        std::mem::take(&mut self.before_prompt)
    }

    /// Nothing is pending any more: no further retries.
    pub(crate) fn settle(&mut self) {
        self.due = None;
        self.before_prompt = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::types::{SessionConfigSelectInfo, SessionConfigSelectOptionInfo};

    fn row(value: &str, name: &str) -> SessionConfigSelectOptionInfo {
        SessionConfigSelectOptionInfo {
            value: value.into(),
            name: name.into(),
            description: None,
            reasoning_efforts: None,
        }
    }

    fn model_option(current: &str) -> SessionConfigOptionInfo {
        SessionConfigOptionInfo {
            id: "model".into(),
            name: "Model".into(),
            description: None,
            category: Some("model".into()),
            kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                current_value: current.into(),
                options: vec![
                    row("default", "Opus 5.5"),
                    row("sonnet", "Sonnet 5.5"),
                    row("claude-fable-5-2", "Fable 5.2"),
                ],
                groups: Vec::new(),
            }),
            recommended_value: None,
        }
    }

    #[test]
    fn an_unconfirmed_model_and_an_outage_may_pass_but_a_refusal_does_not() {
        assert!(failure_is_retryable(
            "Internal error: Couldn't confirm model \"claude-fable-5-2\" with the API, \
             so the model was not changed."
        ));
        assert!(failure_is_retryable("request timed out"));
        assert!(failure_is_retryable("connect ECONNREFUSED 127.0.0.1:8787"));
        assert!(failure_is_retryable("API Error: 529 overloaded"));
        assert!(!failure_is_retryable(
            "Invalid params: unknown model \"claude-fable-9\""
        ));
        assert!(!failure_is_retryable(
            "Cannot change provider: CLINE_PROVIDER environment variable is set"
        ));
    }

    #[test]
    fn a_restore_names_both_values_as_the_option_lists_them() {
        let restore = pending_restore(
            &[model_option("sonnet")],
            "model",
            "claude-fable-5-2",
            Some("no".into()),
            3,
        )
        .expect("recorded");
        assert_eq!(restore.wanted, "Fable 5.2");
        assert_eq!(restore.actual, "Sonnet 5.5");
        assert_eq!(restore.actual_value, "sonnet");
        assert!(restore.retrying);
        assert_eq!(restore.since_turn, 3);
        // Nothing to stand in for: already there, or not listed at all.
        assert!(pending_restore(
            &[model_option("claude-fable-5-2")],
            "model",
            "claude-fable-5-2",
            None,
            0
        )
        .is_none());
        assert!(pending_restore(&[model_option("sonnet")], "effort", "high", None, 0).is_none());
    }

    #[test]
    fn reaching_the_choice_ends_a_restore_and_the_fallback_keeps_it() {
        let restore = pending_restore(
            &[model_option("sonnet")],
            "model",
            "claude-fable-5-2",
            None,
            0,
        )
        .unwrap();
        let kept = reconcile(std::slice::from_ref(&restore), &[model_option("sonnet")], false, 0);
        assert_eq!(kept, vec![restore.clone()]);
        assert!(reconcile(
            std::slice::from_ref(&restore),
            &[model_option("claude-fable-5-2")],
            false,
            0
        )
        .is_empty());
        // An option the list leaves out keeps its restore.
        assert_eq!(reconcile(std::slice::from_ref(&restore), &[], false, 0), vec![restore.clone()]);
    }

    #[test]
    fn the_agent_settling_moves_a_restore_and_the_user_moving_ends_it() {
        let restore = pending_restore(
            &[model_option("default")],
            "model",
            "claude-fable-5-2",
            None,
            2,
        )
        .unwrap();
        // Before any turn: the agent applying its settings default.
        let moved = reconcile(std::slice::from_ref(&restore), &[model_option("sonnet")], false, 2);
        assert_eq!(moved.len(), 1);
        assert_eq!(moved[0].actual_value, "sonnet");
        assert_eq!(moved[0].actual, "Sonnet 5.5");
        assert_eq!(moved[0].wanted_value, "claude-fable-5-2");
        // In a turn, or after one: the user's `/model`.
        assert!(reconcile(
            std::slice::from_ref(&restore),
            &[model_option("sonnet")],
            true,
            2
        )
        .is_empty());
        assert!(reconcile(&[restore], &[model_option("sonnet")], false, 3).is_empty());
    }

    #[test]
    fn the_stored_values_keep_the_conversations_choice() {
        let restore = pending_restore(
            &[model_option("sonnet")],
            "model",
            "claude-fable-5-2",
            None,
            0,
        )
        .unwrap();
        let mut values = BTreeMap::from([
            ("model".to_string(), "sonnet".to_string()),
            ("effort".to_string(), "high".to_string()),
        ]);
        overlay_wanted_values(&mut values, &[restore]);
        assert_eq!(values["model"], "claude-fable-5-2");
        assert_eq!(values["effort"], "high");
    }

    #[tokio::test]
    async fn retries_follow_the_backoff_and_stop_when_settled_or_spent() {
        let now = Instant::now();
        assert_eq!(RetrySchedule::start(false, now).due(), None);

        let mut schedule = RetrySchedule::start(true, now);
        assert_eq!(schedule.due(), Some(now + RETRY_DELAYS[0]));
        assert!(!schedule.is_last());
        schedule.attempted(false, now);
        assert_eq!(schedule.due(), Some(now + RETRY_DELAYS[1]));
        schedule.attempted(false, now);
        assert_eq!(schedule.due(), Some(now + RETRY_DELAYS[2]));
        assert!(schedule.is_last());
        schedule.attempted(false, now);
        assert_eq!(schedule.due(), None, "spent");
        // The try before the next prompt is still owed, once.
        assert!(schedule.take_before_prompt());
        assert!(!schedule.take_before_prompt());

        let mut schedule = RetrySchedule::start(true, now);
        schedule.attempted(true, now);
        assert_eq!(schedule.due(), None);
        assert!(!schedule.take_before_prompt(), "settled: nothing to retry");
    }
}
