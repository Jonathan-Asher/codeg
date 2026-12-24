use crate::models::message::{ContentBlock, MessageTurn};

pub fn user_turn_text(turn: &MessageTurn) -> String {
    let joined: String = turn
        .blocks
        .iter()
        .filter_map(|b| match b {
            ContentBlock::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n");
    joined.split_whitespace().collect::<Vec<_>>().join(" ")
}
