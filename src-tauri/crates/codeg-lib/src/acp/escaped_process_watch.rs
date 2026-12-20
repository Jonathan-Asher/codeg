//! Watchdog for detached helper processes left behind by agent sessions.
//!
//! Each ACP agent runs in its own process group (`setpgid(0, 0)`), so normal
//! teardown signals the agent and every child that stayed in that group. Some
//! tools spawned by an agent detach into their own session / process group
//! (`setsid` / double-fork), reparent to PID 1, and outlive both the turn that
//! started them and the agent connection itself. When such a daemon continues
//! burning CPU after the turn is over, macOS attributes its energy to codeg
//! (inherited responsible-process identity) and battery drains indefinitely.
//!
//! Every agent launched by codeg receives `CODEG_CLI_CALLER=<connection_id>`
//! and `CODEG_OWNER_PID=<pid>` in its environment, which detached descendants
//! inherit. This watchdog inspects detached (`ppid == 1`) same-UID processes
//! on a slow cadence:
//!
//! 1. **Cheap first pass** — read each detached process's cumulative CPU time
//!    via native OS calls (no subprocess spawns) and compute its average CPU
//!    share since the previous sample, keyed by `(pid, start_stamp)` so PID
//!    reuse cannot alias history.
//! 2. **Targeted env check** — only for detached processes burning at least
//!    [`CPU_BURN_THRESHOLD_PERCENT`] of a core, read their environment for
//!    `CODEG_CLI_CALLER`, `CODEG_OWNER_PID`, and `CODEG_KEEP_ALIVE`.
//! 3. **Safe reaping** — never touch processes belonging to another live codeg
//!    instance, processes opting out via `CODEG_KEEP_ALIVE=1`, processes in a
//!    live agent's process group, or helpers of a connection that is busy
//!    (prompting, attaching, waiting on user input, or running tracked
//!    background work). Only once the owning connection has been idle past its
//!    grace window (or disconnected, or its owning codeg process exited) AND
//!    the helper sustains CPU burn across consecutive samples is it stopped
//!    (`SIGTERM`, then `SIGKILL` after a brief grace if it still matches its
//!    original start stamp).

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

/// Default scan cadence.
pub const WATCH_INTERVAL: Duration = Duration::from_secs(30);

/// Minimum average CPU share (percentage of a single core) across a sample
/// window for a detached helper to count as actively burning energy.
pub const CPU_BURN_THRESHOLD_PERCENT: f64 = 1.0;

/// Grace window after a live connection's turn completes before a burning
/// detached helper accrues strikes.
pub const TURN_IDLE_GRACE: Duration = Duration::from_secs(120);

/// Grace window after a connection disconnects before a burning detached
/// helper accrues strikes.
pub const DISCONNECTED_GRACE: Duration = Duration::from_secs(30);

/// Extended grace window for build, test, and deployment binaries so an
/// intentional detached build script is not interrupted mid-run.
pub const BUILD_TOOL_GRACE: Duration = Duration::from_secs(30 * 60);

/// Consecutive hot samples required for a live-but-idle connection.
pub const STRIKES_LIVE_IDLE: u32 = 3;

/// Consecutive hot samples required for a disconnected or orphaned connection.
pub const STRIKES_DISCONNECTED: u32 = 2;

/// Wait between `SIGTERM` and `SIGKILL` escalation when reaping a victim.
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

/// Codeg markers extracted from a candidate process's environment (Stage 2).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProcessEnvTags {
    pub caller_conn_id: Option<String>,
    pub owner_pid: Option<u32>,
    pub keep_alive: bool,
}

/// Connection activity classification as seen by the watchdog.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectionActivity {
    /// Connection is actively working (connecting, prompting, attaching,
    /// waiting on user input, or running tracked background work).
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
    /// Recently disconnected connections (`connection_id -> disconnected_at`).
    pub retired: HashMap<String, DateTime<Utc>>,
    /// PIDs (and process group leaders) of live or draining agent children.
    pub protected_pids: HashSet<u32>,
}

/// Why a detached process was selected for termination.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReapReason {
    /// Owning connection is still open, but its turn finished past grace.
    LiveConnectionIdle,
    /// Owning connection has disconnected.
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

/// A detached helper that crossed its sustained-CPU and grace thresholds.
#[derive(Debug, Clone, PartialEq)]
pub struct ReapCandidate {
    pub pid: u32,
    pub start_stamp: u64,
    pub comm: String,
    pub connection_id: String,
    pub cpu_percent: f64,
    pub reason: ReapReason,
}

