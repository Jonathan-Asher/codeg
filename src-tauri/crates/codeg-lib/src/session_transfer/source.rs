//! The source of a move: what goes, the probe, the upload, and the archive
//! left behind (see the module docs of `session_transfer`).

use std::collections::HashSet;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::Duration;

use chrono::Utc;
use sea_orm::{DatabaseConnection, EntityTrait};
use serde::de::DeserializeOwned;
use serde::Serialize;

use super::bundle::{
    folder_shape, receiver_stream, scan_folder, write_bundle, ChannelWriter, ChunkResult,
    FolderScan, FolderShape, SourceFile,
};
use super::paths::{home_relative, source_folder_is_safe};
use super::record::{self, MoveRecord};
use super::{
    is_supported_agent, refusal_of, BundleManifest, ConversationMeta, FolderSpec, FolderState,
    HistoryFile, HistoryOnlyReason, HistoryRoot, ImportProbeRequest, ImportProbeResponse,
    ImportResult, SourceInfo, SourcePaths, TagMeta, TransferRefusal, BUNDLE_VERSION,
    CONFIRM_THRESHOLD_BYTES, LARGE_FOLDER_BYTES, LARGE_FOLDER_FILES,
};
use crate::acp::manager::ConnectionManager;
use crate::app_error::AppCommandError;
use crate::db::entities::conversation::{self, ConversationKind};
use crate::db::entities::folder::{self, FolderKind};
use crate::db::service::{
    conversation_service, conversation_tag_service, remote_workspace_connection_service,
    work_task_service,
};
use crate::db::AppDatabase;
use crate::models::{AgentType, ToHeaderMap};
use crate::session_move::relocate::{self, ClaudeRoots, PiRoots};
use crate::session_move::{MoveEnv, MoveRefusal};
use crate::web::event_bridge::EventEmitter;

/// Most files one session's history may hold (a bound on a runaway walk).
const MAX_HISTORY_FILES: usize = 50_000;

// ─── The other computer ──────────────────────────────────────────────────

/// A codeg server the move goes to: a saved connection's address and token.
/// (No `Debug`: the token must not reach a log.)
#[derive(Clone)]
pub struct TargetLink {
    pub name: String,
    pub base_url: String,
    pub token: String,
    pub headers: reqwest::header::HeaderMap,
    pub connection_id: Option<i32>,
}

impl TargetLink {
    /// The saved connection `connection_id` of this codeg.
    pub async fn from_connection(
        conn: &DatabaseConnection,
        connection_id: i32,
    ) -> Result<Self, AppCommandError> {
        let info = remote_workspace_connection_service::get(conn, connection_id)
            .await
            .map_err(AppCommandError::db)?
            .ok_or(TransferRefusal::ConnectionNotFound)?;
        Ok(Self {
            name: info.name,
            base_url: info.base_url.trim_end_matches('/').to_string(),
            token: info.token.trim().to_string(),
            headers: info.headers.to_header_map(),
            connection_id: Some(connection_id),
        })
    }

    fn url(&self, command: &str) -> String {
        format!("{}/api/{command}", self.base_url)
    }
}

/// One client for every move: no redirects (a token never follows one), a
/// bounded connect, and no overall deadline — an upload takes as long as the
/// folder does.
fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .tcp_keepalive(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

/// A request error with its causes, for `detail`.
fn error_detail(err: &reqwest::Error) -> String {
    let mut out = err.to_string();
    let mut source = std::error::Error::source(err);
    while let Some(cause) = source {
        out.push_str(": ");
        out.push_str(&cause.to_string());
        source = cause.source();
    }
    out
}

fn unreachable_error(err: &reqwest::Error) -> AppCommandError {
    TransferRefusal::TargetUnreachable.error_with(Some(error_detail(err)))
}

/// Read a reply of the target: its JSON, or its error as it sent it (a
/// refusal reaches the user in the target's words), or what a missing
/// endpoint means — a codeg from before moves.
async fn read_reply<T: DeserializeOwned>(
    response: reqwest::Response,
) -> Result<T, AppCommandError> {
    let status = response.status();
    let body = response.bytes().await.map_err(|e| unreachable_error(&e))?;
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(AppCommandError::authentication_failed(
            "The other computer no longer accepts this server's saved token",
        ));
    }
    if !status.is_success() {
        let structured = serde_json::from_slice::<AppCommandError>(&body).ok();
        if let Some(error) = structured.as_ref().filter(|e| refusal_of(e).is_some()) {
            return Err(error.clone());
        }
        if status == reqwest::StatusCode::NOT_FOUND
            || status == reqwest::StatusCode::METHOD_NOT_ALLOWED
        {
            return Err(TransferRefusal::TargetOutdated.error_with(Some(format!("HTTP {status}"))));
        }
        if let Some(error) = structured {
            return Err(error);
        }
        return Err(TransferRefusal::TransferFailed.error_with(Some(format!(
            "HTTP {status}: {}",
            String::from_utf8_lossy(&body)
                .chars()
                .take(500)
                .collect::<String>()
        ))));
    }
    serde_json::from_slice(&body).map_err(|e| {
        TransferRefusal::TargetOutdated.error_with(Some(format!("unexpected answer: {e}")))
    })
}

