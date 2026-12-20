//! Self-cleanup watchdog for `codeg-mcp`.
//!
//! On Windows, child processes don't die with their parent automatically.
//! On Unix the kernel closes the inherited pipe ends so `stdin` reads EOF
//! and the loop exits — usually. In both worlds a misbehaving intermediate
//! (agent CLI that hangs, parent codeg crash that orphans the agent) can
//! leave `codeg-mcp` running forever, holding open the binary file and a
//! companion connection that no one will ever read from.
//!
//! When the parent codeg / codeg-server passes `--parent-pid <pid>` on
//! the command line, `codeg-mcp` spawns this watchdog. On macOS it registers a
//! `kqueue` `EVFILT_PROC` / `NOTE_EXIT` filter wrapped in Tokio's `AsyncFd`
//! (zero wakeups while the parent stays alive, immediate notification on exit),
//! falling back to periodic polling if registration fails; other platforms poll
//! the OS every couple of seconds and tear down the process once the parent
//! exits.
//!
//! The check is intentionally not exposed as a long-lived handle — there
//! is no graceful "stop watching" path because the only outcome is
//! `process::exit`.
//!
//! Backward compatibility: the `--parent-pid` flag is optional. Older
//! parents that don't pass it get today's behavior (no watchdog).

use std::time::Duration;

/// Default polling cadence. Fast enough that a stale `codeg-mcp.exe`
/// releases its file handle well before a follow-up install retry, slow
/// enough that the poll cost is invisible.
pub const DEFAULT_POLL_INTERVAL: Duration = Duration::from_secs(2);

/// Return `true` if a process with `pid` is currently alive (running, not
/// a zombie awaiting reap on Unix; not exited on Windows).
///
/// Best-effort: any unexpected OS error is treated as "alive" so a
/// permission glitch can't cause the watchdog to kill `codeg-mcp` while
/// the parent is in fact still running.
pub fn parent_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        unix_parent_alive(pid)
    }
    #[cfg(windows)]
    {
        windows_parent_alive(pid)
    }
}

#[cfg(unix)]
fn unix_parent_alive(pid: u32) -> bool {
    // `kill(pid, 0)` is the POSIX existence probe — no signal is sent, the
    // kernel just validates the target. Result == 0 means alive; ESRCH
    // means gone; EPERM means alive but inaccessible (treat as alive).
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

#[cfg(windows)]
fn windows_parent_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    if pid == 0 {
        return false;
    }
    // PROCESS_QUERY_LIMITED_INFORMATION is the lightest right that still
    // works on Vista+ even for processes owned by other integrity levels;
    // it's enough for OpenProcess + GetExitCodeProcess.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        // The most common reason is ERROR_INVALID_PARAMETER (PID is gone).
        // ERROR_ACCESS_DENIED is theoretically possible but would not occur
        // for a child watching its own parent in the same session.
        return false;
    }
    let mut code: u32 = 0;
    let read_ok = unsafe { GetExitCodeProcess(handle, &mut code as *mut u32) };
    unsafe {
        let _ = CloseHandle(handle);
    }
    // STILL_ACTIVE (259) is what Windows returns while a process is running.
    // A process that happened to exit with code 259 will be misreported as
    // alive for one extra poll — harmless for our purpose.
    read_ok != 0 && code == STILL_ACTIVE as u32
}

/// Long-running task: wait until `pid` no longer exists, then return.
/// The caller is expected to terminate the process at that point — this
/// function itself does not call `process::exit` so it stays testable.
pub async fn wait_for_parent_exit(pid: u32, interval: Duration) {
    if pid == 0 {
        return;
    }
    #[cfg(target_os = "macos")]
    {
        if kqueue_wait_for_exit(pid).await {
            return;
        }
    }
    loop {
        if !parent_alive(pid) {
            return;
        }
        tokio::time::sleep(interval).await;
    }
}

/// Result of registering a macOS `kqueue` `EVFILT_PROC`/`NOTE_EXIT` watch.
#[cfg(target_os = "macos")]
enum KqueueAttach {
    /// Watching `pid` via this `kqueue` descriptor.
    Watching(std::os::fd::OwnedFd),
    /// Parent already exited (`ESRCH`) before we could attach.
    AlreadyGone,
    /// `kqueue` setup failed for another reason; caller should fall back to polling.
    Fallback,
}

