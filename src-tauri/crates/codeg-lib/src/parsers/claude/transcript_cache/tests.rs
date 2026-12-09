//! The cached and incremental parses must be indistinguishable from a fresh
//! one. Every test here builds a synthetic transcript (seeded, so a failure
//! reproduces) or takes a recorded one, grows or rewrites it the way an agent
//! would, and after each step compares what the cache serves with what a
//! fresh parse of the same bytes produces — serialized, because that is what
//! every client sees.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use chrono::{DateTime, TimeZone, Utc};
use serde_json::json;

use super::split::Guard;
use super::{refresh, stub_before, ClaudeCacheState, Policy, Route};
use crate::acp::agent_mentions::append_agent_routes;
use crate::acp::types::PromptInputBlock;
use crate::models::{ConversationDetail, MessageTurn};
use crate::parsers::claude::ClaudeParser;
use crate::parsers::detail_cache::{CachedValue, DetailCache, Limits};
use crate::parsers::{sanitize_detail, AgentParser, CacheUse, Need};

const SESSION: &str = "cache-sess";

// ---------------------------------------------------------------------------
// A tiny deterministic generator (xorshift64*), so no test depends on `rand`'s
// algorithm staying the same across versions.

struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n.max(1)
    }
    fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }
    fn pick<'a>(&mut self, items: &[&'a str]) -> &'a str {
        items[self.below(items.len() as u64) as usize]
    }
}

/// Synthesizes Claude Code session records, covering the shapes whose
/// handling reaches backwards (usage demotion within one API response,
/// background-task acks rewritten by a later notification, `/compact` prompts
/// inserted at an earlier divider, goal cards held until the next reply,
/// buffered slash commands, messages sent mid-turn and their replayed copies)
/// as well as the plain ones.
struct Gen {
    rng: Rng,
    clock: DateTime<Utc>,
    counter: usize,
    cwd: String,
    /// Background launches whose notification has not been written yet.
    open_tasks: Vec<String>,
    /// Sub-agent ids a sync Agent result referenced (files to write).
    subagents: Vec<String>,
    /// Mid-turn messages already written, for replaying one.
    queued: Vec<String>,
    /// Typical size of a tool's output, in bytes.
    output_len: usize,
}

impl Gen {
    fn new(seed: u64) -> Self {
        Self {
            rng: Rng::new(seed),
            clock: Utc.with_ymd_and_hms(2026, 9, 1, 8, 0, 0).unwrap(),
            counter: 0,
            cwd: "/Users/test/proj".to_string(),
            open_tasks: Vec::new(),
            subagents: Vec::new(),
            queued: Vec::new(),
            output_len: 40,
        }
    }

    /// Tool outputs of a few kilobytes, as a long real session has.
    fn bulky(seed: u64) -> Self {
        Self {
            output_len: 6000,
            ..Self::new(seed)
        }
    }

    fn ts(&mut self) -> String {
        self.clock += chrono::Duration::milliseconds(200 + self.rng.below(20_000) as i64);
        self.clock
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }

    fn id(&mut self, prefix: &str) -> String {
        self.counter += 1;
        format!("{prefix}{:05}", self.counter)
    }

    fn output(&mut self, first: &str) -> String {
        let len = self.output_len / 2 + self.rng.below(self.output_len as u64) as usize;
        let mut out = String::with_capacity(len + first.len());
        out.push_str(first);
        let mut line = 1;
        while out.len() < len {
            out.push_str(&format!(
                "{line:>6}→    let value_{line} = compute({line});\n"
            ));
            line += 1;
        }
        out
    }

    fn user_text(&mut self) -> String {
        let words = [
            "fix the build",
            "שלום, תבדוק את הקובץ",
            "why does this fail? 🤔",
            "add a test for the parser",
            "continue",
            "run the benchmarks",
        ];
        let mut text = self.rng.pick(&words).to_string();
        if self.rng.chance(20) {
            text.push_str(&"\nmore detail ".repeat(1 + self.rng.below(40) as usize));
        }
        text
    }

    fn prompt(&mut self) -> String {
        let ts = self.ts();
        let uuid = self.id("u");
        let mut content = vec![json!({"type": "text", "text": self.user_text()})];
        if self.rng.chance(10) {
            content.push(json!({
                "type": "image",
                "source": {"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="}
            }));
        }
        if self.rng.chance(10) {
            // The internal `@agent` routing frame, as codeg appends it.
            let mut blocks = vec![PromptInputBlock::Text {
                text: "ask [@A](codeg://agent/codex) to help".into(),
            }];
            append_agent_routes(&mut blocks, true);
            if let Some(PromptInputBlock::Text { text }) = blocks.get(1) {
                content.push(json!({"type": "text", "text": text}));
            }
        }
        json!({
            "type": "user", "timestamp": ts, "uuid": uuid, "cwd": self.cwd,
            "sessionId": SESSION, "gitBranch": "main", "promptId": format!("p{uuid}"),
            "message": {"role": "user", "content": content}
        })
        .to_string()
    }

    /// A message the user sent while a turn ran: only a `queued_command`
    /// attachment records it. Sometimes one addressed to the model instead,
    /// which must stay hidden, or a replayed copy of an earlier one.
    fn queued_message(&mut self) -> String {
        let ts = self.ts();
        if !self.queued.is_empty() && self.rng.chance(15) {
            let i = self.rng.below(self.queued.len() as u64) as usize;
            return self.queued[i].clone();
        }
        let uuid = self.id("q");
        let attachment = match self.rng.below(5) {
            0 => json!({"type": "queued_command", "commandMode": "task-notification",
                "origin": {"kind": "task-notification"},
                "prompt": "<task-notification>\n<task-id>bx</task-id>\n<status>completed</status>\n</task-notification>"}),
            1 => json!({"type": "queued_command", "commandMode": "prompt",
                "origin": {"kind": "peer"}, "prompt": "hello from elsewhere"}),
            2 => json!({"type": "queued_command", "commandMode": "prompt",
                "prompt": format!("also {}", self.user_text())}),
            _ => json!({"type": "queued_command", "commandMode": "prompt",
                "origin": {"kind": "human"}, "humanTurn": true,
                "source_uuid": format!("s{uuid}"), "delivery_id": format!("d{uuid}"),
                "prompt": [{"type": "text", "text": self.user_text()},
                    {"type": "image", "source": {"type": "base64",
                        "media_type": "image/png", "data": "iVBORw0KGgo="}}]}),
        };
        let line = json!({"type": "attachment", "uuid": uuid, "timestamp": ts,
            "sessionId": SESSION, "cwd": self.cwd, "attachment": attachment})
        .to_string();
        self.queued.push(line.clone());
        line
    }

    fn usage(&mut self) -> serde_json::Value {
        json!({
            "input_tokens": self.rng.below(5000),
            "output_tokens": self.rng.below(2000),
            "cache_creation_input_tokens": self.rng.below(10_000),
            "cache_read_input_tokens": self.rng.below(100_000),
        })
    }

    fn assistant_line(
        &mut self,
        message_id: &str,
        block: serde_json::Value,
        usage: &serde_json::Value,
    ) -> String {
        let ts = self.ts();
        let uuid = self.id("a");
        let mut record = json!({
            "type": "assistant", "timestamp": ts, "uuid": uuid, "cwd": self.cwd,
            "message": {
                "id": message_id, "role": "assistant", "model": "claude-opus-4-5",
                "content": [block], "usage": usage
            }
        });
        self.envelope(&mut record);
        record.to_string()
    }

    /// The bookkeeping a real record carries besides its content (bulky mode
    /// only): it makes up much of a real transcript's bytes.
    fn envelope(&mut self, record: &mut serde_json::Value) {
        if self.output_len < 1000 {
            return;
        }
        let parent = format!("p-{:08}-4f1c-9a7e-{:012}", self.counter, self.counter * 7);
        let fields = record.as_object_mut().expect("a record is an object");
        fields.insert("parentUuid".into(), parent.into());
        fields.insert("isSidechain".into(), false.into());
        fields.insert("userType".into(), "external".into());
        fields.insert("version".into(), "2.1.303".into());
        fields.insert("gitBranch".into(), "main".into());
        fields.insert("sessionId".into(), SESSION.into());
        fields.insert(
            "requestId".into(),
            format!("req_011CgUS3qPjjwhKn{:010}", self.counter).into(),
        );
    }

