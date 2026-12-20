//! Watchdog for known runaway detached helper daemons left behind by agent
//! sessions.
//!
//! Each ACP agent runs in its own process group (`setpgid(0, 0)`), so normal
//! teardown signals the agent and every child that stayed in that group. A few
//! tools detach into their own session (`setsid` / double-fork), reparent to
//! PID 1, and can burn CPU indefinitely after their turn ends.
//!
//! Stopping arbitrary detached processes is unsafe: an agent may intentionally
//! `open` macOS `.app` bundles, launch Pi background jobs (`bgj_run`), or start
//! long-lived proxies, forwarders, or dev servers that inherit `CODEG_CLI_CALLER`.
//! Therefore this watchdog uses a strict allowlist:
//!
//! 1. **Cheap Stage 1** — read each detached (`ppid == 1`) same-UID process's
//!    cumulative CPU time via native OS calls (no subprocess spawns) and track
//!    its average CPU share keyed by `(pid, start_stamp)` so PID reuse cannot
//!    alias history.
//! 2. **Targeted Stage 2** — only for detached processes burning at least
//!    [`CPU_BURN_THRESHOLD_PERCENT`] of a core, inspect executable path, argv,
//!    and environment (`CODEG_CLI_CALLER`, `CODEG_OWNER_PID`, `CODEG_KEEP_ALIVE`).
//! 3. **Strict allowlist & long window** —
//!    - Never stop any `.app` bundle or executable inside an `.app` bundle.
//!    - Never stop processes belonging to another live codeg instance, live or
//!      draining agent process groups, or processes with `CODEG_KEEP_ALIVE=1`.
//!    - Only stop processes matching [`KnownRunaway`]:
//!      - `ardia daemon` (shared daemon — requires *no* session busy)
//!      - `agent-browser daemon` (shared daemon — requires *no* session busy)
//!      - Claude Telegram `bun` MCP plugin
//!    - Require at least **10 minutes** of consecutive sustained CPU burn
//!      ([`STRIKES_REQUIRED`] × [`WATCH_INTERVAL`]) *after* the idle, disconnect,
//!      or restart grace window (`RESTART_GRACE` = 10 min; a codeg restart never
//!      triggers zero-grace reaping).
//!    - Signal only the daemon PID itself (`SIGTERM` → grace → `SIGKILL`), never
//!      a process-tree kill, so browser apps driven by a daemon stay intact.
//!    - Every other tagged detached process that burns sustained CPU while idle
//!      or gone is **log-only** (logged once per `(pid, start_stamp)`, never
//!      signalled).

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};

use crate::acp::manager::ConnectionManager;

/// Environment variable tagging every spawned agent (and its children) with
/// the PID of the codeg process that launched it.
pub const OWNER_PID_ENV: &str = "CODEG_OWNER_PID";

/// Opt-out environment variable: detached helpers with a truthy value (`1`,
/// `true`, `yes`) are never terminated by this watchdog.
pub const KEEP_ALIVE_ENV: &str = "CODEG_KEEP_ALIVE";

/// Env toggle to disable the watchdog (`0`, `false`, `off`).
pub const WATCH_ENABLED_ENV: &str = "CODEG_ESCAPED_PROCESS_WATCH";

/// Environment variable set by `agent-browser` on its detached daemon binary
/// (`agent-browser-darwin-arm64` / `agent-browser-*` launched with no CLI args).
pub const AGENT_BROWSER_DAEMON_ENV: &str = "AGENT_BROWSER_DAEMON";

/// Default scan cadence.
pub const WATCH_INTERVAL: Duration = Duration::from_secs(30);

/// Minimum average CPU share (percentage of a single core) across a sample
/// window for a detached helper to count as actively burning energy.
pub const CPU_BURN_THRESHOLD_PERCENT: f64 = 1.0;

/// Grace window after a live connection's turn completes before strikes accrue.
pub const TURN_IDLE_GRACE: Duration = Duration::from_secs(120);

/// Grace window after a connection disappears from `ConnectionManager` before
/// strikes accrue.
pub const DISCONNECTED_GRACE: Duration = Duration::from_secs(60);

/// Grace window after this codeg instance starts before processes tagged with
/// a dead `CODEG_OWNER_PID` (from a restart/upgrade) may accrue strikes.
/// Ensures a codeg restart never acts with zero grace.
pub const RESTART_GRACE: Duration = Duration::from_secs(10 * 60);

/// Consecutive hot 30-second intervals required before acting (20 × 30 s =
/// 10 full minutes of sustained CPU burn).
pub const STRIKES_REQUIRED: u32 = 20;

/// Wait between `SIGTERM` and `SIGKILL` escalation when stopping an allowlisted
/// daemon.
#[cfg(any(target_os = "macos", target_os = "linux"))]
const SIGTERM_GRACE: Duration = Duration::from_secs(3);

/// Whether the watchdog is enabled via environment (enabled by default).
pub fn watch_enabled_from_env() -> bool {
    match std::env::var(WATCH_ENABLED_ENV) {
        Ok(raw) => !matches!(
            raw.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "no" | "off"
        ),
        Err(_) => true,
    }
}

/// Identity of a process immune to PID recycling.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ProcessKey {
    pub pid: u32,
    pub start_stamp: u64,
}

/// Snapshot of a detached (`ppid == 1`) same-UID process from Stage 1.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetachedProcessSample {
    pub pid: u32,
    pub pgid: u32,
    pub start_stamp: u64,
    pub comm: String,
    /// Cumulative user + system CPU time in nanoseconds.
    pub cpu_time_ns: u64,
}

impl DetachedProcessSample {
    pub fn key(&self) -> ProcessKey {
        ProcessKey {
            pid: self.pid,
            start_stamp: self.start_stamp,
        }
    }
}

/// Metadata extracted from a hot candidate process in Stage 2.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProcessDetails {
    pub exec_path: String,
    pub argv: Vec<String>,
    pub caller_conn_id: Option<String>,
    pub owner_pid: Option<u32>,
    pub keep_alive: bool,
    pub agent_browser_daemon_env: bool,
}

/// Narrow allowlist of detached daemons that are known to spin CPU indefinitely
/// when idle and are safe to stop individually.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KnownRunaway {
    /// `ardia daemon` (shared across sessions).
    ArdiaDaemon,
    /// `agent-browser daemon` (shared across sessions).
    AgentBrowserDaemon,
    /// Claude Telegram plugin `bun` MCP server.
    ClaudeTelegramBunPlugin,
}

