//! Cached, incremental Claude Code detail parse (behind
//! [`AgentParser::get_conversation_shared`](crate::parsers::AgentParser)).
//!
//! A Claude Code session is one append-only JSONL file plus a
//! `<session>/subagents/` directory whose transcripts feed the Agent cards'
//! tool calls and the session's spend. The detail is a function of those files
//! alone, so it can be kept and reused for as long as they have not changed:
//!
//! * **Unchanged** (same size, mtime and inode; same sub-agent files; the
//!   same `rewind.json`): the cached detail is returned as is. Cost: a few
//!   `stat`s.
//! * **Only sub-agent files changed** (a background agent still running): the
//!   sub-agent spend is taken back out of the cached detail and redone,
//!   reading only the sub-agent files whose stamp moved. The transcript is not
//!   read.
//! * **The transcript grew** (same inode, not shorter than what was parsed,
//!   mtime not earlier, and the first 16 KB, eight 4 KB samples and the last
//!   64 KB before the old end still the same bytes): only the new bytes are
//!   read and fed into the kept parser state, and only the *live* turns — the
//!   last few dozen — are built again (see [`split`]). The earlier turns are
//!   *frozen*: kept as built, and reduced to tombstones in the parser state.
//!   An append costs what was appended plus the live turns, however long the
//!   transcript is.
//! * **Anything else** — truncated, rewritten, replaced by another file (a
//!   fork's copy lives at another path, so it is parsed on its own), a
//!   sub-agent file an already-fed record read has changed, a rewind marker
//!   (`<session>/rewind.json`, see `claude_rewind`) written or removed since,
//!   an append that reaches across the frozen turns (see [`split`]), or no
//!   kept state: a full parse, exactly as before.
//!
//! ## What is kept
//!
//! * **The detail** as served: every turn, and the content (blocks) of the
//!   recent ones — at least `tail_min_turns`, up to `tail_max_turns` while
//!   small, or all of them for a small transcript. The blocks of the older
//!   turns are compressed ([`cold`]); a read that needs them gets a copy with
//!   the chunks it reads decompressed. Turns without their blocks keep
//!   everything else (id, role, times, usage, model), so windows, counts,
//!   stats and the usage dashboard read them as they are.
//! * **The parser state** of a transcript written in the last 15 minutes (or
//!   of any transcript whose state is small): the frozen messages as
//!   tombstones, the live ones whole, and the record-level bookkeeping.
//! * **Too large even so** (more than half the budget): not cached; logged.
//!
//! The kept parser state is always the state after the last COMPLETE line. A
//! trailing line without its newline — usually one the agent is still
//! writing, possibly cut mid-character — is fed into the copy the detail is
//! built from, never into the kept state, so it is read again (whole, next
//! time) once it ends. That is also exactly what a fresh parse does with it.
//!
//! Every read is counted by how it was served, what it parsed and how long it
//! took (`detail_cache::note_read`): debug-logged one by one, summed up at
//! info level every few minutes, and logged at info when it took a second or
//! more.

mod cold;
mod split;

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use chrono::{DateTime, Utc};

use super::{
    assemble_detail_with, feed_transcript_bytes, feed_whole_transcript, finish_session_stats,
    fold_subagent_spend, list_subagent_transcripts, parse_subagent_tool_calls, AssembleOpts,
    Assembled, ClaudeRecordAccumulator,
};
use crate::models::{
    AgentTimelineEntry, AgentToolCall, AgentType, ContentBlock, ConversationDetail, MessageTurn,
    TurnRole, TurnUsage,
};
use crate::parsers::detail_cache::{self, CachedValue, DetailCache, FileStamp, Limits};
use crate::parsers::{sanitize_detail, CacheUse, Need, ParseError};
use split::{Guard, Split};

/// Bytes at the start of the transcript that must be unchanged for an append
/// to be parsed incrementally.
const HEAD_WITNESS: usize = 16 * 1024;
/// Bytes just before the previously parsed end that must be unchanged.
const TAIL_WITNESS: usize = 64 * 1024;
/// Samples between the two that must be unchanged too, and their length.
const SPOTS: usize = 8;
const SPOT_LEN: usize = 4 * 1024;
/// A transcript modified this recently is assumed to still be in use, and
/// keeps the state needed to parse its next append incrementally.
const HOT_WINDOW: Duration = Duration::from_secs(15 * 60);
/// A read this slow is logged at info level.
const SLOW_READ: Duration = Duration::from_secs(1);

/// What is kept of a transcript, and how.
///
/// The content of at least `tail_min_turns` trailing turns stays as is (a
/// default `tailTurns` fetch is 120 turns, plus up to 200 for aligning to a
/// user turn), up to `tail_max_turns` while it stays under half of
/// `pair_cap`; a detail of no more than `pair_cap` stays whole.
///
/// The live part keeps at least `live_min_turns` turns and is frozen down to
/// that once it holds more than `live_max_turns` (or more than a quarter of
/// `pair_cap`). A cut keeps a background task's launch live until its
/// notification lands, unless that leaves more than `live_cap()` turns live.
#[derive(Clone, Copy, Debug)]
pub(super) struct Policy {
    pub limits: Limits,
    pub tail_min_turns: usize,
    pub tail_max_turns: usize,
    pub live_min_turns: usize,
    pub live_max_turns: usize,
}

impl Policy {
    fn new(limits: Limits) -> Self {
        Self {
            limits,
            tail_min_turns: 400,
            tail_max_turns: 1000,
            live_min_turns: 24,
            live_max_turns: 96,
        }
    }

    fn live_cap(&self) -> usize {
        self.live_max_turns.saturating_mul(8)
    }

    /// Live turns this large are frozen whatever their count.
    fn live_bytes_cap(&self) -> usize {
        self.limits.pair_cap / 4
    }
}

/// One sub-agent transcript, as the parent's detail uses it.
pub(crate) struct SubagentParse {
    pub(crate) calls: Vec<AgentToolCall>,
    /// The sub-agent's mixed thinking/text/tool timeline.
    pub(crate) timeline: Vec<AgentTimelineEntry>,
    pub(crate) usage: Option<TurnUsage>,
    pub(crate) started_at: Option<DateTime<Utc>>,
    /// First-to-last-timestamped-record span (`None` without a real interval).
    pub(crate) duration_ms: Option<u64>,
    /// Only the spend is left: `calls` and `timeline` went once every card
    /// that read them had them (see [`SubagentMemo::slim`]).
    slim: bool,
}

impl SubagentParse {
    fn bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + detail_cache::vec_bytes(&self.calls)
            + self
                .calls
                .iter()
                .map(|c| {
                    detail_cache::string_bytes(&c.tool_name)
                        + detail_cache::opt_string_bytes(&c.input_preview)
                        + detail_cache::opt_string_bytes(&c.output_preview)
                })
                .sum::<usize>()
            + detail_cache::vec_bytes(&self.timeline)
            + self
                .timeline
                .iter()
                .map(|e| {
                    detail_cache::string_bytes(&e.entry_type)
                        + detail_cache::opt_string_bytes(&e.text)
                })
                .sum::<usize>()
    }
}