    fn tool_result(
        &mut self,
        tool_use_id: &str,
        text: &str,
        extra: Option<serde_json::Value>,
    ) -> String {
        let ts = self.ts();
        let uuid = self.id("r");
        let mut record = json!({
            "type": "user", "timestamp": ts, "uuid": uuid,
            "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": tool_use_id, "content": text}
            ]}
        });
        if let Some(extra) = extra {
            record["toolUseResult"] = extra;
        }
        self.envelope(&mut record);
        record.to_string()
    }

    /// One API response: thinking fragments, text, tool calls (one line per
    /// block, all repeating the call's usage), then the tool results.
    fn response(&mut self, out: &mut Vec<String>) {
        let message_id = self.id("msg_");
        let usage = self.usage();
        let zero = json!({"input_tokens": 0, "output_tokens": 0});
        for _ in 0..self.rng.below(3) {
            let block = json!({"type": "thinking", "thinking": "considering… ", "signature": "s"});
            out.push(self.assistant_line(&message_id, block, &usage));
        }
        if self.rng.chance(80) {
            let block =
                json!({"type": "text", "text": format!("Working on it ({}).", self.counter)});
            let u = if self.rng.chance(15) {
                zero.clone()
            } else {
                usage.clone()
            };
            out.push(self.assistant_line(&message_id, block, &u));
        }
        let mut results = Vec::new();
        for _ in 0..self.rng.below(3) {
            let tool_id = self.id("toolu_");
            match self.rng.below(5) {
                0 => {
                    let block = json!({"type": "tool_use", "id": tool_id, "name": "Read",
                        "input": {"file_path": "/Users/test/proj/src/lib.rs"}});
                    out.push(self.assistant_line(&message_id, block, &usage));
                    let text = self.output("     1→fn main() {\n     2→}\n");
                    // Claude Code keeps a second copy of what it read.
                    let copy = (self.output_len >= 1000).then(|| {
                        json!({"type": "text", "file": {"filePath": "/Users/test/proj/src/lib.rs",
                            "content": text, "numLines": 2, "startLine": 1, "totalLines": 2}})
                    });
                    results.push(self.tool_result(&tool_id, &text, copy));
                }
                1 => {
                    let block = json!({"type": "tool_use", "id": tool_id, "name": "Edit",
                        "input": {"file_path": "/Users/test/proj/src/lib.rs", "old_string": "a", "new_string": "b"}});
                    out.push(self.assistant_line(&message_id, block, &usage));
                    let patch = json!({"filePath": "/Users/test/proj/src/lib.rs", "structuredPatch": [
                        {"oldStart": 1, "oldLines": 1, "newStart": 1, "newLines": 1, "lines": ["-a", "+b"]}
                    ]});
                    results.push(self.tool_result(&tool_id, "The file was updated.", Some(patch)));
                }
                2 => {
                    // Background agent: the ack now, the notification later.
                    let block = json!({"type": "tool_use", "id": tool_id, "name": "Agent",
                        "input": {"description": "run the build", "run_in_background": true}});
                    out.push(self.assistant_line(&message_id, block, &usage));
                    let task = self.id("task");
                    let ack = json!({"isAsync": true, "status": "async_launched", "agentId": task,
                        "description": "run the build"});
                    results.push(self.tool_result(
                        &tool_id,
                        &format!("Async agent launched successfully. agentId: {task}"),
                        Some(ack),
                    ));
                    self.open_tasks.push(task);
                }
                3 => {
                    // A finished sub-agent whose own transcript feeds the card.
                    let block = json!({"type": "tool_use", "id": tool_id, "name": "Task",
                        "input": {"description": "look around"}});
                    out.push(self.assistant_line(&message_id, block, &usage));
                    let agent = self.id("sub");
                    self.subagents.push(agent.clone());
                    let stats = json!({"agentType": "general-purpose", "agentId": agent,
                        "status": "completed", "totalTokens": 1200, "totalDurationMs": 5000,
                        "totalToolUseCount": 2});
                    results.push(self.tool_result(
                        &tool_id,
                        "Found three call sites.",
                        Some(stats),
                    ));
                }
                _ => {
                    let block = json!({"type": "tool_use", "id": tool_id, "name": "Bash",
                        "input": {"command": "cargo check"}});
                    out.push(self.assistant_line(&message_id, block, &usage));
                    let is_error = self.rng.chance(20);
                    let ts = self.ts();
                    let uuid = self.id("r");
                    let text = self.output("ok\n");
                    let mut record = json!({"type": "user", "timestamp": ts, "uuid": uuid,
                    "message": {"role": "user", "content": [
                        {"type": "tool_result", "tool_use_id": tool_id,
                         "content": [{"type": "text", "text": text}], "is_error": is_error}
                    ]}});
                    if self.output_len >= 1000 {
                        record["toolUseResult"] = json!({"stdout": text, "stderr": "",
                            "interrupted": false, "isImage": false});
                    }
                    self.envelope(&mut record);
                    results.push(record.to_string());
                }
            }
        }
        out.extend(results);
        if self.rng.chance(12) {
            // The user typed while the turn ran; the reply goes on.
            out.push(self.queued_message());
            let block = json!({"type": "text", "text": "Noted, continuing."});
            let message_id = self.id("msg_");
            let usage = self.usage();
            out.push(self.assistant_line(&message_id, block, &usage));
        }
    }

    fn records(&mut self, rounds: usize) -> Vec<String> {
        let mut out = Vec::new();
        // Every session opens with a timestamped prompt: a detail with no
        // timestamped record at all is stamped with the parse instant, which
        // no two parses share.
        out.push(self.prompt());
        for _ in 0..rounds {
            match self.rng.below(14) {
                0 => {
                    // A client slash command, refuted by the next prompt.
                    let ts = self.ts();
                    let uuid = self.id("c");
                    out.push(json!({"type": "user", "timestamp": ts, "uuid": uuid, "promptId": "pc",
                        "message": {"role": "user", "content":
                            "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>"}})
                        .to_string());
                }
                1 => {
                    let ts = self.ts();
                    let id = self.id("cb");
                    out.push(json!({"type": "system", "subtype": "compact_boundary", "timestamp": ts,
                        "uuid": id, "compactMetadata": {"trigger": "manual", "preTokens": 190_000, "postTokens": 9000}})
                        .to_string());
                    let ts = self.ts();
                    let id = self.id("cs");
                    out.push(json!({"type": "user", "timestamp": ts, "uuid": id, "isCompactSummary": true,
                        "message": {"role": "user", "content": "This session is being continued from a previous conversation…"}})
                        .to_string());
                    let ts = self.ts();
                    let id = self.id("cc");
                    out.push(json!({"type": "user", "timestamp": ts, "uuid": id, "promptId": "p9",
                        "message": {"role": "user", "content":
                            "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>"}})
                        .to_string());
                }
                2 => {
                    let title = self.user_text();
                    if self.rng.chance(50) {
                        out.push(
                            json!({"type": "ai-title", "aiTitle": title, "sessionId": SESSION})
                                .to_string(),
                        );
                    } else {
                        out.push(json!({"type": "custom-title", "customTitle": title, "sessionId": SESSION}).to_string());
                    }
                }
                3 => {
                    let ts = self.ts();
                    let id = self.id("g");
                    let attachment = if self.rng.chance(50) {
                        json!({"type": "goal_status", "met": false, "sentinel": true, "condition": "ship it"})
                    } else {
                        json!({"type": "goal_status", "met": true, "condition": "ship it", "reason": "done",
                            "iterations": 2, "durationMs": 4000, "tokens": 900})
                    };
                    out.push(json!({"type": "attachment", "timestamp": ts, "uuid": id, "attachment": attachment}).to_string());
                }
                4 if !self.open_tasks.is_empty() => {
                    let task = self.open_tasks.remove(0);
                    let ts = self.ts();
                    let uuid = self.id("n");
                    out.push(json!({"type": "user", "timestamp": ts, "uuid": uuid,
                        "message": {"role": "user", "content": format!(
                            "<task-notification>\n<task-id>{task}</task-id>\n<status>completed</status>\n<summary>Agent finished</summary>\n<result>Build OK</result>\n</task-notification>")}})
                        .to_string());
                }
                5 => {
                    let ts = self.ts();
                    let uuid = self.id("h");
                    out.push(json!({"type": "user", "timestamp": ts, "uuid": uuid, "isMeta": true,
                        "message": {"role": "user", "content": "Stop hook feedback:\nthe tests still fail"}})
                        .to_string());
                    self.response(&mut out);
                }
                6 => {
                    let ts = self.ts();
                    let uuid = self.id("i");
                    out.push(json!({"type": "user", "timestamp": ts, "uuid": uuid,
                        "message": {"role": "user", "content": [{"type": "text", "text": "[Request interrupted by user]"}]}})
                        .to_string());
                }
                7 => {
                    let ts = self.ts();
                    out.push(
                        json!({"type": "system", "subtype": "turn_duration", "timestamp": ts,
                        "durationMs": 1000 + self.rng.below(100_000)})
                        .to_string(),
                    );
                }
                8 => {
                    out.push(
                        json!({"type": "file-history-snapshot", "snapshot": {"files": {}}})
                            .to_string(),
                    );
                    out.push(json!({"type": "progress", "data": {"step": 1}}).to_string());
                }
                9 if self.rng.chance(30) => {
                    // Junk an agent can leave behind: a blank line, a line that
                    // is not JSON.
                    out.push(String::new());
                    out.push("{\"type\": \"user\", \"broken".to_string());
                }
                _ => {
                    out.push(self.prompt());
                    for _ in 0..1 + self.rng.below(3) {
                        self.response(&mut out);
                    }
                }
            }
        }
        out
    }
}

