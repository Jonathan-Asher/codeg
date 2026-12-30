//! The state of someone's work, in a few numbers: what the phone's widget shows
//! while nothing waits for the user.
//!
//! codeg doesn't know what counts as moving or done, so a program of the user's
//! says it. The setting names an executable file; none by default. It is run
//! with one argument, the file to write its JSON to ([`WorkStatus`]), and only
//! when a client asks and the last numbers are older than [`FRESH_FOR`]: no
//! timer, nothing runs while nobody looks. When it fails or takes long, the
//! last numbers are what the client gets, and `asOf` says how old they are.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use chrono::{DateTime, FixedOffset, NaiveDate};
use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use crate::app_error::AppCommandError;
use crate::db::service::app_metadata_service;

const KEY_SOURCE: &str = "work_status_source";

const FRESH_FOR: Duration = Duration::from_secs(10 * 60);
/// After a failure the program is left alone this long.
const RETRY_AFTER: Duration = Duration::from_secs(60);
/// The program is stopped after this long.
const RUN_FOR_AT_MOST: Duration = Duration::from_secs(60);
/// A client waits this long for new numbers, then takes the last ones; the run
/// goes on, for the next one who asks.
const ANSWER_WITHIN: Duration = Duration::from_secs(5);
const MAX_BYTES: u64 = 64 * 1024;
const MAX_SUBJECTS: usize = 40;
const MAX_DAYS: usize = 31;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkStatus {
    pub as_of: DateTime<FixedOffset>,
    /// Open, and touched lately.
    pub moving: u32,
    /// Open, and not touched for longer.
    pub stalled: u32,
    pub live_today: u32,
    #[serde(default)]
    pub live_week: u32,
    /// The last days, oldest first.
    #[serde(default)]
    pub live_per_day: Vec<LiveDay>,
    #[serde(default)]
    pub subjects: Vec<WorkSubject>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LiveDay {
    pub date: NaiveDate,
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkSubject {
    pub name: String,
    pub moving: u32,
    pub stalled: u32,
    #[serde(default)]
    pub live_today: u32,
    #[serde(default)]
    pub live_week: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WorkStatusAnswer {
    /// A program is set. Without one a client shows what it always did.
    pub configured: bool,
    /// None until the program has succeeded once.
    pub status: Option<WorkStatus>,
}

/// What the last run left behind, for one program.
#[derive(Default)]
struct Kept {
    source: PathBuf,
    status: Option<WorkStatus>,
    /// When it is worth running again.
    due: Option<Instant>,
}

/// Held for a whole run, so clients asking together share it.
static KEPT: OnceLock<Mutex<Kept>> = OnceLock::new();

fn kept() -> &'static Mutex<Kept> {
    KEPT.get_or_init(Mutex::default)
}

async fn source(conn: &DatabaseConnection) -> Option<PathBuf> {
    app_metadata_service::get_value(conn, KEY_SOURCE)
        .await
        .ok()
        .flatten()
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
}

/// Name the program, or none (`None` or blank).
pub async fn set_source(
    conn: &DatabaseConnection,
    path: Option<String>,
) -> Result<(), AppCommandError> {
    let path = path.unwrap_or_default().trim().to_string();
    if !path.is_empty() {
        let file = Path::new(&path);
        if !file.is_absolute() || !is_executable(file) {
            return Err(AppCommandError::invalid_input(format!(
                "{path} is not the full path of an executable file"
            )));
        }
    }
    app_metadata_service::upsert_value(conn, KEY_SOURCE, &path)
        .await
        .map_err(AppCommandError::from)
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_executable(path: &Path) -> bool {
    path.is_file()
}

/// The numbers, at most [`FRESH_FOR`] old if the program can say.
pub async fn answer(conn: &DatabaseConnection, data_dir: &Path) -> WorkStatusAnswer {
    let Some(source) = source(conn).await else {
        return WorkStatusAnswer {
            configured: false,
            status: None,
        };
    };
    let file = data_dir.join("work-status.json");
    let last = (source.clone(), file.clone());
    let run = tokio::spawn(async move { refreshed(kept(), &source, &file).await });
    let status = match tokio::time::timeout(ANSWER_WITHIN, run).await {
        Ok(Ok(status)) => status,
        // Still running, or it panicked: what the run before it wrote.
        _ => last_of(&last.0, &last.1),
    };
    WorkStatusAnswer {
        configured: true,
        status,
    }
}

async fn refreshed(kept: &Mutex<Kept>, source: &Path, file: &Path) -> Option<WorkStatus> {
    let mut kept = kept.lock().await;
    if kept.source != source {
        *kept = Kept {
            source: source.to_path_buf(),
            status: last_of(source, file),
            due: None,
        };
    }
    if kept.due.is_some_and(|due| Instant::now() < due) {
        return kept.status.clone();
    }
    match run(source, file).await {
        Ok(status) => {
            kept.status = Some(status);
            kept.due = Some(Instant::now() + FRESH_FOR);
        }
        Err(why) => {
            tracing::warn!("[work-status] {} failed: {why}", source.display());
            kept.due = Some(Instant::now() + RETRY_AFTER);
        }
    }
    kept.status.clone()
}

/// What this program last wrote, from before a restart too. The file beside it
/// names the program: another one's numbers are not shown.
fn last_of(source: &Path, file: &Path) -> Option<WorkStatus> {
    let by = std::fs::read_to_string(file.with_extension("source")).ok()?;
    if Path::new(&by) != source {
        return None;
    }
    read_status(file).ok()
}

async fn run(source: &Path, file: &Path) -> Result<WorkStatus, String> {
    let fresh = file.with_extension("new");
    let _ = tokio::fs::remove_file(&fresh).await;
    let mut command = crate::process::tokio_command(source);
    command
        .arg(&fresh)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(RUN_FOR_AT_MOST, command.output())
        .await
        .map_err(|_| format!("no answer in {} s", RUN_FOR_AT_MOST.as_secs()))?
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        let said = String::from_utf8_lossy(&output.stderr);
        let said = said.trim().lines().next_back().unwrap_or_default();
        return Err(format!(
            "{}: {}",
            output.status,
            said.chars().take(200).collect::<String>()
        ));
    }
    let status = read_status(&fresh)?;
    // Kept for after a restart; without it the numbers are only read again.
    let _ = tokio::fs::rename(&fresh, file).await;
    let _ = tokio::fs::write(
        file.with_extension("source"),
        source.to_string_lossy().as_bytes(),
    )
    .await;
    Ok(status)
}

fn read_status(file: &Path) -> Result<WorkStatus, String> {
    let size = std::fs::metadata(file).map_err(|e| e.to_string())?.len();
    if size > MAX_BYTES {
        return Err(format!("{size} bytes, more than {MAX_BYTES}"));
    }
    let text = std::fs::read_to_string(file).map_err(|e| e.to_string())?;
    let mut status: WorkStatus = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    status.subjects.truncate(MAX_SUBJECTS);
    let extra = status.live_per_day.len().saturating_sub(MAX_DAYS);
    status.live_per_day.drain(..extra);
    Ok(status)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::db::test_helpers::fresh_in_memory_db;

    const NUMBERS: &str = r#"{"asOf":"2026-12-30T23:31:29+02:00","moving":3,"stalled":5,"liveToday":2,"liveWeek":9,
        "livePerDay":[{"date":"2026-12-29","count":7},{"date":"2026-12-30","count":2}],
        "subjects":[{"name":"Beds","moving":3,"stalled":5,"liveToday":2,"liveWeek":9}]}"#;

    fn program(dir: &Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[tokio::test]
    async fn runs_once_for_many_and_keeps_the_last_numbers_through_a_failure() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("work-status.json");
        let runs = dir.path().join("runs");
        let ok = program(
            dir.path(),
            "ok.sh",
            &format!(
                "echo x >> {}\ncat > \"$1\" <<'E'\n{NUMBERS}\nE",
                runs.display()
            ),
        );
        let kept = Mutex::new(Kept::default());
        let (a, b) = tokio::join!(refreshed(&kept, &ok, &file), refreshed(&kept, &ok, &file));
        assert_eq!(a, b);
        let status = a.expect("the program wrote its numbers");
        assert_eq!(
            (status.moving, status.stalled, status.live_today),
            (3, 5, 2)
        );
        assert_eq!(status.subjects[0].name, "Beds");
        assert_eq!(std::fs::read_to_string(&runs).unwrap().lines().count(), 1);

        // Due again, and now it fails: the last numbers stay.
        std::fs::write(&ok, "#!/bin/sh\necho offline >&2\nexit 1\n").unwrap();
        kept.lock().await.due = None;
        assert_eq!(refreshed(&kept, &ok, &file).await.as_ref(), Some(&status));
        assert!(kept.lock().await.due.is_some(), "not asked again at once");

        // After a restart too, but not for another program.
        let restarted = Mutex::new(Kept::default());
        assert_eq!(refreshed(&restarted, &ok, &file).await, Some(status));
        let other = program(dir.path(), "other.sh", "exit 1");
        assert_eq!(refreshed(&restarted, &other, &file).await, None);
    }

    #[tokio::test]
    async fn numbers_it_cannot_read_are_a_failure() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("work-status.json");
        for body in [
            "echo '{\"moving\": 1}' > \"$1\"",
            "exit 0",
            "head -c 70000 /dev/zero > \"$1\"",
        ] {
            let bad = program(dir.path(), "bad.sh", body);
            assert!(run(&bad, &file).await.is_err(), "{body}");
            assert!(!file.exists(), "{body}");
        }
    }

    #[tokio::test]
    async fn takes_only_an_executable_file_and_forgets_it_again() {
        let db = fresh_in_memory_db().await;
        let dir = tempfile::tempdir().unwrap();
        assert!(!answer(&db.conn, dir.path()).await.configured);
        let plain = dir.path().join("plain.txt");
        std::fs::write(&plain, "x").unwrap();
        for bad in ["status.sh", "/nowhere/status.sh", plain.to_str().unwrap()] {
            assert!(
                set_source(&db.conn, Some(bad.to_string())).await.is_err(),
                "{bad}"
            );
        }
        let ok = program(dir.path(), "fine.sh", "exit 0");
        set_source(&db.conn, Some(format!(" {} ", ok.display())))
            .await
            .unwrap();
        assert_eq!(source(&db.conn).await, Some(ok));
        set_source(&db.conn, None).await.unwrap();
        assert!(!answer(&db.conn, dir.path()).await.configured);
    }
}