/// Ask the target what a move would do there.
pub async fn probe(
    target: &TargetLink,
    request: &ImportProbeRequest,
) -> Result<ImportProbeResponse, AppCommandError> {
    let response = client()
        .post(target.url("session_import_probe"))
        .bearer_auth(&target.token)
        .headers(target.headers.clone())
        .json(request)
        .timeout(Duration::from_secs(60))
        .send()
        .await
        .map_err(|e| unreachable_error(&e))?;
    read_reply(response).await
}

// ─── This computer ───────────────────────────────────────────────────────

/// Where this machine's agents keep their sessions.
#[derive(Debug, Clone)]
pub struct SourceEnv {
    pub home: PathBuf,
    pub move_env: MoveEnv,
    pub codex_home: PathBuf,
}

impl SourceEnv {
    pub async fn resolve(db: &AppDatabase, data_dir: &Path) -> Result<Self, AppCommandError> {
        let home = dirs::home_dir()
            .ok_or_else(|| AppCommandError::configuration_missing("No home folder"))?;
        let move_env = MoveEnv::resolve(db, data_dir).await;
        let codex_env = crate::commands::acp::codex_store_env(&db.conn)
            .await
            .unwrap_or_default();
        let codex_home = crate::parsers::codex::resolve_codex_home_dir_for_env(
            &crate::parsers::AgentEnv::from_overrides(codex_env),
        );
        Ok(Self {
            home,
            move_env,
            codex_home,
        })
    }
}

/// A session's history files on this machine, and the directories they
/// were found in (rewritten on the target).
#[derive(Debug, Clone, Default)]
pub struct CollectedHistory {
    pub files: Vec<SourceFile>,
    pub claude_project_dir: Option<PathBuf>,
    pub claude_config_dir: Option<PathBuf>,
    pub pi_session_dir: Option<PathBuf>,
    pub codex_home: Option<PathBuf>,
}

impl CollectedHistory {
    pub fn bytes(&self) -> u64 {
        self.files.iter().map(|file| file.size).sum()
    }
}

