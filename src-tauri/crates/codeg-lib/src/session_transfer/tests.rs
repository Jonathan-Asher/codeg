//! Moving a session to another computer: the path rules, the rewriting of
//! each agent's history (real-shaped records), the bundle's checks, and the
//! import end to end against a throwaway home and database.

use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};

use chrono::Utc;

use super::bundle::{
    check_manifest, extract_bundle, folder_shape, history_path_is_valid, is_excluded, scan_folder,
    write_bundle, ExtractLimits, FolderScan, FolderShape, SourceFile,
};
use super::paths::{
    home_relative, normalize_lexically, relative_components, resolve_target_folder, rewrite_lines,
    source_folder_is_safe, PathMap,
};
use super::source::{
    assess, collect_claude, collect_codex, collect_pi, history_only_reason, is_duplicate,
    settle_plan, TransferPlan,
};
use super::target::{commit_files, import_with_env, probe_with_env, resolve_paths, TargetEnv};
use super::*;
use crate::db::service::conversation_service;
use crate::db::test_helpers::fresh_in_memory_db;
use crate::db::AppDatabase;
use crate::session_move::relocate::{pi_bucket_name, ClaudeRoots, PiRoots};
use crate::web::event_bridge::EventEmitter;

const SID: &str = "11111111-2222-4333-8444-555555555555";
const THREAD: &str = "01a230e4-2466-7f51-bafb-63c7dc678459";

fn fixture(rel: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(rel)
}

/// A temp dir with symlinks resolved (`/var` → `/private/var` on macOS), so
/// paths compare as the code computes them.
fn real_tempdir() -> (tempfile::TempDir, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let real = fs::canonicalize(tmp.path()).unwrap();
    (tmp, real)
}

fn target_env(root: &Path) -> TargetEnv {
    let home = root.join("home");
    fs::create_dir_all(&home).unwrap();
    TargetEnv {
        home: home.clone(),
        claude_config_dir: home.join(".claude"),
        codex_home: home.join(".codex"),
        pi_sessions_dir: home.join(".pi/agent/sessions"),
        pi_bucketed: true,
        pi_session_map: None,
        data_dir: root.join("data"),
    }
}

fn limits() -> ExtractLimits {
    ExtractLimits {
        max_bytes: 64 * 1024 * 1024,
        max_entries: 10_000,
        max_manifest_bytes: 1024 * 1024,
    }
}

fn meta() -> ConversationMeta {
    ConversationMeta {
        title: Some("Fix the packaging".into()),
        title_locked: true,
        status: "in_progress".into(),
        model: Some("claude-opus".into()),
        git_branch: Some("main".into()),
        message_count: 12,
        created_at: Utc::now(),
        updated_at: Utc::now(),
        tags: vec![TagMeta {
            name: "moved".into(),
            color: "#3366ff".into(),
            global: true,
        }],
    }
}

fn manifest(
    agent: AgentType,
    session_id: &str,
    paths: SourcePaths,
    folder: FolderSpec,
    files: &[SourceFile],
    copies_folder: bool,
) -> BundleManifest {
    BundleManifest {
        version: BUNDLE_VERSION,
        agent_type: agent,
        session_id: session_id.to_string(),
        source: SourceInfo {
            instance_id: Some("e0a05e7ace21227f".into()),
            instance_name: Some("Mac".into()),
            conversation_id: 42,
            link: Some("codeg://session/42?server=e0a05e7ace21227f".into()),
        },
        paths,
        folder,
        cwd_relative: String::new(),
        copies_folder,
        creates_folder: false,
        replace: false,
        conversation: meta(),
        files: files
            .iter()
            .map(|f| HistoryFile {
                root: f.root,
                path: f.rel.clone(),
                size: f.size,
            })
            .collect(),
        folder_bytes: 0,
        folder_entries: 0,
    }
}

fn source_file(root: HistoryRoot, rel: &str, abs: &Path) -> SourceFile {
    SourceFile {
        root,
        rel: rel.to_string(),
        abs: abs.to_path_buf(),
        size: fs::metadata(abs).unwrap().len(),
    }
}

fn bundle_bytes(manifest: &BundleManifest, files: &[SourceFile], folder: Option<&Path>) -> Vec<u8> {
    let (bytes, _) = write_bundle(Vec::new(), manifest, files, folder).unwrap();
    bytes
}

/// Imports share one lock per process; tests running them at once would
/// meet `import_busy`.
fn import_test_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

async fn import(
    db: &AppDatabase,
    env: &TargetEnv,
    bytes: Vec<u8>,
) -> Result<ImportResult, crate::app_error::AppCommandError> {
    let _held = import_test_lock().lock().await;
    import_with_env(db, &EventEmitter::Noop, env, Cursor::new(bytes)).await
}

fn refusal(
    result: Result<impl std::fmt::Debug, crate::app_error::AppCommandError>,
) -> TransferRefusal {
    let error = result.expect_err("refused");
    refusal_of(&error).unwrap_or_else(|| panic!("not a refusal: {error:?}"))
}

fn lines_json(path: &Path) -> Vec<serde_json::Value> {
    fs::read_to_string(path)
        .unwrap()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

// ─── Codes ───────────────────────────────────────────────────────────────

#[test]
fn every_refusal_code_round_trips_and_carries_its_key() {
    for refusal in TransferRefusal::ALL {
        assert_eq!(TransferRefusal::from_code(refusal.code()), Some(refusal));
        let error = refusal.into_error();
        assert_eq!(
            error.i18n_key.as_deref(),
            Some(format!("errors.{}", refusal.code()).as_str())
        );
        assert_eq!(refusal_of(&error), Some(refusal));
    }
    assert_eq!(TransferRefusal::from_code("nope"), None);
}

#[test]
fn a_move_leaves_room_on_the_target_s_disk() {
    assert!(
        check_free_space(10, None).is_ok(),
        "unknown space does not refuse"
    );
    assert!(check_free_space(10, Some(FREE_SPACE_MARGIN_BYTES + 10)).is_ok());
    assert_eq!(
        refusal(check_free_space(11, Some(FREE_SPACE_MARGIN_BYTES + 10))),
        TransferRefusal::BundleTooLarge
    );
    // What the target says it takes: no more than one bundle may unpack to
    // there, and room on its disk.
    let answer = |max_bundle_bytes: u64, free_bytes: Option<u64>| ImportProbeResponse {
        version: BUNDLE_VERSION,
        instance_id: None,
        instance_name: None,
        home: "/Users/box".into(),
        target_folder: Some("/Users/box/Work/demo".into()),
        folder_state: FolderState::Missing,
        folder_writable: true,
        refusal: None,
        existing_conversation_id: None,
        history_exists: false,
        replace_allowed: true,
        max_bundle_bytes,
        free_bytes,
        can_create_folder: true,
    };
    assert!(check_target_room(4096, &answer(4096, None)).is_ok());
    let too_large = check_target_room(4097, &answer(4096, None)).unwrap_err();
    assert_eq!(
        refusal_of(&too_large),
        Some(TransferRefusal::BundleTooLarge)
    );
    assert_eq!(
        too_large.detail.as_deref(),
        Some("4.0 KB to send, 4.0 KB at most there")
    );
    let params = too_large.i18n_params.as_ref().unwrap();
    assert_eq!(params.get("needed").map(String::as_str), Some("4097"));
    assert_eq!(params.get("limit").map(String::as_str), Some("4096"));
    assert_eq!(
        refusal(check_target_room(
            11,
            &answer(4096, Some(FREE_SPACE_MARGIN_BYTES + 10))
        )),
        TransferRefusal::BundleTooLarge
    );
    #[cfg(unix)]
    {
        let (_tmp, root) = real_tempdir();
        // A path not made yet is measured on the disk it would land on.
        assert!(super::target::free_bytes(&root.join("not/yet")).is_some_and(|free| free > 0));
    }
}

#[test]
fn sizes_in_a_refusal_read_as_sizes() {
    assert_eq!(format_bytes(0), "0 B");
    assert_eq!(format_bytes(1023), "1023 B");
    assert_eq!(format_bytes(1536), "1.5 KB");
    assert_eq!(format_bytes(3 * 1024 * 1024), "3.0 MB");
    assert_eq!(format_bytes(1024 * 1024 - 1), "1.0 MB");
    assert_eq!(format_bytes(5 * 1024u64.pow(4)), "5.0 TB");
    // The refusal that stopped a 30 GB folder: sizes, not byte counts, and
    // the byte counts kept for the dialog to write in the user's language.
    let error = check_free_space(32_780_572_781, Some(7_489_654_784)).unwrap_err();
    assert_eq!(refusal_of(&error), Some(TransferRefusal::BundleTooLarge));
    assert_eq!(
        error.detail.as_deref(),
        Some("30.5 GB to write, 7.0 GB free there")
    );
    let params = error.i18n_params.as_ref().unwrap();
    assert_eq!(
        params.get("code").map(String::as_str),
        Some("bundle_too_large")
    );
    assert_eq!(
        params.get("needed").map(String::as_str),
        Some("32780572781")
    );
    assert_eq!(params.get("free").map(String::as_str), Some("7489654784"));
}

// ─── Paths ───────────────────────────────────────────────────────────────

#[test]
fn relative_paths_refuse_traversal_and_odd_names() {
    assert_eq!(relative_components("a/b.jsonl"), Some(vec!["a", "b.jsonl"]));
    for bad in [
        "", "/abs", "../x", "a/../b", "a/./b", "a//b", "a\\b", "a/\u{0}b", "a/\nb",
    ] {
        assert_eq!(relative_components(bad), None, "{bad:?}");
    }
    assert_eq!(relative_components(&"x".repeat(300)), None);
    assert_eq!(
        normalize_lexically(Path::new("/a/b/../c")),
        Some(PathBuf::from("/a/c"))
    );
    assert_eq!(normalize_lexically(Path::new("/..")), None);
}

#[test]
fn the_target_folder_stays_inside_the_home_and_out_of_hidden_folders() {
    let (_tmp, root) = real_tempdir();
    let home = root.join("home");
    fs::create_dir_all(home.join("Work")).unwrap();
    let rel = |r: &str| FolderSpec {
        home_relative: Some(r.into()),
        absolute: None,
    };
    let abs = |a: &str| FolderSpec {
        home_relative: None,
        absolute: Some(a.into()),
    };
    assert_eq!(
        resolve_target_folder(&home, &rel("Work/demo")).unwrap(),
        home.join("Work/demo")
    );
    assert_eq!(
        resolve_target_folder(&home, &abs("~/Documents/Work/x")).unwrap(),
        home.join("Documents/Work/x")
    );
    let home_str = home.to_string_lossy().to_string();
    // The chosen path wins over the home-relative one.
    let both = FolderSpec {
        home_relative: Some("Work/demo".into()),
        absolute: Some(format!("{home_str}/Projects/demo")),
    };
    assert_eq!(
        resolve_target_folder(&home, &both).unwrap(),
        home.join("Projects/demo")
    );
    for spec in [
        rel("../escape"),
        rel(".ssh/x"),
        rel(".claude/projects"),
        rel("Library/Application Support/x"),
        abs("/etc/x"),
        abs("relative/x"),
        abs(&home_str),
        abs(&format!("{home_str}/Work/../../escape")),
        abs(&format!("{home_str}/.config/x")),
    ] {
        assert_eq!(
            resolve_target_folder(&home, &spec),
            Err(TransferRefusal::TargetFolderInvalid),
            "{spec:?}"
        );
    }
    assert_eq!(
        resolve_target_folder(&home, &FolderSpec::default()),
        Err(TransferRefusal::TargetFolderRequired)
    );
}

#[cfg(unix)]
#[test]
fn a_symlink_inside_the_home_cannot_lead_the_folder_out_of_it() {
    let (_tmp, root) = real_tempdir();
    let home = root.join("home");
    let outside = root.join("outside");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&outside).unwrap();
    std::os::unix::fs::symlink(&outside, home.join("Escape")).unwrap();
    let spec = FolderSpec {
        home_relative: Some("Escape/demo".into()),
        absolute: None,
    };
    assert_eq!(
        resolve_target_folder(&home, &spec),
        Err(TransferRefusal::TargetFolderInvalid)
    );
}

