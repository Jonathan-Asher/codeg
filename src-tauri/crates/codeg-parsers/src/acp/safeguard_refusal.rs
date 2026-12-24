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

use crate::models::agent::AgentType;

/// The verdict's code: the frontend's localized line, with no Sign in button.
pub const ERROR_CODE: &str = "turn_failed_safeguard_refusal";

/// The stop reason the turn ends with. ACP's own `refusal` ("the agent refuses
/// to continue") is what happened, and every reader of stop reasons (the
/// conversation status, the pet, a parent's delegation outcome) already knows
/// it as a failed turn.
pub const STOP_REASON: &str = "refusal";

/// The `reason` claude-agent-acp gives the failure record of an HTTP 403 that a
/// new sign-in cannot fix (`AIR_FAILURE_POLICY.forbidden`).
const FORBIDDEN_REASON: &str = "forbidden";

/// A request the safety classifier refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SafeguardRefusal {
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
pub fn classify(text: &str) -> Option<SafeguardRefusal> {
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
pub fn note_claude_sdk_message(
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
pub fn in_rejection(e: &agent_client_protocol::Error) -> Option<SafeguardRefusal> {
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
pub fn in_failure_record(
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
pub fn message(agent_type: AgentType, refusal: &SafeguardRefusal) -> String {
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

/// Claude Code's record of a failed request without the "Failed to
/// authenticate." it puts before every 403, when what follows is a refusal:
/// the rest is the true account, and that lead-in would send the reader to
/// their sign-in. Any other text comes back as it is.
pub fn without_sign_in_lead(text: &str) -> &str {
    match text.trim_start().strip_prefix("Failed to authenticate.") {
        Some(rest) if classify(rest).is_some() => rest.trim_start(),
        _ => text,
    }
}