/// Synchronously open a `kqueue` and register `EVFILT_PROC`/`NOTE_EXIT` for
/// `pid`. Kept out of the `async fn` so `libc::kevent` (which holds a raw
/// `*mut c_void` `udata` field and is `!Send`) never lives across an `.await`.
#[cfg(target_os = "macos")]
fn register_kqueue_proc_exit(pid: u32) -> KqueueAttach {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let raw_kq = unsafe { libc::kqueue() };
    if raw_kq < 0 {
        return KqueueAttach::Fallback;
    }
    // SAFETY: `raw_kq` is a freshly created valid kqueue descriptor.
    let kq = unsafe { OwnedFd::from_raw_fd(raw_kq) };
    // Prevent child processes (if any) from inheriting the kqueue descriptor.
    unsafe {
        let _ = libc::fcntl(kq.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC);
    }

    let change = libc::kevent {
        ident: pid as libc::uintptr_t,
        filter: libc::EVFILT_PROC,
        flags: libc::EV_ADD | libc::EV_ENABLE | libc::EV_ONESHOT,
        fflags: libc::NOTE_EXIT,
        data: 0,
        udata: std::ptr::null_mut(),
    };
    let rc = unsafe {
        libc::kevent(
            kq.as_raw_fd(),
            &change,
            1,
            std::ptr::null_mut(),
            0,
            std::ptr::null(),
        )
    };
    if rc < 0 {
        if matches!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(e) if e == libc::ESRCH
        ) {
            return KqueueAttach::AlreadyGone;
        }
        return KqueueAttach::Fallback;
    }
    KqueueAttach::Watching(kq)
}

/// Non-blocking drain of one event from `kq_fd`, returning `true` if
/// `EVFILT_PROC`/`NOTE_EXIT` fired.
#[cfg(target_os = "macos")]
fn poll_kqueue_proc_exit(kq_fd: std::os::fd::RawFd) -> bool {
    let mut out = libc::kevent {
        ident: 0,
        filter: 0,
        flags: 0,
        fflags: 0,
        data: 0,
        udata: std::ptr::null_mut(),
    };
    let zero = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    let n = unsafe {
        libc::kevent(
            kq_fd,
            std::ptr::null(),
            0,
            &mut out,
            1,
            &zero,
        )
    };
    n > 0 && out.filter == libc::EVFILT_PROC && (out.fflags & libc::NOTE_EXIT) != 0
}

/// Zero-wakeup macOS parent-exit wait using `kqueue` (`EVFILT_PROC` /
/// `NOTE_EXIT`) registered with Tokio's `AsyncFd`. Returns `true` once the
/// parent has exited (or was already gone), or `false` if kqueue setup could
/// not monitor `pid` so the caller should fall back to polling.
#[cfg(target_os = "macos")]
async fn kqueue_wait_for_exit(pid: u32) -> bool {
    use std::os::fd::AsRawFd;
    use tokio::io::unix::AsyncFd;
    use tokio::io::Interest;

    let kq = match register_kqueue_proc_exit(pid) {
        KqueueAttach::Watching(kq) => kq,
        KqueueAttach::AlreadyGone => return true,
        KqueueAttach::Fallback => return false,
    };

    let Ok(async_fd) = AsyncFd::with_interest(kq, Interest::READABLE) else {
        return false;
    };

    loop {
        let Ok(mut guard) = async_fd.readable().await else {
            return !parent_alive(pid);
        };
        if poll_kqueue_proc_exit(async_fd.as_raw_fd()) || !parent_alive(pid) {
            return true;
        }
        guard.clear_ready();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn own_pid_is_alive() {
        assert!(parent_alive(std::process::id()));
    }

    #[test]
    fn pid_zero_is_dead() {
        // Treated as "not a valid target" on every platform we support.
        assert!(!parent_alive(0));
    }

    #[test]
    fn obviously_missing_pid_is_dead() {
        // A PID that almost certainly doesn't exist on a freshly booted
        // host. Windows reuses PIDs aggressively, so we pick something
        // way out of the usual range; if this ever flakes we can swap to
        // spawning a child and reaping it.
        assert!(!parent_alive(0x7FFF_FFF0));
    }

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn watcher_returns_immediately_for_dead_pid() {
        // start_paused keeps tokio time deterministic — if the watcher
        // wrongly slept here, the test would hang because nothing advances
        // time, surfacing the regression rather than passing by accident.
        wait_for_parent_exit(0, Duration::from_secs(60)).await;
    }

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "current_thread")]
    async fn kqueue_watcher_wakes_promptly_on_child_exit() {
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("0.05")
            .spawn()
            .expect("spawn sleep");
        let pid = child.id();
        let reaper = std::thread::spawn(move || {
            let _ = child.wait();
        });
        // Use a 60s fallback interval so the test only passes fast if kqueue
        // delivers NOTE_EXIT rather than waiting on the polling loop.
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            wait_for_parent_exit(pid, Duration::from_secs(60)),
        )
        .await;
        let _ = reaper.join();
        assert!(result.is_ok(), "kqueue should detect child exit promptly");
    }
}