/// Every regular file under `dir`, as `<base>/<relative path>` of `root`.
fn push_tree(files: &mut Vec<SourceFile>, root: HistoryRoot, base: &str, dir: &Path) {
    for entry in walkdir::WalkDir::new(dir)
        .follow_links(false)
        .min_depth(1)
        .sort_by_file_name()
        .into_iter()
        .filter_map(Result::ok)
    {
        if files.len() >= MAX_HISTORY_FILES {
            tracing::warn!(
                "[session-transfer] {}: too many files; the rest stay",
                dir.display()
            );
            return;
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let Some(rel) = entry
            .path()
            .strip_prefix(dir)
            .ok()
            .and_then(|rel| rel.to_str())
            .map(|rel| format!("{base}/{}", rel.replace(std::path::MAIN_SEPARATOR, "/")))
        else {
            continue;
        };
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        files.push(SourceFile {
            root,
            rel,
            abs: entry.path().to_path_buf(),
            size: meta.len(),
        });
    }
}

/// Claude Code: the transcript and its `/clear` successors, each with its
/// `<id>/` folder (sub-agents, tool results) and its file checkpoints.
pub fn collect_claude(roots: &ClaudeRoots, session_id: &str) -> Option<CollectedHistory> {
    let (src_dir, chain) = relocate::claude_transcript_chain(roots, session_id)?;
    let mut files = Vec::new();
    for (id, path) in &chain {
        let size = fs::metadata(path).ok()?.len();
        files.push(SourceFile {
            root: HistoryRoot::ClaudeProject,
            rel: format!("{id}.jsonl"),
            abs: path.clone(),
            size,
        });
        let folder = src_dir.join(id);
        if folder.is_dir() {
            push_tree(&mut files, HistoryRoot::ClaudeProject, id, &folder);
        }
        let checkpoints = roots.config_dir.join("file-history").join(id);
        if checkpoints.is_dir() {
            push_tree(&mut files, HistoryRoot::ClaudeFileHistory, id, &checkpoints);
        }
    }
    Some(CollectedHistory {
        files,
        claude_project_dir: Some(src_dir),
        claude_config_dir: Some(roots.config_dir.clone()),
        ..Default::default()
    })
}

/// Codex: the thread's rollouts with the history they point at and its
/// sub-agents' (`parsers::codex::thread_files_for_transfer`). Only read.
pub fn collect_codex(codex_home: &Path, thread_id: &str) -> Option<CollectedHistory> {
    let sessions = codex_home.join("sessions");
    let archived = codex_home.join("archived_sessions");
    let mut files = Vec::new();
    for path in crate::parsers::codex::thread_files_for_transfer(codex_home, thread_id) {
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        let (root, rel) = if let Ok(rel) = path.strip_prefix(&sessions) {
            (HistoryRoot::CodexSessions, rel)
        } else if let Ok(rel) = path.strip_prefix(&archived) {
            (HistoryRoot::CodexArchived, rel)
        } else {
            continue;
        };
        let Some(rel) = rel
            .to_str()
            .map(|rel| rel.replace(std::path::MAIN_SEPARATOR, "/"))
        else {
            continue;
        };
        if !super::bundle::history_path_is_valid(root, &rel, thread_id) {
            tracing::warn!(
                "[session-transfer] codex rollout {} is not where codex files them; left out",
                path.display()
            );
            continue;
        }
        files.push(SourceFile {
            root,
            rel,
            abs: path.clone(),
            size: meta.len(),
        });
    }
    // The thread's own rollout must be among them.
    let own = files
        .iter()
        .any(|file| file.root == HistoryRoot::CodexSessions && file.rel.contains(thread_id));
    own.then(|| CollectedHistory {
        files,
        codex_home: Some(codex_home.to_path_buf()),
        ..Default::default()
    })
}

/// pi: the session file and its `<stem>/` folder (sub-agent runs, forks).
pub fn collect_pi(roots: &PiRoots, session_id: &str) -> Option<CollectedHistory> {
    let file = relocate::find_pi_session_file(&roots.sessions_dir, session_id)?;
    let dir = file.parent()?.to_path_buf();
    let name = file.file_name()?.to_str()?.to_string();
    let stem = name.strip_suffix(".jsonl")?.to_string();
    let size = fs::metadata(&file).ok()?.len();
    let mut files = vec![SourceFile {
        root: HistoryRoot::PiSession,
        rel: name,
        abs: file.clone(),
        size,
    }];
    let runs = dir.join(&stem);
    if runs.is_dir() {
        push_tree(&mut files, HistoryRoot::PiSession, &stem, &runs);
    }
    Some(CollectedHistory {
        files,
        pi_session_dir: Some(dir),
        ..Default::default()
    })
}

/// The history of `session_id` for `agent`.
pub fn collect_history(
    env: &SourceEnv,
    agent: AgentType,
    session_id: &str,
) -> Option<CollectedHistory> {
    let collected = match agent {
        AgentType::ClaudeCode => collect_claude(&env.move_env.claude, session_id),
        AgentType::Codex => collect_codex(&env.codex_home, session_id),
        AgentType::Pi => collect_pi(&env.move_env.pi, session_id),
        _ => None,
    }?;
    (!collected.files.is_empty()).then_some(collected)
}

async fn collect_history_blocking(
    env: &SourceEnv,
    agent: AgentType,
    session_id: &str,
) -> Result<CollectedHistory, AppCommandError> {
    let (env, session_id) = (env.clone(), session_id.to_string());
    tokio::task::spawn_blocking(move || collect_history(&env, agent, &session_id))
        .await
        .map_err(|e| TransferRefusal::TransferFailed.error_with(Some(e.to_string())))?
        .ok_or_else(|| TransferRefusal::HistoryNotFound.into())
}

/// A session that can go, as it stands now.
#[derive(Debug, Clone)]
pub struct Prepared {
    pub row: conversation::Model,
    pub agent: AgentType,
    pub session_id: String,
    /// The folder that goes (or is found on the target).
    pub root: PathBuf,
    /// The agent's directory: `root` or inside it.
    pub cwd: PathBuf,
    pub cwd_relative: String,
    /// `root` under this home, the default place on the target.
    pub home_relative: Option<String>,
    pub meta: ConversationMeta,
}

fn from_move_refusal(refusal: MoveRefusal) -> TransferRefusal {
    match refusal {
        MoveRefusal::ResumePending => TransferRefusal::ResumePending,
        _ => TransferRefusal::ConversationRunning,
    }
}

/// The conversation row as the target recreates it.
async fn conversation_meta(
    conn: &DatabaseConnection,
    row: &conversation::Model,
) -> ConversationMeta {
    let status = serde_json::to_value(&row.status)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "pending_review".to_string());
    let tag_ids = conversation_tag_service::tag_ids_by_conversation(conn, &[row.id])
        .await
        .ok()
        .and_then(|mut map| map.remove(&row.id))
        .unwrap_or_default();
    let tags = if tag_ids.is_empty() {
        Vec::new()
    } else {
        conversation_tag_service::list_tags(conn)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|tag| tag_ids.contains(&tag.id))
            .map(|tag| TagMeta {
                global: tag.folder_id.is_none(),
                name: tag.name,
                color: tag.color,
            })
            .collect()
    };
    ConversationMeta {
        title: row.title.clone(),
        title_locked: row.title_locked,
        status,
        model: row.model.clone(),
        git_branch: row.git_branch.clone(),
        message_count: row.message_count,
        created_at: row.created_at,
        updated_at: row.updated_at,
        tags,
    }
}