/// Sub-agent transcripts already read, valid while the file's stamp holds.
/// Shared by the record feed (Agent card tool calls) and the spend
/// attribution, which used to read every sub-agent file twice per parse.
#[derive(Default)]
pub(crate) struct SubagentMemo {
    entries: Mutex<HashMap<PathBuf, (FileStamp, Arc<SubagentParse>)>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl SubagentMemo {
    /// The file's stamp now (`None`: it does not exist) and its whole parse,
    /// for an Agent card. Reads the file only when the remembered stamp no
    /// longer matches, or only the spend was kept.
    pub(crate) fn read(&self, path: &Path) -> (Option<FileStamp>, Option<Arc<SubagentParse>>) {
        self.read_as(path, true)
    }

    /// [`Self::read`] for the spend alone, which a slim entry has.
    fn read_spend(&self, path: &Path) -> (Option<FileStamp>, Option<Arc<SubagentParse>>) {
        self.read_as(path, false)
    }

    fn read_as(&self, path: &Path, whole: bool) -> (Option<FileStamp>, Option<Arc<SubagentParse>>) {
        let Some(stamp) = FileStamp::of(path) else {
            lock(&self.entries).remove(path);
            return (None, None);
        };
        if let Some((known, parsed)) = lock(&self.entries).get(path) {
            if known.same_as(&stamp) && !(whole && parsed.slim) {
                return (Some(stamp), Some(parsed.clone()));
            }
        }
        let (calls, timeline, usage, started_at, duration_ms) =
            parse_subagent_tool_calls(&path.to_path_buf());
        let parsed = Arc::new(SubagentParse {
            calls,
            timeline,
            usage,
            started_at,
            duration_ms,
            slim: false,
        });
        // Remember only a read the file did not change under. Either way the
        // caller records the stamp from BEFORE the read, so a write that raced
        // it shows up as a changed stamp on the next request.
        if FileStamp::of(path).is_some_and(|after| after.same_as(&stamp)) {
            lock(&self.entries).insert(path.to_path_buf(), (stamp, parsed.clone()));
        }
        (Some(stamp), Some(parsed))
    }

    /// Keep only the spend of every entry: the cards that read the tool calls
    /// and timelines have their own copies, and the attribution reads the
    /// spend alone. A card read later reads its file again.
    fn slim(&self) {
        for (_, parsed) in lock(&self.entries).values_mut() {
            if !parsed.slim {
                *parsed = Arc::new(SubagentParse {
                    calls: Vec::new(),
                    timeline: Vec::new(),
                    usage: parsed.usage.clone(),
                    started_at: parsed.started_at,
                    duration_ms: parsed.duration_ms,
                    slim: true,
                });
            }
        }
    }

    /// Forget files that are no longer referenced.
    fn retain(&self, keep: impl Fn(&Path) -> bool) {
        lock(&self.entries).retain(|p, _| keep(p));
    }

    fn bytes(&self) -> usize {
        lock(&self.entries)
            .iter()
            .map(|(p, (_, parsed))| p.as_os_str().len() + 64 + parsed.bytes())
            .sum()
    }
}

/// A file and its stamp when last looked at (`None`: it did not exist).
type Stamp = (PathBuf, Option<FileStamp>);

fn same_stamp(a: &Option<FileStamp>, b: &Option<FileStamp>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => a.same_as(b),
        _ => false,
    }
}

fn same_listing(a: &[Stamp], b: &[Stamp]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .all(|((pa, sa), (pb, sb))| pa == pb && same_stamp(sa, sb))
}

/// The sub-agent transcripts the spend attribution reads, with their stamps.
fn subagent_listing(session_path: &Path) -> Vec<Stamp> {
    list_subagent_transcripts(session_path)
        .into_iter()
        .map(|p| {
            let stamp = FileStamp::of(&p);
            (p, stamp)
        })
        .collect()
}

/// Whether every sub-agent file an already-fed record read is as it was.
/// Those reads are baked into the kept state, so a change means a full parse.
fn fed_reads_unchanged(reads: &[Stamp], listing_now: &[Stamp]) -> bool {
    if reads.is_empty() {
        return true;
    }
    let now: HashMap<&Path, &Option<FileStamp>> =
        listing_now.iter().map(|(p, s)| (p.as_path(), s)).collect();
    reads.iter().all(|(path, then)| {
        let current = match now.get(path.as_path()) {
            Some(s) => **s,
            // Not in the listing (not a `.jsonl` in `subagents/`, or gone).
            None => FileStamp::of(path),
        };
        same_stamp(then, &current)
    })
}

/// What it takes to parse only the bytes appended since.
struct Resume {
    /// The accumulator after the last complete line (`consumed` bytes); the
    /// messages before `split.base` are tombstones.
    acc: ClaudeRecordAccumulator,
    /// Offset just past the last newline fed into `acc`.
    consumed: u64,
    /// `bytes[0 .. min(HEAD_WITNESS, consumed)]`.
    head: Vec<u8>,
    /// Samples of the bytes between the head and the tail: `(offset, bytes)`.
    spots: Vec<(u64, Vec<u8>)>,
    /// `bytes[consumed - min(TAIL_WITNESS, consumed) .. consumed]`.
    tail: Vec<u8>,
    /// The trailing unterminated line at the last read (often empty).
    partial: Vec<u8>,
    /// Bytes read at the last read: `consumed + partial.len()`.
    watermark: u64,
    /// When the transcript was last seen changing (or its mtime then).
    last_change: SystemTime,
    /// Heap size of `acc`, measured whenever it is kept.
    acc_bytes: usize,
    /// Where the frozen turns end and what an append must not reach.
    split: Split,
}

impl Resume {
    fn bytes(&self) -> usize {
        self.acc_bytes
            + self.head.capacity()
            + self.tail.capacity()
            + self.partial.capacity()
            + self
                .spots
                .iter()
                .map(|(_, s)| s.capacity() + 32)
                .sum::<usize>()
            + self.split.bytes()
    }
}

/// The detail as served. Turns before `complete_from` are stubs: their blocks
/// are in the state's `cold` store.
struct View {
    detail: Arc<ConversationDetail>,
    complete_from: usize,
    /// For each turn the sub-agent attribution changed: its usage before the
    /// change.
    attribution_undo: Vec<(usize, Option<TurnUsage>)>,
    bytes: usize,
}

