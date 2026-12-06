//! What a `delegate_to_agent` call names as its target, read from its
//! arguments. Shared so codeg (`acp::delegation::types`) and the companion
//! parse a call the same way and can never disagree about which kind it is.

/// The target as the arguments name it, before codeg resolves an agent slug
/// into its own agent type.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum NamedTarget {
    /// One of the owner's assistants, by uid (`bot`).
    Bot(String),
    /// An old link's assistant (`assistant_id`).
    Assistant(i32),
    /// An agent, by its wire slug (`agent_type`), not yet checked.
    AgentType(String),
}

/// Why a call's arguments name no usable target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DelegationTargetError {
    /// `bot` is present but not a uid. Carries the raw value.
    InvalidBot(String),
    /// `assistant_id` is present but not a positive 32-bit integer (or a
    /// string of digits). Carries the raw value, for the refusal message.
    InvalidAssistantId(String),
    /// No `bot` or `assistant_id`, and `agent_type` is not an agent slug.
    InvalidAgentType(String),
    /// Neither field is present.
    Missing,
}

/// Read the target out of `delegate_to_agent` arguments.
///
/// `bot` first, then `assistant_id`, then `agent_type`. A present, non-null
/// `bot` or `assistant_id` decides, valid or not: falling through would
/// quietly run a call meant for an assistant on a bare agent. `assistant_id`
/// may be an integer or a string of digits (some hosts stringify every
/// argument). An `agent_type` string is returned as is; a non-string one is
/// [`DelegationTargetError::InvalidAgentType`].
pub fn named_target_from_args(
    args: &serde_json::Value,
) -> Result<NamedTarget, DelegationTargetError> {
    match args.get("bot") {
        None | Some(serde_json::Value::Null) => {}
        Some(serde_json::Value::String(raw)) if bot_uid_ok(raw.trim()) => {
            return Ok(NamedTarget::Bot(raw.trim().to_string()));
        }
        Some(serde_json::Value::String(raw)) => {
            return Err(DelegationTargetError::InvalidBot(raw.clone()));
        }
        Some(other) => return Err(DelegationTargetError::InvalidBot(other.to_string())),
    }
    match args.get("assistant_id") {
        None | Some(serde_json::Value::Null) => {}
        Some(raw) => return assistant_id_from_value(raw).map(NamedTarget::Assistant),
    }
    match args.get("agent_type") {
        None | Some(serde_json::Value::Null) => Err(DelegationTargetError::Missing),
        Some(serde_json::Value::String(raw)) => Ok(NamedTarget::AgentType(raw.clone())),
        Some(other) => Err(DelegationTargetError::InvalidAgentType(other.to_string())),
    }
}

/// An assistant's uid as codeg writes one (`[0-9a-z]`, at most 64): what a
/// `bot` argument may be.
fn bot_uid_ok(uid: &str) -> bool {
    !uid.is_empty()
        && uid.len() <= 64
        && uid
            .bytes()
            .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase() || b == b'-' || b == b'_')
}

fn assistant_id_from_value(raw: &serde_json::Value) -> Result<i32, DelegationTargetError> {
    let parsed = match raw {
        serde_json::Value::Number(n) => n.as_i64(),
        serde_json::Value::String(s) => {
            let s = s.trim();
            if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) {
                s.parse::<i64>().ok()
            } else {
                None
            }
        }
        _ => None,
    };
    parsed
        .filter(|id| *id >= 1)
        .and_then(|id| i32::try_from(id).ok())
        .ok_or_else(|| {
            DelegationTargetError::InvalidAssistantId(match raw {
                serde_json::Value::String(s) => s.clone(),
                other => other.to_string(),
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn bot_wins_then_assistant_then_agent_type() {
        let args = json!({"bot": " ab-1 ", "assistant_id": 3, "agent_type": "codex"});
        assert_eq!(
            named_target_from_args(&args),
            Ok(NamedTarget::Bot("ab-1".into()))
        );
        let args = json!({"assistant_id": "7", "agent_type": "codex"});
        assert_eq!(named_target_from_args(&args), Ok(NamedTarget::Assistant(7)));
        let args = json!({"agent_type": "codex"});
        assert_eq!(
            named_target_from_args(&args),
            Ok(NamedTarget::AgentType("codex".into()))
        );
    }

    #[test]
    fn a_present_invalid_field_decides() {
        assert_eq!(
            named_target_from_args(&json!({"bot": "No Caps", "agent_type": "codex"})),
            Err(DelegationTargetError::InvalidBot("No Caps".into()))
        );
        assert_eq!(
            named_target_from_args(&json!({"assistant_id": 0, "agent_type": "codex"})),
            Err(DelegationTargetError::InvalidAssistantId("0".into()))
        );
        assert_eq!(
            named_target_from_args(&json!({"agent_type": 5})),
            Err(DelegationTargetError::InvalidAgentType("5".into()))
        );
        assert_eq!(
            named_target_from_args(&json!({})),
            Err(DelegationTargetError::Missing)
        );
    }
}
