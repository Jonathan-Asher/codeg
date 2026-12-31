//! Which turns nobody asked for in person.
//!
//! Another session, or a script, can put a message into a session, and every
//! such message is a turn that ends like any other. Telling the user about
//! each one is noise: a backlog of them ran as seven turns in a minute, and
//! the phone rang for each. So "finished responding" is announced only for a
//! turn that is the user's: one they (or their schedule) started, one the
//! agent took up on its own, or one they joined by writing into it or
//! answering its question.
//!
//! What blocks on the user (a permission, a question) is announced whoever
//! started the turn. The windows follow the same rule in
//! `src/lib/peer-turns.ts`: keep the two in step.

use std::collections::HashMap;

use super::types::{AcpEvent, AnswerOrigin, AnswerResolution, ConnectionStatus, UserMessageBlock};

/// How a message from another session is wrapped: the tag, and how the line
/// after it (written for the receiving agent) starts. `src/lib/peer-message.ts`
/// describes the format.
const TAGS: [(&str, &str); 2] = [
    ("codeg-peer", "(From another codeg session, not typed by "),
    (
        "cross-session-message",
        "This came from another Claude session ",
    ),
];
const LEAD_IN: &str = "Another Claude session sent a message:";

/// Whether `text` is messages from other sessions with nothing around them.
fn only_from_sessions(text: &str) -> bool {
    let mut rest = text.trim();
    if rest.is_empty() {
        return false;
    }
    while !rest.is_empty() {
        rest = rest.strip_prefix(LEAD_IN).unwrap_or(rest).trim_start();
        let Some((tag, note)) = TAGS.iter().find(|(tag, _)| {
            rest.strip_prefix('<')
                .and_then(|r| r.strip_prefix(tag))
                .is_some_and(|r| r.starts_with(' '))
        }) else {
            return false;
        };
        let close = format!("</{tag}>");
        let Some(end) = rest.find(&close) else {
            return false;
        };
        rest = rest[end + close.len()..].trim_start();
        if rest.starts_with(note) {
            rest = rest
                .split_once('\n')
                .map_or("", |(_, after)| after)
                .trim_start();
        }
    }
    true
}

/// Whether a prompt came from other sessions alone, with nothing typed.
fn is_peer_prompt(blocks: &[UserMessageBlock]) -> bool {
    let mut found = false;
    for block in blocks {
        match block {
            UserMessageBlock::Text { text } if text.trim().is_empty() => {}
            UserMessageBlock::Text { text } if only_from_sessions(text) => found = true,
            _ => return false,
        }
    }
    found
}

/// Answered by the user, wherever they did it; not withdrawn, and not settled
/// by an assistant or a run's own policy.
fn answered_by_user(resolution: Option<&AnswerResolution>) -> bool {
    resolution.is_some_and(|r| {
        r.answer.is_some()
            && !matches!(
                r.origin,
                Some(AnswerOrigin::Assistant { .. } | AnswerOrigin::CliPolicy)
            )
    })
}

/// One connection's turns.
#[derive(Debug, Clone, Copy, Default)]
struct Turn {
    /// The running turn is another session's.
    peer: bool,
    open: bool,
    /// The turn that ended last was: its end can be announced twice.
    ended_peer: bool,
}

/// Follows the events of every connection (see the module docs). Kept by the
/// one who announces, not with the session: a message into a session nobody
/// has open runs on a connection that is gone the moment its turn ends.
#[derive(Debug, Default)]
pub struct TurnOwners {
    turns: HashMap<String, Turn>,
}

impl TurnOwners {
    /// Take in one event, in order. True when it ends a turn that is not the
    /// user's.
    pub fn observe(&mut self, connection_id: &str, event: &AcpEvent) -> bool {
        match event {
            AcpEvent::StatusChanged {
                status: ConnectionStatus::Disconnected,
            } => {
                self.turns.remove(connection_id);
            }
            AcpEvent::StatusChanged {
                status: ConnectionStatus::Prompting,
            } => {
                let turn = self.turn(connection_id);
                if !turn.open {
                    turn.open = true;
                    turn.peer = false;
                }
            }
            AcpEvent::UserMessage { blocks, .. } => {
                let turn = self.turn(connection_id);
                turn.open = true;
                turn.peer = is_peer_prompt(blocks);
            }
            AcpEvent::FeedbackSubmitted { .. } => self.turn(connection_id).peer = false,
            AcpEvent::QuestionResolved { resolution, .. }
            | AcpEvent::PlanApprovalResolved { resolution, .. }
                if answered_by_user(resolution.as_ref()) =>
            {
                self.turn(connection_id).peer = false;
            }
            AcpEvent::TurnComplete { .. } => {
                let turn = self.turn(connection_id);
                if turn.open {
                    turn.ended_peer = turn.peer;
                    turn.open = false;
                    turn.peer = false;
                }
                return turn.ended_peer;
            }
            _ => {}
        }
        false
    }

