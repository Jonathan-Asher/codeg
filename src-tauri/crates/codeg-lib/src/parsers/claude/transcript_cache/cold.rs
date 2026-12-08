//! The content of a cached transcript's older turns, kept compressed.
//!
//! A long transcript's detail is mostly tool output nobody scrolls back to,
//! yet every byte of it used to sit in memory as parsed strings. The cache
//! keeps the turns themselves (id, role, timestamps, usage: everything but
//! their blocks) and the content of the recent ones, and hands the blocks of
//! everything older to this store: serialized and zstd-compressed in chunks of
//! [`CHUNK_TURNS`] turns, so a page of older history decompresses only the
//! chunks it reads. Serialized text compresses to a fraction of the parsed
//! strings it came from.
//!
//! The blocks come back exactly as they went in: every field of a block is
//! serialized, and an absent optional field reads back as absent. (The one
//! value JSON cannot tell apart, a tool call's `meta` holding JSON `null`,
//! reads back as no `meta`; no parser writes one.)

use std::io;

use crate::models::{ContentBlock, MessageTurn};

/// Turns per chunk.
const CHUNK_TURNS: usize = 200;
/// zstd's fastest level: a whole parse compresses most of a long detail at
/// once, and repetitive tool output compresses well even so.
const LEVEL: i32 = 1;

struct Chunk {
    /// Index of the chunk's first turn.
    start: usize,
    len: usize,
    data: Vec<u8>,
}

/// Compressed blocks of the turns `0..end()`, in order.
#[derive(Default)]
pub(super) struct Cold {
    chunks: Vec<Chunk>,
    bytes: usize,
}

impl Cold {
    /// Every turn before this index is held here.
    pub(super) fn end(&self) -> usize {
        self.chunks.last().map_or(0, |c| c.start + c.len)
    }

    /// Heap held.
    pub(super) fn bytes(&self) -> usize {
        self.bytes + self.chunks.capacity() * std::mem::size_of::<Chunk>()
    }

    /// Hold the blocks of `turns`, which are the turns from index
    /// [`Self::end`] on. Nothing is kept when any chunk fails.
    pub(super) fn push(&mut self, turns: &[MessageTurn]) -> io::Result<()> {
        let mut start = self.end();
        let mut added = Vec::new();
        let mut bytes = 0;
        for group in turns.chunks(CHUNK_TURNS) {
            let blocks: Vec<&Vec<ContentBlock>> = group.iter().map(|t| &t.blocks).collect();
            let json = serde_json::to_vec(&blocks).map_err(io::Error::other)?;
            let mut data = zstd::stream::encode_all(&json[..], LEVEL)?;
            data.shrink_to_fit();
            bytes += data.capacity() + 16;
            added.push(Chunk {
                start,
                len: group.len(),
                data,
            });
            start += group.len();
        }
        self.chunks.extend(added);
        self.bytes += bytes;
        Ok(())
    }

    /// Put the blocks of the turns `from..to` back into `turns` (indexed as
    /// when they were pushed).
    pub(super) fn fill(&self, turns: &mut [MessageTurn], from: usize, to: usize) -> io::Result<()> {
        for chunk in &self.chunks {
            let end = chunk.start + chunk.len;
            if end <= from || chunk.start >= to {
                continue;
            }
            let json = zstd::stream::decode_all(&chunk.data[..])?;
            let blocks: Vec<Vec<ContentBlock>> =
                serde_json::from_slice(&json).map_err(io::Error::other)?;
            if blocks.len() != chunk.len {
                return Err(io::Error::other("a compressed chunk lost turns"));
            }
            for (i, turn_blocks) in blocks.into_iter().enumerate() {
                let at = chunk.start + i;
                if (from..to).contains(&at) {
                    if let Some(turn) = turns.get_mut(at) {
                        turn.blocks = turn_blocks;
                    }
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{AgentExecutionStats, AgentToolCall, ImageData, TurnRole, TurnUsage};
    use chrono::{TimeZone, Utc};

    fn turn(i: usize) -> MessageTurn {
        let blocks = match i % 4 {
            0 => vec![ContentBlock::Text {
                text: format!("שלום {i} 🌍\n\"quoted\" \\ back"),
            }],
            1 => vec![
                ContentBlock::Thinking { text: "hmm".into() },
                ContentBlock::ToolUse {
                    tool_use_id: Some(format!("t{i}")),
                    tool_name: "Bash".into(),
                    input_preview: None,
                    status: Some("completed".into()),
                    meta: Some(serde_json::json!({"a": [1, 2.5, -3], "b": {"c": "d"}})),
                },
                ContentBlock::ToolResult {
                    tool_use_id: Some(format!("t{i}")),
                    output_preview: Some("ok".into()),
                    is_error: false,
                    agent_stats: Some(AgentExecutionStats {
                        status: Some("completed".into()),
                        total_tokens: Some(99),
                        tool_calls: vec![AgentToolCall {
                            tool_name: "Grep".into(),
                            input_preview: Some("x".into()),
                            output_preview: None,
                            is_error: false,
                        }],
                        ..Default::default()
                    }),
                    images: vec![ImageData {
                        data: "aGk=".into(),
                        mime_type: "image/png".into(),
                        uri: None,
                    }],
                    exit_code: Some(-1),
                },
            ],
            2 => Vec::new(),
            _ => vec![ContentBlock::TurnError {
                message: "rate limited".into(),
            }],
        };
        MessageTurn {
            id: format!("turn-{i}"),
            role: TurnRole::Assistant,
            blocks,
            timestamp: Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).unwrap(),
            usage: Some(TurnUsage::default()),
            duration_ms: None,
            model: None,
            completed_at: None,
            agent_message_id: None,
            spoken: false,
            rewind_block: None,
        }
    }

    #[test]
    fn blocks_come_back_as_they_went_in() {
        let turns: Vec<MessageTurn> = (0..450).map(turn).collect();
        let mut cold = Cold::default();
        cold.push(&turns[..10]).unwrap();
        cold.push(&turns[10..450]).unwrap();
        assert_eq!(cold.end(), 450);
        assert!(cold.bytes() > 0);

        let mut stubs: Vec<MessageTurn> = turns
            .iter()
            .map(|t| MessageTurn {
                blocks: Vec::new(),
                ..t.clone()
            })
            .collect();
        // A window across chunk edges, then everything.
        cold.fill(&mut stubs, 195, 405).unwrap();
        for (i, t) in stubs.iter().enumerate() {
            let want = if (195..405).contains(&i) {
                serde_json::to_value(&turns[i].blocks).unwrap()
            } else {
                serde_json::json!([])
            };
            assert_eq!(serde_json::to_value(&t.blocks).unwrap(), want, "turn {i}");
        }
        cold.fill(&mut stubs, 0, 450).unwrap();
        assert_eq!(
            serde_json::to_value(&stubs).unwrap(),
            serde_json::to_value(&turns).unwrap()
        );
    }
}