/// Check the session can go now (nothing of it runs or is about to), and
/// say what goes. Changes nothing.
pub async fn prepare(
    db: &AppDatabase,
    manager: &ConnectionManager,
    env: &SourceEnv,
    conversation_id: i32,
) -> Result<Prepared, AppCommandError> {
    let conn = &db.conn;
    let row = conversation_service::find_live_row(conn, conversation_id)
        .await?
        .ok_or(TransferRefusal::ConversationNotFound)?;
    if row.kind != ConversationKind::Regular || row.parent_id.is_some() {
        return Err(TransferRefusal::UnsupportedConversation.into());
    }
    let folder = folder::Entity::find_by_id(row.folder_id)
        .one(conn)
        .await
        .map_err(|e| {
            AppCommandError::database_error("Database operation failed").with_detail(e.to_string())
        })?
        .ok_or(TransferRefusal::ConversationNotFound)?;
    if folder.kind == FolderKind::Chat {
        return Err(TransferRefusal::UnsupportedConversation.into());
    }
    let agent = conversation_service::parse_agent_type(&row.agent_type);
    if !is_supported_agent(agent) {
        return Err(TransferRefusal::UnsupportedAgent.into());
    }
    let session_id = row
        .external_id
        .clone()
        .filter(|id| crate::commands::quick_ask::is_safe_session_id(id))
        .ok_or(TransferRefusal::NoSession)?;
    if work_task_service::conversation_has_live_task(conn, row.id).await? {
        return Err(TransferRefusal::WorkTaskLinked.into());
    }
    let limit_continue_on = crate::acp::limit_continue::load_limit_continue_settings(conn)
        .await
        .enabled;
    crate::session_move::refuse_if_pending(&row, limit_continue_on)
        .map_err(|refusal| AppCommandError::from(from_move_refusal(refusal)))?;
    let held = manager
        .connections_holding_conversation(row.id, agent, Some(session_id.as_str()))
        .await;
    if held.iter().any(|held| held.busy) {
        return Err(TransferRefusal::ConversationRunning.into());
    }
    if agent == AgentType::ClaudeCode
        && env.move_env.check_registry
        && manager
            .outside_writer_of(agent, &session_id, &env.move_env.claude_runtime_env)
            .await
            .is_some()
    {
        return Err(TransferRefusal::RunningElsewhere.into());
    }

    let cwd = PathBuf::from(conversation_service::effective_working_dir(
        row.origin_cwd.as_deref(),
        &folder.path,
    ));
    let folder_path = PathBuf::from(&folder.path);
    let root = if cwd.starts_with(&folder_path) {
        folder_path
    } else {
        cwd.clone()
    };
    if !root.is_dir() {
        return Err(TransferRefusal::FolderMissing.into());
    }
    if !source_folder_is_safe(&env.home, &root) {
        return Err(TransferRefusal::FolderUnsafe.into());
    }
    let cwd_relative = cwd
        .strip_prefix(&root)
        .ok()
        .and_then(|rel| {
            rel.components()
                .map(|c| c.as_os_str().to_str().map(str::to_string))
                .collect::<Option<Vec<_>>>()
        })
        .map(|parts| parts.join("/"))
        .unwrap_or_default();
    let home_relative = home_relative(&env.home, &root);
    let meta = conversation_meta(conn, &row).await;
    Ok(Prepared {
        row,
        agent,
        session_id,
        root,
        cwd,
        cwd_relative,
        home_relative,
        meta,
    })
}

/// Where the folder goes: the path the user chose, else the same place
/// under the target's home. `None` when neither can be said (a folder
/// outside this home, and no choice yet).
pub fn folder_spec(prepared: &Prepared, target_folder: Option<&str>) -> Option<FolderSpec> {
    match target_folder
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(absolute) => Some(FolderSpec {
            home_relative: prepared.home_relative.clone(),
            absolute: Some(absolute.to_string()),
        }),
        None => prepared.home_relative.clone().map(|rel| FolderSpec {
            home_relative: Some(rel),
            absolute: None,
        }),
    }
}

/// Whether the target already has this session (a conversation or its
/// files).
pub fn is_duplicate(probe: &ImportProbeResponse) -> bool {
    probe.existing_conversation_id.is_some() || probe.history_exists
}

/// Keep who the saved connection's server says it is, so the link to the
/// moved session (`?server=<instance>`) opens in that server's window.
async fn remember_target(db: &AppDatabase, target: &TargetLink, answer: &ImportProbeResponse) {
    let (Some(connection_id), Some(instance_id)) = (target.connection_id, &answer.instance_id)
    else {
        return;
    };
    if !crate::instance_identity::is_instance_id(instance_id) {
        return;
    }
    let identity = crate::instance_identity::InstanceIdentity {
        instance_id: instance_id.clone(),
        name: answer.instance_name.clone().unwrap_or_default(),
    };
    if let Err(e) =
        crate::instance_identity::remember_remote_identity(&db.conn, connection_id, Some(&identity))
            .await
    {
        tracing::warn!("[session-transfer] identity of connection {connection_id} not kept: {e}");
    }
}

/// The target is this codeg itself (a saved connection back to it).
fn is_this_instance(probe: &ImportProbeResponse) -> bool {
    probe.instance_id.is_some()
        && probe.instance_id.as_deref() == crate::instance_identity::current_id()
}

