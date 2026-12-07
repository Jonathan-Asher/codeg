//! Google Antigravity's plan quota, asked of the Antigravity CLI itself.
//!
//! The only source is the unmodified CLI codeg already runs for sessions
//! (the pinned `antigravity` binary, or the user's own `agy`). codeg runs
//!
//! ```text
//! agy usage --output-format json
//! ```
//!
//! the subcommand the CLI added in 1.5.22 "to check account quota from the
//! command line without starting a conversation, matching `agy -p "/usage"`
//! across terminal, piped, and structured output" (Antigravity CLI
//! changelog). It is the "Models & Quota" panel as data: per model group, one
//! bucket per limit window (the five-hour and the weekly limit on paid plans)
//! with the fraction left and the reset time, in UTC. It starts no agent
//! turn, spends no quota and leaves no conversation behind.
//!
//! `usage` rather than `-p "/usage"` because of what each does without a
//! sign-in (measured on 1.5.25 with an empty HOME): `-p "/usage"` starts the
//! interactive Google sign-in, prints a consent link and waits 60 s for a
//! pasted code, while `usage` exits at once with "Please sign in to view
//! account usage". A screen that reads a quota must never open a sign-in.
//!
//! codeg never reads, copies or sends the CLI's credentials: the CLI signs
//! itself in from its own stored login, with the same environment a session
//! launch gets ([`crate::acp::connection::antigravity_launch_env`]), and
//! codeg only reads what it prints.
//!
//! The JSON shape (the hub that first read it headless documents it on
//! 1.5.21: `command.data.groups[]`, each with `name`, `description` and
//! `buckets[]` of `id`, `window`, `remaining_fraction` and `reset_time`) is
//! read loosely: the groups are looked for wherever they sit, and a few
//! spellings of each field are accepted. Output that carries no groups is
//! kept as raw lines for the screen rather than dropped.

use std::path::Path;
use std::time::Duration;

use chrono::DateTime;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::AsyncReadExt;

