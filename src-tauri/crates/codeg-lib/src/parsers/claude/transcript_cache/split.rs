//! The frozen part of a cached transcript: the turns an append no longer
//! rebuilds.
//!
//! Feeding appended lines costs what was appended, but building the detail
//! (Stage B, `assemble_detail`) used to run over every message of the
//! transcript on every append, and the parser state kept every message to do
//! it. So the transcript is cut in two at a *cut*: the messages before it are
//! *frozen* — their turns are kept, and the parser state keeps only a
//! tombstone of each message (its role and times, no content) — and only the
//! *live* messages after it are rebuilt into turns on each append. The live
//! part keeps a few dozen turns ([`super::Policy`]); once it holds more, the
//! cut moves forward.
//!
//! Building the live part on its own gives exactly the turns a whole parse
//! gives for it, and leaves the frozen turns exactly as a whole parse leaves
//! them, as long as nothing reaches across the cut. The cut is placed where
//! nothing does, and every append checks that nothing it brought does either
//! ([`Split::check`]); anything that would makes the transcript parsed whole
//! again, which moves the cut to a fresh place. What reaches across, pass by
//! pass:
//!
//! * **Feeding** (Stage A) writes into earlier messages only through the last
//!   message, the last assistant message, a `/compact` slot at most two
//!   messages back, and the message owning an API call's usage. A cut leaves
//!   an assistant message and enough messages after it, so only the usage
//!   owner can be frozen: an appended line naming a frozen owner's API
//!   message makes the append parse whole ([`reaches_frozen_usage`]).
//! * **Grouping** starts a turn at every message but a tool result following
//!   an assistant message; the cut is a typed prompt, which always starts one,
//!   and the live turns are numbered from where the frozen ones stop.
//! * **Relocating tool results** moves a result to the turn of its call: no
//!   live call may share an id with a frozen call or result, and no live
//!   result may answer a frozen call. A relocation anywhere drops every turn
//!   left without blocks, so the live part drops them too once one happened
//!   in the frozen part, and a frozen turn without blocks forbids any.
//! * **Background tasks**: a launch's card is rewritten from the task's latest
//!   notification. The frozen cards are checked against the notifications
//!   they were frozen with; a cut prefers to leave a launch still waiting for
//!   its notification live.
//! * **Durations** run a cursor through the turns, advanced by the turns'
//!   ends and by turn-start markers. The cut is a prompt no earlier message
//!   ends after, so the cursor is at that prompt either way; a marker landing
//!   before the cut's bound makes the append parse whole.
//! * **Route frames** are removed turn by turn; the context-window reading,
//!   the turn count, the sub-agent spend and the session totals are computed
//!   over the frozen and live turns together (`super::splice`).

use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};

use chrono::{DateTime, Utc};

use super::super::{
    assemble_detail_with, feed_transcript_bytes, is_tool_result_only,
    latest_claude_context_window_used_tokens, AssembleOpts, Assembled, BackgroundNotification,
    ClaudeRecordAccumulator,
};
use super::Stamp;
use crate::models::{ContentBlock, ConversationDetail, MessageRole, MessageTurn, UnifiedMessage};
use crate::parsers::{message_turn_count, sanitize_detail};

/// Why an append could not be built on the frozen turns.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Guard {
    /// A tool call or result shares an id with a frozen one.
    ToolIds,
    /// A frozen background-task card would read differently.
    BackgroundTask,
    /// A turn-start marker landed among the frozen turns.
    Marker,
    /// A frozen turn without blocks would be dropped.
    EmptyTurn,
    /// An appended line names the API call a frozen message owns the usage of.
    UsageOwner,
    /// The live turns built on their own differ from the whole parse's.
    Mismatch,
}

impl Guard {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Guard::ToolIds => "tool ids across the cut",
            Guard::BackgroundTask => "frozen background task",
            Guard::Marker => "turn marker before the cut",
            Guard::EmptyTurn => "frozen turn without blocks",
            Guard::UsageOwner => "usage owned by a frozen message",
            Guard::Mismatch => "live turns differ",
        }
    }
}