#[test]
fn folders_map_by_their_place_under_the_home() {
    let (_tmp, root) = real_tempdir();
    let home = root.join("home");
    fs::create_dir_all(home.join("Work/demo")).unwrap();
    fs::create_dir_all(home.join(".hidden/x")).unwrap();
    assert_eq!(
        home_relative(&home, &home.join("Work/demo")),
        Some("Work/demo".into())
    );
    assert_eq!(home_relative(&home, &home), None);
    assert_eq!(home_relative(&home, &root.join("elsewhere")), None);
    assert!(source_folder_is_safe(&home, &home.join("Work/demo")));
    assert!(!source_folder_is_safe(&home, &home));
    assert!(!source_folder_is_safe(&home, &root));
    assert!(!source_folder_is_safe(&home, &home.join(".hidden/x")));
    assert!(!source_folder_is_safe(&home, &home.join("Library")));
    assert!(source_folder_is_safe(&home, Path::new("/opt/work/x")));
}

#[test]
fn history_paths_keep_the_shape_their_store_gives_them() {
    use HistoryRoot::*;
    let ok = [
        (ClaudeProject, format!("{SID}.jsonl")),
        (ClaudeProject, format!("{SID}/subagents/agent-a1.jsonl")),
        (ClaudeFileHistory, format!("{SID}/abc@v2")),
        (
            CodexSessions,
            format!("2026/12/01/rollout-2026-12-01T11-16-28-{THREAD}.jsonl"),
        ),
        (
            CodexSessions,
            format!("2026/12/01/rollout-2026-12-01T11-16-28-{THREAD}.jsonl.zst"),
        ),
        (
            CodexArchived,
            format!("rollout-2026-11-01T10-00-00-{THREAD}.jsonl"),
        ),
        (PiSession, format!("2026-11-12T19-05-30-570Z_{SID}.jsonl")),
        (
            PiSession,
            format!("2026-11-12T19-05-30-570Z_{SID}/run/run-0/session.jsonl"),
        ),
    ];
    for (root, path) in &ok {
        assert!(history_path_is_valid(*root, path, SID), "{root:?} {path}");
    }
    let bad = [
        (ClaudeProject, "notes.txt".to_string()),
        (ClaudeProject, "../x.jsonl".to_string()),
        (ClaudeProject, ".credentials.json".to_string()),
        (ClaudeFileHistory, SID.to_string()),
        (CodexSessions, format!("rollout-{THREAD}.jsonl")),
        (CodexSessions, "2026/12/01/auth.json".to_string()),
        (CodexSessions, "2026/12/xx/rollout-a.jsonl".to_string()),
        (CodexArchived, "2026/rollout-a.jsonl".to_string()),
        (PiSession, "other_9999.jsonl".to_string()),
        (PiSession, format!(".x_{SID}.jsonl")),
    ];
    for (root, path) in &bad {
        assert!(!history_path_is_valid(*root, path, SID), "{root:?} {path}");
    }
}

// ─── Rewriting ───────────────────────────────────────────────────────────