/// Why the target cannot take the session, from its probe — all but a plain
/// duplicate, which "replace" answers.
pub fn assess(probe: &ImportProbeResponse) -> Result<(), AppCommandError> {
    if is_this_instance(probe) {
        return Err(TransferRefusal::AlreadyOnTarget
            .error_with(Some("that server is this codeg itself".into())));
    }
    if probe.version != BUNDLE_VERSION {
        return Err(TransferRefusal::TargetOutdated.error_with(Some(format!(
            "bundle version {} there, {BUNDLE_VERSION} here",
            probe.version
        ))));
    }
    if let Some(code) = &probe.refusal {
        return Err(TransferRefusal::from_code(code)
            .unwrap_or(TransferRefusal::TransferFailed)
            .into());
    }
    match probe.folder_state {
        FolderState::Unknown => return Err(TransferRefusal::TargetFolderInvalid.into()),
        FolderState::NotADirectory => return Err(TransferRefusal::TargetFolderConflict.into()),
        FolderState::Missing | FolderState::Exists => {}
    }
    if !probe.folder_writable {
        return Err(TransferRefusal::TargetFolderNotWritable.into());
    }
    if is_duplicate(probe) && !probe.replace_allowed {
        return Err(TransferRefusal::CodexAlreadyOnTarget.into());
    }
    Ok(())
}

// ─── The plan ────────────────────────────────────────────────────────────

/// One history file of a plan.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanFile {
    pub root: HistoryRoot,
    pub path: String,
    pub size: u64,
}

/// What a move of one session to one server would do, for the dialog.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferPlan {
    pub conversation_id: i32,
    pub agent_type: AgentType,
    pub server_name: String,
    pub connection_id: Option<i32>,
    pub source_folder: String,
    pub source_cwd: String,
    /// The folder under this home (`None`: outside it; the target folder
    /// must be chosen).
    pub home_relative: Option<String>,
    /// Where the folder lands on the target, as it answered.
    pub target_folder: Option<String>,
    pub target: Option<ImportProbeResponse>,
    pub history: Vec<PlanFile>,
    pub history_bytes: u64,
    /// The folder is missing there: it is copied, or (only the history
    /// going) made empty. The user chooses; the plan says which it suggests.
    pub folder_missing: bool,
    /// The folder is missing there and goes with the session (the plan's
    /// choice; `history_only` is the other).
    pub copies_folder: bool,
    /// The folder is missing there and only the history goes: the folder is
    /// made empty there, its files stay here (the plan's choice).
    pub history_only: bool,
    /// The target can make the folder empty (an older codeg cannot).
    pub history_only_available: bool,
    /// Why only the history is suggested, and chosen above, for a missing
    /// folder; `None`: copying is.
    pub history_only_reason: Option<HistoryOnlyReason>,
    /// What a copy of the folder would carry, whenever it is missing there
    /// (whichever is chosen).
    pub folder: Option<FolderScan>,
    /// The folder's top level, whenever it is missing there.
    pub folder_shape: Option<FolderShape>,
    /// Why copying the missing folder cannot go (room there) while moving
    /// only the history can. Shown with the copy choice.
    pub copy_refusal: Option<AppCommandError>,
    /// What the plan's choice sends.
    pub total_bytes: u64,
    pub confirm_threshold_bytes: u64,
    pub needs_confirm: bool,
    /// The target already has this session: "replace" is needed.
    pub duplicate: bool,
    pub replace_allowed: bool,
    /// Why the move cannot go ahead whichever way the folder goes (the
    /// target's answer, a target folder to choose, no room even for the
    /// history).
    pub refusal: Option<AppCommandError>,
}

/// Why only the history should go for a folder missing on the target:
/// the copy does not fit there, or the folder holds many projects, or it is
/// large. `None` when copying it is fine (a normal project folder).
pub fn history_only_reason(
    scan: &FolderScan,
    shape: &FolderShape,
    copy_refused: bool,
) -> Option<HistoryOnlyReason> {
    if copy_refused {
        Some(HistoryOnlyReason::TooLarge)
    } else if shape.holds_many_projects() {
        Some(HistoryOnlyReason::ManyProjects)
    } else if scan.bytes >= LARGE_FOLDER_BYTES || scan.files >= LARGE_FOLDER_FILES {
        Some(HistoryOnlyReason::Large)
    } else {
        None
    }
}

/// Settle what the plan sends, once the target answered and (for a missing
/// folder) the folder was read: the room there for the history alone and
/// for the copy, whether only the history is suggested, and the totals of
/// the choice made. Changes nothing anywhere.
pub fn settle_plan(plan: &mut TransferPlan, scan: Option<FolderScan>, shape: Option<FolderShape>) {
    plan.folder_missing = plan
        .target
        .as_ref()
        .is_some_and(|answer| answer.folder_state == FolderState::Missing);
    plan.history_only_available = plan
        .target
        .as_ref()
        .is_some_and(|answer| answer.can_create_folder);
    if plan.folder_missing {
        plan.folder = scan;
        plan.folder_shape = shape;
    }
    let folder_bytes = plan.folder.as_ref().map_or(0, |scan| scan.bytes);
    if plan.refusal.is_none() {
        // (No answer means a refusal is set already.)
        if let Some(answer) = &plan.target {
            plan.refusal = super::check_target_room(plan.history_bytes, answer).err();
            if plan.refusal.is_none() && plan.folder_missing {
                plan.copy_refusal =
                    super::check_target_room(plan.history_bytes + folder_bytes, answer).err();
            }
        }
    }
    plan.history_only_reason = match (&plan.folder, &plan.folder_shape) {
        (Some(scan), Some(shape)) if plan.folder_missing => {
            history_only_reason(scan, shape, plan.copy_refusal.is_some())
        }
        _ => None,
    };
    plan.history_only =
        plan.folder_missing && plan.history_only_available && plan.history_only_reason.is_some();
    plan.copies_folder = plan.folder_missing && !plan.history_only;
    plan.total_bytes = plan.history_bytes + if plan.copies_folder { folder_bytes } else { 0 };
    plan.needs_confirm = plan.total_bytes > CONFIRM_THRESHOLD_BYTES;
}

