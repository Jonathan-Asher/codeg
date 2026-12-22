//! A content refusal that reaches codeg dressed as a sign-in failure.
//!
//! The model provider's safety classifier can refuse what a request contains.
//! Behind the local account pool that refusal is passed through as an HTTP 403
//! ("…'s safeguards flagged this message (cyber category). …"), and Claude
//! Code files every 403 under `authentication_failed`, so the turn's error
//! reads "Failed to authenticate. API Error: 403 …'s safeguards flagged this
//! message (cyber category). …". claude-agent-acp maps that error kind to
//! ACP's `authRequired`. Taken at its word, codeg would restart the agent to
//! send the prompt once more (the CLI is signed in, so the refusing process
//! looks stale — see `claude_auth`), get the same refusal, and then ask the
//! user to sign in to an account that is fine.
//!
//! The rejection carries none of that text (claude-agent-acp's v1 core answers
//! with a bare `authRequired`), so the refusal is read where the text is: the
//! raw SDK mirror (`_claude/sdkMessage`), whose top-level assistant error and
//! error `result` reach the turn loop before the prompt's answer does (the
//! loop reads updates first). The rejection's own message and data are read
//! too: the adapter's v2 core puts the error text in the message.
//!
//! claude-agent-acp 0.117.1 (#1818) tells a 403 from a sign-out: it answers the
//! prompt with a normal `end_turn` that carries an AIR failure record of the
//! reason [`FORBIDDEN_REASON`], action `retry`, titled with the raw error. Taken
//! at its word, codeg would show that text over a Retry button that gets the
//! same refusal, and report a refused delegated child as one that finished
//! without a word. [`in_failure_record`] reads the refusal there. Any other
//! 403 (a firewall's, a gateway's) keeps the record. Both shapes stay
//! supported, since an adapter from before 0.117.1 can be the one installed.
//!
//! The turn then ends as a `refusal` with its own verdict ([`ERROR_CODE`]),
//! which names the classifier's category when the text gives one and offers
//! neither a sign-in nor a retry.

use std::sync::LazyLock;

use regex::Regex;

use crate::acp::types::AcpEvent;
use crate::models::agent::AgentType;

/// The verdict's code: the frontend's localized line, with no Sign in button.
pub(crate) const ERROR_CODE: &str = "turn_failed_safeguard_refusal";

/// The stop reason the turn ends with. ACP's own `refusal` ("the agent refuses
/// to continue") is what happened, and every reader of stop reasons (the
/// conversation status, the pet, a parent's delegation outcome) already knows
/// it as a failed turn.
pub(crate) const STOP_REASON: &str = "refusal";

/// The `reason` claude-agent-acp gives the failure record of an HTTP 403 that a
/// new sign-in cannot fix (`AIR_FAILURE_POLICY.forbidden`).
const FORBIDDEN_REASON: &str = "forbidden";

/// A request the safety classifier refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SafeguardRefusal {
    /// The classifier's category ("cyber", "reasoning extraction"), as
    /// lower-case words; `None` when the text names none.
    pub category: Option<String>,
}

/// Wording only a refusal of a request's CONTENT uses: the classifier's
/// "safeguards flagged / stopped / blocked", a Usage Policy refusal, the
/// pool's "the request content was refused" and its `request_refused` error
/// type. None of it occurs in a real sign-in failure ("OAuth token has
/// expired", "invalid x-api-key", "Not logged in · Please run /login").
static REFUSAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)",
        r"\bsafeguards?\b[^.\n]{0,40}?\b(?:flag|stop|block|refus)",
        r"|\b(?:flagged|blocked|stopped|refused)\s+by\s+(?:\S+\s+){0,2}?safeguards?\b",
        r"|\busage\s+polic(?:y|ies)\b",
        r"|\bcontent\s+was\s+refused\b",
        r"|\brequest_refused\b",
    ))
    .expect("valid refusal pattern")
});

/// An account the provider shut (disabled, suspended, …) is not a refusal of
/// one request, even when the notice cites the Usage Policy: signing in again,
/// or another account, is what fixes it.
static ACCOUNT_SHUT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\b(?:account|organi[sz]ation)\s+(?:has\s+been|was|is)\s+(?:disabled|suspended|banned|deactivated|restricted)\b",
    )
    .expect("valid account pattern")
});

/// The category as the pool words it ("(cyber category)"), or as a
/// `"category": "cyber"` field.
static CATEGORY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)\(\s*([a-z][a-z0-9_-]{0,31})\s+category\s*\)|\bcategory\b["']?\s*[:=]\s*["']?([a-z][a-z0-9_-]{0,31})"#,
    )
    .expect("valid category pattern")
});