#[test]
fn a_path_is_rewritten_only_where_it_starts_and_ends() {
    let map = PathMap::new([
        ("/Users/jon", "/Users/box"),
        ("/Users/jon/Work/app", "/Users/box/Work/app"),
    ]);
    let cases = [
        (
            r#"{"cwd":"/Users/jon/Work/app"}"#,
            Some(r#"{"cwd":"/Users/box/Work/app"}"#),
        ),
        (
            "cd /Users/jon/Work/app/src && ls",
            Some("cd /Users/box/Work/app/src && ls"),
        ),
        ("see /Users/jon/Work/app.", Some("see /Users/box/Work/app.")),
        ("open file:///Users/jon/x", Some("open file:///Users/box/x")),
        (
            "/Users/jon/Work/app2 stays",
            Some("/Users/box/Work/app2 stays"),
        ),
        ("/Users/jon/Work/app.bak", Some("/Users/box/Work/app.bak")),
        ("https://host/Users/jon/x", None),
        ("/Users/jonathan/x", None),
        ("x/Users/jon/y", None),
        ("nothing here", None),
        (
            r#"{"o":"files:\n/Users/jon/x"}"#,
            Some(r#"{"o":"files:\n/Users/box/x"}"#),
        ),
    ];
    for (input, want) in cases {
        let got = map
            .rewrite(input.as_bytes())
            .map(|b| String::from_utf8(b).unwrap());
        assert_eq!(got.as_deref(), want, "{input}");
    }
    // `app2` is not `app`: only the home part of it moved.
    assert_eq!(
        map.rewrite(b"/Users/jon/Work/app2").unwrap(),
        b"/Users/box/Work/app2".to_vec()
    );
}

#[test]
fn identity_and_unsafe_pairs_are_dropped() {
    let map = PathMap::new([
        ("/same", "/same"),
        ("relative", "/x"),
        ("/a\"b", "/c"),
        ("/ok", "/fine"),
    ]);
    assert_eq!(map.pairs(), vec![("/ok".to_string(), "/fine".to_string())]);
    assert!(PathMap::new(Vec::<(String, String)>::new()).is_empty());
}

#[test]
fn rewriting_lines_keeps_every_other_byte() {
    let map = PathMap::new([("/old/root", "/new/root")]);
    let input = "{\"cwd\":\"/old/root\",\"n\":1}\nnot json /old/root\n\n{\"x\":\"no path\"}";
    let mut out = Vec::new();
    let changed = rewrite_lines(&map, input.as_bytes(), &mut out).unwrap();
    assert_eq!(changed, 2);
    assert_eq!(
        String::from_utf8(out).unwrap(),
        "{\"cwd\":\"/new/root\",\"n\":1}\nnot json /new/root\n\n{\"x\":\"no path\"}"
    );
}

#[test]
fn a_real_claude_transcript_moves_to_the_new_folder() {
    let map = PathMap::new([
        ("/work/demo/brand/packaging", "/Users/box/Work/packaging"),
        ("/Users/jon", "/Users/box"),
    ]);
    let raw = fs::read(fixture("claude/mid_turn_insert.jsonl")).unwrap();
    let mut out = Vec::new();
    rewrite_lines(&map, raw.as_slice(), &mut out).unwrap();
    let text = String::from_utf8(out).unwrap();
    assert!(!text.contains("/work/demo"), "every old path rewritten");
    let before: Vec<serde_json::Value> = String::from_utf8(raw)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let after: Vec<serde_json::Value> = text
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(before.len(), after.len());
    let mut cwds = 0;
    for (b, a) in before.iter().zip(&after) {
        if b.get("cwd").is_some() {
            cwds += 1;
            assert_eq!(a["cwd"], "/Users/box/Work/packaging");
        }
        // Nothing but paths changed: same keys, same session ids, same uuids.
        assert_eq!(b.get("uuid"), a.get("uuid"));
        assert_eq!(b.get("sessionId"), a.get("sessionId"));
        assert_eq!(b.get("type"), a.get("type"));
    }
    assert_eq!(cwds, 16);
}

#[test]
fn a_real_pi_session_and_its_sub_agent_point_at_their_new_places() {
    let base = "pi_live/sessions/--private-tmp-pi-acp-live-codeg--";
    let stem = "2026-11-12T19-05-30-570Z_01a1d126-9ac9-7728-9fa5-401873fae038";
    let new_bucket = "/Users/box/.pi/agent/sessions/--Users-box-Work-live--";
    let map = PathMap::new([
        ("/private/tmp/pi-acp-live-codeg", "/Users/box/Work/live"),
        (
            "/Users/dev/.pi/agent/sessions/--private-tmp-pi-acp-live-codeg--",
            new_bucket,
        ),
        ("/Users/dev", "/Users/box"),
    ]);
    let mut out = Vec::new();
    rewrite_lines(
        &map,
        fs::read(fixture(&format!("{base}/{stem}.jsonl")))
            .unwrap()
            .as_slice(),
        &mut out,
    )
    .unwrap();
    let header: serde_json::Value =
        serde_json::from_str(String::from_utf8(out).unwrap().lines().next().unwrap()).unwrap();
    assert_eq!(header["cwd"], "/Users/box/Work/live");

    let child = fixture(&format!(
        "{base}/{stem}/fb05f891-c755-4f80-aca4-29c477c2212f/run-0/session.jsonl"
    ));
    let mut out = Vec::new();
    rewrite_lines(&map, fs::read(child).unwrap().as_slice(), &mut out).unwrap();
    let text = String::from_utf8(out).unwrap();
    let header: serde_json::Value = serde_json::from_str(text.lines().next().unwrap()).unwrap();
    assert_eq!(header["cwd"], "/Users/box/Work/live");
    assert_eq!(
        header["parentSession"],
        format!("{new_bucket}/{stem}.jsonl")
    );
    assert!(!text.contains("/Users/dev/"));
}

/// A Codex rollout as codex-acp 0.170 writes it (fields trimmed).
fn codex_rollout(thread: &str, cwd: &str, extra_header: serde_json::Value) -> String {
    let mut payload = serde_json::json!({
        "id": thread,
        "timestamp": "2026-12-01T11:16:28.000Z",
        "cwd": cwd,
        "originator": "@agentclientprotocol/codex-acp",
        "cli_version": "0.170.0",
        "runtime_workspace_roots": [cwd],
        "source": "vscode",
    });
    if let (Some(obj), Some(extra)) = (payload.as_object_mut(), extra_header.as_object()) {
        for (k, v) in extra {
            obj.insert(k.clone(), v.clone());
        }
    }
    let lines = [
        serde_json::json!({"timestamp": "2026-12-01T11:16:28.100Z", "type": "session_meta", "payload": payload}),
        serde_json::json!({"timestamp": "2026-12-01T11:16:29.000Z", "type": "turn_context", "payload": {"cwd": cwd, "approval_policy": "on-request"}}),
        serde_json::json!({"timestamp": "2026-12-01T11:16:30.000Z", "type": "response_item", "payload": {
            "type": "function_call", "name": "exec_command", "call_id": "call_1",
            "arguments": serde_json::json!({"cmd": "ls", "workdir": format!("{cwd}/src")}).to_string()
        }}),
    ];
    lines.iter().map(|l| format!("{l}\n")).collect()
}

#[test]
fn a_codex_rollout_and_its_nested_arguments_move() {
    let map = PathMap::new([
        ("/Users/jon/Work/finance", "/Users/box/Work/finance"),
        ("/Users/jon", "/Users/box"),
    ]);
    let raw = codex_rollout(THREAD, "/Users/jon/Work/finance", serde_json::json!({}));
    let mut out = Vec::new();
    assert_eq!(rewrite_lines(&map, raw.as_bytes(), &mut out).unwrap(), 3);
    let lines: Vec<serde_json::Value> = String::from_utf8(out)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines[0]["payload"]["cwd"], "/Users/box/Work/finance");
    assert_eq!(
        lines[0]["payload"]["runtime_workspace_roots"][0],
        "/Users/box/Work/finance"
    );
    assert_eq!(lines[0]["payload"]["id"], THREAD);
    assert_eq!(lines[1]["payload"]["cwd"], "/Users/box/Work/finance");
    let args: serde_json::Value =
        serde_json::from_str(lines[2]["payload"]["arguments"].as_str().unwrap()).unwrap();
    assert_eq!(args["workdir"], "/Users/box/Work/finance/src");
}

// ─── Folder copies ───────────────────────────────────────────────────────

#[test]
fn dependencies_and_build_outputs_are_left_out_of_a_folder_copy() {
    let (_tmp, root) = real_tempdir();
    let project = root.join("app");
    for dir in [
        "node_modules/x",
        "src",
        "target/debug",
        "build",
        ".venv/lib",
        "docs/target",
    ] {
        fs::create_dir_all(project.join(dir)).unwrap();
    }
    fs::write(project.join("Cargo.toml"), "[package]").unwrap();
    fs::write(project.join("src/main.rs"), "fn main() {}").unwrap();
    fs::write(project.join("node_modules/x/index.js"), "x").unwrap();
    fs::write(project.join("target/debug/app"), "bin").unwrap();
    fs::write(
        project.join("build/notes.md"),
        "kept: no build marker beside it",
    )
    .unwrap();
    fs::write(
        project.join("docs/target/page.md"),
        "kept: no Cargo.toml beside it",
    )
    .unwrap();
    fs::write(project.join(".DS_Store"), "x").unwrap();
    assert!(is_excluded(
        &project.join("node_modules"),
        "node_modules",
        true
    ));
    assert!(is_excluded(&project.join("target"), "target", true));
    assert!(!is_excluded(&project.join("build"), "build", true));
    assert!(!is_excluded(&project.join("docs/target"), "target", true));
    let scan = scan_folder(&project).unwrap();
    assert_eq!(scan.files, 4, "{scan:?}");
    assert_eq!(
        scan.excluded,
        vec![".DS_Store", ".venv", "node_modules", "target"]
    );
    assert_eq!(scan.bytes, 9 + 12 + 31 + 29);
}

#[test]
fn a_parent_of_many_projects_is_told_from_one_project() {
    let (_tmp, root) = real_tempdir();
    // `~/Documents/Work`: notes of its own, and projects of every kind in it.
    let work = root.join("Work");
    fs::create_dir_all(&work).unwrap();
    fs::write(work.join("CLAUDE.md"), "notes").unwrap();
    for (dir, marker) in [
        ("site", ".git/HEAD"),
        ("api", ".git/HEAD"),
        ("tool", "Cargo.toml"),
        ("ios", "App.xcodeproj/project.pbxproj"),
        ("trip", "CLAUDE.md"),
        ("scans", "page-1.pdf"),
        (".hidden-repo", ".git/HEAD"),
        ("node_modules/pkg", "package.json"),
    ] {
        let path = work.join(dir).join(marker);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "x").unwrap();
    }
    let shape = folder_shape(&work);
    assert_eq!(
        shape,
        FolderShape {
            is_project: false,
            repos: 2,
            projects: 5,
        }
    );
    assert!(shape.holds_many_projects());

    // A monorepo is one project, however many packages it holds.
    fs::create_dir_all(work.join(".git")).unwrap();
    assert!(!folder_shape(&work).holds_many_projects());

    // A project of a few parts is one project too.
    let app = root.join("app");
    for part in ["web", "server", "docs"] {
        fs::create_dir_all(app.join(part)).unwrap();
    }
    fs::write(app.join("web/package.json"), "{}").unwrap();
    fs::write(app.join("server/pyproject.toml"), "").unwrap();
    let shape = folder_shape(&app);
    assert_eq!(shape.projects, 2);
    assert!(!shape.holds_many_projects());
    // Three repositories side by side are a parent of projects.
    for repo in ["a", "b", "c"] {
        fs::create_dir_all(root.join("repos").join(repo).join(".git")).unwrap();
    }
    assert!(folder_shape(&root.join("repos")).holds_many_projects());
}

// ─── The plan ────────────────────────────────────────────────────────────

const GB: u64 = 1024 * 1024 * 1024;

fn probe_answer(folder_state: FolderState, free_bytes: Option<u64>) -> ImportProbeResponse {
    ImportProbeResponse {
        version: BUNDLE_VERSION,
        instance_id: None,
        instance_name: Some("box".into()),
        home: "/Users/box".into(),
        target_folder: Some("/Users/box/Documents/Work".into()),
        folder_state,
        folder_writable: true,
        refusal: None,
        existing_conversation_id: None,
        history_exists: false,
        replace_allowed: true,
        max_bundle_bytes: 64 * GB,
        free_bytes,
        can_create_folder: true,
    }
}

fn unsettled_plan(answer: Option<ImportProbeResponse>, history_bytes: u64) -> TransferPlan {
    TransferPlan {
        conversation_id: 99,
        agent_type: AgentType::Codex,
        server_name: "Box".into(),
        connection_id: Some(1),
        source_folder: "/Users/me/Documents/Work".into(),
        source_cwd: "/Users/me/Documents/Work".into(),
        home_relative: Some("Documents/Work".into()),
        target_folder: answer.as_ref().and_then(|a| a.target_folder.clone()),
        target: answer,
        history: Vec::new(),
        history_bytes,
        folder_missing: false,
        copies_folder: false,
        history_only: false,
        history_only_available: false,
        history_only_reason: None,
        folder: None,
        folder_shape: None,
        copy_refusal: None,
        total_bytes: 0,
        confirm_threshold_bytes: CONFIRM_THRESHOLD_BYTES,
        needs_confirm: false,
        duplicate: false,
        replace_allowed: true,
        refusal: None,
    }
}