#[derive(Debug, Clone)]
struct TrackedProcess {
    last_cpu_ns: u64,
    last_seen: Instant,
    /// Cached environment tags so we don't re-read `KERN_PROCARGS2` /
    /// `/proc/<pid>/environ` on every hot tick for the same process.
    env_tags: Option<Option<ProcessEnvTags>>,
    strikes: u32,
}

/// Pure, testable decision tracker for escaped detached processes.
pub struct EscapedProcessTracker {
    my_pid: u32,
    tracked: HashMap<ProcessKey, TrackedProcess>,
    /// When a live connection with no recorded `last_turn_completed_at` was
    /// first observed idle.
    conn_idle_since: HashMap<String, DateTime<Utc>>,
}

impl EscapedProcessTracker {
    pub fn new(my_pid: u32) -> Self {
        Self {
            my_pid,
            tracked: HashMap::new(),
            conn_idle_since: HashMap::new(),
        }
    }

    /// Evaluate one scan pass.
    ///
    /// - `samples`: Stage 1 detached same-UID process snapshots.
    /// - `snapshot`: current `ConnectionManager` activity state.
    /// - `now_mono`: monotonic timestamp for CPU delta computation.
    /// - `now_wall`: wall-clock timestamp for grace comparisons.
    /// - `read_env`: Stage 2 callback invoked only when a process is burning
    ///   CPU and its env has not yet been cached.
    /// - `pid_alive`: liveness check for foreign `CODEG_OWNER_PID` values.
    pub fn step(
        &mut self,
        samples: &[DetachedProcessSample],
        snapshot: &ConnectionWatchSnapshot,
        now_mono: Instant,
        now_wall: DateTime<Utc>,
        mut read_env: impl FnMut(u32) -> Option<ProcessEnvTags>,
        mut pid_alive: impl FnMut(u32) -> bool,
    ) -> Vec<ReapCandidate> {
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

        let mut victims = Vec::new();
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
                        env_tags: None,
                        strikes: 0,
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

            // Stage 2: lazily inspect env once a detached process is burning.
            if prev.env_tags.is_none() {
                prev.env_tags = Some(read_env(sample.pid));
            }
            let Some(Some(tags)) = prev.env_tags.as_ref() else {
                prev.strikes = 0;
                continue;
            };
            if tags.keep_alive {
                prev.strikes = 0;
                continue;
            }
            let Some(conn_id) = tags.caller_conn_id.as_deref() else {
                prev.strikes = 0;
                continue;
            };

            // Ownership check against `CODEG_OWNER_PID`.
            let owned_by_dead_codeg = match tags.owner_pid {
                Some(owner) if owner == self.my_pid => false,
                Some(owner) => {
                    if pid_alive(owner) {
                        // Belongs to another live codeg instance.
                        prev.strikes = 0;
                        continue;
                    }
                    true
                }
                None => false,
            };

            let build_tool = is_build_or_deploy_comm(&sample.comm);
            let decision = if owned_by_dead_codeg {
                Some((
                    ReapReason::OwnerProcessGone,
                    if build_tool {
                        BUILD_TOOL_GRACE
                    } else {
                        Duration::ZERO
                    },
                    STRIKES_DISCONNECTED,
                    None::<DateTime<Utc>>,
                ))
            } else if let Some(activity) = snapshot.connections.get(conn_id) {
                match activity {
                    ConnectionActivity::Busy => None,
                    ConnectionActivity::Idle {
                        last_turn_completed_at,
                    } => {
                        let since = (*last_turn_completed_at)
                            .or_else(|| self.conn_idle_since.get(conn_id).copied())
                            .unwrap_or(now_wall);
                        let grace = if build_tool {
                            BUILD_TOOL_GRACE
                        } else {
                            TURN_IDLE_GRACE
                        };
                        Some((
                            ReapReason::LiveConnectionIdle,
                            grace,
                            STRIKES_LIVE_IDLE,
                            Some(since),
                        ))
                    }
                }
            } else if let Some(disconnected_at) = snapshot.retired.get(conn_id).copied() {
                let grace = if build_tool {
                    BUILD_TOOL_GRACE
                } else {
                    DISCONNECTED_GRACE
                };
                Some((
                    ReapReason::ConnectionDisconnected,
                    grace,
                    STRIKES_DISCONNECTED,
                    Some(disconnected_at),
                ))
            } else {
                // Unknown connection id without a dead owner pid: could belong
                // to another codeg build without `CODEG_OWNER_PID`. Do not
                // touch it.
                None
            };

            let Some((reason, grace, required_strikes, idle_since)) = decision else {
                prev.strikes = 0;
                continue;
            };

            if let Some(since) = idle_since {
                let elapsed = now_wall
                    .signed_duration_since(since)
                    .to_std()
                    .unwrap_or(Duration::ZERO);
                if elapsed < grace {
                    prev.strikes = 0;
                    continue;
                }
            }

            prev.strikes = prev.strikes.saturating_add(1);
            if prev.strikes >= required_strikes {
                prev.strikes = 0;
                victims.push(ReapCandidate {
                    pid: sample.pid,
                    start_stamp: sample.start_stamp,
                    comm: sample.comm.clone(),
                    connection_id: conn_id.to_string(),
                    cpu_percent,
                    reason,
                });
            }
        }