/// The refusal `text` reports, if it reports one.
pub(crate) fn classify(text: &str) -> Option<SafeguardRefusal> {
    if !REFUSAL.is_match(text) || ACCOUNT_SHUT.is_match(text) {
        return None;
    }
    let category = CATEGORY
        .captures(text)
        .and_then(|caps| caps.get(1).or_else(|| caps.get(2)))
        .map(|m| m.as_str().to_ascii_lowercase().replace(['_', '-'], " "))
        .map(|words| words.trim().to_string())
        .filter(|words| !words.is_empty() && words != "unknown" && words != "none");
    Some(SafeguardRefusal { category })
}

/// Keep `latest` up to date with one raw SDK message (`_claude/sdkMessage`
/// params): a message that reports the turn's error — a top-level assistant
/// message carrying an `error`, or an error `result` — sets it to what that
/// error is (`None` for anything but a refusal), so the latest error decides.
/// Every other message leaves it alone.
pub(crate) fn note_claude_sdk_message(
    params: &serde_json::Value,
    latest: &mut Option<SafeguardRefusal>,
) {
    if let Some(text) = params.get("message").and_then(reported_error_text) {
        *latest = classify(&text);
    }
}

fn reported_error_text(message: &serde_json::Value) -> Option<String> {
    match message.get("type")?.as_str()? {
        "assistant" => {
            // A sub-agent's failed request is its own; the turn goes on.
            if message
                .get("parent_tool_use_id")
                .is_some_and(|v| !v.is_null())
            {
                return None;
            }
            if message.get("error").is_none_or(serde_json::Value::is_null) {
                return None;
            }
            Some(content_text(message.get("message")?.get("content")?))
        }
        "result" => {
            if message.get("is_error").and_then(serde_json::Value::as_bool) != Some(true) {
                return None;
            }
            message
                .get("result")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        }
        _ => None,
    }
}