/// The arguments codeg passes, after the program. Nothing else: no flag that
/// changes how the CLI runs, signs in or spends.
pub(crate) const USAGE_ARGS: &[&str] = &["usage", "--output-format", "json"];
/// How the command reads on screen and in docs.
pub(crate) const USAGE_COMMAND: &str = "agy usage --output-format json";
/// Google's own "running low" mark: a group with this much or less left of
/// a window is highlighted.
pub(crate) const LOW_REMAINING_PERCENT: f64 = 20.0;
/// How long the CLI gets to answer. It measured about 4.5 s on 1.5.21.
const RUN_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the output may trail the CLI's exit.
const OUTPUT_GRACE: Duration = Duration::from_secs(3);
/// Output kept per stream; an answer is a few kilobytes.
const MAX_OUTPUT_BYTES: usize = 1 << 20;
/// Raw lines kept for the screen when nothing could be read.
const MAX_RAW_LINES: usize = 40;
/// Characters kept per raw line or message.
const MAX_LINE_CHARS: usize = 240;
/// Exit code the CLI gives `/usage` on an API key, which has no account
/// quota (changelog 1.5.11).
const API_KEY_EXIT_CODE: i32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AntigravityWindowKind {
    /// The rolling five-hour limit (paid plans).
    FiveHour,
    Weekly,
    Daily,
    Monthly,
    Other,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AntigravityQuotaBucket {
    pub id: String,
    pub kind: AntigravityWindowKind,
    /// The CLI's own word for the window (`weekly`, …), as given.
    pub window: String,
    /// The bucket's own display name, when it has one.
    #[serde(default)]
    pub label: Option<String>,
    /// 0–100. `None` for a disabled bucket or one that states no number.
    #[serde(default)]
    pub remaining_percent: Option<f64>,
    /// Epoch seconds.
    #[serde(default)]
    pub resets_at: Option<i64>,
    /// The CLI shows the bucket dimmed as "Disabled".
    #[serde(default)]
    pub disabled: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AntigravityQuotaGroup {
    /// "Gemini Models", or the group of other makers' models.
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The models the description names ("Models within this group: …").
    #[serde(default)]
    pub models: Vec<String>,
    pub buckets: Vec<AntigravityQuotaBucket>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AntigravityReadState {
    /// The CLI answered with its quota.
    Ok,
    /// No Antigravity CLI here (neither codeg's copy nor the user's).
    NotInstalled,
    /// The CLI has no Google sign-in.
    NotSignedIn,
    /// Signed in with an API key, which has no account quota.
    ApiKey,
    /// The CLI answered, but not in a shape codeg reads: see `raw_lines`.
    Unparsed,
    /// It failed: a timeout, an error, no answer.
    Failed,
}

/// The newest ask of the Antigravity CLI.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AntigravityQuotaRead {
    pub state: AntigravityReadState,
    /// The CLI's own words for a state other than `ok`.
    #[serde(default)]
    pub message: Option<String>,
    /// Epoch seconds of the ask.
    pub checked_at: i64,
    #[serde(default)]
    pub groups: Vec<AntigravityQuotaGroup>,
    /// What the CLI printed, when it could not be read.
    #[serde(default)]
    pub raw_lines: Vec<String>,
    /// The exact command run, for the screen.
    pub command: String,
    /// Antigravity is switched on in codeg's agent settings, which keeps
    /// its card up while the CLI is missing.
    #[serde(default)]
    pub agent_enabled: bool,
}

impl AntigravityQuotaRead {
    pub(crate) fn without_numbers(
        state: AntigravityReadState,
        message: Option<String>,
        checked_at: i64,
    ) -> Self {
        Self {
            state,
            message,
            checked_at,
            groups: Vec::new(),
            raw_lines: Vec::new(),
            command: USAGE_COMMAND.to_string(),
            agent_enabled: false,
        }
    }
}

// ─── Reading the answer ─────────────────────────────────────────────────

/// `ESC [ … final` sequences out, so a colored line reads as text.
pub(crate) fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

/// A line fit for the screen: no escapes, no control characters, no query
/// string on a link (a sign-in link carries one-time state), capped.
fn screen_line(line: &str) -> String {
    let text: String = strip_ansi(line)
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let text = text
        .split(' ')
        .map(|word| {
            if word.starts_with("http://") || word.starts_with("https://") {
                word.split(['?', '#']).next().unwrap_or(word)
            } else {
                word
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    let text = text.trim();
    if text.chars().count() > MAX_LINE_CHARS {
        let cut: String = text.chars().take(MAX_LINE_CHARS).collect();
        format!("{cut}…")
    } else {
        text.to_string()
    }
}

fn screen_lines(text: &str) -> Vec<String> {
    text.lines()
        .map(screen_line)
        .filter(|l| !l.is_empty())
        .take(MAX_RAW_LINES)
        .collect()
}

fn str_field<'a>(object: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| object.get(*k).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn num_field(object: &Value, keys: &[&str]) -> Option<f64> {
    keys.iter()
        .find_map(|k| match object.get(*k)? {
            Value::Number(n) => n.as_f64(),
            Value::String(s) => s.trim().trim_end_matches('%').trim().parse::<f64>().ok(),
            _ => None,
        })
        .filter(|n| n.is_finite())
}

/// RFC 3339 text, or epoch seconds / milliseconds.
fn epoch_of(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::String(s) => DateTime::parse_from_rfc3339(s.trim())
            .ok()
            .map(|t| t.timestamp()),
        Value::Number(n) => {
            let raw = n.as_f64()?;
            if !raw.is_finite() || raw <= 0.0 {
                return None;
            }
            let secs = if raw > 1.0e12 { raw / 1000.0 } else { raw };
            Some(secs as i64)
        }
        _ => None,
    }
}

/// The window a bucket describes, from its window word, id or name.
pub(crate) fn window_kind(words: &[&str]) -> AntigravityWindowKind {
    let text = words.join(" ").to_ascii_lowercase();
    let compact: String = text.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    if text.contains("week") {
        AntigravityWindowKind::Weekly
    } else if compact.contains("5h")
        || compact.contains("fivehour")
        || compact.contains("5hour")
        || text.contains("hour")
        || text.contains("rolling")
        || text.contains("sprint")
    {
        AntigravityWindowKind::FiveHour
    } else if text.contains("daily") || text.contains("day") {
        AntigravityWindowKind::Daily
    } else if text.contains("month") {
        AntigravityWindowKind::Monthly
    } else {
        AntigravityWindowKind::Other
    }
}

/// How much is left, in percent: `remaining_fraction` (0–1) is the CLI's
/// own field; a percentage left, or one used, is read too.
fn remaining_percent(bucket: &Value) -> Option<f64> {
    if let Some(fraction) = num_field(bucket, &["remaining_fraction", "remainingFraction"]) {
        return Some((fraction * 100.0).clamp(0.0, 100.0));
    }
    if let Some(percent) = num_field(
        bucket,
        &[
            "remaining_percentage",
            "remaining_percent",
            "remainingPercentage",
            "remainingPercent",
        ],
    ) {
        return Some(percent.clamp(0.0, 100.0));
    }
    if let Some(used) = num_field(
        bucket,
        &[
            "used_percentage",
            "used_percent",
            "usedPercentage",
            "usedPercent",
        ],
    ) {
        return Some((100.0 - used).clamp(0.0, 100.0));
    }
    num_field(bucket, &["used_fraction", "usedFraction"])
        .map(|f| ((1.0 - f) * 100.0).clamp(0.0, 100.0))
}

fn bucket_of(raw: &Value, index: usize) -> Option<AntigravityQuotaBucket> {
    if !raw.is_object() {
        return None;
    }
    let window = str_field(raw, &["window", "window_type", "windowType", "period"]).unwrap_or("");
    let label = str_field(raw, &["name", "display_name", "displayName", "label"]);
    let id = str_field(raw, &["id", "bucket_id", "bucketId"])
        .map(String::from)
        .unwrap_or_else(|| {
            if window.is_empty() {
                format!("bucket-{index}")
            } else {
                window.to_string()
            }
        });
    let disabled = raw
        .get("disabled")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || str_field(raw, &["status", "state"])
            .is_some_and(|s| s.to_ascii_lowercase().contains("disabled"));
    let remaining = if disabled {
        None
    } else {
        remaining_percent(raw)
    };
    if remaining.is_none() && !disabled {
        return None;
    }
    let resets_at = [
        "reset_time",
        "resetTime",
        "resets_at",
        "resetsAt",
        "reset_at",
    ]
    .iter()
    .find_map(|k| epoch_of(raw.get(*k)));
    Some(AntigravityQuotaBucket {
        kind: window_kind(&[window, id.as_str(), label.unwrap_or("")]),
        id,
        window: window.to_string(),
        label: label.map(String::from),
        remaining_percent: remaining,
        resets_at,
        disabled,
    })
}

/// "Models within this group: Gemini 3.1 Pro, Gemini 3 Flash" → the names.
pub(crate) fn models_in(description: &str) -> Vec<String> {
    let list = description
        .split_once(':')
        .map(|(_, rest)| rest)
        .unwrap_or("");
    list.split([',', ';', '\n'])
        .flat_map(|part| part.split(" and "))
        .map(|m| m.trim().trim_end_matches('.').trim())
        .filter(|m| !m.is_empty())
        .map(String::from)
        .collect()
}

fn group_of(raw: &Value) -> Option<AntigravityQuotaGroup> {
    let buckets: Vec<_> = raw
        .get("buckets")
        .and_then(Value::as_array)?
        .iter()
        .enumerate()
        .filter_map(|(i, b)| bucket_of(b, i))
        .collect();
    if buckets.is_empty() {
        return None;
    }
    let description = str_field(raw, &["description"]).map(String::from);
    Some(AntigravityQuotaGroup {
        name: str_field(
            raw,
            &["name", "display_name", "displayName", "label", "title"],
        )
        .unwrap_or("Models")
        .to_string(),
        models: description.as_deref().map(models_in).unwrap_or_default(),
        description,
        buckets,
    })
}

/// The `groups` array, wherever the answer keeps it (`command.data.groups`
/// on the hub's reading of 1.5.21). Breadth-first, a few levels deep.
fn find_groups(value: &Value) -> Option<&Vec<Value>> {
    let mut level = vec![value];
    for _ in 0..5 {
        let mut next = Vec::new();
        for v in level {
            if let Some(groups) = v.get("groups").and_then(Value::as_array) {
                if groups.iter().any(|g| g.get("buckets").is_some()) {
                    return Some(groups);
                }
            }
            match v {
                Value::Object(map) => next.extend(map.values().filter(|c| c.is_object())),
                Value::Array(items) => next.extend(items.iter().filter(|c| c.is_object())),
                _ => {}
            }
        }
        if next.is_empty() {
            break;
        }
        level = next;
    }
    None
}

/// The JSON object the CLI printed: the whole output, or the last line that
/// is one (a `stream-json`-style answer, or a notice printed first).
fn json_answer(stdout: &str) -> Option<Value> {
    if let Ok(value) = serde_json::from_str::<Value>(stdout.trim()) {
        if value.is_object() {
            return Some(value);
        }
    }
    stdout
        .lines()
        .rev()
        .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
        .find(Value::is_object)
}

/// What an error text means for the screen.
pub(crate) fn state_of_error(text: &str, exit_code: Option<i32>) -> AntigravityReadState {
    let lower = text.to_ascii_lowercase();
    if lower.contains("api key")
        || lower.contains("api_key")
        || lower.contains("ai studio")
        || exit_code == Some(API_KEY_EXIT_CODE)
    {
        AntigravityReadState::ApiKey
    } else if [
        "sign in",
        "signed in",
        "sign-in",
        "log in",
        "logged in",
        "login",
        "authentication required",
        "authentication failed",
        "not authenticated",
        "unauthenticated",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
    {
        AntigravityReadState::NotSignedIn
    } else {
        AntigravityReadState::Failed
    }
}

/// The last thing the CLI said, for a message.
fn last_words(texts: &[&str]) -> Option<String> {
    texts
        .iter()
        .flat_map(|t| t.lines().rev())
        .map(screen_line)
        .find(|l| !l.is_empty())
}

/// One run's outcome, as the screen takes it. Pure: tests feed it recorded
/// output.
pub(crate) fn read_output(
    exit_code: Option<i32>,
    stdout: &str,
    stderr: &str,
    checked_at: i64,
) -> AntigravityQuotaRead {
    let answer = json_answer(stdout);
    if let Some(value) = &answer {
        if let Some(groups) = find_groups(value) {
            let groups: Vec<_> = groups.iter().filter_map(group_of).collect();
            if !groups.is_empty() {
                return AntigravityQuotaRead {
                    state: AntigravityReadState::Ok,
                    message: None,
                    checked_at,
                    groups,
                    raw_lines: Vec::new(),
                    command: USAGE_COMMAND.to_string(),
                    agent_enabled: false,
                };
            }
        }
        // The print-mode envelope: `{"status": "ERROR", "error": "…"}`.
        let error = value
            .get("error")
            .and_then(|e| {
                e.as_str()
                    .or_else(|| e.get("message").and_then(Value::as_str))
            })
            .map(str::trim)
            .filter(|e| !e.is_empty());
        if let Some(error) = error {
            return AntigravityQuotaRead::without_numbers(
                state_of_error(error, exit_code),
                Some(screen_line(error)),
                checked_at,
            );
        }
    }
    let succeeded = exit_code == Some(0);
    if !succeeded {
        let message = last_words(&[stderr, stdout]);
        let state = state_of_error(&format!("{stderr}\n{stdout}"), exit_code);
        let mut read = AntigravityQuotaRead::without_numbers(state, message, checked_at);
        if state == AntigravityReadState::Failed {
            read.raw_lines = screen_lines(&format!("{stdout}\n{stderr}"));
        }
        return read;
    }
    let raw_lines = screen_lines(stdout);
    if raw_lines.is_empty() {
        let mut read = AntigravityQuotaRead::without_numbers(
            AntigravityReadState::Failed,
            last_words(&[stderr]).or_else(|| Some("The CLI printed nothing.".into())),
            checked_at,
        );
        read.raw_lines = screen_lines(stderr);
        return read;
    }
    AntigravityQuotaRead {
        state: AntigravityReadState::Unparsed,
        message: None,
        checked_at,
        groups: Vec::new(),
        raw_lines,
        command: USAGE_COMMAND.to_string(),
        agent_enabled: false,
    }
}

// ─── Running the CLI ────────────────────────────────────────────────────

/// What one run of the CLI left behind.
#[derive(Debug, Default)]
pub(crate) struct RunOutput {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    /// The program could not be started at all.
    pub spawn_error: Option<String>,
    pub timed_out: bool,
}

/// Reads `reader` to its end into `kept`, up to [`MAX_OUTPUT_BYTES`].
async fn read_into<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    kept: std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
) {
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let mut kept = kept.lock().unwrap_or_else(|p| p.into_inner());
                if kept.len() < MAX_OUTPUT_BYTES {
                    let room = MAX_OUTPUT_BYTES - kept.len();
                    kept.extend_from_slice(&chunk[..n.min(room)]);
                }
            }
        }
    }
}