impl KnownRunaway {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ArdiaDaemon => "ardia_daemon",
            Self::AgentBrowserDaemon => "agent_browser_daemon",
            Self::ClaudeTelegramBunPlugin => "claude_telegram_bun_plugin",
        }
    }

    /// Shared daemons can serve any active session, not only the session that
    /// originally started them. Never stop a shared daemon while *any* session
    /// in codeg is busy.
    pub fn is_shared(self) -> bool {
        matches!(self, Self::ArdiaDaemon | Self::AgentBrowserDaemon)
    }
}

/// Classification of a detached process for watchdog action.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessDisposition {
    /// Never stop and do not treat as a runaway (e.g. macOS `.app` bundle).
    NeverStop,
    /// Known runaway daemon eligible to stop after sustained CPU burn.
    Allowlisted(KnownRunaway),
    /// Any other tagged detached process: log-only after sustained CPU burn.
    LogOnly,
}

/// Connection activity classification as seen by the watchdog.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectionActivity {
    /// Connection is actively working (connecting, prompting, attaching,
    /// waiting on user input, or running tracked background / scheduled work).
    Busy,
    /// Connection is connected and idle. `last_turn_completed_at` is `Some`
    /// when at least one turn has completed on this connection.
    Idle {
        last_turn_completed_at: Option<DateTime<Utc>>,
    },
}

/// Snapshot of `ConnectionManager` state needed for one watchdog pass.
#[derive(Debug, Default)]
pub struct ConnectionWatchSnapshot {
    /// Active connections keyed by `connection_id`.
    pub connections: HashMap<String, ConnectionActivity>,
    /// PIDs (and process group leaders) of live or draining agent children.
    pub protected_pids: HashSet<u32>,
}

impl ConnectionWatchSnapshot {
    pub fn any_busy(&self) -> bool {
        self.connections
            .values()
            .any(|a| matches!(a, ConnectionActivity::Busy))
    }
}

/// Why a detached process became eligible.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReapReason {
    /// Owning connection is still open, but its turn finished past grace.
    LiveConnectionIdle,
    /// Owning connection (launched by this codeg PID) is no longer open.
    ConnectionDisconnected,
    /// The codeg process recorded in `CODEG_OWNER_PID` no longer exists.
    OwnerProcessGone,
}

impl ReapReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::LiveConnectionIdle => "connection_idle",
            Self::ConnectionDisconnected => "connection_disconnected",
            Self::OwnerProcessGone => "owner_exited",
        }
    }
}

/// An allowlisted detached daemon selected to be stopped.
#[derive(Debug, Clone, PartialEq)]
pub struct StopVictim {
    pub pid: u32,
    pub start_stamp: u64,
    pub comm: String,
    pub connection_id: String,
    pub cpu_percent: f64,
    pub reason: ReapReason,
    pub runaway: KnownRunaway,
}

/// A non-allowlisted detached process that burned sustained CPU: log-only.
#[derive(Debug, Clone, PartialEq)]
pub struct LogOnlyReport {
    pub pid: u32,
    pub start_stamp: u64,
    pub comm: String,
    pub exec_path: String,
    pub connection_id: String,
    pub cpu_percent: f64,
    pub reason: ReapReason,
}

/// Output of one watchdog evaluation pass.
#[derive(Debug, Default, PartialEq)]
pub struct StepOutcome {
    pub stop: Vec<StopVictim>,
    pub log_only: Vec<LogOnlyReport>,
}

/// Returns `true` if `path` refers to a macOS `.app` bundle or any binary
/// inside one (e.g. `/Applications/Xcode.app/Contents/MacOS/Xcode`).
pub fn is_inside_app_bundle(exec_path: &str, argv: &[String]) -> bool {
    let check = |s: &str| {
        let lower = s.to_ascii_lowercase();
        lower.contains(".app/") || lower.ends_with(".app")
    };
    check(exec_path) || argv.first().is_some_and(|a| check(a))
}

fn path_basename(s: &str) -> &str {
    s.rsplit('/').next().unwrap_or(s).trim()
}

/// Classify a detached process into `NeverStop`, `Allowlisted(KnownRunaway)`,
/// or `LogOnly`.
pub fn classify_process(
    exec_path: &str,
    argv: &[String],
    comm: &str,
    agent_browser_daemon_env: bool,
) -> ProcessDisposition {
    if is_inside_app_bundle(exec_path, argv) {
        return ProcessDisposition::NeverStop;
    }

    let exec_base = path_basename(exec_path).to_ascii_lowercase();
    let argv0_base = argv
        .first()
        .map(|a| path_basename(a).to_ascii_lowercase())
        .unwrap_or_default();
    let comm_base = path_basename(comm).to_ascii_lowercase();

    let args_lower: Vec<String> = argv.iter().map(|a| a.to_ascii_lowercase()).collect();
    let has_daemon_arg = args_lower
        .iter()
        .skip(1)
        .any(|a| a == "daemon" || a == "--daemon");

    // 1. `ardia daemon`
    let is_ardia = exec_base == "ardia" || argv0_base == "ardia" || comm_base == "ardia";
    if is_ardia && has_daemon_arg {
        return ProcessDisposition::Allowlisted(KnownRunaway::ArdiaDaemon);
    }

    // 2. `agent-browser` daemon: either the native binary
    //    (`agent-browser`, `agent-browser-darwin-arm64`, `agent-browser-*`)
    //    launched with `AGENT_BROWSER_DAEMON=1` (typically zero CLI args) or
    //    `daemon`/`--daemon`, or a JS wrapper running agent-browser as a daemon.
    let is_agent_browser_name =
        |s: &str| s == "agent-browser" || s.starts_with("agent-browser-");
    let is_agent_browser_bin = is_agent_browser_name(&exec_base)
        || is_agent_browser_name(&argv0_base)
        || is_agent_browser_name(&comm_base);
    let invokes_agent_browser_script = (matches!(
        exec_base.as_str(),
        "node" | "bun" | "deno"
    ) || matches!(argv0_base.as_str(), "node" | "bun" | "deno"))
        && args_lower.iter().skip(1).any(|a| {
            let b = path_basename(a);
            is_agent_browser_name(b)
                || b == "agent-browser.js"
                || b == "agent-browser.mjs"
                || a.contains("/agent-browser/")
        });
    if (is_agent_browser_bin || invokes_agent_browser_script)
        && (has_daemon_arg || agent_browser_daemon_env)
    {
        return ProcessDisposition::Allowlisted(KnownRunaway::AgentBrowserDaemon);
    }

    // 3. Claude Telegram `bun` plugin (must live under `.claude/plugins` or
    //    `claude-plugins-official` — never match an unrelated bun Telegram server).
    let is_bun = exec_base == "bun" || argv0_base == "bun" || comm_base == "bun";
    if is_bun {
        let mentions_telegram = args_lower.iter().skip(1).any(|a| a.contains("telegram"));
        let in_claude_plugins = args_lower.iter().skip(1).any(|a| {
            a.contains(".claude/plugins") || a.contains("claude-plugins-official")
        });
        if mentions_telegram && in_claude_plugins {
            return ProcessDisposition::Allowlisted(KnownRunaway::ClaudeTelegramBunPlugin);
        }
    }

    ProcessDisposition::LogOnly
}