/// A sub-agent transcript: one call, one result, some spend.
fn subagent_transcript(seed: u64, calls: usize) -> String {
    let mut lines = Vec::new();
    for i in 0..calls {
        lines.push(
            json!({"type": "assistant", "timestamp": format!("2026-09-01T08:{:02}:{:02}.000Z", (seed % 50) + 1, i % 60),
                "uuid": format!("sa{seed}-{i}"),
                "message": {"id": format!("msg_sub{seed}_{i}"), "role": "assistant",
                    "content": [{"type": "tool_use", "id": format!("st{seed}-{i}"), "name": "Grep", "input": {"pattern": "x"}}],
                    "usage": {"input_tokens": 10 + i as u64, "output_tokens": 5, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 100}}})
            .to_string(),
        );
        lines.push(
            json!({"type": "user", "timestamp": format!("2026-09-01T08:{:02}:{:02}.500Z", (seed % 50) + 1, i % 60),
                "uuid": format!("sr{seed}-{i}"),
                "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": format!("st{seed}-{i}"), "content": "3 matches"}]}})
            .to_string(),
        );
    }
    lines.join("\n") + "\n"
}

// ---------------------------------------------------------------------------
// Harness

/// Room for everything: hot transcripts keep the whole detail and the parser
/// state, and every append builds every turn again (nothing is frozen).
fn roomy() -> Policy {
    Policy {
        limits: Limits {
            entry_cap: usize::MAX / 4,
            pair_cap: usize::MAX / 4,
        },
        tail_min_turns: 400,
        tail_max_turns: 1000,
        live_min_turns: 400,
        live_max_turns: 1000,
    }
}

/// Room for everything, but only a handful of turns live: appends build the
/// last few turns and freeze the rest, nothing is compressed.
fn frozen() -> Policy {
    Policy {
        live_min_turns: 2,
        live_max_turns: 4,
        ..roomy()
    }
}

/// Room for two copies of a tiny transcript only: hot transcripts keep the
/// parser state with all but a few turns frozen, and the content of a
/// handful of turns; the rest is compressed.
fn tight() -> Policy {
    Policy {
        limits: Limits {
            entry_cap: usize::MAX / 4,
            pair_cap: 4096,
        },
        tail_min_turns: 6,
        tail_max_turns: 9,
        live_min_turns: 2,
        live_max_turns: 4,
    }
}

/// Why each whole parse on this thread since the last call happened.
fn whole_parses() -> Vec<super::Why> {
    super::FULL_PARSES.with(|w| std::mem::take(&mut *w.borrow_mut()))
}

/// Whole parses that a frozen transcript may need on appends the generator
/// writes: a background task's notification landing after its launch was
/// frozen (a cut keeps launches live only so far). Anything else reaching
/// across the cut would be a cut placed wrongly.
fn expected_guard(why: &super::Why) -> bool {
    matches!(why, super::Why::Guard(Guard::BackgroundTask))
}

struct Session {
    _dir: tempfile::TempDir,
    base: PathBuf,
    path: PathBuf,
    slot: Option<CachedValue>,
    now: SystemTime,
    policy: Policy,
}

impl Session {
    fn new() -> Self {
        Self::with_policy(roomy())
    }

    fn with_policy(policy: Policy) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().to_path_buf();
        let proj = base.join("-Users-test-proj");
        std::fs::create_dir_all(&proj).unwrap();
        let path = proj.join(format!("{SESSION}.jsonl"));
        Self {
            _dir: dir,
            base,
            path,
            slot: None,
            now: SystemTime::now(),
            policy,
        }
    }

    fn subagent_dir(&self) -> PathBuf {
        self.path.with_extension("").join("subagents")
    }

    fn write(&self, bytes: &[u8]) {
        std::fs::write(&self.path, bytes).unwrap();
        self.bump_mtime();
    }

    fn append(&self, bytes: &[u8]) {
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&self.path)
            .unwrap();
        f.write_all(bytes).unwrap();
        drop(f);
        self.bump_mtime();
    }

    /// Filesystems with a coarse mtime would otherwise let two writes in one
    /// tick look identical; every write here moves the mtime forward a second.
    fn bump_mtime(&self) {
        bump(&self.path);
    }

    fn fresh_detail(&self) -> ConversationDetail {
        let mut detail = ClaudeParser::with_base_dir(self.base.clone())
            .get_conversation(SESSION)
            .expect("fresh parse");
        sanitize_detail(&mut detail);
        detail
    }

    fn fresh(&self) -> serde_json::Value {
        serde_json::to_value(self.fresh_detail()).unwrap()
    }

    fn serve_shared(
        &mut self,
        need: &dyn Fn(&[MessageTurn]) -> usize,
    ) -> (std::sync::Arc<ConversationDetail>, Route) {
        let served = refresh(
            &mut self.slot,
            &self.path,
            SESSION,
            need,
            self.now,
            self.policy,
        )
        .expect("cached parse");
        (served.detail, served.route)
    }

    fn serve(&mut self, need: &dyn Fn(&[MessageTurn]) -> usize) -> (ConversationDetail, Route) {
        let (detail, route) = self.serve_shared(need);
        ((*detail).clone(), route)
    }

    /// How an unchanged transcript is served to a reader needing `need`:
    /// from the view when it holds that much, rebuilt otherwise.
    fn expected_unchanged(&self, need: &dyn Fn(&[MessageTurn]) -> usize) -> Route {
        let view = self.state().view.as_ref().expect("a view");
        if need(&view.detail.turns) >= view.complete_from {
            Route::Hit
        } else {
            Route::Rebuild
        }
    }

    fn state(&self) -> &ClaudeCacheState {
        self.slot
            .as_ref()
            .and_then(|c| c.value.downcast_ref::<ClaudeCacheState>())
            .expect("cached state")
    }

    /// The cached parse equals a fresh one; returns which way it was served.
    fn check(&mut self, what: &str) -> Route {
        self.check_from(what, &|_| 0)
    }

    /// The cached parse equals a fresh one from the turn `need` names on, and
    /// in every turn's id, role and timestamp before it.
    fn check_from(&mut self, what: &str, need: &dyn Fn(&[MessageTurn]) -> usize) -> Route {
        let (mut cached, route) = self.serve(need);
        let mut fresh = self.fresh_detail();
        let from = need(&fresh.turns);
        assert_eq!(cached.turns.len(), fresh.turns.len(), "{what}: turn count");
        stub_before(&mut cached.turns, from);
        stub_before(&mut fresh.turns, from);
        assert_same(what, &cached, &fresh);
        route
    }
}

fn assert_same(what: &str, cached: &ConversationDetail, fresh: &ConversationDetail) {
    let cached = serde_json::to_value(cached).unwrap();
    let fresh = serde_json::to_value(fresh).unwrap();
    if cached != fresh {
        let c = serde_json::to_string_pretty(&cached).unwrap();
        let f = serde_json::to_string_pretty(&fresh).unwrap();
        let line = c
            .lines()
            .zip(f.lines())
            .position(|(a, b)| a != b)
            .unwrap_or(0);
        panic!(
            "{what}: cached detail differs from a fresh parse near line {line}:\n  cached: {}\n  fresh:  {}",
            c.lines().nth(line).unwrap_or(""),
            f.lines().nth(line).unwrap_or("")
        );
    }
}

fn bump(path: &Path) {
    let meta = std::fs::metadata(path).unwrap();
    let next = meta.modified().unwrap() + Duration::from_secs(1);
    let f = std::fs::OpenOptions::new().write(true).open(path).unwrap();
    f.set_modified(next.max(SystemTime::now())).unwrap();
}

fn joined(lines: &[String]) -> Vec<u8> {
    (lines.join("\n") + "\n").into_bytes()
}