struct ClaudeCacheState {
    conversation_id: String,
    /// The transcript's stamp, taken BEFORE it was read. A write that raced
    /// the read therefore leaves a stamp that no longer matches the file, and
    /// the next request revalidates instead of trusting a stale hit.
    stamp: FileStamp,
    /// Sub-agent transcripts the spend attribution used, with their stamps.
    listing: Vec<Stamp>,
    /// Sub-agent transcripts the fed records read (Agent card tool calls).
    fed_reads: Vec<Stamp>,
    context_window_used_tokens: Option<u64>,
    context_window_max_tokens: Option<u64>,
    memo: Arc<SubagentMemo>,
    /// Always set on a kept state.
    view: Option<View>,
    /// The blocks of the view's turns before `complete_from`.
    cold: cold::Cold,
    resume: Option<Resume>,
    /// The prompt `rewind.json` named as dropped when the transcript was last
    /// parsed whole. claude-agent-acp writes the marker the moment it rewinds,
    /// before anything reaches the transcript (the edited prompt follows it,
    /// or — when that prompt fails — never does), so an unchanged transcript
    /// does not mean an unchanged detail: the marker hides the dropped prompt.
    rewind_drop: Option<String>,
}

impl ClaudeCacheState {
    fn bytes(&self) -> usize {
        self.view.as_ref().map_or(0, |v| v.bytes)
            + self.cold.bytes()
            + self.resume.as_ref().map_or(0, Resume::bytes)
            + self.memo.bytes()
            + (self.listing.len() + self.fed_reads.len()) * 160
            + self.conversation_id.capacity()
            + self.rewind_drop.as_ref().map_or(0, String::capacity)
    }
}

/// Heap size of an accumulator: its live messages in full, the frozen
/// tombstones by their size, and the record-level sets by their count (each
/// key is a uuid or an API message id; walking them on every append would
/// touch the whole state).
fn accumulator_bytes(acc: &ClaudeRecordAccumulator, live_from: usize) -> usize {
    use detail_cache::{message_bytes, vec_bytes};
    /// One id's heap block, allocator overhead included.
    const KEY: usize = 56;
    let set = |capacity: usize, len: usize| {
        capacity * (std::mem::size_of::<String>() + std::mem::size_of::<usize>() + 1) + len * KEY
    };
    vec_bytes(&acc.messages)
        + acc
            .messages
            .get(live_from..)
            .map_or(0, |live| live.iter().map(message_bytes).sum::<usize>())
        + set(
            acc.usage_owner_by_message_id.capacity(),
            acc.usage_owner_by_message_id.len(),
        )
        + set(
            acc.seen_record_uuids.capacity(),
            acc.seen_record_uuids.len(),
        )
        + set(
            acc.queued_prompt_ids.capacity(),
            acc.queued_prompt_ids.len(),
        )
        + set(acc.child_parents.capacity(), acc.child_parents.len())
        + vec_bytes(&acc.turn_starts)
        + (acc.background_acks.len() + acc.background_notifications.len()) * 160
        + acc.subagent_reads.len() * 160
        + acc
            .pending_command
            .as_ref()
            .map_or(0, |(m, _)| message_bytes(m))
}

fn is_hot(mtime: Option<SystemTime>, now: SystemTime) -> bool {
    match mtime.map(|m| now.duration_since(m)) {
        None => false,
        Some(Ok(age)) => age < HOT_WINDOW,
        // Modified "in the future" (clock skew): treat as just written.
        Some(Err(_)) => true,
    }
}

/// How a request was served.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Route {
    /// From the cached detail.
    Hit,
    /// From the cached detail, the older content decompressed for it; the
    /// transcript unchanged.
    Rebuild,
    /// The sub-agent spend redone on the cached detail.
    Reattribute,
    /// Only the appended bytes parsed, and only the live turns built.
    Append,
    /// The whole transcript parsed.
    Full,
    /// Parsed whole and not cached (cache off, or not filling it).
    Uncached,
}

impl Route {
    fn label(self) -> &'static str {
        match self {
            Route::Hit => "hit",
            Route::Rebuild => "decompress",
            Route::Reattribute => "reattribute",
            Route::Append => "append",
            Route::Full => "full",
            Route::Uncached => "uncached",
        }
    }
}

/// Why a transcript was parsed whole.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Why {
    /// Not cached: first read, evicted, or not kept.
    NotCached,
    /// The rewind marker changed.
    Rewind,
    /// Read for another conversation id.
    Rebind,
    /// A sub-agent file an Agent card was read from changed.
    SubagentCard,
    /// The parser state was not kept (dormant and large, or too large).
    NoState,
    /// The file is not the old one grown at its end.
    Rewritten,
    /// The appended lines may bring a rewind.
    MayRewind,
    /// The append reached across the frozen turns.
    Guard(Guard),
    /// The older content could not be decompressed.
    ColdStore,
}

impl Why {
    fn label(self) -> &'static str {
        match self {
            Why::NotCached => "not cached",
            Why::Rewind => "rewind marker",
            Why::Rebind => "other conversation id",
            Why::SubagentCard => "sub-agent card changed",
            Why::NoState => "no parser state",
            Why::Rewritten => "rewritten",
            Why::MayRewind => "append may rewind",
            Why::Guard(guard) => guard.label(),
            Why::ColdStore => "compressed turns unreadable",
        }
    }
}

pub(super) struct Served {
    pub detail: Arc<ConversationDetail>,
    pub route: Route,
    /// Transcript bytes this read parsed.
    pub parsed_bytes: u64,
    /// Why it was parsed whole (`Full` only).
    pub why: Option<Why>,
}

/// The detail for the Claude transcript at `path`, from the process-wide
/// cache when it still describes the file.
pub(super) fn cached_detail(
    path: &Path,
    conversation_id: &str,
    need: Need<'_>,
) -> Result<Arc<ConversationDetail>, ParseError> {
    let started = Instant::now();
    let cache = DetailCache::global();
    let (served, entry_bytes) = if !cache.enabled() {
        (parse_uncached(path, conversation_id)?, 0)
    } else {
        let policy = Policy::new(cache.limits());
        let now = SystemTime::now();
        let run = |slot: &mut Option<CachedValue>| {
            let served = refresh(slot, path, conversation_id, need.content_from, now, policy);
            served.map(|s| (s, slot.as_ref().map_or(0, |v| v.bytes)))
        };
        match need.cache {
            CacheUse::Fill => cache.with_slot(AgentType::ClaudeCode, path, run)?,
            CacheUse::IfPresent => {
                match cache.with_slot_if_present(AgentType::ClaudeCode, path, run) {
                    Some(served) => served?,
                    None => (parse_uncached(path, conversation_id)?, 0),
                }
            }
        }
    };
    let elapsed = started.elapsed();
    let route = served.route.label();
    detail_cache::note_read(route, served.parsed_bytes, elapsed, path);
    let elapsed_ms = elapsed.as_millis() as u64;
    if elapsed >= SLOW_READ {
        tracing::info!(
            path = %path.display(),
            route,
            why = served.why.map_or("", Why::label),
            parsed_kb = served.parsed_bytes / 1024,
            elapsed_ms,
            turns = served.detail.turns.len(),
            entry_kb = entry_bytes / 1024,
            cache_kb = cache.total_bytes() / 1024,
            "[transcript_cache] slow read: {route} in {elapsed_ms} ms"
        );
    } else {
        tracing::debug!(
            path = %path.display(),
            route,
            why = served.why.map_or("", Why::label),
            parsed_kb = served.parsed_bytes / 1024,
            elapsed_ms,
            turns = served.detail.turns.len(),
            entry_kb = entry_bytes / 1024,
            cache_kb = cache.total_bytes() / 1024,
            "[transcript_cache] served"
        );
    }
    Ok(served.detail)
}