fn folder_of(files: u64, bytes: u64) -> FolderScan {
    FolderScan {
        files,
        bytes,
        ..Default::default()
    }
}

const ONE_PROJECT: FolderShape = FolderShape {
    is_project: true,
    repos: 0,
    projects: 0,
};

#[test]
fn a_normal_project_folder_is_still_copied() {
    let mut plan = unsettled_plan(
        Some(probe_answer(FolderState::Missing, Some(100 * GB))),
        4096,
    );
    settle_plan(
        &mut plan,
        Some(folder_of(120, 3 * 1024 * 1024)),
        Some(ONE_PROJECT),
    );
    assert!(plan.folder_missing && plan.copies_folder && !plan.history_only);
    assert!(plan.history_only_available);
    assert_eq!(plan.history_only_reason, None);
    assert!(plan.refusal.is_none() && plan.copy_refusal.is_none());
    assert_eq!(plan.total_bytes, 4096 + 3 * 1024 * 1024);
    assert!(!plan.needs_confirm);
}

#[test]
fn a_folder_too_large_for_the_target_moves_only_the_history() {
    // The Codex session in `~/Documents/Work`: 30 GB, 7 GB free on the box.
    let history = 81 * 1024 * 1024;
    let mut plan = unsettled_plan(
        Some(probe_answer(FolderState::Missing, Some(7_489_654_784))),
        history,
    );
    settle_plan(
        &mut plan,
        Some(folder_of(174_159, 32_780_572_781 - history)),
        Some(ONE_PROJECT),
    );
    assert_eq!(plan.history_only_reason, Some(HistoryOnlyReason::TooLarge));
    assert!(plan.history_only && !plan.copies_folder);
    assert!(plan.refusal.is_none(), "the history alone fits");
    let copy = plan.copy_refusal.as_ref().expect("the copy is refused");
    assert_eq!(refusal_of(copy), Some(TransferRefusal::BundleTooLarge));
    assert_eq!(
        copy.detail.as_deref(),
        Some("30.5 GB to write, 7.0 GB free there")
    );
    assert_eq!(plan.total_bytes, history);
    assert!(!plan.needs_confirm);
    // The folder's numbers stay, for the copy choice to show.
    assert_eq!(plan.folder.as_ref().map(|f| f.files), Some(174_159));
}

#[test]
fn a_parent_of_projects_or_a_large_folder_suggests_only_the_history() {
    let missing = || Some(probe_answer(FolderState::Missing, Some(500 * GB)));
    let parent = FolderShape {
        is_project: false,
        repos: 6,
        projects: 9,
    };
    let mut plan = unsettled_plan(missing(), 4096);
    settle_plan(
        &mut plan,
        Some(folder_of(900, 40 * 1024 * 1024)),
        Some(parent),
    );
    assert_eq!(
        plan.history_only_reason,
        Some(HistoryOnlyReason::ManyProjects)
    );
    assert!(plan.history_only && plan.copy_refusal.is_none());
    assert_eq!(plan.total_bytes, 4096);

    let mut plan = unsettled_plan(missing(), 4096);
    settle_plan(&mut plan, Some(folder_of(900, 3 * GB)), Some(ONE_PROJECT));
    assert_eq!(plan.history_only_reason, Some(HistoryOnlyReason::Large));
    assert!(plan.history_only);

    let mut plan = unsettled_plan(missing(), 4096);
    settle_plan(
        &mut plan,
        Some(folder_of(LARGE_FOLDER_FILES, 50 * 1024 * 1024)),
        Some(ONE_PROJECT),
    );
    assert_eq!(plan.history_only_reason, Some(HistoryOnlyReason::Large));

    // Just under both lines: a copy, with its second confirmation.
    let mut plan = unsettled_plan(missing(), 4096);
    settle_plan(
        &mut plan,
        Some(folder_of(
            LARGE_FOLDER_FILES - 1,
            LARGE_FOLDER_BYTES - 4096 - 1,
        )),
        Some(ONE_PROJECT),
    );
    assert_eq!(plan.history_only_reason, None);
    assert!(plan.copies_folder && plan.needs_confirm);

    // The reasons in their order: room first, then the folder's shape.
    assert_eq!(
        history_only_reason(&folder_of(1, 1), &parent, true),
        Some(HistoryOnlyReason::TooLarge)
    );
    assert_eq!(
        history_only_reason(&folder_of(1, 3 * GB), &parent, false),
        Some(HistoryOnlyReason::ManyProjects)
    );
}

#[test]
fn an_older_target_keeps_the_copy_and_its_refusal() {
    let mut answer = probe_answer(FolderState::Missing, Some(7 * GB));
    answer.can_create_folder = false;
    let mut plan = unsettled_plan(Some(answer), 4096);
    settle_plan(&mut plan, Some(folder_of(10, 30 * GB)), Some(ONE_PROJECT));
    assert!(!plan.history_only_available);
    assert_eq!(plan.history_only_reason, Some(HistoryOnlyReason::TooLarge));
    assert!(plan.copies_folder && !plan.history_only);
    assert!(plan.copy_refusal.is_some());
}

#[test]
fn a_folder_already_there_moves_only_the_history_without_a_choice() {
    let mut plan = unsettled_plan(
        Some(probe_answer(FolderState::Exists, Some(100 * GB))),
        4096,
    );
    // (A folder there is not read: nothing of it would go.)
    settle_plan(&mut plan, None, None);
    assert!(!plan.folder_missing && !plan.copies_folder && !plan.history_only);
    assert!(plan.folder.is_none() && plan.history_only_reason.is_none());
    assert!(plan.refusal.is_none() && plan.copy_refusal.is_none());
    assert_eq!(plan.total_bytes, 4096);

    // No room even for the history: refused whichever way.
    let mut plan = unsettled_plan(
        Some(probe_answer(
            FolderState::Missing,
            Some(FREE_SPACE_MARGIN_BYTES),
        )),
        4096,
    );
    settle_plan(&mut plan, Some(folder_of(10, GB)), Some(ONE_PROJECT));
    assert_eq!(
        plan.refusal.as_ref().and_then(refusal_of),
        Some(TransferRefusal::BundleTooLarge)
    );
    assert!(plan.copy_refusal.is_none());

    // No answer from the target: its refusal stands, nothing is suggested.
    let mut plan = unsettled_plan(None, 4096);
    plan.refusal = Some(TransferRefusal::TargetUnreachable.into());
    settle_plan(&mut plan, None, None);
    assert!(!plan.folder_missing && plan.history_only_reason.is_none());
    assert_eq!(
        plan.refusal.as_ref().and_then(refusal_of),
        Some(TransferRefusal::TargetUnreachable)
    );
}

// ─── The bundle ──────────────────────────────────────────────────────────

/// A raw tar entry with any name, as a hostile sender could write one.
fn raw_entry(
    builder: &mut tar::Builder<Vec<u8>>,
    name: &[u8],
    kind: tar::EntryType,
    data: &[u8],
    link: Option<&[u8]>,
) {
    let mut header = tar::Header::new_gnu();
    {
        let gnu = header.as_gnu_mut().unwrap();
        gnu.name[..name.len()].copy_from_slice(name);
        if let Some(link) = link {
            gnu.linkname[..link.len()].copy_from_slice(link);
        }
    }
    header.set_entry_type(kind);
    header.set_size(data.len() as u64);
    header.set_mode(0o644);
    header.set_cksum();
    builder.append(&header, data).unwrap();
}

/// One raw tar entry: path, type, body and an optional link target.
type RawEntry<'a> = (&'a [u8], tar::EntryType, &'a [u8], Option<&'a [u8]>);