/// Byte offsets to grow the file through, anywhere after the first record:
/// line boundaries and points inside lines (including inside multi-byte
/// characters).
fn cut_points(rng: &mut Rng, bytes: &[u8], steps: usize) -> Vec<usize> {
    let len = bytes.len();
    let first = bytes.iter().position(|b| *b == b'\n').unwrap() + 1;
    let mut cuts: Vec<usize> = (0..steps)
        .map(|_| first + rng.below((len - first) as u64) as usize)
        .collect();
    cuts.push(len);
    cuts.sort_unstable();
    cuts.dedup();
    cuts
}

fn write_subagents(session: &Session, ids: &[String], seed: u64) {
    let dir = session.subagent_dir();
    std::fs::create_dir_all(&dir).unwrap();
    for (i, id) in ids.iter().enumerate() {
        // Some referenced sub-agents never got a transcript.
        if (seed + i as u64) % 4 == 3 {
            continue;
        }
        let p = dir.join(format!("agent-{id}.jsonl"));
        std::fs::write(&p, subagent_transcript(seed + i as u64, 1 + i % 3)).unwrap();
        bump(&p);
    }
}

/// The recorded fixtures the parser snapshot tests use.
fn fixtures() -> Vec<(&'static str, Vec<u8>)> {
    let mid_turn = std::fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude/mid_turn_insert.jsonl"),
    )
    .expect("mid_turn_insert fixture");
    let minimal = format!(
        "{}\n{}\n",
        json!({"type": "user", "sessionId": SESSION, "timestamp": "2026-03-01T10:00:00Z",
            "uuid": "u1", "cwd": "/tmp/demo", "gitBranch": "main",
            "message": {"content": [{"type": "text", "text": "hello"}]}}),
        json!({"type": "assistant", "sessionId": SESSION, "timestamp": "2026-03-01T10:00:02Z",
            "uuid": "a1", "message": {"model": "claude-sonnet-4-6",
                "content": [{"type": "text", "text": "world"}],
                "usage": {"input_tokens": 1000, "output_tokens": 200,
                    "cache_creation_input_tokens": 300, "cache_read_input_tokens": 400}}}),
    );
    vec![
        ("mid_turn_insert", mid_turn),
        ("minimal", minimal.into_bytes()),
    ]
}

// ---------------------------------------------------------------------------
// Fixtures

/// An append was served incrementally, or — for a transcript with frozen
/// turns — parsed whole for a reason the generator's records may give.
fn assert_incremental(policy: Policy, route: Route, what: &str) {
    let whys = whole_parses();
    if route == Route::Append {
        return;
    }
    assert!(
        policy.live_max_turns < 1000 && !whys.is_empty() && whys.iter().all(expected_guard),
        "{what}: served {route:?}, parsed whole for {whys:?}"
    );
}