/// Where to cut: the first live message and the number of its turn.
#[derive(Clone, Copy, Debug)]
pub(super) struct Cut {
    pub base: usize,
    pub id_offset: usize,
    /// The latest end of any message before the cut.
    bound: Option<DateTime<Utc>>,
}

/// What is frozen, and what an append must not reach.
#[derive(Clone, Debug, Default)]
pub(super) struct Split {
    /// Messages before this index are tombstones in the kept parser state.
    pub base: usize,
    /// The number in the id of the first live turn (`turn-<n>`).
    pub id_offset: usize,
    /// How many of the cached detail's turns are frozen; the live ones follow.
    pub frozen_turns: usize,
    /// The turn count (`message_turn_count`) of the frozen turns.
    pub message_count: u32,
    /// The context-window reading of the latest frozen turn that has one.
    pub context_used: Option<u64>,
    /// A tool result moved between frozen turns.
    pub relocated: bool,
    /// A frozen turn has no blocks.
    has_empty: bool,
    /// Hashed ids of the frozen tool calls and tool results.
    tool_use_ids: HashSet<u64>,
    tool_result_ids: HashSet<u64>,
    /// The frozen background-task cards: the launch's tool-use id → the task
    /// and the fingerprint of the notification it was frozen with.
    acks: HashMap<String, (String, u64)>,
    /// Hashed launch ids known when the cards were last looked at.
    acks_known: HashSet<u64>,
    /// The latest end of any frozen message, and how many distinct turn-start
    /// markers lay at or before it.
    marker_bound: Option<DateTime<Utc>>,
    markers_within: usize,
}

fn hash_id(id: &str) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    id.hash(&mut h);
    h.finish()
}

fn notification_fingerprint(n: Option<&BackgroundNotification>) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    n.map(|n| (&n.status, &n.summary, &n.result, n.interim))
        .hash(&mut h);
    h.finish()
}

/// When a message ended, as the duration pass reads its turn.
fn end_of(m: &UnifiedMessage) -> DateTime<Utc> {
    m.completed_at.unwrap_or(m.timestamp)
}

/// Distinct turn-start markers at or before `bound`.
fn markers_within(acc: &ClaudeRecordAccumulator, bound: Option<DateTime<Utc>>) -> usize {
    let Some(bound) = bound else {
        return 0;
    };
    let mut at: Vec<DateTime<Utc>> = acc
        .turn_starts
        .iter()
        .copied()
        .filter(|t| *t <= bound)
        .collect();
    at.sort_unstable();
    at.dedup();
    at.len()
}

impl Split {
    /// Heap held.
    pub(super) fn bytes(&self) -> usize {
        let set = |s: &HashSet<u64>| s.capacity() * 9;
        set(&self.tool_use_ids)
            + set(&self.tool_result_ids)
            + set(&self.acks_known)
            + self
                .acks
                .iter()
                .map(|(k, (t, _))| k.capacity() + t.capacity() + 96)
                .sum::<usize>()
    }