fn hostile_bundle(
    manifest: &BundleManifest,
    entries: &[RawEntry<'_>],
) -> Vec<u8> {
    let mut builder = tar::Builder::new(Vec::new());
    let json = serde_json::to_vec(manifest).unwrap();
    raw_entry(
        &mut builder,
        MANIFEST_ENTRY.as_bytes(),
        tar::EntryType::Regular,
        &json,
        None,
    );
    for (name, kind, data, link) in entries {
        raw_entry(&mut builder, name, *kind, data, *link);
    }
    let tar = builder.into_inner().unwrap();
    zstd::stream::encode_all(tar.as_slice(), 3).unwrap()
}

fn claude_manifest(files: &[SourceFile], copies_folder: bool) -> BundleManifest {
    manifest(
        AgentType::ClaudeCode,
        SID,
        SourcePaths {
            home: "/Users/jon".into(),
            root: "/Users/jon/Work/demo".into(),
            cwd: "/Users/jon/Work/demo".into(),
            ..Default::default()
        },
        FolderSpec {
            home_relative: Some("Work/demo".into()),
            absolute: None,
        },
        files,
        copies_folder,
    )
}

fn declared(rel: &str, size: u64) -> SourceFile {
    SourceFile {
        root: HistoryRoot::ClaudeProject,
        rel: rel.into(),
        abs: PathBuf::from("/nonexistent"),
        size,
    }
}

fn extract(
    bytes: &[u8],
    staging: &Path,
    limits: &ExtractLimits,
) -> Result<super::bundle::ExtractedBundle, crate::app_error::AppCommandError> {
    fs::create_dir_all(staging).unwrap();
    extract_bundle(bytes, staging, limits, |_| Ok(PathMap::default()))
}

#[test]
fn a_bundle_must_open_with_its_manifest() {
    let (_tmp, root) = real_tempdir();
    let mut builder = tar::Builder::new(Vec::new());
    raw_entry(
        &mut builder,
        b"folder/a.txt",
        tar::EntryType::Regular,
        b"x",
        None,
    );
    let bytes = zstd::stream::encode_all(builder.into_inner().unwrap().as_slice(), 3).unwrap();
    assert_eq!(
        refusal(extract(&bytes, &root.join("s"), &limits())),
        TransferRefusal::BundleInvalid
    );
}

#[test]
fn an_entry_the_manifest_does_not_declare_or_misstates_is_refused() {
    let (_tmp, root) = real_tempdir();
    let line = b"{\"type\":\"user\"}\n";
    let file = declared(&format!("{SID}.jsonl"), line.len() as u64);
    let m = claude_manifest(&[file], false);
    let undeclared = format!("history/claude_project/{SID}/other.jsonl");
    let bytes = hostile_bundle(
        &m,
        &[(
            undeclared.as_bytes(),
            tar::EntryType::Regular,
            &line[..],
            None,
        )],
    );
    assert_eq!(
        refusal(extract(&bytes, &root.join("a"), &limits())),
        TransferRefusal::BundleInvalid
    );

    let name = format!("history/claude_project/{SID}.jsonl");
    let bytes = hostile_bundle(
        &m,
        &[(
            name.as_bytes(),
            tar::EntryType::Regular,
            b"short\n".as_slice(),
            None,
        )],
    );
    assert_eq!(
        refusal(extract(&bytes, &root.join("b"), &limits())),
        TransferRefusal::BundleInvalid
    );

    // Declared but never sent.
    let bytes = hostile_bundle(&m, &[]);
    assert_eq!(
        refusal(extract(&bytes, &root.join("c"), &limits())),
        TransferRefusal::BundleInvalid
    );

    // A store the agent does not have.
    let mut wrong = m.clone();
    wrong.files[0].root = HistoryRoot::CodexSessions;
    assert_eq!(
        refusal(check_manifest(&wrong, &limits())),
        TransferRefusal::BundleInvalid
    );
}

#[test]
fn traversal_never_writes_outside_the_staging_directory() {
    let (_tmp, root) = real_tempdir();
    let line = b"{}\n";
    let m = claude_manifest(&[declared(&format!("{SID}.jsonl"), 3)], true);
    let good = format!("history/claude_project/{SID}.jsonl");
    for (i, name) in [
        b"folder/../escape.txt".as_slice(),
        b"folder//escape.txt",
        b"/abs/escape.txt",
        b"elsewhere/escape.txt",
        b"history/claude_project/../../escape.txt",
    ]
    .iter()
    .enumerate()
    {
        let staging = root.join(format!("s{i}"));
        let bytes = hostile_bundle(
            &m,
            &[
                (good.as_bytes(), tar::EntryType::Regular, &line[..], None),
                (*name, tar::EntryType::Regular, b"evil".as_slice(), None),
            ],
        );
        assert_eq!(
            refusal(extract(&bytes, &staging, &limits())),
            TransferRefusal::BundleInvalid,
            "{}",
            String::from_utf8_lossy(name)
        );
        assert!(!root.join("escape.txt").exists());
    }
}

#[cfg(unix)]
#[test]
fn a_link_in_the_folder_cannot_carry_a_later_entry_out() {
    let (_tmp, root) = real_tempdir();
    let outside = root.join("outside");
    fs::create_dir_all(&outside).unwrap();
    let m = claude_manifest(&[declared(&format!("{SID}.jsonl"), 3)], true);
    let good = format!("history/claude_project/{SID}.jsonl");
    let target = outside.to_string_lossy().to_string();
    let bytes = hostile_bundle(
        &m,
        &[
            (
                good.as_bytes(),
                tar::EntryType::Regular,
                b"{}\n".as_slice(),
                None,
            ),
            (
                b"folder/link".as_slice(),
                tar::EntryType::Symlink,
                b"".as_slice(),
                Some(target.as_bytes()),
            ),
            (
                b"folder/link/evil.txt".as_slice(),
                tar::EntryType::Regular,
                b"evil".as_slice(),
                None,
            ),
        ],
    );
    assert_eq!(
        refusal(extract(&bytes, &root.join("s"), &limits())),
        TransferRefusal::BundleInvalid
    );
    assert!(!outside.join("evil.txt").exists());
}

#[test]
fn a_bundle_over_the_limits_is_refused() {
    let (_tmp, root) = real_tempdir();
    let big = vec![b'x'; 4096];
    let path = root.join(format!("{SID}.jsonl"));
    fs::write(&path, &big).unwrap();
    let file = source_file(HistoryRoot::ClaudeProject, &format!("{SID}.jsonl"), &path);
    let m = claude_manifest(std::slice::from_ref(&file), false);
    let bytes = bundle_bytes(&m, &[file], None);
    let small = ExtractLimits {
        max_bytes: 1024,
        ..limits()
    };
    assert_eq!(
        refusal(extract(&bytes, &root.join("s"), &small)),
        TransferRefusal::BundleTooLarge
    );
    let few = ExtractLimits {
        max_entries: 0,
        ..limits()
    };
    assert_eq!(
        refusal(extract(&bytes, &root.join("t"), &few)),
        TransferRefusal::BundleTooLarge
    );
}

#[test]
fn a_file_that_changed_since_it_was_listed_stops_the_bundle() {
    let (_tmp, root) = real_tempdir();
    let path = root.join("t.jsonl");
    fs::write(&path, "{}\n").unwrap();
    let mut file = source_file(HistoryRoot::ClaudeProject, &format!("{SID}.jsonl"), &path);
    file.size += 10;
    let m = claude_manifest(std::slice::from_ref(&file), false);
    assert!(write_bundle(Vec::new(), &m, &[file], None).is_err());
}

// ─── The import ──────────────────────────────────────────────────────────

/// A Claude Code session on the "source": its transcript (the real-shaped
/// fixture), a sub-agent transcript and a file checkpoint.
fn claude_source(root: &Path) -> (Vec<SourceFile>, PathBuf) {
    let src = root.join("src");
    let project = src.join("projects/-work-demo-brand-packaging");
    fs::create_dir_all(project.join(SID).join("subagents")).unwrap();
    let transcript = project.join(format!("{SID}.jsonl"));
    fs::copy(fixture("claude/mid_turn_insert.jsonl"), &transcript).unwrap();
    let sub = project.join(SID).join("subagents/agent-a1.jsonl");
    fs::write(
        &sub,
        "{\"type\":\"user\",\"cwd\":\"/work/demo/brand/packaging\"}\n",
    )
    .unwrap();
    let checkpoint = src.join("file-history").join(SID).join("abc@v1");
    fs::create_dir_all(checkpoint.parent().unwrap()).unwrap();
    fs::write(&checkpoint, "old file body").unwrap();
    let files = vec![
        source_file(
            HistoryRoot::ClaudeProject,
            &format!("{SID}.jsonl"),
            &transcript,
        ),
        source_file(
            HistoryRoot::ClaudeProject,
            &format!("{SID}/subagents/agent-a1.jsonl"),
            &sub,
        ),
        source_file(
            HistoryRoot::ClaudeFileHistory,
            &format!("{SID}/abc@v1"),
            &checkpoint,
        ),
    ];
    (files, project)
}

fn claude_paths(project: &Path) -> SourcePaths {
    SourcePaths {
        home: "/Users/jon".into(),
        root: "/work/demo/brand/packaging".into(),
        cwd: "/work/demo/brand/packaging".into(),
        claude_project_dir: Some(project.to_string_lossy().to_string()),
        claude_config_dir: Some("/Users/jon/.claude".into()),
        ..Default::default()
    }
}

#[tokio::test]
async fn a_claude_session_lands_with_its_folder_history_and_row() {
    let (_tmp, root) = real_tempdir();
    let db = fresh_in_memory_db().await;
    let env = target_env(&root);
    let (files, project) = claude_source(&root);
    // The folder that travels with it.
    let folder = root.join("src-folder");
    fs::create_dir_all(folder.join("src")).unwrap();
    fs::create_dir_all(folder.join("node_modules/dep")).unwrap();
    fs::write(folder.join("README.md"), "hello").unwrap();
    fs::write(folder.join("src/lib.rs"), "pub fn x() {}").unwrap();
    fs::write(folder.join("node_modules/dep/index.js"), "nope").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink("src/lib.rs", folder.join("link.rs")).unwrap();

    let m = manifest(
        AgentType::ClaudeCode,
        SID,
        claude_paths(&project),
        FolderSpec {
            home_relative: Some("Work/demo".into()),
            absolute: None,
        },
        &files,
        true,
    );
    let result = import(&db, &env, bundle_bytes(&m, &files, Some(&folder)))
        .await
        .expect("imported");

    let dest_root = env.home.join("Work/demo");
    assert!(result.folder_copied);
    assert_eq!(result.history_files, 3);
    assert_eq!(result.folder_path, dest_root.to_string_lossy());
    assert_eq!(
        fs::read_to_string(dest_root.join("README.md")).unwrap(),
        "hello"
    );
    assert!(dest_root.join("src/lib.rs").is_file());
    assert!(
        !dest_root.join("node_modules").exists(),
        "dependencies stay behind"
    );
    #[cfg(unix)]
    assert_eq!(
        fs::read_link(dest_root.join("link.rs")).unwrap(),
        PathBuf::from("src/lib.rs")
    );

    let dest_project = env.claude_config_dir.join("projects").join(
        crate::commands::quick_ask::claude_project_dir_name(&dest_root.to_string_lossy()),
    );
    let records = lines_json(&dest_project.join(format!("{SID}.jsonl")));
    assert_eq!(records.len(), 22);
    for record in records.iter().filter(|r| r.get("cwd").is_some()) {
        assert_eq!(record["cwd"], dest_root.to_string_lossy().to_string());
    }
    assert_eq!(
        lines_json(&dest_project.join(SID).join("subagents/agent-a1.jsonl"))[0]["cwd"],
        dest_root.to_string_lossy().to_string()
    );
    assert_eq!(
        fs::read_to_string(
            env.claude_config_dir
                .join("file-history")
                .join(SID)
                .join("abc@v1")
        )
        .unwrap(),
        "old file body"
    );

    let row = conversation_service::get_by_id(&db.conn, result.conversation_id)
        .await
        .unwrap();
    assert_eq!(row.external_id.as_deref(), Some(SID));
    assert_eq!(row.agent_type, AgentType::ClaudeCode);
    assert_eq!(row.title.as_deref(), Some("Fix the packaging"));
    assert!(row.title_locked);
    assert_eq!(row.status, "in_progress");
    assert_eq!(row.folder_id, result.folder_id);
    assert_eq!(row.tag_ids.len(), 1);
    let records = record::records_of(&db.conn, result.conversation_id).await;
    let from = records.moved_from.expect("moved-from record");
    assert_eq!(from.conversation_id, Some(42));
    assert_eq!(from.server_name.as_deref(), Some("Mac"));
    assert!(records.moved_to.is_none());

    // Nothing left in staging.
    let staging = env.data_dir.join("session-imports");
    assert_eq!(fs::read_dir(&staging).unwrap().count(), 0);
}

#[tokio::test]
async fn a_second_copy_needs_replace_and_sets_the_first_aside() {
    let (_tmp, root) = real_tempdir();
    let db = fresh_in_memory_db().await;
    let env = target_env(&root);
    fs::create_dir_all(env.home.join("Work/demo")).unwrap();
    let (files, project) = claude_source(&root);
    let mut m = manifest(
        AgentType::ClaudeCode,
        SID,
        claude_paths(&project),
        FolderSpec {
            home_relative: Some("Work/demo".into()),
            absolute: None,
        },
        &files,
        false,
    );
    let first = import(&db, &env, bundle_bytes(&m, &files, None))
        .await
        .expect("first");
    assert!(!first.folder_copied && !first.replaced);

    assert_eq!(
        refusal(import(&db, &env, bundle_bytes(&m, &files, None)).await),
        TransferRefusal::AlreadyOnTarget
    );

    m.replace = true;
    let second = import(&db, &env, bundle_bytes(&m, &files, None))
        .await
        .expect("replaced");
    assert!(second.replaced);
    assert_eq!(
        second.conversation_id, first.conversation_id,
        "the row is reused"
    );
    let dest_project = env.claude_config_dir.join("projects").join(
        crate::commands::quick_ask::claude_project_dir_name(
            &env.home.join("Work/demo").to_string_lossy(),
        ),
    );
    let aside = fs::read_dir(&dest_project)
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().contains(".superseded-"))
        .count();
    assert_eq!(
        aside, 2,
        "the old transcript and its folder are kept, aside"
    );
}