        victims
    }
}

/// Conservative set of build, test, compiler, and deploy tool names that get
/// an extended grace period (`BUILD_TOOL_GRACE`) so an intentional detached
/// build or release script is not interrupted.
fn is_build_or_deploy_comm(comm: &str) -> bool {
    let base = comm
        .rsplit('/')
        .next()
        .unwrap_or(comm)
        .trim()
        .to_ascii_lowercase();
    matches!(
        base.as_str(),
        "cargo"
            | "rustc"
            | "cc"
            | "clang"
            | "clang++"
            | "gcc"
            | "g++"
            | "ld"
            | "lld"
            | "make"
            | "gmake"
            | "ninja"
            | "cmake"
            | "xcodebuild"
            | "swiftc"
            | "swift-frontend"
            | "codesign"
            | "pkgbuild"
            | "productbuild"
            | "hdiutil"
            | "tsc"
            | "esbuild"
            | "next"
            | "vitest"
            | "jest"
            | "pytest"
            | "docker"
            | "ssh"
            | "scp"
            | "rsync"
            | "git"
    )
}

fn is_truthy_env(val: &str) -> bool {
    matches!(
        val.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

/// Extract codeg environment tags from a NUL-separated `KEY=VALUE` sequence
/// (such as Linux `/proc/<pid>/environ` or the env tail of macOS
/// `KERN_PROCARGS2`).
pub(crate) fn parse_nul_environ(bytes: &[u8]) -> ProcessEnvTags {
    let mut tags = ProcessEnvTags::default();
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
                    tags.caller_conn_id = Some(s.to_string());
                }
            }
        } else if key == OWNER_PID_ENV.as_bytes() {
            if let Ok(s) = std::str::from_utf8(val) {
                if let Ok(pid) = s.trim().parse::<u32>() {
                    if pid > 0 {
                        tags.owner_pid = Some(pid);
                    }
                }
            }
        } else if key == KEEP_ALIVE_ENV.as_bytes() {
            if let Ok(s) = std::str::from_utf8(val) {
                tags.keep_alive = is_truthy_env(s);
            }
        }
    }
    tags
}