    /// Whether the live turns of an append, built on their own, are the turns
    /// a whole parse would build, the frozen ones unchanged.
    /// `live_relocated`: the live build moved a tool result.
    pub(super) fn check(
        &mut self,
        acc: &ClaudeRecordAccumulator,
        live: &[MessageTurn],
        live_relocated: bool,
    ) -> Result<(), Guard> {
        if self.base == 0 {
            return Ok(());
        }
        if acc.messages.len() < self.base {
            return Err(Guard::Mismatch);
        }
        for block in live.iter().flat_map(|t| t.blocks.iter()) {
            match block {
                ContentBlock::ToolUse {
                    tool_use_id: Some(id),
                    ..
                } => {
                    let h = hash_id(id);
                    if self.tool_use_ids.contains(&h) || self.tool_result_ids.contains(&h) {
                        return Err(Guard::ToolIds);
                    }
                }
                ContentBlock::ToolResult {
                    tool_use_id: Some(id),
                    ..
                } => {
                    if self.tool_use_ids.contains(&hash_id(id)) {
                        return Err(Guard::ToolIds);
                    }
                }
                _ => {}
            }
        }
        for (launch, (task, fingerprint)) in &self.acks {
            if acc.background_acks.get(launch) != Some(task)
                || notification_fingerprint(acc.background_notifications.get(task)) != *fingerprint
            {
                return Err(Guard::BackgroundTask);
            }
        }
        if acc.background_acks.len() != self.acks_known.len() {
            for launch in acc.background_acks.keys() {
                let h = hash_id(launch);
                if !self.acks_known.contains(&h) && self.tool_result_ids.contains(&h) {
                    return Err(Guard::BackgroundTask);
                }
            }
            self.acks_known = acc.background_acks.keys().map(|k| hash_id(k)).collect();
        }
        if markers_within(acc, self.marker_bound) != self.markers_within {
            return Err(Guard::Marker);
        }
        if self.has_empty && (self.relocated || live_relocated) {
            return Err(Guard::EmptyTurn);
        }
        Ok(())
    }

    /// This split with `segment` — the turns of the messages up to `cut` —
    /// frozen too. `segment_relocated`: a tool result moved within it. The
    /// parser state is not touched (see [`tombstone`]).
    pub(super) fn extended(
        &self,
        acc: &ClaudeRecordAccumulator,
        cut: &Cut,
        segment: &[MessageTurn],
        segment_relocated: bool,
    ) -> Split {
        let mut next = self.clone();
        for block in segment.iter().flat_map(|t| t.blocks.iter()) {
            match block {
                ContentBlock::ToolUse {
                    tool_use_id: Some(id),
                    ..
                } => {
                    next.tool_use_ids.insert(hash_id(id));
                }
                ContentBlock::ToolResult {
                    tool_use_id: Some(id),
                    is_error,
                    ..
                } => {
                    next.tool_result_ids.insert(hash_id(id));
                    if !*is_error {
                        if let Some(task) = acc.background_acks.get(id) {
                            let fingerprint =
                                notification_fingerprint(acc.background_notifications.get(task));
                            next.acks.insert(id.clone(), (task.clone(), fingerprint));
                        }
                    }
                }
                _ => {}
            }
        }
        next.acks_known = acc.background_acks.keys().map(|k| hash_id(k)).collect();
        next.has_empty |= segment.iter().any(|t| t.blocks.is_empty());
        next.relocated |= segment_relocated;
        next.message_count += message_turn_count(segment);
        if let Some(used) = latest_claude_context_window_used_tokens(segment) {
            next.context_used = Some(used);
        }
        next.marker_bound = cut.bound;
        next.markers_within = markers_within(acc, cut.bound);
        next.frozen_turns += segment.len();
        next.base = cut.base;
        next.id_offset = cut.id_offset;
        next
    }
}

/// The number in a turn id (`turn-<n>`).
pub(super) fn turn_number(id: &str) -> Option<usize> {
    id.strip_prefix("turn-")?.parse().ok()
}

/// Which of `messages` start a turn of their own in `group_into_turns`: all
/// but a tool-result-only user message following an assistant message (or
/// another such result), which the assistant's turn takes in. `messages[0]`
/// must start a turn whatever came before it.
pub(super) fn turn_starts(messages: &[UnifiedMessage]) -> Vec<bool> {
    let mut after_assistant = false;
    messages
        .iter()
        .map(|m| {
            if matches!(m.role, MessageRole::Assistant) {
                after_assistant = true;
                true
            } else if after_assistant && is_tool_result_only(m) {
                false
            } else {
                after_assistant = false;
                true
            }
        })
        .collect()
}