/// A whole parse that keeps nothing.
fn parse_uncached(path: &Path, conversation_id: &str) -> Result<Served, ParseError> {
    let listing = subagent_listing(path);
    let parsed = read_whole(path, Arc::default(), false)?;
    let parsed_bytes = parsed.watermark;
    let detail = build_plain(
        parsed.acc,
        &parsed.partial,
        conversation_id,
        parsed.watermark,
        &listing,
        &parsed.memo,
    );
    Ok(Served {
        detail: Arc::new(detail),
        route: Route::Uncached,
        parsed_bytes,
        why: None,
    })
}

/// Bring `slot` up to date with the files on disk and serve the request.
pub(super) fn refresh(
    slot: &mut Option<CachedValue>,
    path: &Path,
    conversation_id: &str,
    content_from: &dyn Fn(&[MessageTurn]) -> usize,
    now: SystemTime,
    policy: Policy,
) -> Result<Served, ParseError> {
    let stamp_now = match fs::metadata(path) {
        Ok(meta) => FileStamp::from_metadata(&meta),
        Err(e) => {
            *slot = None;
            return Err(e.into());
        }
    };
    let listing_now = subagent_listing(path);
    let previous = slot
        .take()
        .and_then(|c| c.value.downcast::<ClaudeCacheState>().ok())
        .map(|state| *state);
    let ctx = Ctx {
        path,
        conversation_id,
        content_from,
        now,
        policy,
    };
    let (served, state) = serve(previous, &ctx, stamp_now, listing_now)?;
    if let Some(state) = state.and_then(|s| settle_size(s, &ctx)) {
        *slot = Some(CachedValue {
            bytes: state.bytes(),
            value: Box::new(state),
        });
    }
    Ok(served)
}

/// What every step of a refresh needs to know about the request.
struct Ctx<'a> {
    path: &'a Path,
    conversation_id: &'a str,
    content_from: &'a dyn Fn(&[MessageTurn]) -> usize,
    now: SystemTime,
    policy: Policy,
}

fn serve(
    previous: Option<ClaudeCacheState>,
    ctx: &Ctx<'_>,
    stamp_now: FileStamp,
    listing_now: Vec<Stamp>,
) -> Result<(Served, Option<ClaudeCacheState>), ParseError> {
    let Some(mut state) = previous.filter(|s| s.view.is_some()) else {
        return full(None, false, Why::NotCached, ctx, &listing_now);
    };
    // A rewind marker written or removed since the last whole parse changes
    // what the transcript shows without changing a byte of it. A rewind is
    // the session in use, so it is parsed whole as one seen changing.
    if crate::parsers::claude_rewind::pending_rewind_drop(ctx.path) != state.rewind_drop {
        return full(Some(state), true, Why::Rewind, ctx, &listing_now);
    }
    let changed = !state.stamp.same_as(&stamp_now);
    if state.conversation_id != ctx.conversation_id {
        return full(Some(state), changed, Why::Rebind, ctx, &listing_now);
    }
    if !fed_reads_unchanged(&state.fed_reads, &listing_now) {
        return full(Some(state), changed, Why::SubagentCard, ctx, &listing_now);
    }

    if !changed {
        let mut route = Route::Hit;
        if !same_listing(&state.listing, &listing_now) {
            reattribute(&mut state, listing_now);
            route = Route::Reattribute;
        }
        // Nobody has written to it for a while: a large parser state goes.
        if state.resume.as_ref().is_some_and(|r| {
            !is_hot(Some(r.last_change), ctx.now) && r.bytes() > ctx.policy.limits.pair_cap
        }) {
            state.resume = None;
        }
        return match view_for(&state, ctx) {
            Some((detail, decompressed)) => {
                if decompressed && route == Route::Hit {
                    route = Route::Rebuild;
                }
                Ok((
                    Served {
                        detail,
                        route,
                        parsed_bytes: 0,
                        why: None,
                    },
                    Some(state),
                ))
            }
            None => {
                let listing = state.listing.clone();
                full(Some(state), false, Why::ColdStore, ctx, &listing)
            }
        };
    }

    // The transcript changed.
    let Some(resume) = state.resume.take() else {
        return full(Some(state), true, Why::NoState, ctx, &listing_now);
    };
    match append(&state, resume, ctx.path, &stamp_now, ctx.now)? {
        Appended::Fed { resume, read } => {
            if let Err(guard) = advance(&mut state, *resume, ctx, &listing_now) {
                return full(Some(state), true, Why::Guard(guard), ctx, &listing_now);
            }
            state.stamp = stamp_now;
            match view_for(&state, ctx) {
                Some((detail, _)) => Ok((
                    Served {
                        detail,
                        route: Route::Append,
                        parsed_bytes: read,
                        why: None,
                    },
                    Some(state),
                )),
                None => full(Some(state), true, Why::ColdStore, ctx, &listing_now),
            }
        }
        Appended::Whole(why) => full(Some(state), true, why, ctx, &listing_now),
    }
}

/// What the caller reads from the kept view: the view itself when it holds
/// the content asked for, else a copy with the older blocks decompressed
/// (`true`). `None` when they could not be.
fn view_for(state: &ClaudeCacheState, ctx: &Ctx<'_>) -> Option<(Arc<ConversationDetail>, bool)> {
    let view = state.view.as_ref()?;
    let from = (ctx.content_from)(&view.detail.turns);
    if from >= view.complete_from {
        return Some((view.detail.clone(), false));
    }
    let mut detail = (*view.detail).clone();
    match state.cold.fill(&mut detail.turns, from, view.complete_from) {
        Ok(()) => Some((Arc::new(detail), true)),
        Err(e) => {
            tracing::warn!(
                path = %ctx.path.display(),
                "[transcript_cache] could not decompress older turns ({e}); parsing whole"
            );
            None
        }
    }
}