fn text_of(kept: &std::sync::Arc<std::sync::Mutex<Vec<u8>>>) -> String {
    String::from_utf8_lossy(&kept.lock().unwrap_or_else(|p| p.into_inner())).into_owned()
}

#[cfg(unix)]
fn kill_group(pid: Option<u32>) {
    if let Some(pid) = pid.and_then(|p| i32::try_from(p).ok()) {
        // SAFETY: plain syscall on a process group this function's caller
        // created (`process_group(0)` makes the child its leader).
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
    }
}

#[cfg(not(unix))]
fn kill_group(_pid: Option<u32>) {}

/// Run `program usage --output-format json` once with `env` (the session
/// launch environment; an empty value removes the variable), from `cwd`.
///
/// No standard input, and its own process group: the command never prompts,
/// and anything it starts is stopped with it at [`RUN_TIMEOUT`].
pub(crate) async fn run_usage(program: &Path, env: &[(String, String)], cwd: &Path) -> RunOutput {
    let mut command = crate::process::tokio_command(program);
    command.args(USAGE_ARGS);
    for (key, value) in env {
        if value.is_empty() {
            command.env_remove(key);
        } else {
            command.env(key, value);
        }
    }
    command
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) => {
            return RunOutput {
                spawn_error: Some(e.to_string()),
                ..RunOutput::default()
            }
        }
    };
    let pid = child.id();
    let out = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let err = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut readers = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        readers.push(tokio::spawn(read_into(stdout, out.clone())));
    }
    if let Some(stderr) = child.stderr.take() {
        readers.push(tokio::spawn(read_into(stderr, err.clone())));
    }
    match tokio::time::timeout(RUN_TIMEOUT, child.wait()).await {
        Ok(status) => {
            // The output is complete once the pipes close. Something the CLI
            // left running may hold them open: take what came by then.
            let _ = tokio::time::timeout(OUTPUT_GRACE, async {
                for reader in &mut readers {
                    let _ = reader.await;
                }
            })
            .await;
            for reader in &readers {
                reader.abort();
            }
            RunOutput {
                exit_code: status.ok().and_then(|s| s.code()),
                stdout: text_of(&out),
                stderr: text_of(&err),
                spawn_error: None,
                timed_out: false,
            }
        }
        Err(_) => {
            kill_group(pid);
            for reader in &readers {
                reader.abort();
            }
            RunOutput {
                timed_out: true,
                ..RunOutput::default()
            }
        }
    }
}