#[tokio::test]
async fn a_folder_already_on_the_target_is_never_written_over() {
    let (_tmp, root) = real_tempdir();
    let db = fresh_in_memory_db().await;
    let env = target_env(&root);
    let dest = env.home.join("Work/demo");
    fs::create_dir_all(&dest).unwrap();
    fs::write(dest.join("README.md"), "theirs").unwrap();
    let (files, project) = claude_source(&root);
    let folder = root.join("src-folder");
    fs::create_dir_all(&folder).unwrap();
    fs::write(folder.join("README.md"), "ours").unwrap();
    let m = manifest(
        AgentType::ClaudeCode,
        SID,
        claude_paths(&project),
        FolderSpec {
            home_relative: Some("Work/demo".into()),
            absolute: None,
        },
        &files,
        true,
    );
    assert_eq!(
        refusal(import(&db, &env, bundle_bytes(&m, &files, Some(&folder))).await),
        TransferRefusal::TargetFolderConflict
    );
    assert_eq!(
        fs::read_to_string(dest.join("README.md")).unwrap(),
        "theirs"
    );
    assert!(!env.claude_config_dir.exists(), "no history written either");
}

/// A history-only move of the Claude session that ran in `packaging/`
/// inside its folder.
fn history_only_manifest(project: &Path, files: &[SourceFile]) -> BundleManifest {
    let mut paths = claude_paths(project);
    paths.root = "/work/demo/brand".into();
    let mut m = manifest(
        AgentType::ClaudeCode,
        SID,
        paths,
        FolderSpec {
            home_relative: Some("Work/demo".into()),
            absolute: None,
        },
        files,
        false,
    );
    m.cwd_relative = "packaging".into();
    m.creates_folder = true;
    m
}

#[tokio::test]
async fn only_the_history_lands_in_a_folder_made_empty() {
    let (_tmp, root) = real_tempdir();
    let db = fresh_in_memory_db().await;
    let env = target_env(&root);
    let (files, project) = claude_source(&root);
    let m = history_only_manifest(&project, &files);

    let result = import(&db, &env, bundle_bytes(&m, &files, None))
        .await
        .expect("imported");
    let dest_root = env.home.join("Work/demo");
    let dest_cwd = dest_root.join("packaging");
    assert!(result.folder_created && !result.folder_copied);
    assert_eq!(result.folder_path, dest_root.to_string_lossy());
    assert!(dest_cwd.is_dir(), "the agent's directory is made too");
    assert_eq!(fs::read_dir(&dest_root).unwrap().count(), 1);
    assert_eq!(
        fs::read_dir(&dest_cwd).unwrap().count(),
        0,
        "and left empty"
    );
    let dest_project = env.claude_config_dir.join("projects").join(
        crate::commands::quick_ask::claude_project_dir_name(&dest_cwd.to_string_lossy()),
    );
    let records = lines_json(&dest_project.join(format!("{SID}.jsonl")));
    for record in records.iter().filter(|r| r.get("cwd").is_some()) {
        assert_eq!(record["cwd"], dest_cwd.to_string_lossy().to_string());
    }
    let row = conversation_service::get_by_id(&db.conn, result.conversation_id)
        .await
        .unwrap();
    assert_eq!(row.folder_id, result.folder_id);

    // Both at once is not a manifest.
    let mut both = history_only_manifest(&project, &files);
    both.copies_folder = true;
    assert_eq!(
        refusal(check_manifest(&both, &limits())),
        TransferRefusal::BundleInvalid
    );
}

#[tokio::test]
async fn a_folder_made_empty_is_never_made_over_something_there() {
    // There by now (since the probe): used as it is, nothing written in it.
    let (_tmp, root) = real_tempdir();
    let db = fresh_in_memory_db().await;
    let env = target_env(&root);
    let (files, project) = claude_source(&root);
    let dest_root = env.home.join("Work/demo");
    fs::create_dir_all(&dest_root).unwrap();
    fs::write(dest_root.join("README.md"), "theirs").unwrap();
    let mut m = history_only_manifest(&project, &files);
    m.cwd_relative = String::new();
    m.paths.root = m.paths.cwd.clone();
    let result = import(&db, &env, bundle_bytes(&m, &files, None))
        .await
        .expect("imported");
    assert!(!result.folder_created && !result.folder_copied);
    assert_eq!(fs::read_dir(&dest_root).unwrap().count(), 1);
    assert_eq!(
        fs::read_to_string(dest_root.join("README.md")).unwrap(),
        "theirs"
    );

    // A file in its place: refused, nothing written.
    let (_tmp, root) = real_tempdir();
    let db = fresh_in_memory_db().await;
    let env = target_env(&root);
    let (files, project) = claude_source(&root);
    fs::create_dir_all(env.home.join("Work")).unwrap();
    fs::write(env.home.join("Work/demo"), "a file").unwrap();
    let m = history_only_manifest(&project, &files);
    assert_eq!(
        refusal(import(&db, &env, bundle_bytes(&m, &files, None)).await),
        TransferRefusal::TargetFolderConflict
    );
    assert!(!env.claude_config_dir.exists(), "no history written");

    // Outside the home, or in a hidden folder: refused as a copy would be.
    let (_tmp, root) = real_tempdir();
    let db = fresh_in_memory_db().await;
    let env = target_env(&root);
    let (files, project) = claude_source(&root);
    for absolute in ["/tmp/codeg-history-only", "~/.ssh/demo"] {
        let mut m = history_only_manifest(&project, &files);
        m.folder.absolute = Some(absolute.into());
        assert_eq!(
            refusal(import(&db, &env, bundle_bytes(&m, &files, None)).await),
            TransferRefusal::TargetFolderInvalid
        );
    }
    assert!(!Path::new("/tmp/codeg-history-only").exists());
    assert!(!env.home.join(".ssh").exists());

    // A failure placing the history takes the made folders back.
    fs::create_dir_all(&env.claude_config_dir).unwrap();
    fs::write(env.claude_config_dir.join("projects"), "in the way").unwrap();
    let m = history_only_manifest(&project, &files);
    assert_eq!(
        refusal(import(&db, &env, bundle_bytes(&m, &files, None)).await),
        TransferRefusal::TransferFailed
    );
    assert!(!env.home.join("Work").exists(), "the made folders are gone");
}