#[cfg(test)]
thread_local! {
    /// Why each whole parse on this thread happened, for the tests.
    static FULL_PARSES: std::cell::RefCell<Vec<Why>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Parse the transcript whole, keeping the sub-agent memo of `previous`. A
/// transcript seen changing while it was cached is in use, whatever its mtime
/// says.
fn full(
    previous: Option<ClaudeCacheState>,
    changed_while_cached: bool,
    why: Why,
    ctx: &Ctx<'_>,
    listing: &[Stamp],
) -> Result<(Served, Option<ClaudeCacheState>), ParseError> {
    #[cfg(test)]
    FULL_PARSES.with(|w| w.borrow_mut().push(why));
    let memo = previous.map(|s| s.memo).unwrap_or_default();
    let parsed = read_whole(ctx.path, memo, true)?;
    let parsed_bytes = parsed.watermark;
    let hot = changed_while_cached || parsed.stamp.is_some_and(|s| is_hot(s.mtime, ctx.now));
    let Whole {
        stamp,
        mut acc,
        memo,
        consumed,
        head,
        spots,
        tail,
        partial,
        watermark,
    } = parsed;
    let Some(stamp) = stamp else {
        // Gone while it was read: nothing to validate a cached copy against.
        let detail = build_plain(
            acc,
            &partial,
            ctx.conversation_id,
            watermark,
            listing,
            &memo,
        );
        return Ok((
            Served {
                detail: Arc::new(detail),
                route: Route::Full,
                parsed_bytes,
                why: Some(why),
            },
            None,
        ));
    };
    let rewind_drop = acc.rewind_drop.clone();
    let policy = ctx.policy;

    // Where to freeze the transcript, when it is kept for appends: past all
    // but the last turns of a long one, or of one with large turns.
    let cut = hot
        .then(|| {
            let only_beyond = if watermark as usize > policy.live_bytes_cap() {
                0
            } else {
                policy.live_max_turns
            };
            split::next_cut(
                &acc,
                &Split::default(),
                policy.live_min_turns,
                policy.live_cap(),
                only_beyond,
            )
        })
        .flatten();

    // Build the whole detail. Kept for appends, the parser state gives the
    // messages before the cut to the build (tombstones stay behind) and lends
    // it copies of the rest; otherwise the build consumes it.
    let feed_partial = split::feeds_something(&partial);
    let (mut build, kept) = if hot {
        let base = cut.map_or(0, |c| c.base);
        (acc.stage_b_copy(0, base, feed_partial), Some(acc))
    } else {
        (acc, None)
    };
    if feed_partial {
        feed_transcript_bytes(&mut build, &partial);
    }
    let mut fed_reads = kept
        .as_ref()
        .map(|a| a.subagent_reads.clone())
        .unwrap_or_default();
    fed_reads.append(&mut build.subagent_reads);
    let (
        Assembled {
            mut detail,
            context_window_used_tokens,
            context_window_max_tokens,
        },
        report,
    ) = assemble_detail_with(
        build,
        ctx.conversation_id,
        watermark,
        AssembleOpts {
            observe: cut.is_some(),
            ..AssembleOpts::default()
        },
    );
    sanitize_detail(&mut detail);

    let mut resume = kept.map(|acc| Resume {
        acc,
        consumed,
        head,
        spots,
        tail,
        partial,
        watermark,
        last_change: stamp.mtime.unwrap_or(ctx.now),
        acc_bytes: 0,
        split: Split::default(),
    });
    let refused = match (cut, resume.as_mut()) {
        (Some(cut), Some(r)) => freeze_at(r, cut, &detail.turns, &report.relocated_from, ctx).err(),
        _ => None,
    };
    if let Some(guard) = refused {
        // The parser state already gave the messages before the cut away.
        tracing::info!(
            path = %ctx.path.display(),
            guard = guard.label(),
            "[transcript_cache] could not freeze the start of the transcript; its next append is parsed whole"
        );
        resume = None;
    }
    if let Some(r) = resume.as_mut() {
        r.acc_bytes = accumulator_bytes(&r.acc, r.split.base);
    }

    let attribution_undo = attribute(&mut detail.turns, listing, &memo);
    finish_session_stats(
        &mut detail,
        context_window_used_tokens,
        context_window_max_tokens,
    );
    let mut state = ClaudeCacheState {
        conversation_id: ctx.conversation_id.to_string(),
        stamp,
        listing: listing.to_vec(),
        fed_reads,
        context_window_used_tokens,
        context_window_max_tokens,
        memo,
        view: None,
        cold: cold::Cold::default(),
        resume,
        rewind_drop,
    };
    let detail = keep_view(&mut state, detail, attribution_undo, ctx);
    tidy_memo(&state);
    Ok((
        Served {
            detail,
            route: Route::Full,
            parsed_bytes,
            why: Some(why),
        },
        Some(state),
    ))
}

/// Keep `detail` as the state's view — whole when small, else with the
/// blocks of the turns before its tail compressed — and return what the
/// caller reads.
fn keep_view(
    state: &mut ClaudeCacheState,
    mut detail: ConversationDetail,
    attribution_undo: Vec<(usize, Option<TurnUsage>)>,
    ctx: &Ctx<'_>,
) -> Arc<ConversationDetail> {
    let policy = &ctx.policy;
    let frozen = state
        .resume
        .as_ref()
        .map_or(detail.turns.len(), |r| r.split.frozen_turns);
    let mut from = if detail_cache::detail_bytes(&detail) <= policy.limits.pair_cap {
        0
    } else {
        tail_view_start(&detail.turns, policy).min(frozen)
    };
    if from > 0 {
        if let Err(e) = state.cold.push(&detail.turns[..from]) {
            tracing::warn!(
                path = %ctx.path.display(),
                "[transcript_cache] could not compress older turns ({e}); keeping them whole"
            );
            from = 0;
        }
    }
    let (view, out) = if from == 0 {
        let detail = Arc::new(detail);
        (detail.clone(), detail)
    } else if (ctx.content_from)(&detail.turns) >= from {
        // The caller reads only the tail: stub the rest in place and share
        // the one result.
        for turn in &mut detail.turns[..from] {
            stub(turn);
        }
        let detail = Arc::new(detail);
        (detail.clone(), detail)
    } else {
        (Arc::new(stub_copy(&detail, from)), Arc::new(detail))
    };
    state.view = Some(View {
        bytes: detail_cache::detail_bytes(&view),
        detail: view,
        complete_from: from,
        attribution_undo,
    });
    out
}

/// Hold the state to the per-entry cap: without its parser state if need be,
/// not at all if even that is too much.
fn settle_size(mut state: ClaudeCacheState, ctx: &Ctx<'_>) -> Option<ClaudeCacheState> {
    let cap = ctx.policy.limits.entry_cap;
    if state.bytes() <= cap {
        return Some(state);
    }
    if let Some(resume) = state.resume.take() {
        tracing::info!(
            path = %ctx.path.display(),
            state_mb = resume.bytes() / (1024 * 1024),
            "[transcript_cache] too large to keep its parser state; appends will be parsed whole"
        );
        if state.bytes() <= cap {
            return Some(state);
        }
    }
    tracing::info!(
        path = %ctx.path.display(),
        entry_mb = state.bytes() / (1024 * 1024),
        cap_mb = cap / (1024 * 1024),
        "[transcript_cache] too large to cache; parsed whole on every request"
    );
    None
}

/// A whole read of the transcript, fed up to its last complete line.
struct Whole {
    /// Taken before reading (see `ClaudeCacheState::stamp`); `None` if the
    /// file was gone by then.
    stamp: Option<FileStamp>,
    acc: ClaudeRecordAccumulator,
    memo: Arc<SubagentMemo>,
    consumed: u64,
    head: Vec<u8>,
    spots: Vec<(u64, Vec<u8>)>,
    tail: Vec<u8>,
    partial: Vec<u8>,
    watermark: u64,
}

fn read_whole(path: &Path, memo: Arc<SubagentMemo>, witnesses: bool) -> Result<Whole, ParseError> {
    // Stamp before reading, so a write racing the read can only make the
    // entry look stale, never fresh.
    let stamp = FileStamp::of(path);
    // Read whole: `transcript_watermark` must be exactly the bytes this parse
    // consumed (see `ClaudeParser::parse_conversation_detail`).
    let bytes = fs::read(path)?;
    let mut acc = ClaudeRecordAccumulator::new(path.to_path_buf());
    acc.subagent_memo = Some(memo.clone());
    let (complete, partial) = split_at_last_newline(&bytes);
    feed_whole_transcript(&mut acc, complete);
    let consumed = complete.len();
    let (head, spots, tail) = if witnesses {
        (
            complete[..consumed.min(HEAD_WITNESS)].to_vec(),
            spot_offsets(consumed as u64)
                .map(|at| {
                    let at = at as usize;
                    (at as u64, complete[at..at + SPOT_LEN].to_vec())
                })
                .collect(),
            complete[consumed - consumed.min(TAIL_WITNESS)..].to_vec(),
        )
    } else {
        Default::default()
    };
    Ok(Whole {
        stamp,
        acc,
        memo,
        consumed: consumed as u64,
        head,
        spots,
        tail,
        partial: partial.to_vec(),
        watermark: bytes.len() as u64,
    })
}

/// Where the samples between the head and the tail witnesses sit, for a file
/// whose complete lines end at `consumed`. None when the two meet.
fn spot_offsets(consumed: u64) -> impl Iterator<Item = u64> {
    let start = HEAD_WITNESS as u64;
    let end = consumed.saturating_sub(TAIL_WITNESS as u64);
    let span = end.saturating_sub(start);
    let n: u64 = if span >= (SPOTS * SPOT_LEN) as u64 {
        SPOTS as u64
    } else {
        0
    };
    // Evenly spread, the first at `start`, the last ending at `end`.
    let step = span.saturating_sub(SPOT_LEN as u64) / (SPOTS as u64 - 1);
    (0..n).map(move |i| start + step * i)
}

/// What an attempt to read only the appended bytes came to.
enum Appended {
    /// They were fed into the kept parser state; `read` bytes were read.
    Fed { resume: Box<Resume>, read: u64 },
    /// The transcript has to be parsed whole.
    Whole(Why),
}

/// Feed only the bytes appended since `resume` was taken into its parser
/// state, if the file is provably the old one grown at its end.
fn append(
    state: &ClaudeCacheState,
    mut resume: Resume,
    path: &Path,
    stamp_now: &FileStamp,
    now: SystemTime,
) -> Result<Appended, ParseError> {
    if stamp_now.len < resume.consumed {
        return Ok(Appended::Whole(Why::Rewritten));
    }
    if let (Some(then), Some(ino_now)) = (state.stamp.ino, stamp_now.ino) {
        if then != ino_now {
            return Ok(Appended::Whole(Why::Rewritten));
        }
    }
    if let (Some(then), Some(mtime_now)) = (state.stamp.mtime, stamp_now.mtime) {
        if mtime_now < then {
            return Ok(Appended::Whole(Why::Rewritten));
        }
    }

    let mut file = fs::File::open(path)?;
    // The head must still be the same bytes…
    let mut head = vec![0u8; resume.head.len()];
    if file.read_exact(&mut head).is_err() || head != resume.head {
        return Ok(Appended::Whole(Why::Rewritten));
    }
    // …and the samples in between…
    let mut spot = vec![0u8; SPOT_LEN];
    for (at, bytes) in &resume.spots {
        file.seek(SeekFrom::Start(*at))?;
        if file.read_exact(&mut spot).is_err() || spot != *bytes {
            return Ok(Appended::Whole(Why::Rewritten));
        }
    }
    // …and so must the tail of what was parsed; everything after it is new.
    let tail_start = resume.consumed - resume.tail.len() as u64;
    file.seek(SeekFrom::Start(tail_start))?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf)?;
    if buf.len() < resume.tail.len() || buf[..resume.tail.len()] != resume.tail[..] {
        return Ok(Appended::Whole(Why::Rewritten));
    }
    let read = (buf.len() - resume.tail.len()) as u64;
    let new_bytes = &buf[resume.tail.len()..];
    let (complete, partial) = split_at_last_newline(new_bytes);
    // A line weighing its usage against a frozen message's: only a whole
    // parse can take it away from that message.
    if split::reaches_frozen_usage(&resume.acc, resume.split.base, complete) {
        return Ok(Appended::Whole(Why::Guard(Guard::UsageOwner)));
    }
    // A rewind can hide lines already fed; only a whole parse leaves them out.
    if resume.acc.append_may_rewind(complete) {
        return Ok(Appended::Whole(Why::MayRewind));
    }

    if !complete.is_empty() {
        feed_transcript_bytes(&mut resume.acc, complete);
        let consumed = resume.consumed as usize + complete.len();
        if resume.head.len() < HEAD_WITNESS {
            let want = consumed.min(HEAD_WITNESS) - resume.head.len();
            resume.head.extend_from_slice(&complete[..want]);
        }
        // `buf[..tail.len() + complete.len()]` is the file from the old tail's
        // start to the new consumed end, which always covers the new tail.
        let span = &buf[..resume.tail.len() + complete.len()];
        resume.tail = span[span.len() - consumed.min(TAIL_WITNESS)..].to_vec();
        resume.consumed = consumed as u64;
    }
    resume.partial = partial.to_vec();
    resume.watermark = tail_start + buf.len() as u64;
    resume.last_change = now;
    Ok(Appended::Fed {
        resume: Box::new(resume),
        read,
    })
}