/// Parse the environment section from a macOS `sysctl(CTL_KERN, KERN_PROCARGS2)`
/// buffer:
/// `[argc: i32][exec_path\0][\0 padding][argv[0]\0 .. argv[argc-1]\0][envp...]`.
pub(crate) fn parse_kern_procargs2_env(buf: &[u8]) -> Option<ProcessEnvTags> {
    if buf.len() < 4 {
        return None;
    }
    let argc = i32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]);
    if argc < 0 {
        return None;
    }
    let mut pos = 4usize;

    // Skip exec_path up to its terminating NUL.
    while pos < buf.len() && buf[pos] != 0 {
        pos += 1;
    }
    // Skip NUL padding between exec_path and argv[0].
    while pos < buf.len() && buf[pos] == 0 {
        pos += 1;
    }

    // Skip `argc` NUL-terminated argv strings.
    for _ in 0..argc {
        if pos >= buf.len() {
            return None;
        }
        while pos < buf.len() && buf[pos] != 0 {
            pos += 1;
        }
        if pos < buf.len() {
            pos += 1;
        }
    }
    // Skip any extra NULs before envp[0].
    while pos < buf.len() && buf[pos] == 0 {
        pos += 1;
    }
    if pos >= buf.len() {
        return Some(ProcessEnvTags::default());
    }
    // Environment entries terminate at the first empty NUL-terminated string
    // (two consecutive NUL bytes) or end of buffer.
    let tail = &buf[pos..];
    let end = tail
        .windows(2)
        .position(|w| w == [0, 0])
        .map_or(tail.len(), |i| i + 1);
    Some(parse_nul_environ(&tail[..end]))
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
        // Query required buffer size for ppid == 1 processes.
        let bytes_needed = unsafe { libc::proc_listpids(PROC_PPID_ONLY, 1, std::ptr::null_mut(), 0) };
        if bytes_needed <= 0 {
            return Vec::new();
        }
        let pid_size = std::mem::size_of::<libc::pid_t>();
        // Leave headroom for processes spawned between size probe and fill.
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

    pub fn read_process_env(pid: u32) -> Option<ProcessEnvTags> {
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
        parse_kern_procargs2_env(&buf)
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

    pub fn stop_victim(victim: &ReapCandidate) {
        if crate::computer::procinfo::process_start(victim.pid) != Some(victim.start_stamp) {
            return;
        }
        let term_cfg = kill_tree::Config {
            signal: "SIGTERM".to_string(),
            ..Default::default()
        };
        let _ = crate::process_tree::blocking::kill_tree_with_config(victim.pid, &term_cfg);
        let deadline = Instant::now() + SIGTERM_GRACE;
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
            if crate::computer::procinfo::process_start(victim.pid) != Some(victim.start_stamp) {
                return;
            }
        }
        if crate::computer::procinfo::process_start(victim.pid) == Some(victim.start_stamp) {
            let kill_cfg = kill_tree::Config {
                signal: "SIGKILL".to_string(),
                ..Default::default()
            };
            let _ = crate::process_tree::blocking::kill_tree_with_config(victim.pid, &kill_cfg);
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
        // After `)`: 0=state(3), 1=ppid(4), 2=pgrp(5), ..., 11=utime(14), 12=stime(15), ..., 19=starttime(22).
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

    pub fn read_process_env(pid: u32) -> Option<ProcessEnvTags> {
        let bytes = std::fs::read(format!("/proc/{pid}/environ")).ok()?;
        Some(parse_nul_environ(&bytes))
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

    pub fn stop_victim(victim: &ReapCandidate) {
        if crate::computer::procinfo::process_start(victim.pid) != Some(victim.start_stamp) {
            return;
        }
        let term_cfg = kill_tree::Config {
            signal: "SIGTERM".to_string(),
            ..Default::default()
        };
        let _ = crate::process_tree::blocking::kill_tree_with_config(victim.pid, &term_cfg);
        let deadline = Instant::now() + SIGTERM_GRACE;
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
            if crate::computer::procinfo::process_start(victim.pid) != Some(victim.start_stamp) {
                return;
            }
        }
        if crate::computer::procinfo::process_start(victim.pid) == Some(victim.start_stamp) {
            let kill_cfg = kill_tree::Config {
                signal: "SIGKILL".to_string(),
                ..Default::default()
            };
            let _ = crate::process_tree::blocking::kill_tree_with_config(victim.pid, &kill_cfg);
        }
    }
}

/// Long-running watchdog task for detached escaped agent helpers.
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
        let mut tracker = EscapedProcessTracker::new(std::process::id());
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
            let victims = tracker.step(
                &samples,
                &snapshot,
                now_mono,
                now_wall,
                platform::read_process_env,
                platform::pid_alive,
            );
            for victim in victims {
                tracing::warn!(
                    pid = victim.pid,
                    comm = %victim.comm,
                    connection_id = %victim.connection_id,
                    cpu_percent = format!("{:.1}", victim.cpu_percent),
                    reason = victim.reason.as_str(),
                    "[ACP] stopping escaped detached helper burning CPU after turn ended"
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

    fn tags(conn: &str, owner: Option<u32>, keep_alive: bool) -> Option<ProcessEnvTags> {
        Some(ProcessEnvTags {
            caller_conn_id: Some(conn.to_string()),
            owner_pid: owner,
            keep_alive,
        })
    }

    #[test]
    fn parse_kern_procargs2_extracts_codeg_markers() {
        let mut buf = Vec::new();
        // argc = 2
        buf.extend_from_slice(&2i32.to_ne_bytes());
        // exec_path + NUL padding
        buf.extend_from_slice(b"/usr/local/bin/ardia\0\0\0");
        // argv[0], argv[1]
        buf.extend_from_slice(b"ardia\0daemon\0");
        // envp
        buf.extend_from_slice(b"PATH=/usr/bin\0");
        buf.extend_from_slice(b"CODEG_CLI_CALLER=conn-42\0");
        buf.extend_from_slice(b"CODEG_OWNER_PID=950\0");
        buf.extend_from_slice(b"OTHER=1\0\0");

        let parsed = parse_kern_procargs2_env(&buf).expect("parsed");
        assert_eq!(parsed.caller_conn_id.as_deref(), Some("conn-42"));
        assert_eq!(parsed.owner_pid, Some(950));
        assert!(!parsed.keep_alive);
    }

    #[test]
    fn parse_kern_procargs2_handles_keep_alive_and_truncation() {
        assert_eq!(parse_kern_procargs2_env(&[0, 1]), None);

        let mut buf = Vec::new();
        buf.extend_from_slice(&1i32.to_ne_bytes());
        buf.extend_from_slice(b"/bin/tool\0");
        buf.extend_from_slice(b"tool\0");
        buf.extend_from_slice(b"CODEG_CLI_CALLER=conn-1\0CODEG_KEEP_ALIVE=1\0\0");
        let parsed = parse_kern_procargs2_env(&buf).expect("parsed");
        assert!(parsed.keep_alive);
        assert_eq!(parsed.caller_conn_id.as_deref(), Some("conn-1"));
    }

    #[test]
    fn burning_helper_on_busy_connection_is_never_reaped() {
        let mut tracker = EscapedProcessTracker::new(950);
        let t0 = Instant::now();
        let w0 = Utc::now();
        let mut snap = ConnectionWatchSnapshot::default();
        snap.connections
            .insert("c1".into(), ConnectionActivity::Busy);

        for i in 0..6u64 {
            let s = [sample(75830, 100, "ardia", i * 1_500)]; // 5% CPU per 30s
            let victims = tracker.step(
                &s,
                &snap,
                t0 + Duration::from_secs(i * 30),
                w0 + chrono::Duration::seconds((i * 30) as i64),
                |_| tags("c1", Some(950), false),
                |_| true,
            );
            assert!(victims.is_empty(), "must never reap while turn is busy");
        }
    }

    #[test]
    fn burning_helper_on_idle_connection_reaped_after_grace_and_strikes() {
        let mut tracker = EscapedProcessTracker::new(950);
        let t0 = Instant::now();
        let w0 = Utc::now();
        let mut snap = ConnectionWatchSnapshot::default();
        // Turn ended 3 minutes before t0 (already past TURN_IDLE_GRACE).
        snap.connections.insert(
            "c1".into(),
            ConnectionActivity::Idle {
                last_turn_completed_at: Some(w0 - chrono::Duration::seconds(180)),
            },
        );

        let mut reaped = Vec::new();
        for i in 0..4u64 {
            // 900 ms CPU per 30 s = 3.0% CPU.
            let s = [sample(75830, 100, "ardia", i * 900)];
            reaped = tracker.step(
                &s,
                &snap,
                t0 + Duration::from_secs(i * 30),
                w0 + chrono::Duration::seconds((i * 30) as i64),
                |_| tags("c1", Some(950), false),
                |_| true,
            );
            if i < 3 {
                assert!(reaped.is_empty(), "needs 3 hot intervals after baseline");
            }
        }
        assert_eq!(reaped.len(), 1);
        assert_eq!(reaped[0].pid, 75830);
        assert_eq!(reaped[0].reason, ReapReason::LiveConnectionIdle);
    }

    #[test]
    fn brief_cpu_burst_then_idle_resets_strikes() {
        let mut tracker = EscapedProcessTracker::new(950);
        let t0 = Instant::now();
        let w0 = Utc::now();
        let mut snap = ConnectionWatchSnapshot::default();
        snap.connections.insert(
            "c1".into(),
            ConnectionActivity::Idle {
                last_turn_completed_at: Some(w0 - chrono::Duration::seconds(300)),
            },
        );

        // Baseline, hot #1, hot #2, then idle (0 ms delta), then hot #1 again.
        let cpu_ms = [0, 1000, 2000, 2000, 3000];
        for (i, &ms) in cpu_ms.iter().enumerate() {
            let s = [sample(75830, 100, "ardia", ms)];
            let victims = tracker.step(
                &s,
                &snap,
                t0 + Duration::from_secs(i as u64 * 30),
                w0 + chrono::Duration::seconds(i as i64 * 30),
                |_| tags("c1", Some(950), false),
                |_| true,
            );
            assert!(victims.is_empty());
        }
    }

    #[test]
    fn disconnected_connection_reaped_after_two_hot_intervals() {
        let mut tracker = EscapedProcessTracker::new(950);
        let t0 = Instant::now();
        let w0 = Utc::now();
        let mut snap = ConnectionWatchSnapshot::default();
        snap.retired
            .insert("c-old".into(), w0 - chrono::Duration::seconds(60));

        let mut victims = Vec::new();
        for i in 0..3u64 {
            let s = [sample(8888, 42, "bun", i * 5_000)];
            victims = tracker.step(
                &s,
                &snap,
                t0 + Duration::from_secs(i * 30),
                w0 + chrono::Duration::seconds((i * 30) as i64),
                |_| tags("c-old", Some(950), false),
                |_| true,
            );
        }
        assert_eq!(victims.len(), 1);
        assert_eq!(victims[0].reason, ReapReason::ConnectionDisconnected);
    }

    #[test]
    fn foreign_live_codeg_owner_is_untouched_but_dead_owner_is_reaped() {
        let mut tracker = EscapedProcessTracker::new(950);
        let t0 = Instant::now();
        let w0 = Utc::now();
        let snap = ConnectionWatchSnapshot::default();

        // Owner PID 400 is still alive -> untouched.
        for i in 0..4u64 {
            let s = [sample(777, 10, "ardia", i * 1_500)];
            let victims = tracker.step(
                &s,
                &snap,
                t0 + Duration::from_secs(i * 30),
                w0 + chrono::Duration::seconds((i * 30) as i64),
                |_| tags("other-conn", Some(400), false),
                |pid| pid == 400,
            );
            assert!(victims.is_empty());
        }

        // Owner PID 400 exited -> reaped on the 2nd hot interval (i=4 -> strike 1, i=5 -> strike 2).
        let mut victims = Vec::new();
        for i in 4..6u64 {
            let s = [sample(777, 10, "ardia", i * 1_500)];
            victims = tracker.step(
                &s,
                &snap,
                t0 + Duration::from_secs(i * 30),
                w0 + chrono::Duration::seconds((i * 30) as i64),
                |_| tags("other-conn", Some(400), false),
                |_| false,
            );
            if i == 4 {
                assert!(victims.is_empty());
            }
        }
        assert_eq!(victims.len(), 1);
        assert_eq!(victims[0].reason, ReapReason::OwnerProcessGone);
    }

    #[test]
    fn keep_alive_and_build_tools_are_respected() {
        let mut tracker = EscapedProcessTracker::new(950);
        let t0 = Instant::now();
        let w0 = Utc::now();
        let mut snap = ConnectionWatchSnapshot::default();
        snap.retired
            .insert("c-build".into(), w0 - chrono::Duration::seconds(300));

        // 5 minutes after disconnect: cargo is still inside BUILD_TOOL_GRACE (30 min).
        for i in 0..4u64 {
            let s = [
                sample(1001, 50, "cargo", i * 10_000),
                sample(1002, 51, "ardia", i * 10_000),
            ];
            let victims = tracker.step(
                &s,
                &snap,
                t0 + Duration::from_secs(i * 30),
                w0 + chrono::Duration::seconds((i * 30) as i64),
                |pid| tags("c-build", Some(950), pid == 1002),
                |_| true,
            );
            assert!(
                victims.is_empty(),
                "cargo under build grace and keep_alive=1 ardia must both survive"
            );
        }
    }

    #[test]
    fn pid_reuse_resets_history_and_strikes() {
        let mut tracker = EscapedProcessTracker::new(950);
        let t0 = Instant::now();
        let w0 = Utc::now();
        let mut snap = ConnectionWatchSnapshot::default();
        snap.retired
            .insert("c-old".into(), w0 - chrono::Duration::seconds(120));

        // Old process (start=100) accrues 1 strike.
        let _ = tracker.step(
            &[sample(500, 100, "ardia", 0)],
            &snap,
            t0,
            w0,
            |_| tags("c-old", Some(950), false),
            |_| true,
        );
        let _ = tracker.step(
            &[sample(500, 100, "ardia", 2_000)],
            &snap,
            t0 + Duration::from_secs(30),
            w0 + chrono::Duration::seconds(30),
            |_| tags("c-old", Some(950), false),
            |_| true,
        );
        // Same PID recycled with new start_stamp=200: must start fresh as baseline.
        let victims = tracker.step(
            &[sample(500, 200, "ardia", 5_000)],
            &snap,
            t0 + Duration::from_secs(60),
            w0 + chrono::Duration::seconds(60),
            |_| tags("c-old", Some(950), false),
            |_| true,
        );
        assert!(victims.is_empty());
    }
}