#[derive(Debug, Clone)]
struct TrackedProcess {
    last_cpu_ns: u64,
    last_seen: Instant,
    /// Cached Stage 2 metadata so we don't re-read `KERN_PROCARGS2` / `/proc`
    /// on every hot tick for the same `(pid, start_stamp)`.
    details: Option<Option<ProcessDetails>>,
    /// First time this process's owning connection (owned by `my_pid`) was
    /// seen absent from `ConnectionManager`.
    first_seen_gone: Option<DateTime<Utc>>,
    strikes: u32,
    logged_only: bool,
}

/// Pure, testable decision tracker for escaped detached processes.
pub struct EscapedProcessTracker {
    my_pid: u32,
    started_at: DateTime<Utc>,
    tracked: HashMap<ProcessKey, TrackedProcess>,
    /// When a live connection with no recorded `last_turn_completed_at` was
    /// first observed idle.
    conn_idle_since: HashMap<String, DateTime<Utc>>,
}

impl EscapedProcessTracker {
    pub fn new(my_pid: u32, started_at: DateTime<Utc>) -> Self {
        Self {
            my_pid,
            started_at,
            tracked: HashMap::new(),
            conn_idle_since: HashMap::new(),
        }
    }

    /// Evaluate one scan pass.
    pub fn step(
        &mut self,
        samples: &[DetachedProcessSample],
        snapshot: &ConnectionWatchSnapshot,
        now_mono: Instant,
        now_wall: DateTime<Utc>,
        mut read_details: impl FnMut(u32) -> Option<ProcessDetails>,
        mut pid_alive: impl FnMut(u32) -> bool,
    ) -> StepOutcome {
        // Track idle-start timestamps for live idle connections that have not
        // yet completed a turn.
        self.conn_idle_since.retain(|id, _| {
            matches!(
                snapshot.connections.get(id),
                Some(ConnectionActivity::Idle { .. })
            )
        });
        for (id, activity) in &snapshot.connections {
            if let ConnectionActivity::Idle {
                last_turn_completed_at: None,
            } = activity
            {
                self.conn_idle_since.entry(id.clone()).or_insert(now_wall);
            }
        }

        let live_keys: HashSet<ProcessKey> = samples.iter().map(DetachedProcessSample::key).collect();
        self.tracked.retain(|k, _| live_keys.contains(k));

        let any_conn_busy = snapshot.any_busy();
        let mut outcome = StepOutcome::default();

        for sample in samples {
            if sample.pid == self.my_pid
                || snapshot.protected_pids.contains(&sample.pid)
                || snapshot.protected_pids.contains(&sample.pgid)
            {
                continue;
            }
            let key = sample.key();
            let Some(prev) = self.tracked.get_mut(&key) else {
                self.tracked.insert(
                    key,
                    TrackedProcess {
                        last_cpu_ns: sample.cpu_time_ns,
                        last_seen: now_mono,
                        details: None,
                        first_seen_gone: None,
                        strikes: 0,
                        logged_only: false,
                    },
                );
                continue;
            };

            let dt = now_mono.saturating_duration_since(prev.last_seen);
            let delta_cpu_ns = sample.cpu_time_ns.saturating_sub(prev.last_cpu_ns);
            prev.last_cpu_ns = sample.cpu_time_ns;
            prev.last_seen = now_mono;

            // Avoid spurious percentages from very short intervals.
            if dt < Duration::from_secs(5) {
                continue;
            }
            let cpu_percent = (delta_cpu_ns as f64 / dt.as_nanos() as f64) * 100.0;
            if cpu_percent < CPU_BURN_THRESHOLD_PERCENT {
                prev.strikes = 0;
                continue;
            }

            // Stage 2: lazily inspect exec_path/argv/env once burning.
            if prev.details.is_none() {
                prev.details = Some(read_details(sample.pid));
            }
            let Some(Some(details)) = prev.details.as_ref() else {
                prev.strikes = 0;
                continue;
            };
            if details.keep_alive {
                prev.strikes = 0;
                continue;
            }
            let Some(conn_id) = details.caller_conn_id.as_deref() else {
                prev.strikes = 0;
                continue;
            };

            let disposition = classify_process(
                &details.exec_path,
                &details.argv,
                &sample.comm,
                details.agent_browser_daemon_env,
            );
            if disposition == ProcessDisposition::NeverStop {
                prev.strikes = 0;
                continue;
            }

            // Shared daemons (ardia daemon, agent-browser daemon) must never
            // be touched while *any* session in codeg is busy.
            if let ProcessDisposition::Allowlisted(runaway) = disposition {
                if runaway.is_shared() && any_conn_busy {
                    prev.strikes = 0;
                    continue;
                }
            }

            // Ownership check against `CODEG_OWNER_PID`.
            let owner_state = match details.owner_pid {
                Some(owner) if owner == self.my_pid => OwnerState::ThisProcess,
                Some(owner) => {
                    if pid_alive(owner) {
                        prev.strikes = 0;
                        continue;
                    }
                    OwnerState::DeadOwner
                }
                None => OwnerState::Unknown,
            };

            let decision = match owner_state {
                OwnerState::DeadOwner => {
                    // Restart grace: never treat a dead owner as zero-grace.
                    Some((
                        ReapReason::OwnerProcessGone,
                        RESTART_GRACE,
                        self.started_at,
                    ))
                }
                OwnerState::ThisProcess | OwnerState::Unknown => {
                    if let Some(activity) = snapshot.connections.get(conn_id) {
                        prev.first_seen_gone = None;
                        match activity {
                            ConnectionActivity::Busy => None,
                            ConnectionActivity::Idle {
                                last_turn_completed_at,
                            } => {
                                let since = (*last_turn_completed_at)
                                    .or_else(|| self.conn_idle_since.get(conn_id).copied())
                                    .unwrap_or(now_wall);
                                Some((ReapReason::LiveConnectionIdle, TURN_IDLE_GRACE, since))
                            }
                        }
                    } else if owner_state == OwnerState::ThisProcess {
                        // Owned by this codeg PID and no longer in
                        // `ConnectionManager` — catches every disconnect path
                        // (close, sweep, crash, window teardown) uniformly.
                        let since = *prev.first_seen_gone.get_or_insert(now_wall);
                        Some((
                            ReapReason::ConnectionDisconnected,
                            DISCONNECTED_GRACE,
                            since,
                        ))
                    } else {
                        // Unknown connection id without a matching or dead
                        // `CODEG_OWNER_PID`: could belong to another codeg
                        // instance. Do not touch it.
                        None
                    }
                }
            };

            let Some((reason, grace, since)) = decision else {
                prev.strikes = 0;
                continue;
            };

            let elapsed = now_wall
                .signed_duration_since(since)
                .to_std()
                .unwrap_or(Duration::ZERO);
            if elapsed < grace {
                prev.strikes = 0;
                continue;
            }

            prev.strikes = prev.strikes.saturating_add(1);
            if prev.strikes < STRIKES_REQUIRED {
                continue;
            }

            match disposition {
                ProcessDisposition::Allowlisted(runaway) => {
                    prev.strikes = 0;
                    outcome.stop.push(StopVictim {
                        pid: sample.pid,
                        start_stamp: sample.start_stamp,
                        comm: sample.comm.clone(),
                        connection_id: conn_id.to_string(),
                        cpu_percent,
                        reason,
                        runaway,
                    });
                }
                ProcessDisposition::LogOnly => {
                    prev.strikes = 0;
                    if !prev.logged_only {
                        prev.logged_only = true;
                        outcome.log_only.push(LogOnlyReport {
                            pid: sample.pid,
                            start_stamp: sample.start_stamp,
                            comm: sample.comm.clone(),
                            exec_path: details.exec_path.clone(),
                            connection_id: conn_id.to_string(),
                            cpu_percent,
                            reason,
                        });
                    }
                }
                ProcessDisposition::NeverStop => {}
            }
        }

        outcome
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OwnerState {
    ThisProcess,
    DeadOwner,
    Unknown,
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn is_truthy_env(val: &str) -> bool {
    matches!(
        val.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

/// Populate `caller_conn_id`, `owner_pid`, and `keep_alive` on `details` from
/// a NUL-separated `KEY=VALUE` sequence.
#[cfg(any(target_os = "macos", target_os = "linux", test))]
pub(crate) fn parse_nul_environ_into(bytes: &[u8], details: &mut ProcessDetails) {
    for entry in bytes.split(|&b| b == 0) {
        if entry.is_empty() {
            continue;
        }
        let Some(eq) = entry.iter().position(|&b| b == b'=') else {
            continue;
        };
        let key = &entry[..eq];
        let val = &entry[eq + 1..];
        if key == crate::cli_run::CLI_CALLER_ENV.as_bytes() {
            if let Ok(s) = std::str::from_utf8(val) {
                let s = s.trim();
                if !s.is_empty() {
                    details.caller_conn_id = Some(s.to_string());
                }
            }
        } else if key == OWNER_PID_ENV.as_bytes() {
            if let Ok(s) = std::str::from_utf8(val) {
                if let Ok(pid) = s.trim().parse::<u32>() {
                    if pid > 0 {
                        details.owner_pid = Some(pid);
                    }
                }
            }
        } else if key == KEEP_ALIVE_ENV.as_bytes() {
            if let Ok(s) = std::str::from_utf8(val) {
                details.keep_alive = is_truthy_env(s);
            }
        } else if key == AGENT_BROWSER_DAEMON_ENV.as_bytes() {
            if let Ok(s) = std::str::from_utf8(val) {
                details.agent_browser_daemon_env = is_truthy_env(s);
            }
        }
    }
}

/// Parse `exec_path`, `argv`, and environment tags from a macOS
/// `sysctl(CTL_KERN, KERN_PROCARGS2)` buffer:
/// `[argc: i32][exec_path\0][\0 padding][argv[0]\0 .. argv[argc-1]\0][envp...]`.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn parse_kern_procargs2(buf: &[u8]) -> Option<ProcessDetails> {
    if buf.len() < 4 {
        return None;
    }
    let argc = i32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]);
    if argc < 0 {
        return None;
    }
    let mut pos = 4usize;

    // Read exec_path up to its terminating NUL.
    let exec_start = pos;
    while pos < buf.len() && buf[pos] != 0 {
        pos += 1;
    }
    let exec_path = String::from_utf8_lossy(&buf[exec_start..pos]).into_owned();

    // Skip NUL padding between exec_path and argv[0].
    while pos < buf.len() && buf[pos] == 0 {
        pos += 1;
    }

    // Read `argc` NUL-terminated argv strings.
    let mut argv = Vec::with_capacity((argc as usize).min(64));
    for _ in 0..argc {
        if pos >= buf.len() {
            return None;
        }
        let arg_start = pos;
        while pos < buf.len() && buf[pos] != 0 {
            pos += 1;
        }
        argv.push(String::from_utf8_lossy(&buf[arg_start..pos]).into_owned());
        if pos < buf.len() {
            pos += 1;
        }
    }

    // Skip any extra NULs before envp[0].
    while pos < buf.len() && buf[pos] == 0 {
        pos += 1;
    }

    let mut details = ProcessDetails {
        exec_path,
        argv,
        ..Default::default()
    };
    if pos < buf.len() {
        let tail = &buf[pos..];
        let end = tail
            .windows(2)
            .position(|w| w == [0, 0])
            .map_or(tail.len(), |i| i + 1);
        parse_nul_environ_into(&tail[..end], &mut details);
    }
    Some(details)
}

/// Parse NUL-separated `/proc/<pid>/cmdline` bytes into an `argv` vector.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn parse_nul_argv(bytes: &[u8]) -> Vec<String> {
    bytes
        .split(|&b| b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| String::from_utf8_lossy(s).into_owned())
        .collect()
}

// ── Platform implementations ────────────────────────────────────────────────

#[cfg(target_os = "macos")]
mod platform {
    use super::*;