/// The first live message (index into `live`) holding a background task's
/// launch whose notification has not come yet, or says more is to come.
fn first_unsettled_launch(acc: &ClaudeRecordAccumulator, live: &[UnifiedMessage]) -> Option<usize> {
    if acc.background_acks.is_empty() {
        return None;
    }
    live.iter().position(|m| {
        m.content.iter().any(|b| match b {
            ContentBlock::ToolResult {
                tool_use_id: Some(id),
                is_error: false,
                ..
            } => acc.background_acks.get(id).is_some_and(|task| {
                acc.background_notifications
                    .get(task)
                    .is_none_or(|n| n.interim)
            }),
            _ => false,
        })
    })
}

/// Where to move the cut to: the latest place that leaves at least
/// `live_min` turns live, and (unless that would leave more than `live_cap`
/// live) before every background task still waiting for its notification.
/// `None` while the live part holds no more than `only_beyond` turns, or
/// there is no such place.
///
/// A cut is a typed prompt — a user message that is not only tool results,
/// which starts a turn whatever came before it — with an assistant message
/// after it, no message before it ending later than it does, and no tool id
/// on both sides of it (a call and its result, or a repeated id).
pub(super) fn next_cut(
    acc: &ClaudeRecordAccumulator,
    split: &Split,
    live_min: usize,
    live_cap: usize,
    only_beyond: usize,
) -> Option<Cut> {
    // A sub-agent's own transcript starts over at a fork's directive,
    // dropping every message fed before it.
    if acc.sidechain {
        return None;
    }
    let live = acc.messages.get(split.base..)?;
    let starts = turn_starts(live);
    let total = starts.iter().filter(|s| **s).count();
    if total <= only_beyond.max(live_min) {
        return None;
    }
    let last_assistant = live
        .iter()
        .rposition(|m| matches!(m.role, MessageRole::Assistant))?;
    let unsettled = first_unsettled_launch(acc, live);
    // Where each tool id appears last; a cut must come after the last
    // appearance of every id that appears before it.
    fn tool_id(b: &ContentBlock) -> Option<&str> {
        match b {
            ContentBlock::ToolUse {
                tool_use_id: Some(id),
                ..
            }
            | ContentBlock::ToolResult {
                tool_use_id: Some(id),
                ..
            } => Some(id.as_str()),
            _ => None,
        }
    }
    let mut last_seen: HashMap<&str, usize> = HashMap::new();
    for (i, m) in live.iter().enumerate() {
        for id in m.content.iter().filter_map(tool_id) {
            last_seen.insert(id, i);
        }
    }
    let mut reach = 0usize;
    let mut bound = split.marker_bound;
    let mut before = 0usize;
    let mut latest: Option<Cut> = None;
    let mut settled: Option<(Cut, usize)> = None;
    for (i, m) in live.iter().enumerate() {
        let left = total - before;
        if i > 0
            && i <= last_assistant
            && reach < i
            && left >= live_min
            && starts[i]
            && matches!(m.role, MessageRole::User)
            && !is_tool_result_only(m)
            && bound.is_none_or(|b| b <= end_of(m))
        {
            let cut = Cut {
                base: split.base + i,
                id_offset: split.id_offset + before,
                bound,
            };
            latest = Some(cut);
            if unsettled.is_none_or(|u| i <= u) {
                settled = Some((cut, left));
            }
        }
        if starts[i] {
            before += 1;
        }
        for id in m.content.iter().filter_map(tool_id) {
            reach = reach.max(last_seen.get(id).copied().unwrap_or(i));
        }
        let end = end_of(m);
        bound = Some(bound.map_or(end, |b| b.max(end)));
    }
    match settled {
        Some((cut, left)) if left <= live_cap => Some(cut),
        _ => latest,
    }
}