/// Build the live turns again after an append, move the cut forward when the
/// live part grew, and put the result into the view. Leaves the state as it
/// was when the append reaches across the frozen turns.
fn advance(
    state: &mut ClaudeCacheState,
    mut resume: Resume,
    ctx: &Ctx<'_>,
    listing: &[Stamp],
) -> Result<(), Guard> {
    let live = split::run_live(
        &mut resume.acc,
        resume.split.base,
        resume.split.id_offset,
        resume.split.relocated,
        &resume.partial,
        ctx.conversation_id,
        resume.watermark,
    );
    resume.split.check(
        &resume.acc,
        &live.detail.turns,
        !live.relocated_from.is_empty(),
    )?;
    // The frozen part as the view holds it, before the cut moves.
    let frozen_turns = resume.split.frozen_turns;
    let frozen_count = resume.split.message_count;
    let frozen_context = resume.split.context_used;
    freeze_more(&mut resume, &live, ctx);
    state.fed_reads = resume.acc.subagent_reads.clone();
    state.fed_reads.extend(live.partial_reads.iter().cloned());
    resume.acc_bytes = accumulator_bytes(&resume.acc, resume.split.base);
    let frozen_now = resume.split.frozen_turns;
    state.resume = Some(resume);
    splice(
        state,
        live,
        frozen_turns,
        frozen_count,
        frozen_context,
        listing,
    );
    compress(state, frozen_now, &ctx.policy);
    tidy_memo(state);
    Ok(())
}