    /// From `<sys/proc_info.h>`: list processes whose parent PID equals `typeinfo`.
    const PROC_PPID_ONLY: u32 = 6;

    #[repr(C)]
    struct MachTimebaseInfo {
        numer: u32,
        denom: u32,
    }

    extern "C" {
        fn mach_timebase_info(info: *mut MachTimebaseInfo) -> libc::c_int;
    }

    fn mach_ticks_to_ns(ticks: u64) -> u64 {
        static TIMEBASE: std::sync::OnceLock<(u128, u128)> = std::sync::OnceLock::new();
        let &(numer, denom) = TIMEBASE.get_or_init(|| {
            let mut info = MachTimebaseInfo { numer: 1, denom: 1 };
            // SAFETY: `info` points to a valid writable `MachTimebaseInfo`
            // matching Apple's `mach_timebase_info_data_t` ABI.
            unsafe {
                mach_timebase_info(&mut info);
            }
            let denom = if info.denom == 0 { 1 } else { info.denom };
            (u128::from(info.numer), u128::from(denom))
        });
        ((u128::from(ticks) * numer) / denom) as u64
    }

    pub fn list_detached_same_uid() -> Vec<DetachedProcessSample> {
        let my_uid = unsafe { libc::geteuid() };
        let bytes_needed = unsafe { libc::proc_listpids(PROC_PPID_ONLY, 1, std::ptr::null_mut(), 0) };
        if bytes_needed <= 0 {
            return Vec::new();
        }
        let pid_size = std::mem::size_of::<libc::pid_t>();
        let count = (bytes_needed as usize / pid_size).saturating_add(64);
        let mut pids = vec![0 as libc::pid_t; count];
        let filled = unsafe {
            libc::proc_listpids(
                PROC_PPID_ONLY,
                1,
                pids.as_mut_ptr().cast(),
                (pids.len() * pid_size) as libc::c_int,
            )
        };
        if filled <= 0 {
            return Vec::new();
        }
        let n = (filled as usize / pid_size).min(pids.len());
        let mut out = Vec::new();
        let all_size = std::mem::size_of::<libc::proc_taskallinfo>() as libc::c_int;
        for &pid in &pids[..n] {
            if pid <= 1 {
                continue;
            }
            let mut info = std::mem::MaybeUninit::<libc::proc_taskallinfo>::zeroed();
            let written = unsafe {
                libc::proc_pidinfo(
                    pid,
                    libc::PROC_PIDTASKALLINFO,
                    0,
                    info.as_mut_ptr().cast(),
                    all_size,
                )
            };
            if written != all_size {
                continue;
            }
            // SAFETY: kernel wrote the full struct, verified above.
            let info = unsafe { info.assume_init() };
            if info.pbsd.pbi_uid != my_uid || info.pbsd.pbi_ppid != 1 {
                continue;
            }
            let start_stamp = info
                .pbsd
                .pbi_start_tvsec
                .saturating_mul(1_000_000)
                .saturating_add(info.pbsd.pbi_start_tvusec);
            let comm = c_char_array_to_string(&info.pbsd.pbi_name)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    c_char_array_to_string(&info.pbsd.pbi_comm).unwrap_or_default()
                });
            let total_ticks = info
                .ptinfo
                .pti_total_user
                .saturating_add(info.ptinfo.pti_total_system);
            out.push(DetachedProcessSample {
                pid: info.pbsd.pbi_pid,
                pgid: info.pbsd.pbi_pgid,
                start_stamp,
                comm,
                cpu_time_ns: mach_ticks_to_ns(total_ticks),
            });
        }
        out
    }

    fn c_char_array_to_string(arr: &[libc::c_char]) -> Option<String> {
        let len = arr.iter().position(|&c| c == 0).unwrap_or(arr.len());
        let bytes: Vec<u8> = arr[..len].iter().map(|&c| c as u8).collect();
        String::from_utf8(bytes).ok()
    }

    pub fn read_process_details(pid: u32) -> Option<ProcessDetails> {
        let pid = libc::c_int::try_from(pid).ok()?;
        let mut argmax: libc::c_int = 0;
        let mut argmax_len = std::mem::size_of::<libc::c_int>();
        let argmax_mib = [libc::CTL_KERN, libc::KERN_ARGMAX];
        let rc = unsafe {
            libc::sysctl(
                argmax_mib.as_ptr().cast_mut(),
                argmax_mib.len() as libc::c_uint,
                (&mut argmax as *mut libc::c_int).cast(),
                &mut argmax_len,
                std::ptr::null_mut(),
                0,
            )
        };
        let buf_len = if rc == 0 && argmax > 0 {
            (argmax as usize).min(1024 * 1024)
        } else {
            256 * 1024
        };
        let mut buf = vec![0u8; buf_len];
        let mut size = buf.len();
        let mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
        let rc = unsafe {
            libc::sysctl(
                mib.as_ptr().cast_mut(),
                mib.len() as libc::c_uint,
                buf.as_mut_ptr().cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc != 0 || size == 0 {
            return None;
        }
        buf.truncate(size);
        parse_kern_procargs2(&buf)
    }

    pub fn pid_alive(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        let r = unsafe { libc::kill(pid as libc::pid_t, 0) };
        if r == 0 {
            return true;
        }
        matches!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(e) if e == libc::EPERM
        )
    }

    /// Stop ONLY the single allowlisted daemon PID (never a tree kill, so
    /// browser windows or child apps it drove remain untouched).
    pub fn stop_victim(victim: &StopVictim) {
        if crate::computer::procinfo::process_start(victim.pid) != Some(victim.start_stamp) {
            return;
        }
        let Ok(pid) = libc::pid_t::try_from(victim.pid) else {
            return;
        };
        unsafe {
            let _ = libc::kill(pid, libc::SIGTERM);
        }
        let deadline = Instant::now() + SIGTERM_GRACE;
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
            if crate::computer::procinfo::process_start(victim.pid) != Some(victim.start_stamp) {
                return;
            }
        }
        if crate::computer::procinfo::process_start(victim.pid) == Some(victim.start_stamp) {
            unsafe {
                let _ = libc::kill(pid, libc::SIGKILL);
            }
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::os::unix::fs::MetadataExt;

    use super::*;

    fn clk_tck() -> u64 {
        static TCK: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
        *TCK.get_or_init(|| {
            let v = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
            if v > 0 {
                v as u64
            } else {
                100
            }
        })
    }

    pub fn list_detached_same_uid() -> Vec<DetachedProcessSample> {
        let my_uid = unsafe { libc::geteuid() };
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return Vec::new();
        };
        let tck = clk_tck();
        let mut out = Vec::new();
        for entry in entries.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            let Ok(pid) = name.parse::<u32>() else {
                continue;
            };
            if pid <= 1 {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.uid() != my_uid {
                continue;
            }
            let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
                continue;
            };
            if let Some(sample) = parse_linux_stat(pid, &stat, tck) {
                out.push(sample);
            }
        }
        out
    }

    pub(super) fn parse_linux_stat(pid: u32, stat: &str, tck: u64) -> Option<DetachedProcessSample> {
        let open = stat.find('(')?;
        let close = stat.rfind(')')?;
        if close <= open {
            return None;
        }
        let comm = stat[open + 1..close].to_string();
        let fields: Vec<&str> = stat[close + 1..].split_whitespace().collect();
        if fields.len() < 20 {
            return None;
        }
        let ppid: u32 = fields[1].parse().ok()?;
        if ppid != 1 {
            return None;
        }
        let pgid: u32 = fields[2].parse().ok()?;
        let utime: u64 = fields[11].parse().ok()?;
        let stime: u64 = fields[12].parse().ok()?;
        let start_stamp: u64 = fields[19].parse().ok()?;
        let ticks = utime.saturating_add(stime);
        let cpu_time_ns = ((u128::from(ticks) * 1_000_000_000) / u128::from(tck.max(1))) as u64;
        Some(DetachedProcessSample {
            pid,
            pgid,
            start_stamp,
            comm,
            cpu_time_ns,
        })
    }

    pub fn read_process_details(pid: u32) -> Option<ProcessDetails> {
        let env_bytes = std::fs::read(format!("/proc/{pid}/environ")).ok()?;
        let exec_path = std::fs::read_link(format!("/proc/{pid}/exe"))
            .ok()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        let argv = std::fs::read(format!("/proc/{pid}/cmdline"))
            .ok()
            .map(|b| parse_nul_argv(&b))
            .unwrap_or_default();
        let mut details = ProcessDetails {
            exec_path,
            argv,
            ..Default::default()
        };
        parse_nul_environ_into(&env_bytes, &mut details);
        Some(details)
    }

    pub fn pid_alive(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        let r = unsafe { libc::kill(pid as libc::pid_t, 0) };
        if r == 0 {
            return true;
        }
        matches!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(e) if e == libc::EPERM
        )
    }

    pub fn stop_victim(victim: &StopVictim) {
        if crate::computer::procinfo::process_start(victim.pid) != Some(victim.start_stamp) {
            return;
        }
        let Ok(pid) = libc::pid_t::try_from(victim.pid) else {
            return;
        };
        unsafe {
            let _ = libc::kill(pid, libc::SIGTERM);
        }
        let deadline = Instant::now() + SIGTERM_GRACE;
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
            if crate::computer::procinfo::process_start(victim.pid) != Some(victim.start_stamp) {
                return;
            }
        }
        if crate::computer::procinfo::process_start(victim.pid) == Some(victim.start_stamp) {
            unsafe {
                let _ = libc::kill(pid, libc::SIGKILL);
            }
        }
    }
}