/// What is left of a frozen message: its role and times, which nothing
/// reads once the cut is past it, but which keep every index and
/// `messages.len()` as they were.
fn tombstone_of(m: &UnifiedMessage) -> UnifiedMessage {
    UnifiedMessage {
        id: String::new(),
        role: m.role.clone(),
        content: Vec::new(),
        timestamp: m.timestamp,
        usage: None,
        duration_ms: m.duration_ms,
        model: None,
        completed_at: m.completed_at,
        agent_message_id: None,
    }
}

/// Reduce the messages `from..to` to tombstones.
pub(super) fn tombstone(messages: &mut [UnifiedMessage], from: usize, to: usize) {
    let to = to.min(messages.len());
    if from < to {
        for m in &mut messages[from..to] {
            *m = tombstone_of(m);
        }
    }
}

impl ClaudeRecordAccumulator {
    /// An accumulator Stage B can consume, holding the messages from `from`
    /// on: those before `take_before` are MOVED into it (a tombstone stays
    /// behind), the rest are cloned. Everything else Stage B reads comes
    /// along (session metadata, background-task joins, turn-start markers, a
    /// goal waiting to open). `record_state` also copies what only feeding
    /// reads (record dedup, usage owners, open slots), for a copy that is fed
    /// another line; it needs `from == 0`, so indices stay what they are.
    pub(super) fn stage_b_copy(
        &mut self,
        from: usize,
        take_before: usize,
        record_state: bool,
    ) -> Self {
        let len = self.messages.len();
        let from = from.min(len);
        let take_before = take_before.clamp(from, len);
        let mut messages = Vec::with_capacity(len - from);
        for m in &mut self.messages[from..take_before] {
            let stone = tombstone_of(m);
            messages.push(std::mem::replace(m, stone));
        }
        messages.extend(self.messages[take_before..].iter().cloned());
        Self {
            session_path: self.session_path.clone(),
            messages,
            cwd: self.cwd.clone(),
            git_branch: self.git_branch.clone(),
            model: self.model.clone(),
            title: self.title.clone(),
            ai_title: self.ai_title.clone(),
            custom_title: self.custom_title.clone(),
            first_timestamp: self.first_timestamp,
            last_timestamp: self.last_timestamp,
            pending_command: record_state.then(|| self.pending_command.clone()).flatten(),
            pending_goal_open: self.pending_goal_open.clone(),
            open_goal: self.open_goal.clone(),
            background_acks: self.background_acks.clone(),
            background_notifications: self.background_notifications.clone(),
            turn_starts: self.turn_starts.clone(),
            usage_owner_by_message_id: if record_state {
                self.usage_owner_by_message_id.clone()
            } else {
                HashMap::new()
            },
            pending_assistant_message_id: record_state
                .then(|| self.pending_assistant_message_id.clone())
                .flatten(),
            seen_record_uuids: if record_state {
                self.seen_record_uuids.clone()
            } else {
                HashSet::new()
            },
            compaction_prompt_slot: record_state
                .then_some(self.compaction_prompt_slot)
                .flatten(),
            queued_prompt_ids: if record_state {
                self.queued_prompt_ids.clone()
            } else {
                HashSet::new()
            },
            subagent_memo: self.subagent_memo.clone(),
            // Only what a line fed into the copy reads.
            subagent_reads: Vec::new(),
            relocated_cwd: self.relocated_cwd.clone(),
            compaction_summary_slot: record_state
                .then_some(self.compaction_summary_slot)
                .flatten(),
            sidechain: self.sidechain,
            child_parents: if record_state {
                self.child_parents.clone()
            } else {
                HashSet::new()
            },
            rewind_drop: self.rewind_drop.clone(),
        }
    }
}

/// Whether feeding `partial` — the unterminated last line — changes
/// anything: only a complete JSON record does (`feed_line` skips the rest).
pub(super) fn feeds_something(partial: &[u8]) -> bool {
    std::str::from_utf8(partial).is_ok_and(|line| {
        !line.trim().is_empty() && serde_json::from_str::<serde::de::IgnoredAny>(line).is_ok()
    })
}

