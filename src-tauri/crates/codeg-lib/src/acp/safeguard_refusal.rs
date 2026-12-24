use crate::acp::types::AcpEvent;
use crate::models::agent::AgentType;

pub use codeg_parsers::acp::safeguard_refusal::*;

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