#[tokio::test]
async fn a_codex_thread_lands_beside_codex_s_own_and_is_never_overwritten() {
    let (_tmp, root) = real_tempdir();
    let db = fresh_in_memory_db().await;
    let env = target_env(&root);
    fs::create_dir_all(env.home.join("Work/finance")).unwrap();
    let src = root.join("codex-src");
    let day = src.join("sessions/2026/12/01");
    fs::create_dir_all(&day).unwrap();
    let name = format!("rollout-2026-12-01T11-16-28-{THREAD}.jsonl");
    let rollout = day.join(&name);
    fs::write(
        &rollout,
        codex_rollout(THREAD, "/Users/jon/Work/finance", serde_json::json!({})),
    )
    .unwrap();
    // An archived parent its history points at, stored compressed.
    let parent = "01a1f000-0000-7000-8000-000000000001";
    let archived_name = format!("rollout-2026-11-30T09-00-00-{parent}.jsonl.zst");
    fs::create_dir_all(src.join("archived_sessions")).unwrap();
    let archived = src.join("archived_sessions").join(&archived_name);
    let compressed = zstd::stream::encode_all(
        codex_rollout(parent, "/Users/jon/Work/finance", serde_json::json!({})).as_bytes(),
        3,
    )
    .unwrap();
    fs::write(&archived, compressed).unwrap();
    let files = vec![
        source_file(
            HistoryRoot::CodexSessions,
            &format!("2026/12/01/{name}"),
            &rollout,
        ),
        source_file(HistoryRoot::CodexArchived, &archived_name, &archived),
    ];
    let m = manifest(
        AgentType::Codex,
        THREAD,
        SourcePaths {
            home: "/Users/jon".into(),
            root: "/Users/jon/Work/finance".into(),
            cwd: "/Users/jon/Work/finance".into(),
            codex_home: Some("/Users/jon/.codex".into()),
            ..Default::default()
        },
        FolderSpec {
            home_relative: Some("Work/finance".into()),
            absolute: None,
        },
        &files,
        false,
    );
    let result = import(&db, &env, bundle_bytes(&m, &files, None))
        .await
        .expect("imported");
    let placed = env.codex_home.join("sessions/2026/12/01").join(&name);
    let lines = lines_json(&placed);
    let dest = env.home.join("Work/finance").to_string_lossy().to_string();
    assert_eq!(lines[0]["payload"]["cwd"], dest.as_str());
    assert_eq!(lines[1]["payload"]["cwd"], dest.as_str());
    let mut decoded = String::new();
    zstd::stream::read::Decoder::new(
        fs::File::open(
            env.codex_home
                .join("archived_sessions")
                .join(&archived_name),
        )
        .unwrap(),
    )
    .unwrap()
    .read_to_string(&mut decoded)
    .unwrap();
    assert!(
        decoded.contains(&format!("\"cwd\":\"{dest}\"")),
        "rewritten inside the zstd frame"
    );
    let row = conversation_service::get_by_id(&db.conn, result.conversation_id)
        .await
        .unwrap();
    assert_eq!(row.agent_type, AgentType::Codex);

    // Again, even with replace: codeg never touches a Codex rollout there.
    let before = fs::read(&placed).unwrap();
    let mut again = m.clone();
    again.replace = true;
    assert_eq!(
        refusal(import(&db, &env, bundle_bytes(&again, &files, None)).await),
        TransferRefusal::CodexAlreadyOnTarget
    );
    assert_eq!(fs::read(&placed).unwrap(), before);
}

#[tokio::test]
async fn a_pi_session_lands_in_its_new_bucket_with_its_runs_and_map_entry() {
    let (_tmp, root) = real_tempdir();
    let db = fresh_in_memory_db().await;
    let mut env = target_env(&root);
    let dest_root = env.home.join("Work/live");
    fs::create_dir_all(&dest_root).unwrap();
    let pi_id = "01a1d126-9ac9-7728-9fa5-401873fae038";
    let stem = format!("2026-11-12T19-05-30-570Z_{pi_id}");
    let bucket = fixture("pi_live/sessions/--private-tmp-pi-acp-live-codeg--");
    let child_rel = format!("{stem}/fb05f891-c755-4f80-aca4-29c477c2212f/run-0/session.jsonl");
    let files = vec![
        source_file(
            HistoryRoot::PiSession,
            &format!("{stem}.jsonl"),
            &bucket.join(format!("{stem}.jsonl")),
        ),
        source_file(HistoryRoot::PiSession, &child_rel, &bucket.join(&child_rel)),
    ];
    // pi-acp remembers the session at its old place.
    let map_path = root.join("session-map.json");
    fs::write(
        &map_path,
        serde_json::to_string_pretty(&serde_json::json!({"version": 1, "sessions": {pi_id: {
            "sessionId": pi_id, "cwd": "/private/tmp/pi-acp-live-codeg",
            "sessionFile": "/Users/dev/.pi/agent/sessions/old.jsonl"}}}))
        .unwrap(),
    )
    .unwrap();
    env.pi_session_map = Some(map_path.clone());
    let m = manifest(
        AgentType::Pi,
        pi_id,
        SourcePaths {
            home: "/Users/dev".into(),
            root: "/private/tmp/pi-acp-live-codeg".into(),
            cwd: "/private/tmp/pi-acp-live-codeg".into(),
            pi_session_dir: Some(
                "/Users/dev/.pi/agent/sessions/--private-tmp-pi-acp-live-codeg--".into(),
            ),
            ..Default::default()
        },
        FolderSpec {
            home_relative: Some("Work/live".into()),
            absolute: None,
        },
        &files,
        false,
    );
    import(&db, &env, bundle_bytes(&m, &files, None))
        .await
        .expect("imported");
    let new_bucket = env
        .pi_sessions_dir
        .join(pi_bucket_name(&dest_root.to_string_lossy()));
    let header = &lines_json(&new_bucket.join(format!("{stem}.jsonl")))[0];
    assert_eq!(header["cwd"], dest_root.to_string_lossy().to_string());
    let child = &lines_json(&new_bucket.join(&child_rel))[0];
    assert_eq!(
        child["parentSession"],
        new_bucket
            .join(format!("{stem}.jsonl"))
            .to_string_lossy()
            .to_string()
    );
    let map: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&map_path).unwrap()).unwrap();
    assert_eq!(
        map["sessions"][pi_id]["sessionFile"],
        new_bucket
            .join(format!("{stem}.jsonl"))
            .to_string_lossy()
            .to_string()
    );
}

#[tokio::test]
async fn the_import_streams_through_the_upload_plumbing() {
    use super::bundle::{pump_body, receiver_stream, ChannelReader, ChannelWriter, ChunkResult};
    let (_tmp, root) = real_tempdir();
    let db = fresh_in_memory_db().await;
    let env = target_env(&root);
    fs::create_dir_all(env.home.join("Work/demo")).unwrap();
    let (files, project) = claude_source(&root);
    let m = manifest(
        AgentType::ClaudeCode,
        SID,
        claude_paths(&project),
        FolderSpec {
            home_relative: Some("Work/demo".into()),
            absolute: None,
        },
        &files,
        false,
    );
    // Source: the writer thread into a channel, as the upload body.
    let (tx, rx) = tokio::sync::mpsc::channel::<ChunkResult>(2);
    let writer = tokio::task::spawn_blocking(move || {
        let (mut out, _) = write_bundle(ChannelWriter::new(tx), &m, &files, None).unwrap();
        out.flush().unwrap();
    });
    let body = axum::body::Body::from_stream(receiver_stream(rx));
    // Target: the body pumped into the reader the import unpacks.
    let (tx2, rx2) = tokio::sync::mpsc::channel::<ChunkResult>(2);
    tokio::spawn(pump_body(body, tx2, 64 * 1024 * 1024, 1024));
    let _held = import_test_lock().lock().await;
    let result = import_with_env(&db, &EventEmitter::Noop, &env, ChannelReader::new(rx2)).await;
    writer.await.unwrap();
    assert_eq!(result.expect("imported").history_files, 3);
}

#[tokio::test]
async fn the_probe_says_what_a_move_would_do() {
    let (_tmp, root) = real_tempdir();
    let db = fresh_in_memory_db().await;
    let env = target_env(&root);
    let request = |folder: FolderSpec| ImportProbeRequest {
        agent_type: AgentType::ClaudeCode,
        session_id: SID.into(),
        folder,
        cwd_relative: String::new(),
    };
    let rel = |r: &str| FolderSpec {
        home_relative: Some(r.into()),
        absolute: None,
    };
    let missing = probe_with_env(&db, &env, request(rel("Work/demo")))
        .await
        .unwrap();
    assert_eq!(missing.folder_state, FolderState::Missing);
    assert!(missing.folder_writable);
    assert!(missing.can_create_folder, "it can make the folder empty");
    assert!(missing.refusal.is_none() && !is_duplicate(&missing));
    assert!(assess(&missing).is_ok());

    fs::create_dir_all(env.home.join("Work/demo")).unwrap();
    let there = probe_with_env(&db, &env, request(rel("Work/demo")))
        .await
        .unwrap();
    assert_eq!(there.folder_state, FolderState::Exists);

    let hidden = probe_with_env(&db, &env, request(rel(".ssh")))
        .await
        .unwrap();
    assert_eq!(hidden.refusal.as_deref(), Some("target_folder_invalid"));
    assert_eq!(
        refusal_of(&assess(&hidden).unwrap_err()),
        Some(TransferRefusal::TargetFolderInvalid)
    );

    // A Codex thread already there cannot be replaced.
    let day = env.codex_home.join("sessions/2026/12/01");
    fs::create_dir_all(&day).unwrap();
    fs::write(
        day.join(format!("rollout-2026-12-01T11-16-28-{THREAD}.jsonl")),
        "{}\n",
    )
    .unwrap();
    let codex = probe_with_env(
        &db,
        &env,
        ImportProbeRequest {
            agent_type: AgentType::Codex,
            session_id: THREAD.into(),
            folder: rel("Work/demo"),
            cwd_relative: String::new(),
        },
    )
    .await
    .unwrap();
    assert!(codex.history_exists && !codex.replace_allowed);
    assert_eq!(
        refusal_of(&assess(&codex).unwrap_err()),
        Some(TransferRefusal::CodexAlreadyOnTarget)
    );
}