/// Move the cut forward once the live part holds more than the policy keeps
/// live, if a cut can be proven to leave the turns as they are.
fn freeze_more(resume: &mut Resume, live: &split::LiveRun, ctx: &Ctx<'_>) {
    let policy = ctx.policy;
    let large = detail_cache::detail_bytes(&live.detail) > policy.live_bytes_cap();
    if live.detail.turns.len() <= policy.live_max_turns && !large {
        return;
    }
    let only_beyond = if large { 0 } else { policy.live_max_turns };
    let Some(cut) = split::next_cut(
        &resume.acc,
        &resume.split,
        policy.live_min_turns,
        policy.live_cap(),
        only_beyond,
    ) else {
        return;
    };
    if let Err(guard) = freeze_at(resume, cut, &live.detail.turns, &live.relocated_from, ctx) {
        tracing::debug!(
            path = %ctx.path.display(),
            guard = guard.label(),
            "[transcript_cache] the cut stays where it is"
        );
    }
}

/// Freeze the turns of the messages before `cut`, given `turns`: the turns
/// built from the current cut on (the live turns, or a whole parse's), and
/// the turns their build moved a tool result out of. Only once the turns
/// after `cut`, built on their own, are shown to be exactly those turns.
fn freeze_at(
    resume: &mut Resume,
    cut: split::Cut,
    turns: &[MessageTurn],
    relocated_from: &[usize],
    ctx: &Ctx<'_>,
) -> Result<(), Guard> {
    let at = turns
        .iter()
        .position(|t| split::turn_number(&t.id).is_none_or(|n| n >= cut.id_offset))
        .unwrap_or(turns.len());
    let segment_relocated = relocated_from.iter().any(|n| *n < cut.id_offset);
    let mut next = resume
        .split
        .extended(&resume.acc, &cut, &turns[..at], segment_relocated);
    let rerun = split::run_live(
        &mut resume.acc,
        cut.base,
        cut.id_offset,
        next.relocated,
        &resume.partial,
        ctx.conversation_id,
        resume.watermark,
    );
    // What reaches across the cut shows up here (or would on a later append).
    next.check(
        &resume.acc,
        &rerun.detail.turns,
        !rerun.relocated_from.is_empty(),
    )?;
    // Nothing does, so the turns must be the same: a difference is something
    // reaching across that the checks miss, which later appends would get
    // wrong without anything comparing them.
    if !same_turns(&rerun.detail.turns, &turns[at..]) {
        if cfg!(test) {
            panic!(
                "the turns after a cut differ built on their own:\n  alone: {}\n  whole: {}",
                serde_json::to_string(&rerun.detail.turns).unwrap_or_default(),
                serde_json::to_string(&turns[at..]).unwrap_or_default()
            );
        }
        tracing::warn!(
            path = %ctx.path.display(),
            "[transcript_cache] the turns after a cut differ when built on their own; not freezing there"
        );
        return Err(Guard::Mismatch);
    }
    split::tombstone(&mut resume.acc.messages, resume.split.base, cut.base);
    resume.split = next;
    Ok(())
}

/// Turns compared as a client reads them.
fn same_turns(a: &[MessageTurn], b: &[MessageTurn]) -> bool {
    a.len() == b.len()
        && serde_json::to_value(a)
            .ok()
            .is_some_and(|a| serde_json::to_value(b).ok().is_some_and(|b| a == b))
}

/// Put freshly built live turns behind the frozen ones in the view, and redo
/// what is computed over all turns: the turn count, the context window, the
/// sub-agent spend and the session totals.
fn splice(
    state: &mut ClaudeCacheState,
    live: split::LiveRun,
    frozen_turns: usize,
    frozen_count: u32,
    frozen_context: Option<u64>,
    listing: &[Stamp],
) {
    let split::LiveRun {
        detail: live_detail,
        context_used,
        context_max,
        ..
    } = live;
    let ConversationDetail {
        mut summary,
        turns: live_turns,
        transcript_watermark,
        ..
    } = live_detail;
    summary.message_count += frozen_count;
    state.context_window_used_tokens = context_used.or(frozen_context);
    state.context_window_max_tokens = context_max;
    let Some(view) = state.view.as_mut() else {
        return;
    };
    // Copy-on-write: a reader still holding the previous detail keeps it.
    let detail = Arc::make_mut(&mut view.detail);
    // The frozen turns' usage without the last attribution; the live turns
    // are replaced.
    for (idx, previous) in view.attribution_undo.drain(..) {
        if idx < frozen_turns {
            if let Some(turn) = detail.turns.get_mut(idx) {
                turn.usage = previous;
            }
        }
    }
    detail.turns.truncate(frozen_turns);
    detail.turns.extend(live_turns);
    detail.summary = summary;
    detail.transcript_watermark = transcript_watermark;
    view.attribution_undo = attribute(&mut detail.turns, listing, &state.memo);
    finish_session_stats(
        detail,
        state.context_window_used_tokens,
        state.context_window_max_tokens,
    );
    view.bytes = detail_cache::detail_bytes(detail);
    state.listing = listing.to_vec();
}

/// Compress the blocks of the frozen turns before the view's tail, once the
/// view is no longer small.
fn compress(state: &mut ClaudeCacheState, frozen_turns: usize, policy: &Policy) {
    let Some(view) = state.view.as_mut() else {
        return;
    };
    if view.bytes <= policy.limits.pair_cap {
        return;
    }
    let to = tail_view_start(&view.detail.turns, policy).min(frozen_turns);
    if to <= view.complete_from || state.cold.end() != view.complete_from {
        return;
    }
    if let Err(e) = state.cold.push(&view.detail.turns[view.complete_from..to]) {
        tracing::warn!("[transcript_cache] could not compress older turns ({e}); keeping them");
        return;
    }
    let detail = Arc::make_mut(&mut view.detail);
    for turn in &mut detail.turns[view.complete_from..to] {
        stub(turn);
    }
    view.complete_from = to;
    view.bytes = detail_cache::detail_bytes(detail);
}