#[test]
fn recorded_fixtures_match_a_fresh_parse_whole_and_grown_line_by_line() {
    for policy in [roomy(), frozen(), tight()] {
        for (name, bytes) in fixtures() {
            let mut session = Session::with_policy(policy);
            session.write(&bytes);
            assert_eq!(session.check(&format!("{name} cold")), Route::Full);
            let expected = session.expected_unchanged(&|_| 0);
            assert_eq!(session.check(&format!("{name} again")), expected);

            // The same file, written record by record and half records.
            let mut session = Session::with_policy(policy);
            let mut rng = Rng::new(bytes.len() as u64);
            let cuts = cut_points(&mut rng, &bytes, 10);
            let mut lines: Vec<usize> = bytes
                .iter()
                .enumerate()
                .filter(|(_, b)| **b == b'\n')
                .map(|(i, _)| i + 1)
                .collect();
            lines.extend(cuts);
            lines.sort_unstable();
            lines.dedup();
            session.write(&bytes[..lines[0]]);
            session.check(&format!("{name} first record"));
            let mut prev = lines[0];
            for &cut in &lines[1..] {
                // A hot transcript keeps its parser state.
                assert!(
                    session.state().resume.is_some(),
                    "{name}: a hot transcript keeps its parser state"
                );
                whole_parses();
                session.append(&bytes[prev..cut]);
                let route = session.check(&format!("{name} grown to {cut}"));
                assert_incremental(policy, route, &format!("{name}: grown to {cut}"));
                // A windowed read of the tail.
                session.check_from(&format!("{name} tail at {cut}"), &|t| {
                    t.len().saturating_sub(3)
                });
                prev = cut;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Appends

fn grow_and_check(policy: Policy, seeds: std::ops::RangeInclusive<u64>, bulky: bool) {
    for seed in seeds {
        let mut gen = if bulky {
            Gen::bulky(seed)
        } else {
            Gen::new(seed)
        };
        let lines = gen.records(40);
        let bytes = joined(&lines);
        let mut session = Session::with_policy(policy);
        write_subagents(&session, &gen.subagents, seed);
        let mut rng = Rng::new(seed ^ 0xABCD);
        let cuts = cut_points(&mut rng, &bytes, 12);

        session.write(&bytes[..cuts[0]]);
        assert_eq!(session.check(&format!("seed {seed} first")), Route::Full);
        let mut prev = cuts[0];
        for &cut in &cuts[1..] {
            whole_parses();
            session.append(&bytes[prev..cut]);
            let window = 1 + rng.below(12) as usize;
            let tail = move |t: &[MessageTurn]| t.len().saturating_sub(window);
            let route = session.check_from(&format!("seed {seed} grown to {cut}"), &tail);
            assert_incremental(
                policy,
                route,
                &format!("seed {seed} grown to {cut}: an append must not reparse the file"),
            );
            prev = cut;
            // Asking again without a change: the cached detail, or a whole one
            // rebuilt from the parser state when a tail view cannot serve it.
            let expected = session.expected_unchanged(&tail);
            assert_eq!(
                session.check_from(&format!("seed {seed} unchanged at {cut}"), &tail),
                expected
            );
            let expected = session.expected_unchanged(&|_| 0);
            assert_eq!(
                session.check(&format!("seed {seed} whole at {cut}")),
                expected
            );
        }
        let resume = session.state().resume.as_ref().expect("the parser state");
        if policy.live_max_turns < 1000 {
            assert!(
                resume.split.base > 0 && resume.split.frozen_turns > 0,
                "seed {seed}: a long transcript has frozen turns"
            );
        }
    }
}

#[test]
fn growing_transcript_matches_fresh_parse_at_every_step() {
    grow_and_check(roomy(), 1..=16, false);
}

/// Appends build only the last few turns, the rest frozen (nothing
/// compressed): the turns must still be a fresh parse's at every step.
#[test]
fn growing_transcript_with_frozen_turns_matches_fresh_parse_at_every_step() {
    grow_and_check(frozen(), 41..=72, false);
    grow_and_check(frozen(), 73..=78, true);
}

#[test]
fn growing_transcript_kept_as_tail_view_matches_fresh_parse_at_every_step() {
    grow_and_check(tight(), 17..=32, false);
    grow_and_check(tight(), 33..=36, true);
}

/// Grown a few lines at a time, the way a session is written: every append
/// is served incrementally, every step is a fresh parse.
#[test]
fn a_transcript_written_line_by_line_stays_incremental() {
    for (policy, seed) in [(frozen(), 81u64), (tight(), 82), (frozen(), 83)] {
        let lines = Gen::new(seed).records(60);
        let mut session = Session::with_policy(policy);
        session.write(&joined(&lines[..3]));
        session.check(&format!("seed {seed} start"));
        let mut appends = 0;
        let mut whole = 0;
        let mut at = 3;
        let mut rng = Rng::new(seed);
        while at < lines.len() {
            let step = (1 + rng.below(4) as usize).min(lines.len() - at);
            whole_parses();
            session.append(&joined(&lines[at..at + step]));
            at += step;
            let route = session.check_from(&format!("seed {seed} line {at}"), &|t| {
                t.len().saturating_sub(5)
            });
            assert_incremental(policy, route, &format!("seed {seed} line {at}"));
            if route == Route::Append {
                appends += 1;
            } else {
                whole += 1;
            }
        }
        assert!(
            whole * 10 <= appends,
            "seed {seed}: {whole} whole parses against {appends} appends"
        );
        let split = &session.state().resume.as_ref().unwrap().split;
        assert!(split.frozen_turns > 0, "seed {seed}: nothing frozen");
    }
}

#[test]
fn a_large_transcript_is_kept_once() {
    let mut gen = Gen::bulky(5);
    let bytes = joined(&gen.records(150));
    let mut session = Session::with_policy(tight());
    session.write(&bytes);
    session.check("cold");
    whole_parses();
    session.append(&joined(&gen.records(4)));
    let route = session.check_from("append", &|t| t.len() - 2);
    assert_incremental(tight(), route, "append");
    let state = session.state();
    let view = state.view.as_ref().expect("a tail view");
    let resume = state.resume.as_ref().expect("the parser state");
    assert!(view.complete_from > 0);
    assert!(resume.split.base > 0);
    let whole = crate::parsers::detail_cache::detail_bytes(&session.fresh_detail());
    // Much less than one whole detail, parser state included: the frozen
    // messages are tombstones and the older turns' content is compressed.
    assert!(view.bytes * 3 < whole, "view {} of {whole}", view.bytes);
    assert!(
        state.bytes() * 3 < whole * 2,
        "kept {} of {whole} (state {}, compressed {})",
        state.bytes(),
        resume.bytes(),
        state.cold.bytes()
    );
    assert_eq!(session.slot.as_ref().unwrap().bytes, state.bytes());
}

/// The turns `split::turn_starts` counts are the turns grouping makes.
#[test]
fn turn_starts_are_where_grouping_starts_turns() {
    for seed in 1..=24u64 {
        let session = Session::new();
        session.write(&joined(&Gen::new(seed).records(40)));
        let mut acc = super::ClaudeRecordAccumulator::new(session.path.clone());
        super::super::feed_whole_transcript(&mut acc, &std::fs::read(&session.path).unwrap());
        let starts = super::split::turn_starts(&acc.messages);
        let turns = super::super::group_into_turns(acc.messages.clone());
        assert_eq!(
            starts.iter().filter(|s| **s).count(),
            turns.len(),
            "seed {seed}"
        );
    }
}

#[test]
fn a_line_split_inside_a_multibyte_character_is_parsed_once_complete() {
    for policy in [roomy(), tight()] {
        let mut session = Session::with_policy(policy);
        let mut gen = Gen::new(99);
        let mut lines = gen.records(6);
        lines.push(
            json!({"type": "user", "timestamp": "2026-09-02T10:00:00.000Z", "uuid": "heb",
                "message": {"role": "user", "content": [{"type": "text", "text": "שלום עולם 🌍"}]}})
            .to_string(),
        );
        let bytes = joined(&lines);
        let last_line_start = bytes[..bytes.len() - 1]
            .iter()
            .rposition(|b| *b == b'\n')
            .unwrap()
            + 1;
        // Find a cut that lands inside a multi-byte character of the last line.
        let cut = (last_line_start..bytes.len())
            .find(|&i| bytes[i] & 0b1100_0000 == 0b1000_0000)
            .expect("a continuation byte");
        session.write(&bytes[..cut]);
        session.check("half a character");
        session.append(&bytes[cut..bytes.len() - 1]);
        assert_eq!(
            session.check("complete line without its newline"),
            Route::Append
        );
        // The half line was never fed into the kept state.
        let resume = session.state().resume.as_ref().unwrap();
        assert_eq!(resume.consumed as usize, last_line_start);
        assert!(!resume.partial.is_empty());
        session.append(&bytes[bytes.len() - 1..]);
        assert_eq!(session.check("newline arrives"), Route::Append);
        let resume = session.state().resume.as_ref().unwrap();
        assert_eq!(resume.consumed as usize, bytes.len());
        assert!(resume.partial.is_empty());
    }
}

#[test]
fn a_file_without_trailing_newline_feeds_its_last_record() {
    let mut session = Session::new();
    let lines = Gen::new(7).records(10);
    let bytes = joined(&lines);
    session.write(&bytes[..bytes.len() - 1]);
    session.check("no trailing newline");
    let more = joined(&Gen::new(8).records(3));
    let mut tail = b"\n".to_vec();
    tail.extend_from_slice(&more);
    session.append(&tail);
    assert_eq!(session.check("then more"), Route::Append);
}

// ---------------------------------------------------------------------------
// Rewrites

#[test]
fn rewritten_truncated_or_replaced_transcripts_are_parsed_whole() {
    for seed in 30..40u64 {
        let mut gen = Gen::new(seed);
        let bytes = joined(&gen.records(30));
        let mut session = Session::new();
        session.write(&bytes);
        session.check("initial");

        // Truncated (e.g. a rewrite that dropped the tail).
        let half = bytes.len() / 2;
        session.write(&bytes[..half]);
        assert_eq!(
            session.check(&format!("seed {seed} truncated")),
            Route::Full
        );

        // Grown again, but a byte before the old end changed.
        let consumed = session.state().resume.as_ref().unwrap().consumed as usize;
        let mut altered = bytes;
        let flip = (consumed.saturating_sub(40)..consumed)
            .find(|&i| altered[i].is_ascii_alphanumeric())
            .expect("an ASCII byte to flip");
        altered[flip] = if altered[flip] == b'x' { b'y' } else { b'x' };
        session.write(&altered);
        assert_eq!(
            session.check(&format!("seed {seed} tail rewritten")),
            Route::Full
        );

        // Head changed, same length.
        let mut head_changed = altered;
        let other = Gen::new(seed + 1000).records(30);
        let other_first = other.into_iter().next().unwrap();
        let n = other_first.len().min(head_changed.len());
        head_changed[..n].copy_from_slice(&other_first.as_bytes()[..n]);
        session.write(&head_changed);
        assert_eq!(
            session.check(&format!("seed {seed} head rewritten")),
            Route::Full
        );

        // Replaced by a different file renamed over it, holding the very same
        // bytes plus an append: only the inode tells.
        let replacement = session.path.with_extension("tmp");
        let mut grown = head_changed;
        grown.extend_from_slice(&joined(&Gen::new(seed + 2000).records(3)));
        std::fs::write(&replacement, grown).unwrap();
        bump(&replacement);
        bump(&replacement);
        std::fs::rename(replacement, &session.path).unwrap();
        let route = session.check(&format!("seed {seed} replaced"));
        if cfg!(unix) {
            assert_eq!(route, Route::Full);
        }
    }
}

/// claude-agent-acp writes `<session>/rewind.json` the moment it rewinds;
/// the edited prompt reaches the transcript only after it, or never when that
/// prompt fails. The marker alone hides the dropped prompt, so an unchanged
/// transcript is no longer an unchanged detail — nor is it once the adapter
/// removes the marker again.
#[test]
fn a_rewind_marker_changes_the_detail_without_a_transcript_change() {
    const AT: &str = "2026-11-24T23:37:59.000Z";
    let user = |uuid: &str, parent: Option<&str>, text: &str| {
        json!({"type": "user", "uuid": uuid, "parentUuid": parent, "timestamp": AT,
               "sessionId": SESSION, "message": {"role": "user", "content": text}})
        .to_string()
    };
    let assistant = |uuid: &str, parent: &str, text: &str| {
        json!({"type": "assistant", "uuid": uuid, "parentUuid": parent, "timestamp": AT,
               "sessionId": SESSION,
               "message": {"id": format!("msg_{uuid}"), "role": "assistant",
                           "model": "claude-sonnet-5-5",
                           "content": [{"type": "text", "text": text}]}})
        .to_string()
    };
    let mut session = Session::new();
    session.write(&joined(&[
        user("u1", None, "first question"),
        assistant("a1", "u1", "answer one"),
        user("u2", Some("a1"), "second question"),
        assistant("a2", "u2", "answer two"),
    ]));
    session.check("before the rewind");
    assert_eq!(session.serve(&|_| 0).0.turns.len(), 4);

    let marker = session.path.with_extension("").join("rewind.json");
    std::fs::create_dir_all(marker.parent().unwrap()).unwrap();
    let dropped = r#"{"resumeSessionAt":"a1","droppedPromptUuid":"u2"}"#;
    std::fs::write(&marker, dropped).unwrap();
    assert_eq!(session.check("marker written"), Route::Full);
    assert_eq!(session.serve(&|_| 0).0.turns.len(), 2);
    let unchanged = session.expected_unchanged(&|_| 0);
    assert_eq!(session.check("marker as it was"), unchanged);

    // The edited prompt follows, beside the dropped one (already left out, so
    // the appended lines may be fed on their own).
    session.append(&joined(&[
        user("u3", Some("a1"), "edited question"),
        assistant("a3", "u3", "answer three"),
    ]));
    session.check("edited prompt appended");
    assert_eq!(session.serve(&|_| 0).0.turns.len(), 4);

    // A later resume showed the cut: the adapter removes the marker, and the
    // replacement prompt alone keeps the old branch out.
    std::fs::remove_file(&marker).unwrap();
    assert_eq!(session.check("marker removed"), Route::Full);
    let turns = session.serve(&|_| 0).0.turns;
    assert_eq!(turns.len(), 4);
    assert_eq!(turns[2].agent_message_id.as_deref(), Some("u3"));
}

#[test]
fn a_rewrite_in_the_middle_or_an_mtime_going_back_is_parsed_whole() {
    let mut gen = Gen::bulky(41);
    let bytes = joined(&gen.records(200));
    assert!(bytes.len() > 300 * 1024, "{} bytes", bytes.len());
    let mut session = Session::new();
    session.write(&bytes);
    session.check("initial");

    // Same length, same head and tail, one byte changed in the middle, then an
    // append: the samples between head and tail catch it.
    // A letter of a tool's output inside one of the samples: the record stays
    // well-formed, so both parses read the changed text the same way.
    let resume = session.state().resume.as_ref().unwrap();
    let i = resume
        .spots
        .iter()
        .find_map(|(at, spot)| {
            let at = *at as usize;
            spot.windows(8)
                .position(|w| w == b"compute(")
                .map(|p| at + p)
        })
        .expect("a sample inside a tool's output");
    let mut altered = bytes.clone();
    altered[i] = b'C';
    altered.extend_from_slice(&joined(&gen.records(2)));
    session.write(&altered);
    assert_eq!(session.check("middle rewritten"), Route::Full);

    // An append whose mtime is earlier than the last one seen.
    let before = std::fs::metadata(&session.path)
        .unwrap()
        .modified()
        .unwrap();
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .open(&session.path)
        .unwrap();
    f.write_all(&joined(&gen.records(2))).unwrap();
    f.set_modified(before - Duration::from_secs(3600)).unwrap();
    drop(f);
    assert_eq!(session.check("mtime went back"), Route::Full);
}

#[test]
fn a_cold_transcript_does_not_keep_resume_state_but_stays_correct() {
    for policy in [roomy(), tight()] {
        let mut gen = Gen::new(55);
        let bytes = joined(&gen.records(40));
        let mut session = Session::with_policy(policy);
        session.write(&bytes);
        // Pretend the file was last written long ago.
        session.now = SystemTime::now() + Duration::from_secs(24 * 3600);
        session.check("cold open");
        assert!(
            session.state().resume.is_none(),
            "a dormant transcript keeps no parser state"
        );
        let whole = session.state().view.as_ref().unwrap().complete_from == 0;
        assert_eq!(whole, policy.limits.pair_cap > 1 << 20);

        // It changes after all: parsed whole once, then kept for appends.
        session.append(&joined(&gen.records(3)));
        assert_eq!(session.check("first change"), Route::Full);
        assert!(session.state().resume.is_some());
        whole_parses();
        session.append(&joined(&gen.records(3)));
        let route = session.check("second change");
        assert_incremental(policy, route, "second change");

        // Untouched for longer than the hot window: a parser state larger
        // than a small detail goes, a small one stays for the next append.
        session.now += Duration::from_secs(3600);
        let route = session.check("idle");
        assert!(matches!(route, Route::Hit | Route::Rebuild), "{route:?}");
        assert_eq!(
            session.state().resume.is_some(),
            policy.limits.pair_cap > 1 << 20
        );
        let expected = session.expected_unchanged(&|_| 0);
        assert_eq!(session.check("idle again"), expected);
        session.append(&joined(&gen.records(2)));
        let route = session.check("written again");
        if policy.limits.pair_cap > 1 << 20 {
            assert_eq!(route, Route::Append);
        } else {
            assert_eq!(route, Route::Full);
        }
    }
}

#[test]
fn a_transcript_too_large_to_keep_is_not_cached() {
    let mut gen = Gen::new(66);
    let bytes = joined(&gen.records(20));
    let mut policy = roomy();
    policy.limits.entry_cap = 1024;
    let mut session = Session::with_policy(policy);
    session.write(&bytes);
    assert_eq!(session.check("too large"), Route::Full);
    assert!(session.slot.is_none());
    assert_eq!(session.check("again"), Route::Full);
}

// ---------------------------------------------------------------------------
// Frozen turns

/// A session with frozen turns: a long generated transcript, read, then
/// grown once so the parse runs incrementally.
fn frozen_session(seed: u64, policy: Policy) -> (Session, Gen) {
    let mut gen = Gen::new(seed);
    let lines = gen.records(60);
    let mut session = Session::with_policy(policy);
    session.write(&joined(&lines));
    assert_eq!(
        session.check(&format!("seed {seed} first read")),
        Route::Full
    );
    whole_parses();
    session.append(&joined(&[gen.prompt()]));
    let route = session.check(&format!("seed {seed} one prompt"));
    assert_incremental(policy, route, &format!("seed {seed} one prompt"));
    let split = &session.state().resume.as_ref().expect("parser state").split;
    assert!(split.frozen_turns > 0, "seed {seed}: nothing frozen");
    (session, gen)
}

/// The id of a tool call, and of a background launch, among the frozen turns.
fn frozen_ids(session: &Session) -> (Vec<String>, Vec<String>) {
    let state = session.state();
    let frozen = state.resume.as_ref().unwrap().split.frozen_turns;
    let mut detail = (*state.view.as_ref().unwrap().detail).clone();
    let from = state.view.as_ref().unwrap().complete_from;
    state.cold.fill(&mut detail.turns, 0, from).unwrap();
    let mut calls = Vec::new();
    let mut launches = Vec::new();
    for block in detail.turns[..frozen].iter().flat_map(|t| t.blocks.iter()) {
        if let crate::models::ContentBlock::ToolUse {
            tool_use_id: Some(id),
            tool_name,
            ..
        } = block
        {
            if tool_name == "Agent" {
                launches.push(id.clone());
            }
            calls.push(id.clone());
        }
    }
    (calls, launches)
}

#[test]
fn frozen_transcripts_truncated_rewritten_or_replaced_are_parsed_whole() {
    for (seed, policy) in [(91u64, frozen()), (92, tight())] {
        let (mut session, mut gen) = frozen_session(seed, policy);
        let bytes = std::fs::read(&session.path).unwrap();

        // Truncated to half: parsed whole, frozen again, then grown.
        session.write(&bytes[..bytes.len() / 2]);
        assert_eq!(
            session.check(&format!("seed {seed} truncated")),
            Route::Full
        );
        whole_parses();
        session.append(&joined(&gen.records(3)));
        let route = session.check(&format!("seed {seed} grown after truncation"));
        assert_incremental(policy, route, "grown after truncation");

        // A byte before the old end changed, and more appended.
        let mut altered = std::fs::read(&session.path).unwrap();
        let consumed = session.state().resume.as_ref().unwrap().consumed as usize;
        let flip = (consumed.saturating_sub(40)..consumed)
            .find(|&i| altered[i].is_ascii_alphanumeric())
            .expect("an ASCII byte to flip");
        altered[flip] = if altered[flip] == b'x' { b'y' } else { b'x' };
        altered.extend_from_slice(&joined(&gen.records(2)));
        session.write(&altered);
        assert_eq!(
            session.check(&format!("seed {seed} tail rewritten")),
            Route::Full
        );

        // Replaced by another file with the same bytes plus an append.
        let replacement = session.path.with_extension("tmp");
        let mut grown = std::fs::read(&session.path).unwrap();
        grown.extend_from_slice(&joined(&gen.records(2)));
        std::fs::write(&replacement, grown).unwrap();
        bump(&replacement);
        bump(&replacement);
        std::fs::rename(replacement, &session.path).unwrap();
        let route = session.check(&format!("seed {seed} replaced"));
        if cfg!(unix) {
            assert_eq!(route, Route::Full);
        }
        whole_parses();
        session.append(&joined(&gen.records(2)));
        // The replacement's mtime was set two seconds ahead; the append's
        // write set it back to now. Move it past the replacement's, as a
        // real append would be.
        session.bump_mtime();
        session.bump_mtime();
        let route = session.check(&format!("seed {seed} grown after replacement"));
        assert_incremental(policy, route, "grown after replacement");
    }
}

#[test]
fn a_rewind_in_a_frozen_transcript_is_parsed_whole() {
    let (mut session, mut gen) = frozen_session(93, frozen());
    // The last prompt, rewound: claude-agent-acp writes the marker, then the
    // edited prompt hangs off the same parent.
    let parent = "p-rewound";
    let dropped = json!({"type": "user", "uuid": "u-dropped", "parentUuid": parent,
        "timestamp": gen.ts(), "sessionId": SESSION,
        "message": {"role": "user", "content": "the prompt that is taken back"}})
    .to_string();
    let anchor = json!({"type": "assistant", "uuid": parent, "parentUuid": null,
        "timestamp": gen.ts(), "sessionId": SESSION,
        "message": {"id": "msg_anchor", "role": "assistant", "model": "claude-opus-4-5",
            "content": [{"type": "text", "text": "an answer"}]}})
    .to_string();
    whole_parses();
    session.append(&joined(&[anchor, dropped]));
    let route = session.check("anchor and prompt");
    assert_incremental(frozen(), route, "anchor and prompt");

    let marker = session.path.with_extension("").join("rewind.json");
    std::fs::create_dir_all(marker.parent().unwrap()).unwrap();
    std::fs::write(
        &marker,
        format!(r#"{{"resumeSessionAt":"{parent}","droppedPromptUuid":"u-dropped"}}"#),
    )
    .unwrap();
    assert_eq!(session.check("marker written"), Route::Full);
    let edited = json!({"type": "user", "uuid": "u-edited", "parentUuid": parent,
        "timestamp": gen.ts(), "sessionId": SESSION,
        "message": {"role": "user", "content": "the edited prompt"}})
    .to_string();
    session.append(&joined(&[edited]));
    session.check("edited prompt appended");
    std::fs::remove_file(&marker).unwrap();
    assert_eq!(session.check("marker removed"), Route::Full);
    session.append(&joined(&gen.records(3)));
    session.check("grown after the rewind");
}

/// Each way an append can reach across the cut is noticed: the transcript is
/// parsed whole, and the detail is a fresh parse's.
#[test]
fn an_append_reaching_across_the_cut_is_parsed_whole() {
    let guard_of = |session: &mut Session, what: &str| -> Vec<super::Why> {
        whole_parses();
        assert_eq!(session.check(what), Route::Full, "{what}");
        whole_parses()
    };

    // A tool result answering a frozen call.
    let (mut session, mut gen) = frozen_session(94, frozen());
    let (calls, _) = frozen_ids(&session);
    let call = calls.first().expect("a frozen tool call").clone();
    session.append(&joined(&[gen.tool_result(&call, "late output", None)]));
    let whys = guard_of(&mut session, "late tool result");
    assert_eq!(whys, vec![super::Why::Guard(Guard::ToolIds)]);

    // An assistant line of an API message a frozen line owns the usage of.
    let (mut session, mut gen) = frozen_session(95, frozen());
    let owned = {
        let state = session.state();
        let acc = &state.resume.as_ref().unwrap().acc;
        let base = state.resume.as_ref().unwrap().split.base;
        acc.usage_owner_by_message_id
            .iter()
            .find(|(_, owner)| **owner < base)
            .map(|(id, _)| id.clone())
            .expect("a frozen usage owner")
    };
    let usage = json!({"input_tokens": 1, "output_tokens": 999_999,
        "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0});
    let line = gen.assistant_line(&owned, json!({"type": "text", "text": "more"}), &usage);
    session.append(&joined(&[line]));
    let whys = guard_of(&mut session, "frozen usage owner");
    assert_eq!(whys, vec![super::Why::Guard(Guard::UsageOwner)]);

    // A turn-start marker timestamped before the cut.
    let (mut session, _) = frozen_session(96, frozen());
    let early = json!({"type": "user", "timestamp": "2026-09-01T08:00:01.000Z", "uuid": "n-early",
        "message": {"role": "user", "content":
            "<task-notification>\n<task-id>nobody</task-id>\n<status>completed</status>\n</task-notification>"}})
    .to_string();
    session.append(&joined(&[early]));
    let whys = guard_of(&mut session, "early marker");
    assert_eq!(whys, vec![super::Why::Guard(Guard::Marker)]);

    // A background task launched in a frozen turn settling now.
    let found = (97..160u64).find_map(|seed| {
        let (session, gen) = frozen_session(seed, frozen());
        let (_, launches) = frozen_ids(&session);
        let acc = &session.state().resume.as_ref().unwrap().acc;
        let task = launches
            .iter()
            .find_map(|launch| acc.background_acks.get(launch).cloned())?;
        Some((session, gen, task))
    });
    let (mut session, mut gen, task) = found.expect("a seed with a frozen background launch");
    let ts = gen.ts();
    let notification = json!({"type": "user", "timestamp": ts, "uuid": "n-late",
        "message": {"role": "user", "content": format!(
            "<task-notification>\n<task-id>{task}</task-id>\n<status>failed</status>\n<summary>late</summary>\n</task-notification>")}})
    .to_string();
    session.append(&joined(&[notification]));
    let whys = guard_of(&mut session, "late notification");
    assert_eq!(whys, vec![super::Why::Guard(Guard::BackgroundTask)]);
}

/// Everything a frozen transcript keeps is much smaller than its detail.
#[test]
fn a_frozen_transcript_keeps_much_less_than_its_detail() {
    let mut gen = Gen::bulky(97);
    let mut session = Session::with_policy(tight());
    session.write(&joined(&gen.records(200)));
    session.check("read");
    whole_parses();
    session.append(&joined(&gen.records(2)));
    let route = session.check_from("appended", &|t| t.len().saturating_sub(3));
    assert_incremental(tight(), route, "appended");
    let whole = crate::parsers::detail_cache::detail_bytes(&session.fresh_detail());
    let state = session.state();
    let resume = state.resume.as_ref().unwrap();
    assert!(
        resume.acc_bytes * 3 < whole,
        "parser state {} of {whole}",
        resume.acc_bytes
    );
    assert!(
        state.cold.bytes() * 3 < whole,
        "compressed {} of {whole}",
        state.cold.bytes()
    );
}

// ---------------------------------------------------------------------------
// Sub-agents

#[test]
fn subagent_changes_redo_only_the_attribution() {
    let mut gen = Gen::new(77);
    let bytes = joined(&gen.records(30));
    let mut session = Session::new();
    session.write(&bytes);
    let dir = session.subagent_dir();
    std::fs::create_dir_all(&dir).unwrap();
    // Background agents not referenced by any fed record.
    for i in 0..3u64 {
        let p = dir.join(format!("agent-bg{i}.jsonl"));
        std::fs::write(&p, subagent_transcript(100 + i, 2)).unwrap();
        bump(&p);
    }
    assert_eq!(session.check("with sub-agents"), Route::Full);
    let held = session.state().view.as_ref().unwrap().detail.clone();
    assert!(held.session_stats.is_some());

    // One keeps running.
    let running = dir.join("agent-bg1.jsonl");
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .open(&running)
        .unwrap();
    f.write_all(subagent_transcript(200, 4).as_bytes()).unwrap();
    drop(f);
    bump(&running);
    // A reader holding the previous detail keeps it unchanged.
    let held_json = serde_json::to_value(&*held).unwrap();
    assert_eq!(session.check("a sub-agent grew"), Route::Reattribute);
    assert_eq!(serde_json::to_value(&*held).unwrap(), held_json);
    drop(held);

    // A new one starts, an old one is removed.
    let p = dir.join("agent-bg9.jsonl");
    std::fs::write(&p, subagent_transcript(300, 1)).unwrap();
    bump(&p);
    assert_eq!(session.check("a sub-agent appeared"), Route::Reattribute);
    std::fs::remove_file(dir.join("agent-bg0.jsonl")).unwrap();
    assert_eq!(session.check("a sub-agent vanished"), Route::Reattribute);

    // And the transcript grows at the same time.
    session.append(&joined(&gen.records(5)));
    assert_eq!(
        session.check("transcript and sub-agents together"),
        Route::Append
    );
    std::fs::remove_file(dir.join("agent-bg9.jsonl")).unwrap();
    session.append(&joined(&gen.records(5)));
    assert_eq!(session.check("both again"), Route::Append);

    // Kept as a tail view, the turns without their content keep their usage:
    // a sub-agent change is redone on the cached detail just the same, and
    // so is a whole read of it.
    let mut session2 = Session::with_policy(tight());
    std::fs::create_dir_all(session2.subagent_dir()).unwrap();
    session2.write(&joined(&Gen::new(78).records(40)));
    session2.check("tail view");
    assert!(session2.state().view.as_ref().unwrap().complete_from > 0);
    let p = session2.subagent_dir().join("agent-late.jsonl");
    std::fs::write(&p, subagent_transcript(400, 2)).unwrap();
    bump(&p);
    assert_eq!(
        session2.check_from("a sub-agent appeared", &|t| t.len() - 1),
        Route::Reattribute
    );
    std::fs::write(&p, subagent_transcript(401, 3)).unwrap();
    bump(&p);
    assert_eq!(session2.check("a sub-agent grew"), Route::Reattribute);
}

#[test]
fn a_changed_subagent_an_agent_card_already_read_forces_a_full_parse() {
    // Find a seed whose records reference a sub-agent through an Agent result.
    let (mut gen, lines) = (1..200u64)
        .map(|s| {
            let mut g = Gen::new(s);
            let l = g.records(30);
            (g, l)
        })
        .find(|(g, _)| !g.subagents.is_empty())
        .expect("a seed with a sub-agent card");
    let mut session = Session::new();
    let dir = session.subagent_dir();
    std::fs::create_dir_all(&dir).unwrap();
    let id = gen.subagents[0].clone();
    let card_file = dir.join(format!("agent-{id}.jsonl"));
    std::fs::write(&card_file, subagent_transcript(1, 1)).unwrap();
    bump(&card_file);
    session.write(&joined(&lines));
    session.check("card read");
    assert!(!session.state().fed_reads.is_empty());

    // The sub-agent was resumed: its transcript grew after its card was fed.
    std::fs::write(&card_file, subagent_transcript(1, 3)).unwrap();
    bump(&card_file);
    assert_eq!(session.check("card's transcript changed"), Route::Full);

    // A sub-agent card whose file did not exist when fed, appearing later.
    std::fs::remove_file(&card_file).unwrap();
    session.check("card's transcript removed");
    std::fs::write(&card_file, subagent_transcript(1, 2)).unwrap();
    bump(&card_file);
    assert_eq!(session.check("card's transcript reappeared"), Route::Full);

    session.append(&joined(&gen.records(4)));
    session.check("then appended");
}

// ---------------------------------------------------------------------------
// Cache plumbing

#[test]
fn concurrent_requests_through_the_global_cache_agree() {
    let mut gen = Gen::new(123);
    let bytes = joined(&gen.records(60));
    let session = Session::new();
    session.write(&bytes);
    let path = session.path.clone();
    let handles: Vec<_> = (0..6)
        .map(|_| {
            let path = path.clone();
            std::thread::spawn(move || {
                super::cached_detail(&path, SESSION, Need::everything(CacheUse::Fill)).unwrap()
            })
        })
        .collect();
    let details: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    // One parse, shared: every caller holds the same allocation.
    for d in &details[1..] {
        assert!(std::sync::Arc::ptr_eq(&details[0], d));
    }
    assert_eq!(serde_json::to_value(&*details[0]).unwrap(), session.fresh());
    DetailCache::global().forget_under(&session.base);
}

#[test]
fn a_reader_that_does_not_fill_the_cache_leaves_it_alone() {
    let bytes = joined(&Gen::new(124).records(20));
    let session = Session::new();
    session.write(&bytes);
    let cache = DetailCache::global();
    let read = |cache_use| {
        super::cached_detail(&session.path, SESSION, Need::everything(cache_use)).unwrap()
    };
    let first = read(CacheUse::IfPresent);
    assert!(!cache.contains(crate::models::AgentType::ClaudeCode, &session.path));
    assert_eq!(serde_json::to_value(&*first).unwrap(), session.fresh());
    // Once someone opens it, the background reader shares the cached parse.
    let opened = read(CacheUse::Fill);
    let background = read(CacheUse::IfPresent);
    assert!(std::sync::Arc::ptr_eq(&opened, &background));
    cache.forget_under(&session.base);
}

#[test]
fn shared_and_owned_parser_paths_agree() {
    let mut gen = Gen::new(321);
    let bytes = joined(&gen.records(25));
    let session = Session::new();
    session.write(&bytes);
    let parser =
        crate::parsers::RouteSanitized(Box::new(ClaudeParser::with_base_dir(session.base.clone())));
    let shared = parser
        .get_conversation_shared(SESSION, Need::everything(CacheUse::Fill))
        .unwrap();
    let owned = parser.get_conversation(SESSION).unwrap();
    assert_eq!(
        serde_json::to_value(&*shared).unwrap(),
        serde_json::to_value(&owned).unwrap()
    );
    DetailCache::global().forget_under(&session.base);
}

#[test]
fn memory_estimate_counts_the_detail_and_the_resume_state() {
    let mut gen = Gen::new(9);
    let bytes = joined(&gen.records(80));
    let mut session = Session::new();
    session.write(&bytes);
    session.check("hot");
    let state = session.state();
    let detail_bytes = state.view.as_ref().unwrap().bytes;
    let resume_bytes = state.resume.as_ref().unwrap().acc_bytes;
    assert!(detail_bytes > 0 && resume_bytes > 0);
    assert_eq!(session.slot.as_ref().unwrap().bytes, state.bytes());
    // The kept accumulator holds the same messages the detail was built from,
    // and the record-id sets, counted at a real uuid's size (the generator's
    // ids are shorter).
    let ratio = resume_bytes as f64 / detail_bytes as f64;
    assert!((0.5..3.0).contains(&ratio), "ratio {ratio}");
    // At least the text it holds.
    assert!(detail_bytes as u64 > bytes.len() as u64 / 20);
}

// ---------------------------------------------------------------------------
// Timings

/// Cold, warm and one-turn-append timings on synthetic transcripts of
/// `CODEG_TCACHE_BENCH_MB` (default 100) megabytes, under the default 200 MB
/// budget: one shaped like the long sessions on disk (tool outputs of ~40 KB,
/// some ten thousand turns), and a dense one of 2 KB turns, whose parse is
/// too large to keep twice. Run with `--ignored --nocapture`; prints a
/// `BENCH` line per shape.
#[test]
#[ignore]
fn bench_large_transcript() {
    let target_mb: usize = std::env::var("CODEG_TCACHE_BENCH_MB")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(100);
    bench_shape("sparse", 40_000, target_mb);
    bench_shape("dense", 6000, target_mb);
}

fn bench_shape(shape: &str, output_len: usize, target_mb: usize) {
    let mut gen = Gen {
        output_len,
        ..Gen::new(2026)
    };
    let mut session =
        Session::with_policy(Policy::new(DetailCache::with_budget(200 << 20).limits()));
    let mut file = std::fs::File::create(&session.path).unwrap();
    let mut written = 0usize;
    let mut lines = 0usize;
    while written < target_mb << 20 {
        let chunk = joined(&gen.records(200));
        lines += chunk.iter().filter(|b| **b == b'\n').count();
        written += chunk.len();
        file.write_all(&chunk).unwrap();
    }
    drop(file);
    session.bump_mtime();
    let ms = |t: Instant| t.elapsed().as_secs_f64() * 1000.0;
    let tail = |t: &[MessageTurn]| t.len().saturating_sub(320);

    let t = Instant::now();
    let fresh = session.fresh_detail();
    let uncached_ms = ms(t);
    let turns = fresh.turns.len();
    let detail_mb = crate::parsers::detail_cache::detail_bytes(&fresh) as f64 / 1048576.0;
    drop(fresh);

    // One timed read: how long it took and which way it was served.
    fn timed(session: &mut Session, need: &dyn Fn(&[MessageTurn]) -> usize) -> String {
        let t = Instant::now();
        let (_, route) = session.serve_shared(need);
        format!("{:.1}ms/{route:?}", t.elapsed().as_secs_f64() * 1000.0)
    }
    let cold = timed(&mut session, &tail);
    let hit = timed(&mut session, &tail);
    let whole = timed(&mut session, &|_| 0);
    let hit_again = timed(&mut session, &tail);
    session.append(&joined(&gen.records(3)));
    let append = timed(&mut session, &tail);
    let after_append = timed(&mut session, &tail);
    // Steady state: one round appended at a time, each read back as a phone
    // or a refresh reads it.
    let rounds = 30;
    let t = Instant::now();
    let mut incremental = 0;
    for _ in 0..rounds {
        session.append(&joined(&gen.records(1)));
        let (_, route) = session.serve_shared(&tail);
        incremental += usize::from(route == Route::Append);
    }
    let per_append = ms(t) / rounds as f64;

    let mb = |b: usize| b as f64 / 1048576.0;
    let (entry, view, from, resume, compressed, frozen) = match session.slot.as_ref() {
        Some(slot) => {
            let state = session.state();
            let view = state.view.as_ref();
            (
                mb(slot.bytes),
                view.map_or(0.0, |v| mb(v.bytes)),
                view.map_or(0, |v| v.complete_from),
                state.resume.as_ref().map_or(0.0, |r| mb(r.bytes())),
                mb(state.cold.bytes()),
                state.resume.as_ref().map_or(0, |r| r.split.frozen_turns),
            )
        }
        None => (0.0, 0.0, 0, 0.0, 0.0, 0),
    };
    println!(
        "BENCH {shape} file_mb={:.1} lines={lines} turns={turns} detail_mb={detail_mb:.1} \
         uncached={uncached_ms:.0}ms cold={cold} hit_tail={hit} whole={whole} \
         hit_tail_again={hit_again} one_turn_append={append} then_hit={after_append} \
         steady_append={per_append:.1}ms ({incremental}/{rounds} incremental) \
         entry_mb={entry:.1} view_mb={view:.1} tail_from={from} frozen_turns={frozen} \
         resume_mb={resume:.1} compressed_mb={compressed:.1}",
        written as f64 / 1048576.0,
    );
}