#[test]
fn a_failed_commit_puts_everything_back() {
    let (_tmp, root) = real_tempdir();
    let env = target_env(&root);
    let staging = root.join("staging");
    // Staged: the folder, and a transcript.
    fs::create_dir_all(staging.join("folder")).unwrap();
    fs::write(staging.join("folder/README.md"), "x").unwrap();
    let staged = staging
        .join("history/claude_project")
        .join(format!("{SID}.jsonl"));
    fs::create_dir_all(staged.parent().unwrap()).unwrap();
    fs::write(&staged, "{}\n").unwrap();
    let m = claude_manifest(&[declared(&format!("{SID}.jsonl"), 3)], true);
    let resolved = resolve_paths(&env, AgentType::ClaudeCode, &m.folder, "").unwrap();

    // Claude's projects folder is a file: the transcript cannot be placed,
    // after the folder already was.
    fs::create_dir_all(&env.claude_config_dir).unwrap();
    fs::write(env.claude_config_dir.join("projects"), "in the way").unwrap();
    assert_eq!(
        refusal(commit_files(&staging, &m, &resolved, &env)),
        TransferRefusal::TransferFailed
    );
    assert!(!resolved.root.exists(), "the copied folder is taken back");
    assert!(
        !env.home.join("Work").exists(),
        "and the folders made for it"
    );

    // With the way clear it goes through, and a rollback still undoes it.
    // (The failed attempt took the staged folder back out of place.)
    // (`a_conversation_that_cannot_be_registered_leaves_no_row_or_file`
    // covers a failure after the files are in place.)
    fs::remove_file(env.claude_config_dir.join("projects")).unwrap();
    fs::create_dir_all(staging.join("folder")).unwrap();
    fs::write(staging.join("folder/README.md"), "x").unwrap();
    let committed = commit_files(&staging, &m, &resolved, &env).expect("committed");
    assert!(resolved.root.join("README.md").is_file());
    committed.rollback();
    assert!(!resolved.root.exists());
    assert!(!env.claude_config_dir.join("projects").exists());
}

#[tokio::test]
async fn a_conversation_that_cannot_be_registered_leaves_no_row_or_file() {
    use sea_orm::{ConnectionTrait, EntityTrait};
    let (_tmp, root) = real_tempdir();
    let db = fresh_in_memory_db().await;
    let env = target_env(&root);
    let (files, project) = claude_source(&root);
    let folder = root.join("src-folder");
    fs::create_dir_all(&folder).unwrap();
    fs::write(folder.join("README.md"), "hello").unwrap();
    let m = manifest(
        AgentType::ClaudeCode,
        SID,
        claude_paths(&project),
        FolderSpec {
            home_relative: Some("Work/demo".into()),
            absolute: None,
        },
        &files,
        true,
    );
    // The conversation row cannot be written: the files are in place by then.
    db.conn
        .execute_unprepared(
            "CREATE TRIGGER refuse_conversations BEFORE INSERT ON conversation \
             BEGIN SELECT RAISE(ABORT, 'refused'); END",
        )
        .await
        .unwrap();
    assert_eq!(
        refusal(import(&db, &env, bundle_bytes(&m, &files, Some(&folder))).await),
        TransferRefusal::TransferFailed
    );
    assert!(
        crate::db::entities::folder::Entity::find()
            .all(&db.conn)
            .await
            .unwrap()
            .is_empty(),
        "no folder row is left behind"
    );
    assert_eq!(
        fs::read_dir(&env.home).unwrap().count(),
        0,
        "the folder and the history are taken back"
    );
    let staging = env.data_dir.join("session-imports");
    assert_eq!(fs::read_dir(&staging).unwrap().count(), 0);

    // Once the conversation can be written, the same bundle goes through.
    db.conn
        .execute_unprepared("DROP TRIGGER refuse_conversations")
        .await
        .unwrap();
    let result = import(&db, &env, bundle_bytes(&m, &files, Some(&folder)))
        .await
        .expect("imported");
    assert!(result.folder_copied);
}

// ─── Collecting on the source ────────────────────────────────────────────

#[test]
fn a_claude_session_is_collected_with_its_successor_sub_agents_and_checkpoints() {
    let (_tmp, root) = real_tempdir();
    let roots = ClaudeRoots {
        config_dir: root.join("claude"),
        temp_root: None,
    };
    let project = roots.config_dir.join("projects/-work-old");
    fs::create_dir_all(project.join(SID).join("subagents")).unwrap();
    let record = serde_json::json!({"type": "user", "sessionId": SID, "cwd": "/work/old",
        "timestamp": "2020-01-01T10:00:00.000Z", "message": {"role": "user", "content": "hello"}});
    fs::write(project.join(format!("{SID}.jsonl")), format!("{record}\n")).unwrap();
    fs::write(project.join(SID).join("subagents/agent-a1.jsonl"), "{}\n").unwrap();
    let successor = "99999999-2222-4333-8444-555555555555";
    let clear = serde_json::json!({"type": "user", "sessionId": successor, "cwd": "/work/old",
        "timestamp": "2020-01-01T10:00:00.004Z",
        "message": {"role": "user", "content": "<command-name>/clear</command-name>"}});
    fs::write(
        project.join(format!("{successor}.jsonl")),
        format!("{clear}\n"),
    )
    .unwrap();
    let checkpoints = roots.config_dir.join("file-history").join(SID);
    fs::create_dir_all(&checkpoints).unwrap();
    fs::write(checkpoints.join("abc@v1"), "body").unwrap();

    let collected = collect_claude(&roots, SID).expect("collected");
    let mut rels: Vec<(HistoryRoot, String)> = collected
        .files
        .iter()
        .map(|f| (f.root, f.rel.clone()))
        .collect();
    rels.sort();
    assert_eq!(
        rels,
        vec![
            (HistoryRoot::ClaudeProject, format!("{SID}.jsonl")),
            (
                HistoryRoot::ClaudeProject,
                format!("{SID}/subagents/agent-a1.jsonl")
            ),
            (HistoryRoot::ClaudeProject, format!("{successor}.jsonl")),
            (HistoryRoot::ClaudeFileHistory, format!("{SID}/abc@v1")),
        ]
    );
    assert_eq!(
        collected.claude_project_dir.as_deref(),
        Some(project.as_path())
    );
    for file in &collected.files {
        assert!(
            history_path_is_valid(file.root, &file.rel, SID),
            "{}",
            file.rel
        );
    }
    assert!(collect_claude(&roots, "missing-session").is_none());
}

#[test]
fn a_pi_session_is_collected_with_its_runs() {
    let roots = PiRoots {
        sessions_dir: fixture("pi_live/sessions"),
        session_map: None,
    };
    let pi_id = "01a1d126-9ac9-7728-9fa5-401873fae038";
    let collected = collect_pi(&roots, pi_id).expect("collected");
    assert_eq!(collected.files.len(), 2);
    assert!(collected.files[0].rel.ends_with(&format!("{pi_id}.jsonl")));
    assert!(collected.files[1].rel.ends_with("run-0/session.jsonl"));
    for file in &collected.files {
        assert!(
            history_path_is_valid(file.root, &file.rel, pi_id),
            "{}",
            file.rel
        );
    }
}

#[test]
fn a_codex_thread_is_collected_with_its_revert_base_and_sub_agent() {
    let (_tmp, root) = real_tempdir();
    let home = root.join("codex");
    let day = home.join("sessions/2026/12/01");
    fs::create_dir_all(&day).unwrap();
    fs::create_dir_all(home.join("archived_sessions")).unwrap();
    let base = "01a1f000-0000-7000-8000-000000000001";
    let child = "01a1f000-0000-7000-8000-000000000002";
    let unrelated = "01a1f000-0000-7000-8000-000000000003";
    // The thread forked from an archived base.
    fs::write(
        day.join(format!("rollout-2026-12-01T11-16-28-{THREAD}.jsonl")),
        codex_rollout(
            THREAD,
            "/w",
            serde_json::json!({
            "history_base": {"thread_id": base, "end_ordinal_exclusive": 3}}),
        ),
    )
    .unwrap();
    fs::write(
        home.join("archived_sessions")
            .join(format!("rollout-2026-11-30T09-00-00-{base}.jsonl")),
        codex_rollout(base, "/w", serde_json::json!({})),
    )
    .unwrap();
    // A sub-agent it spawned, and a thread that has nothing to do with it.
    fs::write(
        day.join(format!("rollout-2026-12-01T11-20-00-{child}.jsonl")),
        codex_rollout(
            child,
            "/w",
            serde_json::json!({
            "source": {"subagent": {"thread_spawn": {"parent_thread_id": THREAD}}}}),
        ),
    )
    .unwrap();
    fs::write(
        day.join(format!("rollout-2026-12-01T11-30-00-{unrelated}.jsonl")),
        codex_rollout(unrelated, "/w", serde_json::json!({})),
    )
    .unwrap();

    let collected = collect_codex(&home, THREAD).expect("collected");
    let mut rels: Vec<String> = collected.files.iter().map(|f| f.rel.clone()).collect();
    rels.sort();
    assert_eq!(
        rels,
        vec![
            format!("2026/12/01/rollout-2026-12-01T11-16-28-{THREAD}.jsonl"),
            format!("2026/12/01/rollout-2026-12-01T11-20-00-{child}.jsonl"),
            format!("rollout-2026-11-30T09-00-00-{base}.jsonl"),
        ]
    );
    assert!(collected
        .files
        .iter()
        .any(|f| f.root == HistoryRoot::CodexArchived));
    assert!(collect_codex(&home, "01a1f000-0000-7000-8000-00000000ffff").is_none());
}