/// The live part, built on its own.
pub(super) struct LiveRun {
    /// The live turns (through the route-frame pass, before sub-agent spend)
    /// under the whole transcript's summary, whose `message_count` counts
    /// the live turns only.
    pub detail: ConversationDetail,
    /// The context-window reading of the latest live turn that has one.
    pub context_used: Option<u64>,
    pub context_max: Option<u64>,
    /// Id numbers of the live turns a tool result moved out of.
    pub relocated_from: Vec<usize>,
    /// Sub-agent transcripts the trailing unterminated line read.
    pub partial_reads: Vec<Stamp>,
}

/// Build the turns of the messages from `from` on — numbered from
/// `id_offset` — plus the trailing unterminated line, without changing the
/// kept parser state. `drop_empty`: a tool result moved among the turns
/// before `from`.
pub(super) fn run_live(
    acc: &mut ClaudeRecordAccumulator,
    from: usize,
    id_offset: usize,
    drop_empty: bool,
    partial: &[u8],
    conversation_id: &str,
    watermark: u64,
) -> LiveRun {
    let feed_partial = feeds_something(partial);
    // A goal card without a record uuid is named by its position in the whole
    // message list; so is anything a fed line synthesizes.
    let by_position = acc
        .pending_goal_open
        .as_ref()
        .is_some_and(|goal| goal.record_uuid.is_none());
    let (mut copy, skip) = if feed_partial || by_position {
        (acc.stage_b_copy(0, 0, true), from)
    } else {
        (acc.stage_b_copy(from, 0, false), 0)
    };
    if feed_partial {
        feed_transcript_bytes(&mut copy, partial);
    }
    let partial_reads = std::mem::take(&mut copy.subagent_reads);
    let (
        Assembled {
            mut detail,
            context_window_used_tokens,
            context_window_max_tokens,
        },
        report,
    ) = assemble_detail_with(
        copy,
        conversation_id,
        watermark,
        AssembleOpts {
            skip,
            first_turn_id: id_offset,
            drop_empty_turns: drop_empty,
            observe: true,
        },
    );
    sanitize_detail(&mut detail);
    LiveRun {
        detail,
        context_used: context_window_used_tokens,
        context_max: context_window_max_tokens,
        relocated_from: report.relocated_from,
        partial_reads,
    }
}

/// Whether an appended run of complete lines holds an assistant line naming
/// an API message whose usage a frozen message owns. Feeding it would weigh
/// the line's usage against that frozen message's and possibly take it away
/// (`claim_assistant_usage`); only a whole parse can. Errs towards `true`:
/// a replayed copy of a frozen line counts too.
pub(super) fn reaches_frozen_usage(
    acc: &ClaudeRecordAccumulator,
    base: usize,
    bytes: &[u8],
) -> bool {
    #[derive(serde::Deserialize)]
    struct Probe {
        #[serde(rename = "type", default)]
        kind: Option<String>,
        #[serde(default)]
        message: Option<ProbeMessage>,
    }
    #[derive(serde::Deserialize)]
    struct ProbeMessage {
        #[serde(default)]
        id: Option<String>,
    }
    if base == 0 {
        return false;
    }
    for chunk in bytes.split(|b| *b == b'\n') {
        let Ok(line) = std::str::from_utf8(chunk) else {
            continue;
        };
        if !line.contains("\"assistant\"") {
            continue;
        }
        let Ok(probe) = serde_json::from_str::<Probe>(line) else {
            continue;
        };
        if probe.kind.as_deref() != Some("assistant") {
            continue;
        }
        let Some(id) = probe.message.and_then(|m| m.id) else {
            continue;
        };
        if acc
            .usage_owner_by_message_id
            .get(id.as_str())
            .is_some_and(|owner| *owner < base)
        {
            return true;
        }
    }
    false
}