/// Say what moving `conversation_id` to `target` would do. Refusals of the
/// session itself are errors; what the target says ends up in the plan.
pub async fn plan_transfer(
    db: &AppDatabase,
    manager: &ConnectionManager,
    env: &SourceEnv,
    target: &TargetLink,
    conversation_id: i32,
    target_folder: Option<&str>,
) -> Result<TransferPlan, AppCommandError> {
    let prepared = prepare(db, manager, env, conversation_id).await?;
    let history = collect_history_blocking(env, prepared.agent, &prepared.session_id).await?;
    let mut plan = TransferPlan {
        conversation_id,
        agent_type: prepared.agent,
        server_name: target.name.clone(),
        connection_id: target.connection_id,
        source_folder: prepared.root.to_string_lossy().to_string(),
        source_cwd: prepared.cwd.to_string_lossy().to_string(),
        home_relative: prepared.home_relative.clone(),
        target_folder: None,
        target: None,
        history: history
            .files
            .iter()
            .map(|file| PlanFile {
                root: file.root,
                path: file.rel.clone(),
                size: file.size,
            })
            .collect(),
        history_bytes: history.bytes(),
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
    };
    match folder_spec(&prepared, target_folder) {
        None => plan.refusal = Some(TransferRefusal::TargetFolderRequired.into()),
        Some(spec) => {
            let request = ImportProbeRequest {
                agent_type: prepared.agent,
                session_id: prepared.session_id.clone(),
                folder: spec,
                cwd_relative: prepared.cwd_relative.clone(),
            };
            match probe(target, &request).await {
                Ok(answer) => {
                    remember_target(db, target, &answer).await;
                    plan.target_folder = answer.target_folder.clone();
                    plan.refusal = assess(&answer).err();
                    plan.duplicate = is_duplicate(&answer);
                    plan.replace_allowed = answer.replace_allowed;
                    plan.target = Some(answer);
                }
                Err(e) => plan.refusal = Some(e),
            }
        }
    }
    let missing = plan
        .target
        .as_ref()
        .is_some_and(|answer| answer.folder_state == FolderState::Missing);
    let (scan, shape) = if missing {
        // Read for both choices: what a copy carries, and whether the folder
        // is one project or a parent of many.
        let root = prepared.root.clone();
        let (scan, shape) =
            tokio::task::spawn_blocking(move || (scan_folder(&root), folder_shape(&root)))
                .await
                .map_err(|e| TransferRefusal::TransferFailed.error_with(Some(e.to_string())))?;
        let scan =
            scan.map_err(|e| TransferRefusal::FolderMissing.error_with(Some(e.to_string())))?;
        (Some(scan), Some(shape))
    } else {
        (None, None)
    };
    settle_plan(&mut plan, scan, shape);
    Ok(plan)
}

// ─── The move ────────────────────────────────────────────────────────────

/// What the user chose in the dialog.
#[derive(Debug, Clone, Default)]
pub struct RunOptions {
    pub target_folder: Option<String>,
    pub replace: bool,
    /// When the folder is missing there: make it empty and send only the
    /// history, instead of copying it. (No effect when it is there.)
    pub history_only: bool,
}

/// A move that went through.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferOutcome {
    /// The conversation here (now archived).
    pub conversation_id: i32,
    pub server_name: String,
    pub connection_id: Option<i32>,
    /// The new conversation there.
    pub target: ImportResult,
    /// The link that opens it in that server's window.
    pub link: String,
    /// The conversation here was archived (marked completed, with its move
    /// record).
    pub archived: bool,
}

/// Sessions being moved right now: one move of a session at a time.
fn moving() -> &'static Mutex<HashSet<i32>> {
    static MOVING: OnceLock<Mutex<HashSet<i32>>> = OnceLock::new();
    MOVING.get_or_init(|| Mutex::new(HashSet::new()))
}

struct MovingGuard(i32);

impl MovingGuard {
    fn claim(conversation_id: i32) -> Result<Self, AppCommandError> {
        let mut set = moving().lock().unwrap_or_else(PoisonError::into_inner);
        if !set.insert(conversation_id) {
            return Err(TransferRefusal::ConversationRunning.into());
        }
        Ok(Self(conversation_id))
    }
}

impl Drop for MovingGuard {
    fn drop(&mut self) {
        moving()
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&self.0);
    }
}