/// A finished run, read.
pub(crate) fn read_run(run: &RunOutput, checked_at: i64) -> AntigravityQuotaRead {
    if let Some(error) = &run.spawn_error {
        return AntigravityQuotaRead::without_numbers(
            AntigravityReadState::NotInstalled,
            Some(screen_line(&format!(
                "Couldn't start the Antigravity CLI: {error}"
            ))),
            checked_at,
        );
    }
    if run.timed_out {
        return AntigravityQuotaRead::without_numbers(
            AntigravityReadState::Failed,
            Some(format!(
                "The Antigravity CLI didn't answer within {} s.",
                RUN_TIMEOUT.as_secs()
            )),
            checked_at,
        );
    }
    read_output(run.exit_code, &run.stdout, &run.stderr, checked_at)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The shape the hub that first read `/usage` headless records for
    /// 1.5.21 (`command.data.groups[].buckets[]`), with a weekly and a
    /// five-hour bucket per group as paid plans have them.
    fn ultra_answer() -> String {
        json!({
            "conversation_id": "",
            "status": "SUCCESS",
            "response": "",
            "duration_seconds": 0,
            "num_turns": 0,
            "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0},
            "command": {"name": "usage", "data": {"groups": [
                {
                    "name": "Gemini Models",
                    "description": "Models within this group: Gemini 3.1 Pro, Gemini 3 Flash",
                    "buckets": [
                        {"id": "gemini-5h", "window": "five_hour", "name": "Five Hour Limit",
                         "remaining_fraction": 0.62, "reset_time": "2026-12-07T14:00:00Z"},
                        {"id": "gemini-weekly", "window": "weekly",
                         "remaining_fraction": 0.862, "reset_time": "2026-12-11T00:00:00Z"}
                    ]
                },
                {
                    "name": "Claude and GPT Models",
                    "description": "Models within this group: Claude Opus 4.6 (Thinking) and GPT-OSS 120B",
                    "buckets": [
                        {"id": "third-party-5h", "window": "five_hour", "remaining_fraction": 0.15,
                         "reset_time": "2026-12-07T12:30:00Z"},
                        {"id": "third-party-weekly", "window": "weekly", "remaining_fraction": 0.4,
                         "reset_time": "2026-12-11T00:00:00Z"}
                    ]
                }
            ]}}
        })
        .to_string()
    }

    #[test]
    fn an_ultra_answer_reads_as_groups_of_windows() {
        let read = read_output(Some(0), &ultra_answer(), "", 100);
        assert_eq!(read.state, AntigravityReadState::Ok);
        assert_eq!(read.command, "agy usage --output-format json");
        assert_eq!(read.checked_at, 100);
        assert_eq!(read.groups.len(), 2);

        let gemini = &read.groups[0];
        assert_eq!(gemini.name, "Gemini Models");
        assert_eq!(gemini.models, ["Gemini 3.1 Pro", "Gemini 3 Flash"]);
        let five = &gemini.buckets[0];
        assert_eq!(five.kind, AntigravityWindowKind::FiveHour);
        assert_eq!(five.label.as_deref(), Some("Five Hour Limit"));
        assert!((five.remaining_percent.unwrap() - 62.0).abs() < 1e-9);
        assert_eq!(
            five.resets_at,
            Some(
                DateTime::parse_from_rfc3339("2026-12-07T14:00:00Z")
                    .unwrap()
                    .timestamp()
            )
        );
        let weekly = &gemini.buckets[1];
        assert_eq!(weekly.kind, AntigravityWindowKind::Weekly);
        assert!((weekly.remaining_percent.unwrap() - 86.2).abs() < 1e-9);

        let other = &read.groups[1];
        assert_eq!(other.models, ["Claude Opus 4.6 (Thinking)", "GPT-OSS 120B"]);
        assert!((other.buckets[0].remaining_percent.unwrap() - 15.0).abs() < 1e-9);
    }

    /// The documented example of the hub's section: one weekly bucket, the
    /// group's description naming its model.
    #[test]
    fn a_free_plan_answer_has_only_the_weekly_window() {
        let stdout = json!({"command": {"name": "usage", "data": {"groups": [{
            "name": "Gemini Models",
            "description": "Models within this group: Gemini 4 Hydrogen",
            "buckets": [{"id": "gemini-weekly", "window": "weekly",
                         "remaining_fraction": 0.862, "reset_time": "2025-10-15T13:20:00Z"}]
        }]}}})
        .to_string();
        let read = read_output(Some(0), &stdout, "", 1);
        assert_eq!(read.state, AntigravityReadState::Ok);
        assert_eq!(read.groups[0].buckets.len(), 1);
        assert_eq!(
            read.groups[0].buckets[0].kind,
            AntigravityWindowKind::Weekly
        );
        assert_eq!(read.groups[0].models, ["Gemini 4 Hydrogen"]);
    }

    #[test]
    fn other_spellings_and_a_disabled_bucket_are_read() {
        let stdout = json!({"groups": [{
            "displayName": "Gemini",
            "buckets": [
                {"window": "5h", "remainingPercentage": "12%", "resetTime": 1_796_000_000_000_i64},
                {"window": "weekly", "used_percentage": 30},
                {"window": "weekly", "id": "off", "disabled": true},
                {"window": "weekly", "id": "nothing"}
            ]
        }]})
        .to_string();
        let read = read_output(Some(0), &stdout, "", 1);
        assert_eq!(read.state, AntigravityReadState::Ok);
        let buckets = &read.groups[0].buckets;
        assert_eq!(read.groups[0].name, "Gemini");
        // The bucket with no number and not disabled is dropped.
        assert_eq!(buckets.len(), 3);
        assert_eq!(buckets[0].kind, AntigravityWindowKind::FiveHour);
        assert_eq!(buckets[0].id, "5h");
        assert!((buckets[0].remaining_percent.unwrap() - 12.0).abs() < 1e-9);
        assert_eq!(buckets[0].resets_at, Some(1_796_000_000));
        assert!((buckets[1].remaining_percent.unwrap() - 70.0).abs() < 1e-9);
        assert!(buckets[2].disabled);
        assert_eq!(buckets[2].remaining_percent, None);
    }

    /// Measured on 1.5.25 with no sign-in: `agy usage --json` exits 1 with
    /// this on stderr, and never starts a sign-in.
    #[test]
    fn a_signed_out_cli_reads_as_not_signed_in() {
        let read = read_output(
            Some(1),
            "",
            "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n",
            5,
        );
        assert_eq!(read.state, AntigravityReadState::NotSignedIn);
        assert_eq!(
            read.message.as_deref(),
            Some("Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.")
        );
        assert!(read.groups.is_empty());
    }

    /// Measured on 1.5.25: print mode's JSON envelope after a sign-in that
    /// never came.
    #[test]
    fn the_print_mode_error_envelope_is_read() {
        let stdout = r#"{"conversation_id":"","status":"ERROR","response":"","error":"authentication failed or timed out","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"finished_reason":"error"}"#;
        let read = read_output(Some(1), stdout, "", 5);
        assert_eq!(read.state, AntigravityReadState::NotSignedIn);
        assert_eq!(
            read.message.as_deref(),
            Some("authentication failed or timed out")
        );
    }

    #[test]
    fn an_api_key_has_no_account_quota() {
        let read = read_output(
            Some(2),
            "",
            "/usage isn't available with a GEMINI_API_KEY: API keys have no account quota. See the key's usage in AI Studio.",
            5,
        );
        assert_eq!(read.state, AntigravityReadState::ApiKey);
        // Exit code 2 alone says the same.
        let read = read_output(Some(2), "", "unavailable", 5);
        assert_eq!(read.state, AntigravityReadState::ApiKey);
    }

    /// A text answer (an older CLI, or a format codeg doesn't know) is kept
    /// as lines, without escapes or one-time link state.
    #[test]
    fn unreadable_output_is_kept_as_lines() {
        let stdout = "\x1b[1mModels & Quota\x1b[0m\nGemini Models\tweekly\t86%\tresets 2026-12-11 00:00 UTC\n\n  see https://antigravity.google/usage?state=abc123 \n";
        let read = read_output(Some(0), stdout, "", 5);
        assert_eq!(read.state, AntigravityReadState::Unparsed);
        assert_eq!(
            read.raw_lines,
            [
                "Models & Quota",
                "Gemini Models weekly 86% resets 2026-12-11 00:00 UTC",
                "see https://antigravity.google/usage",
            ]
        );
    }

    #[test]
    fn a_failure_keeps_the_last_words_and_nothing_secret() {
        let read = read_output(
            Some(1),
            "",
            "Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?client_id=x&state=y\n",
            5,
        );
        assert_eq!(read.state, AntigravityReadState::NotSignedIn);
        assert_eq!(
            read.message.as_deref(),
            Some("https://accounts.google.com/o/oauth2/auth")
        );
        let read = read_output(Some(3), "", "boom: backend unavailable", 5);
        assert_eq!(read.state, AntigravityReadState::Failed);
        assert_eq!(read.message.as_deref(), Some("boom: backend unavailable"));
        assert_eq!(read.raw_lines, ["boom: backend unavailable"]);
        let read = read_output(Some(0), "  \n", "", 5);
        assert_eq!(read.state, AntigravityReadState::Failed);
    }

    #[test]
    fn a_notice_before_the_answer_is_skipped() {
        let stdout = format!("A new version is available.\n{}\n", ultra_answer());
        let read = read_output(Some(0), &stdout, "", 5);
        assert_eq!(read.state, AntigravityReadState::Ok);
        assert_eq!(read.groups.len(), 2);
    }

    #[test]
    fn windows_are_named_from_any_hint() {
        use AntigravityWindowKind::*;
        assert_eq!(window_kind(&["weekly", "", ""]), Weekly);
        assert_eq!(window_kind(&["", "gemini-weekly", ""]), Weekly);
        assert_eq!(window_kind(&["five_hour", "", ""]), FiveHour);
        assert_eq!(window_kind(&["5h", "", ""]), FiveHour);
        assert_eq!(
            window_kind(&["", "", "Five Hour Limit Remaining"]),
            FiveHour
        );
        assert_eq!(window_kind(&["daily", "", ""]), Daily);
        assert_eq!(window_kind(&["monthly", "", ""]), Monthly);
        assert_eq!(window_kind(&["", "credits", ""]), Other);
    }

    #[test]
    fn group_descriptions_name_their_models() {
        assert_eq!(
            models_in("Models within this group: Gemini 3.1 Pro (High), Gemini 3 Flash."),
            ["Gemini 3.1 Pro (High)", "Gemini 3 Flash"]
        );
        assert!(models_in("No list here").is_empty());
    }

    #[test]
    fn a_run_that_could_not_start_or_hung_says_so() {
        let read = read_run(
            &RunOutput {
                spawn_error: Some("No such file or directory".into()),
                ..RunOutput::default()
            },
            1,
        );
        assert_eq!(read.state, AntigravityReadState::NotInstalled);
        let read = read_run(
            &RunOutput {
                timed_out: true,
                ..RunOutput::default()
            },
            1,
        );
        assert_eq!(read.state, AntigravityReadState::Failed);
        assert!(read.message.unwrap().contains("30 s"));
    }

    /// A stand-in CLI: the run passes exactly the documented arguments,
    /// removes a variable given empty, and reads stdout and the exit code.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_run_passes_only_the_usage_arguments() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("agy");
        std::fs::write(
            &script,
            "#!/bin/sh\nprintf '{\"args\":\"%s\",\"gone\":\"%s\",\"kept\":\"%s\"}' \"$*\" \"${GONE-unset}\" \"$KEPT\"\nexit 0\n",
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        // A script just written can be busy for a moment while another test
        // thread forks; try again then.
        let mut run = RunOutput::default();
        for _ in 0..20 {
            run = run_usage(
                &script,
                &[
                    ("GONE".to_string(), String::new()),
                    ("KEPT".to_string(), "yes".to_string()),
                ],
                dir.path(),
            )
            .await;
            match &run.spawn_error {
                Some(e) if e.to_ascii_lowercase().contains("busy") => {
                    tokio::time::sleep(Duration::from_millis(50)).await
                }
                _ => break,
            }
        }
        assert_eq!(run.exit_code, Some(0));
        let value: Value = serde_json::from_str(&run.stdout).unwrap();
        assert_eq!(value["args"], "usage --output-format json");
        assert_eq!(value["gone"], "unset");
        assert_eq!(value["kept"], "yes");
    }
}