/// Keep the memo to the sub-agent files still referenced, and of those only
/// the spend.
fn tidy_memo(state: &ClaudeCacheState) {
    let (listing, fed_reads) = (&state.listing, &state.fed_reads);
    state
        .memo
        .retain(|p| listing.iter().any(|(q, _)| q == p) || fed_reads.iter().any(|(q, _)| q == p));
    state.memo.slim();
}

/// Where the view's tail starts (0: it would hold all of `turns`).
fn tail_view_start(turns: &[MessageTurn], policy: &Policy) -> usize {
    let byte_cap = policy.limits.pair_cap / 2;
    let n = turns.len();
    let mut from = n;
    let mut bytes = 0usize;
    while from > 0 {
        let kept = n - from;
        if kept >= policy.tail_max_turns || (kept >= policy.tail_min_turns && bytes >= byte_cap) {
            break;
        }
        from -= 1;
        bytes += detail_cache::turn_bytes(&turns[from]);
    }
    if from > 0 || n < 2 {
        return from;
    }
    // Fewer turns than the minimum, each of them large: keep what the byte
    // cap allows, at least the last turn and never all of them.
    let mut from = n - 1;
    let mut bytes = detail_cache::turn_bytes(&turns[from]);
    while from > 1 {
        let more = detail_cache::turn_bytes(&turns[from - 1]);
        if bytes + more > byte_cap {
            break;
        }
        bytes += more;
        from -= 1;
    }
    from
}

/// Whether a turn keeps its blocks as a stub: a system turn that only
/// reports failures, which the turn count reads (`message_turn_count`).
fn stub_keeps_blocks(turn: &MessageTurn) -> bool {
    matches!(turn.role, TurnRole::System)
        && !turn.blocks.is_empty()
        && turn
            .blocks
            .iter()
            .all(|b| matches!(b, ContentBlock::TurnError { .. }))
}

/// Reduce a turn to a stub: everything but its blocks.
fn stub(turn: &mut MessageTurn) {
    if !stub_keeps_blocks(turn) {
        turn.blocks = Vec::new();
    }
}

/// A copy of `detail` with the turns before `from` as stubs.
fn stub_copy(detail: &ConversationDetail, from: usize) -> ConversationDetail {
    let turns = detail
        .turns
        .iter()
        .enumerate()
        .map(|(i, t)| {
            if i >= from {
                return t.clone();
            }
            MessageTurn {
                id: t.id.clone(),
                role: t.role.clone(),
                blocks: if stub_keeps_blocks(t) {
                    t.blocks.clone()
                } else {
                    Vec::new()
                },
                timestamp: t.timestamp,
                usage: t.usage.clone(),
                duration_ms: t.duration_ms,
                model: t.model.clone(),
                completed_at: t.completed_at,
                agent_message_id: t.agent_message_id.clone(),
                spoken: t.spoken,
                rewind_block: t.rewind_block.clone(),
            }
        })
        .collect();
    ConversationDetail {
        summary: detail.summary.clone(),
        turns,
        session_stats: detail.session_stats.clone(),
        transcript_watermark: detail.transcript_watermark,
    }
}

/// Reduce the turns before `from` to what every reader of a stub may rely on:
/// id, role and timestamp (and the other inline fields), no content. What
/// the tests compare a served detail with a fresh one through.
#[cfg(test)]
fn stub_before(turns: &mut [MessageTurn], from: usize) {
    for turn in &mut turns[..from] {
        turn.blocks = Vec::new();
        turn.model = None;
        turn.agent_message_id = None;
    }
}

/// A whole build that keeps nothing: the trailing unterminated line, Stage B,
/// the route-frame pass, the sub-agent spend and the session totals.
///
/// The route-frame pass runs BEFORE the attribution here (a fresh parse runs
/// it after, in `RouteSanitized`) so the recorded attribution indices stay
/// valid. The result is the same: the pass only removes user turns, which never
/// carry usage or a duration, and the attribution only picks among assistant
/// turns, whose order and timestamps the pass does not touch.
fn build_plain(
    mut acc: ClaudeRecordAccumulator,
    partial: &[u8],
    conversation_id: &str,
    watermark: u64,
    listing: &[Stamp],
    memo: &SubagentMemo,
) -> ConversationDetail {
    if !partial.is_empty() {
        feed_transcript_bytes(&mut acc, partial);
    }
    let (
        Assembled {
            mut detail,
            context_window_used_tokens,
            context_window_max_tokens,
        },
        _,
    ) = assemble_detail_with(acc, conversation_id, watermark, AssembleOpts::default());
    sanitize_detail(&mut detail);
    attribute(&mut detail.turns, listing, memo);
    finish_session_stats(
        &mut detail,
        context_window_used_tokens,
        context_window_max_tokens,
    );
    detail
}

/// Fold every listed sub-agent transcript's spend into `turns`, the same way
/// `attribute_subagent_usage` does, recording what each changed turn held
/// before its first change.
fn attribute(
    turns: &mut [MessageTurn],
    listing: &[Stamp],
    memo: &SubagentMemo,
) -> Vec<(usize, Option<TurnUsage>)> {
    let mut undo: Vec<(usize, Option<TurnUsage>)> = Vec::new();
    for (path, _) in listing {
        let (_, parsed) = memo.read_spend(path);
        let Some(parsed) = parsed else { continue };
        if let Some((idx, previous)) =
            fold_subagent_spend(turns, parsed.usage.clone(), parsed.started_at)
        {
            if !undo.iter().any(|(i, _)| *i == idx) {
                undo.push((idx, previous));
            }
        }
    }
    undo
}

/// Only sub-agent files changed: take the old attribution out of the cached
/// detail, put the new one in, and recount the session totals. The transcript
/// itself is not read. Stubs keep their usage, so any view will do.
fn reattribute(state: &mut ClaudeCacheState, listing_now: Vec<Stamp>) {
    let Some(view) = state.view.as_mut() else {
        return;
    };
    // Copy-on-write: a reader still holding the previous detail keeps it.
    let detail = Arc::make_mut(&mut view.detail);
    for (idx, previous) in view.attribution_undo.drain(..) {
        if let Some(turn) = detail.turns.get_mut(idx) {
            turn.usage = previous;
        }
    }
    view.attribution_undo = attribute(&mut detail.turns, &listing_now, &state.memo);
    finish_session_stats(
        detail,
        state.context_window_used_tokens,
        state.context_window_max_tokens,
    );
    state.listing = listing_now;
    tidy_memo(state);
}

/// `(complete lines, trailing unterminated line)`. The split is at the last
/// `\n`; either side may be empty.
fn split_at_last_newline(bytes: &[u8]) -> (&[u8], &[u8]) {
    match bytes.iter().rposition(|b| *b == b'\n') {
        Some(i) => bytes.split_at(i + 1),
        None => (&[], bytes),
    }
}

#[cfg(test)]
mod tests;