/// Close what holds the session open and wait until its agent has gone, so
/// nothing writes its history while it is read.
async fn close_session(
    manager: &ConnectionManager,
    env: &MoveEnv,
    prepared: &Prepared,
) -> Result<(), AppCommandError> {
    let held = manager
        .connections_holding_conversation(
            prepared.row.id,
            prepared.agent,
            Some(prepared.session_id.as_str()),
        )
        .await;
    if held.iter().any(|held| held.busy) {
        return Err(TransferRefusal::ConversationRunning.into());
    }
    for held in &held {
        if !manager.disconnect_and_wait(held, env.close_timeout).await {
            return Err(TransferRefusal::SessionClosing.into());
        }
    }
    if prepared.agent == AgentType::ClaudeCode
        && env.check_registry
        && !crate::session_move::wait_until_unregistered(env, &prepared.session_id).await
    {
        return Err(TransferRefusal::SessionClosing.into());
    }
    Ok(())
}

/// The link to the new conversation: the target's own, naming its instance;
/// else one naming the saved connection, which the desktop matches too.
fn target_link_uri(target: &TargetLink, result: &ImportResult) -> String {
    result
        .link
        .clone()
        .filter(|link| link.contains("server="))
        .unwrap_or_else(|| {
            format!(
                "codeg://session/{}?server={}",
                result.conversation_id,
                urlencoding::encode(&target.name)
            )
        })
}

/// The manifest for `prepared` with `history`.
pub fn build_manifest(
    env: &SourceEnv,
    prepared: &Prepared,
    history: &CollectedHistory,
    folder: FolderSpec,
    copies_folder: bool,
    folder_scan: Option<&FolderScan>,
    replace: bool,
) -> BundleManifest {
    fn s(p: &Path) -> String {
        p.to_string_lossy().to_string()
    }
    let identity = crate::instance_identity::current();
    let root_canonical = fs::canonicalize(&prepared.root)
        .ok()
        .filter(|real| *real != prepared.root)
        .map(|real| s(&real));
    BundleManifest {
        version: BUNDLE_VERSION,
        agent_type: prepared.agent,
        session_id: prepared.session_id.clone(),
        source: SourceInfo {
            instance_id: identity.map(|i| i.instance_id.clone()),
            instance_name: identity.map(|i| i.name.clone()),
            conversation_id: prepared.row.id,
            link: Some(match identity {
                Some(i) => format!(
                    "codeg://session/{}?server={}",
                    prepared.row.id, i.instance_id
                ),
                None => format!("codeg://session/{}", prepared.row.id),
            }),
        },
        paths: SourcePaths {
            home: s(&env.home),
            root: s(&prepared.root),
            root_canonical,
            cwd: s(&prepared.cwd),
            claude_project_dir: history.claude_project_dir.as_deref().map(s),
            claude_config_dir: history.claude_config_dir.as_deref().map(s),
            pi_session_dir: history.pi_session_dir.as_deref().map(s),
            codex_home: history.codex_home.as_deref().map(s),
        },
        folder,
        cwd_relative: prepared.cwd_relative.clone(),
        copies_folder,
        creates_folder: false,
        replace,
        conversation: prepared.meta.clone(),
        files: history
            .files
            .iter()
            .map(|file| HistoryFile {
                root: file.root,
                path: file.rel.clone(),
                size: file.size,
            })
            .collect(),
        folder_bytes: folder_scan.map_or(0, |scan| scan.bytes),
        folder_entries: folder_scan.map_or(0, |scan| scan.files + scan.dirs + scan.symlinks),
    }
}

/// Stream the bundle to the target and read its answer.
async fn upload(
    target: &TargetLink,
    manifest: BundleManifest,
    files: Vec<SourceFile>,
    folder: Option<PathBuf>,
) -> Result<ImportResult, AppCommandError> {
    let (tx, rx) = tokio::sync::mpsc::channel::<ChunkResult>(8);
    let error_tx = tx.clone();
    let writer = tokio::task::spawn_blocking(move || -> io::Result<()> {
        let result = write_bundle(ChannelWriter::new(tx), &manifest, &files, folder.as_deref())
            .and_then(|(mut out, _)| out.flush());
        if let Err(e) = &result {
            // The upload must fail, not end as a short bundle.
            let _ = error_tx.blocking_send(Err(io::Error::new(e.kind(), e.to_string())));
        }
        result
    });
    let body = reqwest::Body::wrap_stream(receiver_stream(rx));
    let sent = client()
        .post(target.url("session_import"))
        .bearer_auth(&target.token)
        .headers(target.headers.clone())
        .header(reqwest::header::CONTENT_TYPE, "application/zstd")
        .body(body)
        .send()
        .await;
    let written = writer.await;
    // (what went wrong writing, and whether it was only the upload stopping)
    let written_error: Option<(String, bool)> = match &written {
        Ok(Ok(())) => None,
        Ok(Err(e)) => Some((e.to_string(), e.kind() == io::ErrorKind::BrokenPipe)),
        Err(e) => Some((e.to_string(), false)),
    };
    let response = match sent {
        Ok(response) => response,
        Err(e) => {
            return Err(match written_error {
                Some((cause, false)) => TransferRefusal::TransferFailed.error_with(Some(cause)),
                _ => unreachable_error(&e),
            })
        }
    };
    let result: ImportResult = read_reply(response).await?;
    if let Some((cause, _)) = written_error {
        // The target took a bundle this side did not finish: impossible with
        // an intact stream, so say so rather than archive anything.
        return Err(TransferRefusal::TransferFailed.error_with(Some(cause)));
    }
    Ok(result)
}