/// Long-running watchdog task for allowlisted detached runaway daemons.
/// Runs on macOS and Linux; no-op on other targets.
pub async fn escaped_process_watch_task(manager: ConnectionManager, interval: Duration) {
    if !watch_enabled_from_env() {
        tracing::info!("[ACP] escaped-process watch disabled via {WATCH_ENABLED_ENV}");
        return;
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (manager, interval);
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let mut tracker = EscapedProcessTracker::new(std::process::id(), Utc::now());
        let mut ticker = tokio::time::interval(interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // Skip startup burst.
        ticker.tick().await;
        loop {
            ticker.tick().await;
            let snapshot = manager.escaped_watch_snapshot().await;
            let samples = match tokio::task::spawn_blocking(platform::list_detached_same_uid).await
            {
                Ok(samples) => samples,
                Err(_) => continue,
            };
            let now_mono = Instant::now();
            let now_wall = Utc::now();
            let outcome = tracker.step(
                &samples,
                &snapshot,
                now_mono,
                now_wall,
                platform::read_process_details,
                platform::pid_alive,
            );
            for report in outcome.log_only {
                tracing::info!(
                    pid = report.pid,
                    comm = %report.comm,
                    exec_path = %report.exec_path,
                    connection_id = %report.connection_id,
                    cpu_percent = format!("{:.1}", report.cpu_percent),
                    reason = report.reason.as_str(),
                    "[ACP] observed detached helper burning sustained CPU after session went idle (log-only)"
                );
            }
            for victim in outcome.stop {
                tracing::warn!(
                    pid = victim.pid,
                    comm = %victim.comm,
                    runaway = victim.runaway.as_str(),
                    connection_id = %victim.connection_id,
                    cpu_percent = format!("{:.1}", victim.cpu_percent),
                    reason = victim.reason.as_str(),
                    "[ACP] stopping known-runaway detached daemon after sustained idle CPU burn"
                );
                let v = victim.clone();
                let _ = tokio::task::spawn_blocking(move || platform::stop_victim(&v)).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(pid: u32, start: u64, comm: &str, cpu_ms: u64) -> DetachedProcessSample {
        DetachedProcessSample {
            pid,
            pgid: pid,
            start_stamp: start,
            comm: comm.to_string(),
            cpu_time_ns: cpu_ms * 1_000_000,
        }
    }

    fn details(
        exec_path: &str,
        argv: &[&str],
        conn: &str,
        owner: Option<u32>,
        keep_alive: bool,
    ) -> Option<ProcessDetails> {
        Some(ProcessDetails {
            exec_path: exec_path.to_string(),
            argv: argv.iter().map(|s| s.to_string()).collect(),
            caller_conn_id: Some(conn.to_string()),
            owner_pid: owner,
            keep_alive,
            agent_browser_daemon_env: false,
        })
    }

    #[test]
    fn parse_kern_procargs2_extracts_exec_argv_and_markers() {
        let mut buf = Vec::new();
        buf.extend_from_slice(&2i32.to_ne_bytes());
        buf.extend_from_slice(b"/opt/homebrew/bin/ardia\0\0\0");
        buf.extend_from_slice(b"ardia\0daemon\0");
        buf.extend_from_slice(b"PATH=/usr/bin\0");
        buf.extend_from_slice(b"CODEG_CLI_CALLER=conn-42\0");
        buf.extend_from_slice(b"CODEG_OWNER_PID=950\0");
        buf.extend_from_slice(b"OTHER=1\0\0");

        let parsed = parse_kern_procargs2(&buf).expect("parsed");
        assert_eq!(parsed.exec_path, "/opt/homebrew/bin/ardia");
        assert_eq!(parsed.argv, vec!["ardia", "daemon"]);
        assert_eq!(parsed.caller_conn_id.as_deref(), Some("conn-42"));
        assert_eq!(parsed.owner_pid, Some(950));
        assert!(!parsed.keep_alive);
    }

    #[test]
    fn parse_kern_procargs2_handles_keep_alive_and_truncation() {
        assert_eq!(parse_kern_procargs2(&[0, 1]), None);

        let mut buf = Vec::new();
        buf.extend_from_slice(&1i32.to_ne_bytes());
        buf.extend_from_slice(b"/bin/agent-browser-darwin-arm64\0");
        buf.extend_from_slice(b"agent-browser-darwin-arm64\0");
        buf.extend_from_slice(
            b"CODEG_CLI_CALLER=conn-1\0CODEG_KEEP_ALIVE=1\0AGENT_BROWSER_DAEMON=1\0\0",
        );
        let parsed = parse_kern_procargs2(&buf).expect("parsed");
        assert!(parsed.keep_alive);
        assert!(parsed.agent_browser_daemon_env);
        assert_eq!(parsed.caller_conn_id.as_deref(), Some("conn-1"));
    }

    #[test]
    fn parse_nul_argv_splits_proc_cmdline_entries() {
        assert_eq!(
            parse_nul_argv(b"/usr/local/bin/ardia\0daemon\0\0"),
            vec!["/usr/local/bin/ardia", "daemon"]
        );
        assert!(parse_nul_argv(b"").is_empty());
    }

    #[test]
    fn classify_only_allows_known_runaways_and_spares_apps_and_services() {
        // Known runaways
        assert_eq!(
            classify_process(
                "/usr/local/bin/ardia",
                &["ardia".into(), "daemon".into()],
                "ardia",
                false,
            ),
            ProcessDisposition::Allowlisted(KnownRunaway::ArdiaDaemon)
        );
        assert_eq!(
            classify_process(
                "/opt/homebrew/lib/node_modules/agent-browser/bin/agent-browser-darwin-arm64",
                &["/opt/homebrew/lib/node_modules/agent-browser/bin/agent-browser-darwin-arm64"
                    .into()],
                "agent-browser-darwin-arm64",
                true,
            ),
            ProcessDisposition::Allowlisted(KnownRunaway::AgentBrowserDaemon)
        );
        // Same binary without AGENT_BROWSER_DAEMON=1 and without daemon arg is LogOnly.
        assert_eq!(
            classify_process(
                "/opt/homebrew/lib/node_modules/agent-browser/bin/agent-browser-darwin-arm64",
                &["agent-browser-darwin-arm64".into()],
                "agent-browser-darwin-arm64",
                false,
            ),
            ProcessDisposition::LogOnly
        );
        assert_eq!(
            classify_process(
                "/opt/homebrew/bin/agent-browser",
                &["agent-browser".into(), "daemon".into()],
                "agent-browser",
                false,
            ),
            ProcessDisposition::Allowlisted(KnownRunaway::AgentBrowserDaemon)
        );
        assert_eq!(
            classify_process(
                "/opt/homebrew/bin/node",
                &[
                    "node".into(),
                    "/opt/homebrew/lib/node_modules/agent-browser/dist/cli.js".into(),
                    "daemon".into()
                ],
                "node",
                false,
            ),
            ProcessDisposition::Allowlisted(KnownRunaway::AgentBrowserDaemon)
        );
        assert_eq!(
            classify_process(
                "/Users/u/.bun/bin/bun",
                &[
                    "bun".into(),
                    "/Users/u/.claude/plugins/cache/claude-plugins-official/telegram/1.0/server.ts"
                        .into()
                ],
                "bun",
                false,
            ),
            ProcessDisposition::Allowlisted(KnownRunaway::ClaudeTelegramBunPlugin)
        );
        // Unrelated bun Telegram MCP server outside .claude/plugins -> LogOnly
        assert_eq!(
            classify_process(
                "/Users/u/.bun/bin/bun",
                &[
                    "bun".into(),
                    "/Users/u/work/my-telegram-mcp/server.ts".into()
                ],
                "bun",
                false,
            ),
            ProcessDisposition::LogOnly
        );

        // .app bundles and binaries inside them -> NeverStop
        assert_eq!(
            classify_process(
                "/Applications/Xcode.app/Contents/MacOS/Xcode",
                &["/Applications/Xcode.app/Contents/MacOS/Xcode".into()],
                "Xcode",
                false,
            ),
            ProcessDisposition::NeverStop
        );
        assert_eq!(
            classify_process(
                "/Applications/Ardia.app/Contents/MacOS/Ardia",
                &[
                    "/Applications/Ardia.app/Contents/MacOS/Ardia".into(),
                    "daemon".into()
                ],
                "Ardia",
                false,
            ),
            ProcessDisposition::NeverStop
        );
        assert_eq!(
            classify_process(
                "/Applications/codeg.app/Contents/MacOS/codeg",
                &["codeg".into()],
                "codeg",
                false,
            ),
            ProcessDisposition::NeverStop
        );

        // Services, forwarders, Pi background jobs, build tools -> LogOnly (never stopped)
        assert_eq!(
            classify_process(
                "/opt/homebrew/bin/cloud-sql-proxy",
                &["cloud-sql-proxy".into(), "legalix-sources-prod".into()],
                "cloud-sql-proxy",
                false,
            ),
            ProcessDisposition::LogOnly
        );
        assert_eq!(
            classify_process(
                "/opt/homebrew/bin/node",
                &["node".into(), "fwd.ts".into()],
                "node",
                false,
            ),
            ProcessDisposition::LogOnly
        );
        assert_eq!(
            classify_process(
                "/Users/u/.bun/bin/bun",
                &["bun".into(), "run".into(), "dev".into()],
                "bun",
                false,
            ),
            ProcessDisposition::LogOnly
        );
        assert_eq!(
            classify_process(
                "/opt/homebrew/bin/ardia",
                &["ardia".into(), "open".into(), "https://example.com".into()],
                "ardia",
                false,
            ),
            ProcessDisposition::LogOnly
        );
    }

    #[test]
    fn known_runaway_requires_ten_full_minutes_of_sustained_burn() {
        let t0 = Instant::now();
        let w0 = Utc::now();
        let mut tracker = EscapedProcessTracker::new(950, w0 - chrono::Duration::hours(1));
        let mut snap = ConnectionWatchSnapshot::default();
        snap.connections.insert(
            "c1".into(),
            ConnectionActivity::Idle {
                last_turn_completed_at: Some(w0 - chrono::Duration::seconds(180)),
            },
        );

        // Baseline (i=0) + 19 hot 30s intervals (9.5 min) -> not stopped yet.
        for i in 0..=STRIKES_REQUIRED as u64 {
            let s = [sample(75830, 100, "ardia", i * 900)]; // 3% CPU per 30s
            let out = tracker.step(
                &s,
                &snap,
                t0 + Duration::from_secs(i * 30),
                w0 + chrono::Duration::seconds((i * 30) as i64),
                |_| details("/usr/local/bin/ardia", &["ardia", "daemon"], "c1", Some(950), false),
                |_| true,
            );
            if i < STRIKES_REQUIRED as u64 {
                assert!(out.stop.is_empty(), "must wait full 10 min before stopping (i={i})");
            } else {
                assert_eq!(out.stop.len(), 1);
                assert_eq!(out.stop[0].pid, 75830);
                assert_eq!(out.stop[0].runaway, KnownRunaway::ArdiaDaemon);
                assert_eq!(out.stop[0].reason, ReapReason::LiveConnectionIdle);
            }
        }
    }

    #[test]
    fn shared_daemon_never_stopped_while_any_other_session_is_busy() {
        let t0 = Instant::now();
        let w0 = Utc::now();
        let mut tracker = EscapedProcessTracker::new(950, w0 - chrono::Duration::hours(1));
        let mut snap = ConnectionWatchSnapshot::default();
        // Originating session c1 is idle, but unrelated session c2 is busy.
        snap.connections.insert(
            "c1".into(),
            ConnectionActivity::Idle {
                last_turn_completed_at: Some(w0 - chrono::Duration::hours(1)),
            },
        );
        snap.connections
            .insert("c2".into(), ConnectionActivity::Busy);

        for i in 0..=(STRIKES_REQUIRED as u64 + 5) {
            let s = [sample(75830, 100, "ardia", i * 1_500)];
            let out = tracker.step(
                &s,
                &snap,
                t0 + Duration::from_secs(i * 30),
                w0 + chrono::Duration::seconds((i * 30) as i64),
                |_| details("/usr/local/bin/ardia", &["ardia", "daemon"], "c1", Some(950), false),
                |_| true,
            );
            assert!(
                out.stop.is_empty(),
                "shared daemon must never stop while another session is busy"
            );
        }
    }

    #[test]
    fn non_allowlisted_service_is_log_only_once_and_never_stopped() {
        let t0 = Instant::now();
        let w0 = Utc::now();
        let mut tracker = EscapedProcessTracker::new(950, w0 - chrono::Duration::hours(1));
        let mut snap = ConnectionWatchSnapshot::default();
        snap.connections.insert(
            "c1".into(),
            ConnectionActivity::Idle {
                last_turn_completed_at: Some(w0 - chrono::Duration::hours(1)),
            },
        );

        let mut logged_count = 0;
        for i in 0..=(STRIKES_REQUIRED as u64 * 2 + 2) {
            let s = [sample(11920, 77, "cloud-sql-proxy", i * 1_500)];
            let out = tracker.step(
                &s,
                &snap,
                t0 + Duration::from_secs(i * 30),
                w0 + chrono::Duration::seconds((i * 30) as i64),
                |_| {
                    details(
                        "/opt/homebrew/bin/cloud-sql-proxy",
                        &["cloud-sql-proxy", "legalix-sources-prod"],
                        "c1",
                        Some(950),
                        false,
                    )
                },
                |_| true,
            );
            assert!(out.stop.is_empty(), "non-allowlisted service must never be stopped");
            logged_count += out.log_only.len();
        }
        assert_eq!(logged_count, 1, "log-only report fires at most once per process");
    }

    #[test]
    fn restart_dead_owner_respects_restart_grace_before_strikes_accrue() {
        let t0 = Instant::now();
        let w0 = Utc::now();
        // New codeg process just started at w0.
        let mut tracker = EscapedProcessTracker::new(950, w0);
        let snap = ConnectionWatchSnapshot::default();

        // First 20 intervals (0..=19 → 0s..570s) are all inside RESTART_GRACE (600s),
        // so strikes cannot even begin accruing until 600s elapsed.
        for i in 0..=25u64 {
            let s = [sample(888, 10, "bun", i * 5_000)];
            let out = tracker.step(
                &s,
                &snap,
                t0 + Duration::from_secs(i * 30),
                w0 + chrono::Duration::seconds((i * 30) as i64),
                |_| {
                    details(
                        "/Users/u/.bun/bin/bun",
                        &["bun", "/Users/u/.claude/plugins/telegram/server.ts"],
                        "old-conn",
                        Some(400), // dead previous codeg PID
                        false,
                    )
                },
                |_| false,
            );
            assert!(
                out.stop.is_empty(),
                "must not stop right after codeg restart (i={i})"
            );
        }

        // Continue through strike 20 after RESTART_GRACE (i=20 was strike 1 -> i=39 is strike 20).
        let mut stopped = Vec::new();
        for i in 26..=39u64 {
            let s = [sample(888, 10, "bun", i * 5_000)];
            let out = tracker.step(
                &s,
                &snap,
                t0 + Duration::from_secs(i * 30),
                w0 + chrono::Duration::seconds((i * 30) as i64),
                |_| {
                    details(
                        "/Users/u/.bun/bin/bun",
                        &["bun", "/Users/u/.claude/plugins/telegram/server.ts"],
                        "old-conn",
                        Some(400),
                        false,
                    )
                },
                |_| false,
            );
            stopped.extend(out.stop);
        }
        assert_eq!(stopped.len(), 1);
        assert_eq!(stopped[0].reason, ReapReason::OwnerProcessGone);
        assert_eq!(stopped[0].runaway, KnownRunaway::ClaudeTelegramBunPlugin);
    }

    #[test]
    fn disconnected_connection_detected_without_retired_map() {
        let t0 = Instant::now();
        let w0 = Utc::now();
        let mut tracker = EscapedProcessTracker::new(950, w0 - chrono::Duration::hours(1));
        // Connection "c-crashed" is absent from `snapshot.connections`, owned by my_pid 950.
        let snap = ConnectionWatchSnapshot::default();

        // i=0 baseline; i=1 first sees gone (grace starts at +30s); i=2 at +60s (< 60s grace);
        // i=3 at +90s (60s elapsed -> strike 1); i=22 -> strike 20 -> stopped.
        let mut stopped = Vec::new();
        for i in 0..=22u64 {
            let s = [sample(9001, 55, "agent-browser", i * 2_000)];
            let out = tracker.step(
                &s,
                &snap,
                t0 + Duration::from_secs(i * 30),
                w0 + chrono::Duration::seconds((i * 30) as i64),
                |_| {
                    details(
                        "/opt/homebrew/bin/agent-browser",
                        &["agent-browser", "daemon"],
                        "c-crashed",
                        Some(950),
                        false,
                    )
                },
                |_| true,
            );
            if i < 22 {
                assert!(out.stop.is_empty(), "too early at i={i}");
            }
            stopped.extend(out.stop);
        }
        assert_eq!(stopped.len(), 1);
        assert_eq!(stopped[0].reason, ReapReason::ConnectionDisconnected);
        assert_eq!(stopped[0].runaway, KnownRunaway::AgentBrowserDaemon);
    }

    #[test]
    fn app_bundle_and_pid_reuse_are_safe() {
        let t0 = Instant::now();
        let w0 = Utc::now();
        let mut tracker = EscapedProcessTracker::new(950, w0 - chrono::Duration::hours(1));
        let snap = ConnectionWatchSnapshot::default();

        for i in 0..=25u64 {
            let s = [sample(777, 10, "Xcode", i * 10_000)];
            let out = tracker.step(
                &s,
                &snap,
                t0 + Duration::from_secs(i * 30),
                w0 + chrono::Duration::seconds((i * 30) as i64),
                |_| {
                    details(
                        "/Applications/Xcode.app/Contents/MacOS/Xcode",
                        &["/Applications/Xcode.app/Contents/MacOS/Xcode"],
                        "c-gone",
                        Some(950),
                        false,
                    )
                },
                |_| true,
            );
            assert!(out.stop.is_empty());
            assert!(out.log_only.is_empty());
        }
    }
}