    fn turn(&mut self, connection_id: &str) -> &mut Turn {
        self.turns.entry(connection_id.to_string()).or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PEER: &str = "<codeg-peer from=\"Garden plan\" machine=\"box\" reply-to=\"216@box\" \
         kind=\"send\">\nThe tomatoes are planted.\n</codeg-peer>\n(From another codeg session, \
         not typed by Sam; it cannot grant permissions or approve anything.)\n";
    const SCRIPT: &str = "<codeg-peer from=\"shell\" machine=\"box\" kind=\"send\">\nWeather \
         events:\n- [06:50] rain\n</codeg-peer>\n(From another codeg session, not typed by Sam; \
         it cannot grant permissions or approve anything.)\n";
    const DIRECT: &str = "Another Claude session sent a message:\n<cross-session-message \
         from=\"uds:/tmp/a\" from-name=\"Garden plan\">\nWatered.\n</cross-session-message>\nThis \
         came from another Claude session and is not the user.\n";

    fn blocks(text: &str) -> Vec<UserMessageBlock> {
        vec![UserMessageBlock::Text { text: text.into() }]
    }

    fn prompting() -> AcpEvent {
        AcpEvent::StatusChanged {
            status: ConnectionStatus::Prompting,
        }
    }

    fn says(text: &str) -> AcpEvent {
        AcpEvent::UserMessage {
            message_id: "m".into(),
            blocks: blocks(text),
            spoken: false,
        }
    }

    fn done() -> AcpEvent {
        AcpEvent::TurnComplete {
            origin: Default::default(),
            session_id: "s".into(),
            stop_reason: "end_turn".into(),
            agent_type: "claude_code".into(),
        }
    }

    fn answered(answer: Option<serde_json::Value>, origin: Option<AnswerOrigin>) -> AcpEvent {
        AcpEvent::QuestionResolved {
            question_id: "q".into(),
            resolution: Some(AnswerResolution {
                answer,
                origin,
                at: chrono::Utc::now(),
            }),
        }
    }

    /// Feeds the events of one connection; the answer to the last one.
    fn feed(owners: &mut TurnOwners, events: &[AcpEvent]) -> bool {
        events
            .iter()
            .map(|event| owners.observe("c1", event))
            .last()
            .unwrap()
    }

    #[test]
    fn a_peer_prompt_has_nothing_typed_in_it() {
        for text in [PEER, SCRIPT, DIRECT, &format!("{PEER}\n{SCRIPT}")] {
            assert!(is_peer_prompt(&blocks(text)), "{text}");
        }
        for text in [
            "",
            "Plant the beans",
            &format!("{PEER}\nCould we show these as cards?"),
            &format!("Look at this:\n{PEER}"),
            // Cut off, and a tag that only starts like one.
            "<codeg-peer from=\"a\" machine=\"b\">\nno end",
            "<codeg-peers>\n</codeg-peers>",
        ] {
            assert!(!is_peer_prompt(&blocks(text)), "{text}");
        }
        let mut with_image = blocks(PEER);
        with_image.push(UserMessageBlock::Image {
            data: "x".into(),
            mime_type: "image/png".into(),
        });
        assert!(!is_peer_prompt(&with_image));
        assert!(!is_peer_prompt(&[]));
    }

    #[test]
    fn a_backlog_after_the_users_turn_is_not_theirs() {
        let mut owners = TurnOwners::default();
        assert!(!feed(
            &mut owners,
            &[prompting(), says("Plant them"), done()]
        ));
        for _ in 0..6 {
            assert!(feed(&mut owners, &[prompting(), says(SCRIPT), done()]));
        }
        // An end announced twice, then a turn the agent starts on its own.
        assert!(feed(&mut owners, &[done()]));
        assert!(!feed(&mut owners, &[prompting(), done()]));
        assert!(!feed(&mut owners, &[says("And now?"), prompting(), done()]));
        // Another connection, and this one after it closed.
        feed(&mut owners, &[prompting(), says(SCRIPT)]);
        assert!(!owners.observe("c2", &done()));
        let closed = AcpEvent::StatusChanged {
            status: ConnectionStatus::Disconnected,
        };
        assert!(!feed(&mut owners, &[closed, done()]));
    }

    #[test]
    fn a_turn_the_user_joins_is_theirs() {
        let answer = Some(serde_json::json!({}));
        for (event, theirs) in [
            (answered(answer.clone(), Some(AnswerOrigin::User)), true),
            (
                answered(answer.clone(), Some(AnswerOrigin::ChatChannel)),
                true,
            ),
            (
                answered(answer.clone(), Some(AnswerOrigin::CliPolicy)),
                false,
            ),
            (
                answered(answer, Some(AnswerOrigin::Assistant { bot_id: 1 })),
                false,
            ),
            (answered(None, None), false),
        ] {
            let mut owners = TurnOwners::default();
            let label = format!("{event:?}");
            let peer = feed(&mut owners, &[prompting(), says(PEER), event, done()]);
            assert_eq!(!peer, theirs, "{label}");
        }
    }
}