/// Archive the source in codeg only: completed (off the default lists),
/// with a record linking to the copy. Never touches the agent's own files —
/// a Codex thread stays as it is in Codex.
async fn archive_source(
    db: &AppDatabase,
    emitter: &EventEmitter,
    conversation_id: i32,
    target: &TargetLink,
    result: &ImportResult,
    link: &str,
) -> bool {
    let record = MoveRecord {
        server_name: Some(target.name.clone()),
        instance_id: result.instance_id.clone(),
        conversation_id: Some(result.conversation_id),
        link: Some(link.to_string()),
        folder_path: Some(result.folder_path.clone()),
        connection_id: target.connection_id,
        moved_at: Utc::now(),
    };
    let mut ok = true;
    if let Err(e) = record::save_moved_to(&db.conn, conversation_id, &record).await {
        tracing::warn!(
            "[session-transfer] conversation {conversation_id}: move record not kept: {e}"
        );
        ok = false;
    }
    if let Err(e) = crate::commands::conversations::update_conversation_status_core(
        &db.conn,
        conversation_id,
        "completed".to_string(),
    )
    .await
    {
        tracing::warn!("[session-transfer] conversation {conversation_id}: not archived: {e}");
        ok = false;
    }
    crate::commands::conversations::emit_conversation_upsert(emitter, &db.conn, conversation_id)
        .await;
    ok
}

/// Move `conversation_id` to `target`: check, probe, close it here, stream
/// the bundle, archive it here. A failure before the target's answer
/// changes nothing on either side (the target undoes a partial import).
pub async fn run_transfer(
    db: &AppDatabase,
    emitter: &EventEmitter,
    manager: &ConnectionManager,
    env: &SourceEnv,
    target: &TargetLink,
    conversation_id: i32,
    options: RunOptions,
) -> Result<TransferOutcome, AppCommandError> {
    let _moving = MovingGuard::claim(conversation_id)?;
    let prepared = prepare(db, manager, env, conversation_id).await?;
    let spec = folder_spec(&prepared, options.target_folder.as_deref())
        .ok_or(TransferRefusal::TargetFolderRequired)?;
    let request = ImportProbeRequest {
        agent_type: prepared.agent,
        session_id: prepared.session_id.clone(),
        folder: spec.clone(),
        cwd_relative: prepared.cwd_relative.clone(),
    };
    let answer = probe(target, &request).await?;
    remember_target(db, target, &answer).await;
    assess(&answer)?;
    if is_duplicate(&answer) && !options.replace {
        return Err(TransferRefusal::AlreadyOnTarget.into());
    }
    let missing = answer.folder_state == FolderState::Missing;
    let creates_folder = missing && options.history_only;
    let copies_folder = missing && !options.history_only;
    if creates_folder && !answer.can_create_folder {
        return Err(TransferRefusal::TargetOutdated.error_with(Some(
            "it cannot make an empty folder for a move of only the history".into(),
        )));
    }

    close_session(manager, &env.move_env, &prepared).await?;
    // Read after the close: the agent may have written its last records.
    let history = collect_history_blocking(env, prepared.agent, &prepared.session_id).await?;
    let folder_scan = if copies_folder {
        let root = prepared.root.clone();
        Some(
            tokio::task::spawn_blocking(move || scan_folder(&root))
                .await
                .map_err(|e| TransferRefusal::TransferFailed.error_with(Some(e.to_string())))?
                .map_err(|e| TransferRefusal::FolderMissing.error_with(Some(e.to_string())))?,
        )
    } else {
        None
    };
    super::check_target_room(
        history.bytes() + folder_scan.as_ref().map_or(0, |scan| scan.bytes),
        &answer,
    )?;
    let mut manifest = build_manifest(
        env,
        &prepared,
        &history,
        spec,
        copies_folder,
        folder_scan.as_ref(),
        options.replace,
    );
    manifest.creates_folder = creates_folder;
    tracing::info!(
        "[session-transfer] conversation {conversation_id}: moving {} session {} to {} ({} \
         history files, {} bytes; folder {})",
        prepared.agent.as_wire(),
        prepared.session_id,
        target.name,
        history.files.len(),
        history.bytes(),
        match &folder_scan {
            Some(scan) => format!("copied, {} files, {} bytes", scan.files, scan.bytes),
            None if creates_folder => "left here, made empty there".to_string(),
            None => "already there".to_string(),
        }
    );
    let folder = copies_folder.then(|| prepared.root.clone());
    let result = upload(target, manifest, history.files, folder).await?;
    let link = target_link_uri(target, &result);
    let archived = archive_source(db, emitter, conversation_id, target, &result, &link).await;
    tracing::info!(
        "[session-transfer] conversation {conversation_id}: now conversation {} on {} ({})",
        result.conversation_id,
        target.name,
        link
    );
    Ok(TransferOutcome {
        conversation_id,
        server_name: target.name.clone(),
        connection_id: target.connection_id,
        target: result,
        link,
        archived,
    })
}