fn content_text(content: &serde_json::Value) -> String {
    match content {
        serde_json::Value::String(text) => text.clone(),
        serde_json::Value::Array(blocks) => blocks
            .iter()
            .filter(|block| block.get("type").and_then(|t| t.as_str()) == Some("text"))
            .filter_map(|block| block.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// The refusal a rejected prompt's own words report: its message and data.
pub(crate) fn in_rejection(e: &agent_client_protocol::Error) -> Option<SafeguardRefusal> {
    let mut text = e.message.clone();
    if let Some(data) = &e.data {
        text.push('\n');
        match data.as_str() {
            Some(s) => text.push_str(s),
            None => text.push_str(&data.to_string()),
        }
    }
    classify(&text)
}

/// The refusal behind the AIR failure record (`sessionFailure`, as the adapter
/// sent it) that an answered prompt carries. `seen` is what the turn's raw SDK
/// stream reported as its latest error; a custom agent that runs the adapter has
/// no such stream, and the record's own words are read.
pub(crate) fn in_failure_record(
    record: &serde_json::Value,
    seen: Option<SafeguardRefusal>,
) -> Option<SafeguardRefusal> {
    let field = |key: &str| record.get(key).and_then(serde_json::Value::as_str);
    if field("reason") != Some(FORBIDDEN_REASON) {
        return None;
    }
    seen.or_else(|| {
        [field("title"), field("details")]
            .into_iter()
            .flatten()
            .find_map(classify)
    })
}

/// The verdict's English line: the backend's own account of the turn, and the
/// fallback for a client that does not know [`ERROR_CODE`]. The frontend reads
/// the category back out of "refused this request (cyber)", so keep that part
/// as it is.
pub(crate) fn message(agent_type: AgentType, refusal: &SafeguardRefusal) -> String {
    let category = refusal
        .category
        .as_deref()
        .map(|c| format!(" ({c})"))
        .unwrap_or_default();
    format!(
        "{agent_type}'s safety filter refused this request{category}. Your sign-in is fine. \
         Rephrase or split the request, or continue with another model."
    )
}

/// The non-terminal `Error` that tells the user, paired with the turn's
/// `TurnComplete` (see `turn_failure_error_event`).
pub(crate) fn error_event(agent_type: AgentType, refusal: &SafeguardRefusal) -> AcpEvent {
    AcpEvent::Error {
        message: message(agent_type, refusal),
        agent_type: agent_type.to_string(),
        code: Some(ERROR_CODE.to_string()),
        details: None,
        terminal: false,
    }
}

/// Claude Code's record of a failed request without the "Failed to
/// authenticate." it puts before every 403, when what follows is a refusal:
/// the rest is the true account, and that lead-in would send the reader to
/// their sign-in. Any other text comes back as it is.
pub(crate) fn without_sign_in_lead(text: &str) -> &str {
    match text.trim_start().strip_prefix("Failed to authenticate.") {
        Some(rest) if classify(rest).is_some() => rest.trim_start(),
        _ => text,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The pool's pass-through of a refusal, as Claude Code recorded it
    /// (2026-12-06).
    const POOL_REFUSAL: &str = "Failed to authenticate. API Error: 403 Anthropic's safeguards \
        flagged this message (cyber category). This is not a usage limit and no account is at \
        fault \u{2014} the request content was refused. Adjust or split the content and try again.";

    fn refusal(category: Option<&str>) -> Option<SafeguardRefusal> {
        Some(SafeguardRefusal {
            category: category.map(str::to_string),
        })
    }

    #[test]
    fn the_pool_refusal_is_a_refusal_with_its_category() {
        assert_eq!(classify(POOL_REFUSAL), refusal(Some("cyber")));
    }

    #[test]
    fn a_direct_refusal_without_the_pool_sentence_is_one_too() {
        assert_eq!(
            classify(
                "Failed to authenticate. API Error: 403 Anthropic's safeguards flagged this \
                 message (bio category)."
            ),
            refusal(Some("bio"))
        );
        // The API's error body, as the CLI quotes it.
        assert_eq!(
            classify(
                r#"Failed to authenticate. API Error: 403 {"type":"error","error":{"type":"request_refused","message":"refused","category":"reasoning_extraction"}}"#
            ),
            refusal(Some("reasoning extraction"))
        );
        // Curly apostrophe, other verb, no category.
        assert_eq!(
            classify("API Error: 403 The model\u{2019}s safeguards stopped the response."),
            refusal(None)
        );
        // An unknown category is no category.
        assert_eq!(
            classify("Anthropic's safeguards flagged this message (unknown category)."),
            refusal(None)
        );
    }

    #[test]
    fn a_usage_policy_refusal_is_a_refusal() {
        assert_eq!(
            classify("Failed to authenticate. API Error: 403 This request appears to violate our Usage Policy."),
            refusal(None)
        );
        assert_eq!(
            classify(
                "API Error: Claude Code is unable to respond to this request, which appears to \
                 violate our Usage Policy."
            ),
            refusal(None)
        );
    }

    #[test]
    fn real_sign_in_failures_are_not_refusals() {
        for text in [
            "Failed to authenticate. API Error: 401 OAuth token has expired. Please obtain a new token or refresh your existing token.",
            r#"Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}"#,
            "Not logged in \u{b7} Please run /login",
            "Login expired \u{b7} Run /login to sign in again",
            "Failed to authenticate. API Error: 403 Your balance is too low.",
            "Failed to authenticate. API Error: 403 OAuth token does not meet scope requirement user:inference",
            "Authentication required",
            // An account the provider shut is a sign-in matter, Usage Policy or not.
            "API Error: 403 This organization has been disabled for violating our Usage Policy.",
            "Your account has been suspended. See our usage policies.",
        ] {
            assert_eq!(classify(text), None, "{text}");
        }
    }

    fn sdk(message: serde_json::Value) -> serde_json::Value {
        serde_json::json!({ "sessionId": "s1", "message": message })
    }

    fn assistant_error(text: &str) -> serde_json::Value {
        sdk(serde_json::json!({
            "type": "assistant",
            "parent_tool_use_id": null,
            "error": "authentication_failed",
            "message": {
                "model": "<synthetic>",
                "role": "assistant",
                "content": [{ "type": "text", "text": text }],
            },
        }))
    }

    #[test]
    fn the_raw_stream_reports_the_turns_latest_error() {
        let mut latest = None;
        note_claude_sdk_message(&assistant_error(POOL_REFUSAL), &mut latest);
        assert_eq!(latest, refusal(Some("cyber")));

        // Frames that report no error leave it alone: the model's text, a
        // sub-agent's failed request, a successful result, other frames.
        for frame in [
            sdk(serde_json::json!({
                "type": "assistant",
                "parent_tool_use_id": null,
                "message": { "content": [{ "type": "text", "text": "violates our Usage Policy" }] },
            })),
            sdk(serde_json::json!({
                "type": "assistant",
                "parent_tool_use_id": "toolu_1",
                "error": "authentication_failed",
                "message": { "content": [{ "type": "text", "text": "Not logged in" }] },
            })),
            sdk(
                serde_json::json!({ "type": "result", "subtype": "success", "is_error": false, "result": "done" }),
            ),
            sdk(serde_json::json!({ "type": "system", "subtype": "init" })),
            serde_json::json!({ "sessionId": "s1" }),
        ] {
            note_claude_sdk_message(&frame, &mut latest);
            assert_eq!(latest, refusal(Some("cyber")), "{frame}");
        }

        // A later error decides: a real sign-in failure clears it…
        note_claude_sdk_message(
            &assistant_error("Not logged in \u{b7} Please run /login"),
            &mut latest,
        );
        assert_eq!(latest, None);
        // …and an error result reports one as well.
        note_claude_sdk_message(
            &sdk(serde_json::json!({
                "type": "result",
                "subtype": "success",
                "is_error": true,
                "result": POOL_REFUSAL,
            })),
            &mut latest,
        );
        assert_eq!(latest, refusal(Some("cyber")));
    }

    #[test]
    fn a_rejection_can_carry_the_refusal_itself() {
        // The adapter's v2 core: the error text is the message.
        let mut e = agent_client_protocol::Error::auth_required();
        e.message = POOL_REFUSAL.to_string();
        assert_eq!(in_rejection(&e), refusal(Some("cyber")));
        // Or in its data.
        assert_eq!(
            in_rejection(&agent_client_protocol::Error::auth_required().data(POOL_REFUSAL)),
            refusal(Some("cyber"))
        );
        // The v1 core's bare rejection, and a real sign-in's, say nothing.
        assert_eq!(
            in_rejection(&agent_client_protocol::Error::auth_required()),
            None
        );
        assert_eq!(
            in_rejection(&agent_client_protocol::Error::auth_required().data("Please sign in")),
            None
        );
    }

    #[test]
    fn a_forbidden_record_can_be_the_refusal() {
        let record = |reason: &str, title: &str| {
            serde_json::json!({
                "id": "turn-1:error",
                "revision": 1,
                "category": "service",
                "severity": "error",
                "title": title,
                "reason": reason,
                "actions": ["retry"],
            })
        };
        // What the raw SDK stream reported decides, and without it the
        // record's own words do.
        assert_eq!(
            in_failure_record(
                &record("forbidden", "The request to Claude was refused."),
                refusal(Some("bio"))
            ),
            refusal(Some("bio"))
        );
        assert_eq!(
            in_failure_record(&record("forbidden", POOL_REFUSAL), None),
            refusal(Some("cyber"))
        );
        // Another 403 is the adapter's to tell.
        assert_eq!(
            in_failure_record(
                &record(
                    "forbidden",
                    "Failed to authenticate. API Error: 403 Attention Required! | Cloudflare"
                ),
                None
            ),
            None
        );
        // So is every other failure.
        assert_eq!(
            in_failure_record(&record("other", POOL_REFUSAL), refusal(Some("cyber"))),
            None
        );
    }

    #[test]
    fn the_verdict_says_the_sign_in_is_fine_and_names_the_category() {
        let AcpEvent::Error {
            message,
            code,
            terminal,
            ..
        } = error_event(AgentType::ClaudeCode, &refusal(Some("cyber")).unwrap())
        else {
            panic!("an error event");
        };
        assert_eq!(code.as_deref(), Some(ERROR_CODE));
        assert!(!terminal, "the connection outlives the turn");
        assert_eq!(
            message,
            "Claude Code's safety filter refused this request (cyber). Your sign-in is fine. \
             Rephrase or split the request, or continue with another model."
        );
        assert!(!message.to_lowercase().contains("sign in again"));
        assert_eq!(
            super::message(AgentType::ClaudeCode, &SafeguardRefusal { category: None }),
            "Claude Code's safety filter refused this request. Your sign-in is fine. \
             Rephrase or split the request, or continue with another model."
        );
    }

    #[test]
    fn only_a_refusal_loses_the_sign_in_lead() {
        assert_eq!(
            without_sign_in_lead(POOL_REFUSAL),
            POOL_REFUSAL
                .strip_prefix("Failed to authenticate. ")
                .unwrap()
        );
        let expired = "Failed to authenticate. API Error: 401 OAuth token has expired.";
        assert_eq!(without_sign_in_lead(expired), expired);
        assert_eq!(without_sign_in_lead("API Error: 503"), "API Error: 503");
    }
}
