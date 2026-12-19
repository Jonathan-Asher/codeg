//! The target of a move: answers the probe, and takes in a bundle.
//!
//! Writes are limited to:
//!
//! * the agent stores this codeg launches the agent with, each of which must
//!   sit inside this user's home: Claude Code's project folder for the
//!   session's directory and its `file-history/`, Codex's `sessions/` and
//!   `archived_sessions/`, pi's session directory (and pi-acp's session map
//!   entry for the session, when it has one);
//! * the session's folder, only when it did not exist (a copy never lands in
//!   or over an existing directory), inside the home, not hidden — copied,
//!   or made empty when only the history goes;
//! * codeg's own staging directory under its data dir.
//!
//! Order: extract into staging (every entry checked, history paths
//! rewritten), check what is already there, move everything into place with
//! an undo log, write the conversation row; a failure at any step puts the
//! files back. The staging directory is removed in every case.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use chrono::Utc;
use sea_orm::{ActiveModelTrait, ActiveValue::NotSet, DatabaseConnection, Set};

use super::bundle::{
    extract_bundle, staged_folder_path, staged_history_path, ExtractLimits, ExtractedBundle,
};
use super::paths::{relative_components, resolve_existing_prefix, resolve_target_folder, PathMap};
use super::record::{self, MoveRecord};
use super::{
    is_supported_agent, BundleManifest, FolderState, HistoryRoot, ImportProbeRequest,
    ImportProbeResponse, ImportResult, TransferRefusal, BUNDLE_VERSION,
};
use crate::app_error::AppCommandError;
use crate::db::entities::conversation;
use crate::db::service::{conversation_service, conversation_tag_service, folder_service};
use crate::db::AppDatabase;
use crate::models::AgentType;
use crate::session_move::relocate;
use crate::session_move::MoveEnv;
use crate::web::event_bridge::EventEmitter;

/// Default limit on what one bundle unpacks to.
const DEFAULT_MAX_BYTES: u64 = 8 * 1024 * 1024 * 1024;
/// Default limit on its entries.
const DEFAULT_MAX_ENTRIES: u64 = 500_000;
const MAX_MANIFEST_BYTES: u64 = 4 * 1024 * 1024;
/// What is still read of a refused upload so the sender can read the answer.
pub const DRAIN_BYTES: u64 = 64 * 1024 * 1024;

/// The limits this server holds a bundle to: `CODEG_SESSION_IMPORT_MAX_BYTES`
/// and `CODEG_SESSION_IMPORT_MAX_ENTRIES`, else the defaults.
pub fn import_limits() -> ExtractLimits {
    let read = |name: &str, default: u64| {
        std::env::var(name)
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(default)
    };
    ExtractLimits {
        max_bytes: read("CODEG_SESSION_IMPORT_MAX_BYTES", DEFAULT_MAX_BYTES),
        max_entries: read("CODEG_SESSION_IMPORT_MAX_ENTRIES", DEFAULT_MAX_ENTRIES),
        max_manifest_bytes: MAX_MANIFEST_BYTES,
    }
}

/// The most raw bytes an upload may send: the unpacked limit, since
/// compression only ever shrinks a bundle, plus its headers.
pub fn max_body_bytes(limits: &ExtractLimits) -> u64 {
    limits
        .max_bytes
        .saturating_add(limits.max_entries.saturating_mul(1536))
        .saturating_add(limits.max_manifest_bytes)
        .saturating_add(1 << 20)
}

/// Where this machine keeps what a move writes.
#[derive(Debug, Clone)]
pub struct TargetEnv {
    pub home: PathBuf,
    pub claude_config_dir: PathBuf,
    pub codex_home: PathBuf,
    pub pi_sessions_dir: PathBuf,
    /// pi files sessions in per-directory buckets (its default layout), not
    /// flat in a configured directory.
    pub pi_bucketed: bool,
    pub pi_session_map: Option<PathBuf>,
    pub data_dir: PathBuf,
}

impl TargetEnv {
    /// The stores the agents are launched with here (their settings over
    /// codeg's own environment), as a move to another project finds them.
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
        let pi_env =
            crate::commands::acp::build_session_runtime_env(db, AgentType::Pi, None, data_dir)
                .await
                .unwrap_or_default();
        let pi_agent_dir = crate::parsers::pi::resolve_pi_agent_dir_from(
            pi_env
                .get("PI_CODING_AGENT_DIR")
                .map(std::ffi::OsString::from)
                .or_else(|| std::env::var_os("PI_CODING_AGENT_DIR")),
            Some(home.as_path()),
        );
        let pi_bucketed = move_env.pi.sessions_dir == pi_agent_dir.join("sessions");
        Ok(Self {
            home,
            claude_config_dir: move_env.claude.config_dir,
            codex_home,
            pi_sessions_dir: move_env.pi.sessions_dir,
            pi_bucketed,
            pi_session_map: move_env.pi.session_map,
            data_dir: data_dir.to_path_buf(),
        })
    }

    /// The store `agent` keeps its sessions in.
    fn store_of(&self, agent: AgentType) -> Option<&Path> {
        match agent {
            AgentType::ClaudeCode => Some(&self.claude_config_dir),
            AgentType::Codex => Some(&self.codex_home),
            AgentType::Pi => Some(&self.pi_sessions_dir),
            _ => None,
        }
    }

    /// Whether `agent`'s store is inside the home (as given and with
    /// symlinks resolved).
    pub fn store_inside_home(&self, agent: AgentType) -> bool {
        let Some(store) = self.store_of(agent) else {
            return false;
        };
        if !store.starts_with(&self.home) || store == self.home {
            return false;
        }
        let real_home = fs::canonicalize(&self.home).unwrap_or_else(|_| self.home.clone());
        resolve_existing_prefix(store).starts_with(real_home)
    }
}

/// Where one import puts things.
#[derive(Debug, Clone)]
pub struct Resolved {
    /// The session's folder here.
    pub root: PathBuf,
    /// The agent's directory here (`root` or inside it).
    pub cwd: PathBuf,
    /// `root` and `cwd` with symlinks resolved as far as they exist: what
    /// the agents record and key their stores by.
    pub real_root: PathBuf,
    pub real_cwd: PathBuf,
    pub destinations: BTreeMap<HistoryRoot, PathBuf>,
}

/// The directory each history root's files go into, for a session whose
/// agent runs in `real_cwd`.
pub fn destinations(
    env: &TargetEnv,
    agent: AgentType,
    real_cwd: &Path,
) -> BTreeMap<HistoryRoot, PathBuf> {
    let cwd = real_cwd.to_string_lossy();
    let mut out = BTreeMap::new();
    match agent {
        AgentType::ClaudeCode => {
            out.insert(
                HistoryRoot::ClaudeProject,
                env.claude_config_dir
                    .join("projects")
                    .join(crate::commands::quick_ask::claude_project_dir_name(&cwd)),
            );
            out.insert(
                HistoryRoot::ClaudeFileHistory,
                env.claude_config_dir.join("file-history"),
            );
        }
        AgentType::Codex => {
            out.insert(HistoryRoot::CodexSessions, env.codex_home.join("sessions"));
            out.insert(
                HistoryRoot::CodexArchived,
                env.codex_home.join("archived_sessions"),
            );
        }
        AgentType::Pi => {
            let dir = if env.pi_bucketed {
                env.pi_sessions_dir.join(relocate::pi_bucket_name(&cwd))
            } else {
                env.pi_sessions_dir.clone()
            };
            out.insert(HistoryRoot::PiSession, dir);
        }
        _ => {}
    }
    out
}

/// The target folder and directories for `folder` + `cwd_relative`.
pub fn resolve_paths(
    env: &TargetEnv,
    agent: AgentType,
    folder: &super::FolderSpec,
    cwd_relative: &str,
) -> Result<Resolved, TransferRefusal> {
    let root = resolve_target_folder(&env.home, folder)?;
    let mut cwd = root.clone();
    if !cwd_relative.is_empty() {
        let parts =
            relative_components(cwd_relative).ok_or(TransferRefusal::TargetFolderInvalid)?;
        for part in parts {
            cwd.push(part);
        }
    }
    let real_root = resolve_existing_prefix(&root);
    let real_cwd = resolve_existing_prefix(&cwd);
    let destinations = destinations(env, agent, &real_cwd);
    Ok(Resolved {
        root,
        cwd,
        real_root,
        real_cwd,
        destinations,
    })
}

/// Source → target prefixes for the history of `manifest` landing as
/// `resolved` describes.
pub fn path_map(manifest: &BundleManifest, env: &TargetEnv, resolved: &Resolved) -> PathMap {
    fn s(p: &Path) -> String {
        p.to_string_lossy().to_string()
    }
    let paths = &manifest.paths;
    let mut pairs: Vec<(String, String)> = vec![
        (paths.root.clone(), s(&resolved.real_root)),
        (paths.cwd.clone(), s(&resolved.real_cwd)),
        (paths.home.clone(), s(&env.home)),
    ];
    if let Some(canonical) = &paths.root_canonical {
        pairs.push((canonical.clone(), s(&resolved.real_root)));
    }
    if let (Some(dir), Some(dest)) = (
        &paths.claude_project_dir,
        resolved.destinations.get(&HistoryRoot::ClaudeProject),
    ) {
        pairs.push((dir.clone(), s(dest)));
    }
    if let Some(dir) = &paths.claude_config_dir {
        if manifest.agent_type == AgentType::ClaudeCode {
            pairs.push((dir.clone(), s(&env.claude_config_dir)));
        }
    }
    if let (Some(dir), Some(dest)) = (
        &paths.pi_session_dir,
        resolved.destinations.get(&HistoryRoot::PiSession),
    ) {
        pairs.push((dir.clone(), s(dest)));
    }
    if let Some(dir) = &paths.codex_home {
        if manifest.agent_type == AgentType::Codex {
            pairs.push((dir.clone(), s(&env.codex_home)));
        }
    }
    PathMap::new(pairs)
}

/// The folder at `path` as the target sees it.
fn folder_state(path: &Path) -> FolderState {
    match fs::metadata(path) {
        Ok(meta) if meta.is_dir() => FolderState::Exists,
        Ok(_) => FolderState::NotADirectory,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            // A dangling link is something in the way, not a free name.
            if fs::symlink_metadata(path).is_ok() {
                FolderState::NotADirectory
            } else {
                FolderState::Missing
            }
        }
        Err(_) => FolderState::NotADirectory,
    }
}

/// Free bytes for this user on the file system holding `path` (its nearest
/// existing ancestor). `None` when it cannot be told.
#[cfg(unix)]
#[allow(clippy::unnecessary_cast, clippy::useless_conversion)]
pub fn free_bytes(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let mut current = Some(path);
    while let Some(candidate) = current {
        if fs::symlink_metadata(candidate).is_ok() {
            break;
        }
        current = candidate.parent();
    }
    let c_path = std::ffi::CString::new(current?.as_os_str().as_bytes()).ok()?;
    // SAFETY: a valid NUL-terminated path and a zeroed out-struct that
    // `statvfs` fills; nothing is kept past the call.
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) } != 0 {
        return None;
    }
    Some((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}

#[cfg(not(unix))]
pub fn free_bytes(_path: &Path) -> Option<u64> {
    None
}

#[cfg(unix)]
fn can_write(dir: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c_path) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: a valid NUL-terminated path; `access` only reads it.
    unsafe { libc::access(c_path.as_ptr(), libc::W_OK | libc::X_OK) == 0 }
}

#[cfg(not(unix))]
fn can_write(dir: &Path) -> bool {
    fs::metadata(dir).is_ok_and(|meta| !meta.permissions().readonly())
}

/// Whether the folder at `path` can be written: itself when it exists, else
/// the nearest directory it would be made in.
fn folder_writable(path: &Path) -> bool {
    if path.is_dir() {
        return can_write(path);
    }
    let mut current = path.parent();
    while let Some(dir) = current {
        match fs::symlink_metadata(dir) {
            Ok(_) => return dir.is_dir() && can_write(dir),
            Err(_) => current = dir.parent(),
        }
    }
    false
}

/// Whether this machine already has history of `session_id`, anywhere the
/// agent would find it.
fn history_exists(env: &TargetEnv, agent: AgentType, session_id: &str) -> bool {
    match agent {
        AgentType::ClaudeCode => crate::parsers::claude::find_session_file_in(
            &env.claude_config_dir.join("projects"),
            session_id,
        )
        .is_some(),
        AgentType::Codex => {
            !crate::parsers::codex::thread_files_for_transfer(&env.codex_home, session_id)
                .is_empty()
        }
        AgentType::Pi => relocate::find_pi_session_file(&env.pi_sessions_dir, session_id).is_some(),
        _ => false,
    }
}

/// Answer a probe: what a move of this session would do here. Changes
/// nothing.
pub async fn probe_core(
    db: &AppDatabase,
    data_dir: &Path,
    request: ImportProbeRequest,
) -> Result<ImportProbeResponse, AppCommandError> {
    if !is_supported_agent(request.agent_type) {
        return Err(TransferRefusal::UnsupportedAgent.into());
    }
    if !crate::commands::quick_ask::is_safe_session_id(&request.session_id) {
        return Err(TransferRefusal::BundleInvalid.error_with(Some("session id".into())));
    }
    let env = TargetEnv::resolve(db, data_dir).await?;
    probe_with_env(db, &env, request).await
}

/// [`probe_core`] against the stores `env` names.
pub async fn probe_with_env(
    db: &AppDatabase,
    env: &TargetEnv,
    request: ImportProbeRequest,
) -> Result<ImportProbeResponse, AppCommandError> {
    if !is_supported_agent(request.agent_type)
        || !crate::commands::quick_ask::is_safe_session_id(&request.session_id)
    {
        return Err(TransferRefusal::UnsupportedAgent.into());
    }
    let identity = crate::instance_identity::current();
    let mut response = ImportProbeResponse {
        version: BUNDLE_VERSION,
        instance_id: identity.map(|i| i.instance_id.clone()),
        instance_name: identity.map(|i| i.name.clone()),
        home: env.home.to_string_lossy().to_string(),
        target_folder: None,
        folder_state: FolderState::Unknown,
        folder_writable: false,
        refusal: None,
        existing_conversation_id: None,
        history_exists: false,
        replace_allowed: true,
        max_bundle_bytes: import_limits().max_bytes,
        free_bytes: None,
        can_create_folder: true,
    };
    if !env.store_inside_home(request.agent_type) {
        response.refusal = Some(TransferRefusal::AgentStoreOutsideHome.code().to_string());
    }
    match resolve_paths(
        env,
        request.agent_type,
        &request.folder,
        &request.cwd_relative,
    ) {
        Ok(resolved) => {
            response.target_folder = Some(resolved.root.to_string_lossy().to_string());
            response.folder_state = folder_state(&resolved.root);
            response.folder_writable = folder_writable(&resolved.root);
            response.free_bytes = free_bytes(&resolved.root);
        }
        Err(refusal) => {
            if response.refusal.is_none() {
                response.refusal = Some(refusal.code().to_string());
            }
        }
    }
    response.existing_conversation_id = conversation_service::find_live_id_for_session(
        &db.conn,
        &request.session_id,
        request.agent_type,
    )
    .await
    .map_err(AppCommandError::from)?;
    let (agent, session_id) = (request.agent_type, request.session_id.clone());
    let env_for_check = env.clone();
    response.history_exists =
        tokio::task::spawn_blocking(move || history_exists(&env_for_check, agent, &session_id))
            .await
            .unwrap_or(false);
    response.replace_allowed = !(agent == AgentType::Codex && response.history_exists);
    Ok(response)
}

// ─── The import ──────────────────────────────────────────────────────────

/// One import at a time per server: two moves writing the same stores at
/// once would race on the same names.
fn import_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// A staging directory, removed when dropped.
struct Staging(PathBuf);

impl Drop for Staging {
    fn drop(&mut self) {
        if let Err(e) = fs::remove_dir_all(&self.0) {
            if e.kind() != io::ErrorKind::NotFound {
                tracing::warn!(
                    "[session-transfer] staging {} not removed: {e}",
                    self.0.display()
                );
            }
        }
    }
}

/// Take in a bundle read from `input` (the request body): unpack it, put it
/// in place, register the conversation. See the module docs.
pub async fn import_core<R>(
    db: &AppDatabase,
    emitter: &EventEmitter,
    data_dir: &Path,
    input: R,
) -> Result<ImportResult, AppCommandError>
where
    R: io::Read + Send + 'static,
{
    let env = TargetEnv::resolve(db, data_dir).await?;
    import_with_env(db, emitter, &env, input).await
}

/// [`import_core`] into the stores `env` names (staging under its data dir).
pub async fn import_with_env<R>(
    db: &AppDatabase,
    emitter: &EventEmitter,
    env: &TargetEnv,
    input: R,
) -> Result<ImportResult, AppCommandError>
where
    R: io::Read + Send + 'static,
{
    let _guard = import_lock()
        .try_lock()
        .map_err(|_| AppCommandError::from(TransferRefusal::ImportBusy))?;
    let env = env.clone();
    let staging_root = env.data_dir.join("session-imports");
    fs::create_dir_all(&staging_root).map_err(AppCommandError::io)?;
    let staging = Staging(staging_root.join(uuid::Uuid::new_v4().simple().to_string()));
    fs::create_dir(&staging.0).map_err(AppCommandError::io)?;

    let limits = import_limits();
    let (extracted, resolved) = {
        let (env, staging_dir) = (env.clone(), staging.0.clone());
        tokio::task::spawn_blocking(move || extract_checked(input, &staging_dir, &limits, &env))
            .await
            .map_err(|e| TransferRefusal::TransferFailed.error_with(Some(e.to_string())))??
    };
    let manifest = &extracted.manifest;

    // A live conversation of this session here is replaced only on request.
    let existing_id = conversation_service::find_live_id_for_session(
        &db.conn,
        &manifest.session_id,
        manifest.agent_type,
    )
    .await
    .map_err(AppCommandError::from)?;
    if existing_id.is_some() && !manifest.replace {
        return Err(TransferRefusal::AlreadyOnTarget.into());
    }

    let committed = {
        let (staging_dir, manifest, resolved, env) = (
            staging.0.clone(),
            manifest.clone(),
            resolved.clone(),
            env.clone(),
        );
        tokio::task::spawn_blocking(move || commit_files(&staging_dir, &manifest, &resolved, &env))
            .await
            .map_err(|e| TransferRefusal::TransferFailed.error_with(Some(e.to_string())))??
    };

    let registered = register(db, manifest, &resolved, existing_id).await;
    let (conversation_id, folder_id) = match registered {
        Ok(ids) => ids,
        Err(e) => {
            tracing::error!(
                "[session-transfer] session {}: conversation not registered ({e}); files put back",
                manifest.session_id
            );
            let _ = tokio::task::spawn_blocking(move || committed.rollback()).await;
            return Err(TransferRefusal::TransferFailed.error_with(Some(e.to_string())));
        }
    };
    let folder_created = committed.folder_made();
    committed.commit();

    let identity = crate::instance_identity::current();
    let link =
        identity.map(|i| format!("codeg://session/{conversation_id}?server={}", i.instance_id));
    let source = &manifest.source;
    let from = MoveRecord {
        server_name: source.instance_name.clone(),
        instance_id: source.instance_id.clone(),
        conversation_id: Some(source.conversation_id),
        link: source.link.clone(),
        folder_path: Some(manifest.paths.root.clone()),
        connection_id: None,
        moved_at: Utc::now(),
    };
    if let Err(e) = record::save_moved_from(&db.conn, conversation_id, &from).await {
        tracing::warn!("[session-transfer] move record not kept: {e}");
    }
    if let Ok(Some(detail)) = folder_service::get_folder_by_id(&db.conn, folder_id).await {
        crate::commands::folders::emit_folder_upsert(emitter, detail);
    }
    crate::commands::conversations::emit_conversation_upsert(emitter, &db.conn, conversation_id)
        .await;
    tracing::info!(
        "[session-transfer] imported {} session {} as conversation {conversation_id} in {} \
         ({} history files, folder {}, {} bytes, {} lines rewritten)",
        manifest.agent_type.as_wire(),
        manifest.session_id,
        resolved.root.display(),
        extracted.history_files,
        if manifest.copies_folder {
            "copied"
        } else if folder_created {
            "made empty"
        } else {
            "already here"
        },
        extracted.bytes,
        extracted.rewritten_lines,
    );
    Ok(ImportResult {
        conversation_id,
        folder_id,
        folder_path: resolved.root.to_string_lossy().to_string(),
        link,
        instance_id: identity.map(|i| i.instance_id.clone()),
        instance_name: identity.map(|i| i.name.clone()),
        replaced: existing_id.is_some(),
        history_files: extracted.history_files,
        folder_copied: manifest.copies_folder,
        folder_created,
        bytes: extracted.bytes,
    })
}

/// Unpack `input` into `staging`, the manifest checked against `env`.
pub fn extract_checked<R: io::Read>(
    input: R,
    staging: &Path,
    limits: &ExtractLimits,
    env: &TargetEnv,
) -> Result<(ExtractedBundle, Resolved), AppCommandError> {
    let mut resolved: Option<Resolved> = None;
    let extracted = extract_bundle(input, staging, limits, |manifest| {
        if !env.store_inside_home(manifest.agent_type) {
            return Err(TransferRefusal::AgentStoreOutsideHome.into());
        }
        let paths = resolve_paths(
            env,
            manifest.agent_type,
            &manifest.folder,
            &manifest.cwd_relative,
        )?;
        match (
            manifest.copies_folder,
            manifest.creates_folder,
            folder_state(&paths.root),
        ) {
            (true, false, FolderState::Missing)
            | (false, _, FolderState::Exists)
            | (false, true, FolderState::Missing) => {}
            (false, false, FolderState::Missing) => {
                return Err(TransferRefusal::TargetFolderConflict
                    .error_with(Some("the folder is not here".into())))
            }
            _ => return Err(TransferRefusal::TargetFolderConflict.into()),
        }
        if !folder_writable(&paths.root) {
            return Err(TransferRefusal::TargetFolderNotWritable.into());
        }
        // Staged under the data dir, then moved next to the folder: room is
        // needed on both disks.
        let needed = manifest
            .files
            .iter()
            .map(|file| file.size)
            .sum::<u64>()
            .saturating_add(manifest.folder_bytes);
        super::check_free_space(needed, free_bytes(staging))?;
        super::check_free_space(needed, free_bytes(&paths.root))?;
        let map = path_map(manifest, env, &paths);
        resolved = Some(paths);
        Ok(map)
    })?;
    let resolved = resolved.ok_or_else(|| AppCommandError::from(TransferRefusal::BundleInvalid))?;
    Ok((extracted, resolved))
}

/// One step a commit took, and how it is undone.
#[derive(Debug)]
enum Undo {
    /// `path` was put in place: remove it.
    Placed(PathBuf),
    /// What was at `original` was set aside at `aside`: put it back.
    SetAside { original: PathBuf, aside: PathBuf },
    /// `path` was made (empty): remove it if it still is.
    MadeDir(PathBuf),
    /// pi-acp's map held `entry` for `session_id` before.
    SessionMap {
        path: PathBuf,
        session_id: String,
        entry: Option<serde_json::Value>,
    },
}

/// The steps of a commit.
#[derive(Debug, Default)]
pub struct Committed {
    steps: Vec<Undo>,
    placed: Vec<PathBuf>,
    /// The folder was missing and made empty (only the history went).
    folder_made: bool,
}

impl Committed {
    /// Undo every step, newest first. Best-effort: a step that cannot be
    /// undone is logged and the rest still run.
    pub fn rollback(self) {
        for step in self.steps.into_iter().rev() {
            let result = match &step {
                Undo::Placed(path) => match fs::symlink_metadata(path) {
                    Ok(meta) if meta.is_dir() => fs::remove_dir_all(path),
                    Ok(_) => fs::remove_file(path),
                    Err(_) => Ok(()),
                },
                Undo::SetAside { original, aside } => fs::rename(aside, original),
                Undo::MadeDir(path) => {
                    // Not empty (something else lives there now) or gone
                    // already: either way it is not ours to remove.
                    let _ = fs::remove_dir(path);
                    Ok(())
                }
                Undo::SessionMap {
                    path,
                    session_id,
                    entry,
                } => relocate::write_session_map_entry(path, session_id, entry.clone()),
            };
            if let Err(e) = result {
                tracing::error!("[session-transfer] could not undo {step:?}: {e}");
            }
        }
    }

    /// Whether the commit made the missing folder, empty.
    pub fn folder_made(&self) -> bool {
        self.folder_made
    }

    /// The import is final: drop what codeg cached under the paths it wrote.
    pub fn commit(self) {
        let cache = crate::parsers::detail_cache::DetailCache::global();
        for path in &self.placed {
            cache.forget_under(path);
        }
    }

    fn made_dirs(&mut self, dir: &Path, private: bool) -> io::Result<()> {
        let mut missing = Vec::new();
        let mut current = Some(dir);
        while let Some(path) = current {
            if fs::symlink_metadata(path).is_ok() {
                break;
            }
            missing.push(path.to_path_buf());
            current = path.parent();
        }
        for path in missing.into_iter().rev() {
            make_dir(&path, private)?;
            self.steps.push(Undo::MadeDir(path));
        }
        Ok(())
    }

    fn place(&mut self, from: &Path, to: &Path) -> io::Result<()> {
        relocate::move_path(from, to)?;
        self.steps.push(Undo::Placed(to.to_path_buf()));
        self.placed.push(to.to_path_buf());
        Ok(())
    }

    fn set_aside(&mut self, path: &Path) -> io::Result<()> {
        let mut name = path.as_os_str().to_os_string();
        name.push(format!(".superseded-{}", Utc::now().timestamp_millis()));
        let aside = PathBuf::from(name);
        fs::rename(path, &aside)?;
        tracing::warn!(
            "[session-transfer] {} was there; set aside at {}",
            path.display(),
            aside.display()
        );
        self.steps.push(Undo::SetAside {
            original: path.to_path_buf(),
            aside,
        });
        Ok(())
    }
}

fn make_dir(path: &Path, private: bool) -> io::Result<()> {
    #[cfg(unix)]
    {
        if private {
            use std::os::unix::fs::DirBuilderExt;
            return fs::DirBuilder::new().mode(0o700).create(path);
        }
    }
    #[cfg(not(unix))]
    let _ = private;
    fs::create_dir(path)
}

/// One thing a commit moves into place: a file, or a session's folder.
#[derive(Debug, Clone)]
struct Unit {
    root: HistoryRoot,
    /// Relative to the root's destination.
    rel: String,
}

/// The units of `manifest`'s history: what is moved, and replaced, whole.
/// Claude's and pi's are a session's file or folder (first component);
/// Codex's are single rollouts, its date folders being shared.
fn units(manifest: &BundleManifest) -> Vec<Unit> {
    let mut out: Vec<Unit> = Vec::new();
    for file in &manifest.files {
        let rel = match file.root {
            HistoryRoot::CodexSessions | HistoryRoot::CodexArchived => file.path.clone(),
            _ => file.path.split('/').next().unwrap_or_default().to_string(),
        };
        if !out.iter().any(|u| u.root == file.root && u.rel == rel) {
            out.push(Unit {
                root: file.root,
                rel,
            });
        }
    }
    out
}

fn join_rel(base: &Path, rel: &str) -> PathBuf {
    let mut path = base.to_path_buf();
    for part in rel.split('/') {
        path.push(part);
    }
    path
}

/// Move the staged bundle into place. Checks first, moves second: nothing
/// moves when anything is in the way.
pub fn commit_files(
    staging: &Path,
    manifest: &BundleManifest,
    resolved: &Resolved,
    env: &TargetEnv,
) -> Result<Committed, AppCommandError> {
    // Checks.
    let units = units(manifest);
    let mut plan: Vec<(PathBuf, PathBuf, bool)> = Vec::new(); // (from, to, occupied)
    for unit in &units {
        let Some(dest_dir) = resolved.destinations.get(&unit.root) else {
            return Err(TransferRefusal::BundleInvalid.into());
        };
        if relative_components(&unit.rel).is_none() {
            return Err(TransferRefusal::BundleInvalid.into());
        }
        let from = staged_history_path(staging, unit.root, &unit.rel);
        let to = join_rel(dest_dir, &unit.rel);
        let occupied = fs::symlink_metadata(&to).is_ok();
        if occupied {
            if manifest.agent_type == AgentType::Codex {
                // codeg never renames, replaces or removes a Codex rollout.
                return Err(TransferRefusal::CodexAlreadyOnTarget.into());
            }
            if !manifest.replace {
                return Err(TransferRefusal::AlreadyOnTarget.into());
            }
        }
        plan.push((from, to, occupied));
    }
    if manifest.agent_type == AgentType::Codex
        && !crate::parsers::codex::thread_files_for_transfer(&env.codex_home, &manifest.session_id)
            .is_empty()
    {
        return Err(TransferRefusal::CodexAlreadyOnTarget.into());
    }
    let elsewhere = copies_elsewhere(manifest, env, &plan);
    if !elsewhere.is_empty() && !manifest.replace {
        return Err(TransferRefusal::AlreadyOnTarget.into());
    }
    if manifest.copies_folder {
        if fs::symlink_metadata(&resolved.root).is_ok() {
            return Err(TransferRefusal::TargetFolderConflict.into());
        }
    } else if manifest.creates_folder {
        // Made when still missing; a folder there by now is used as it is.
        if fs::symlink_metadata(&resolved.root).is_ok() && !resolved.root.is_dir() {
            return Err(TransferRefusal::TargetFolderConflict.into());
        }
    } else if !resolved.root.is_dir() {
        return Err(
            TransferRefusal::TargetFolderConflict.error_with(Some("the folder is not here".into()))
        );
    }

    // Moves.
    let mut committed = Committed::default();
    let result = place_all(
        &mut committed,
        staging,
        &plan,
        &elsewhere,
        manifest,
        resolved,
        env,
    );
    match result {
        Ok(()) => Ok(committed),
        Err(e) => {
            committed.rollback();
            Err(TransferRefusal::TransferFailed.error_with(Some(e.to_string())))
        }
    }
}

/// Copies of the session elsewhere in this machine's stores — under another
/// project folder (Claude Code) or bucket (pi) — that a resume could find
/// before the new one. Set aside on "replace".
fn copies_elsewhere(
    manifest: &BundleManifest,
    env: &TargetEnv,
    plan: &[(PathBuf, PathBuf, bool)],
) -> Vec<PathBuf> {
    let destinations: Vec<&PathBuf> = plan.iter().map(|(_, to, _)| to).collect();
    let mut out: Vec<PathBuf> = Vec::new();
    let mut add = |file: PathBuf, folder: PathBuf| {
        if destinations.iter().any(|to| **to == file) || out.contains(&file) {
            return;
        }
        if folder.is_dir() && !destinations.iter().any(|to| **to == folder) {
            out.push(folder);
        }
        out.push(file);
    };
    match manifest.agent_type {
        AgentType::ClaudeCode => {
            let projects = env.claude_config_dir.join("projects");
            for file in &manifest.files {
                if file.root != HistoryRoot::ClaudeProject || file.path.contains('/') {
                    continue;
                }
                let Some(id) = file.path.strip_suffix(".jsonl") else {
                    continue;
                };
                if let Some(found) = crate::parsers::claude::find_session_file_in(&projects, id) {
                    let folder = found.with_file_name(id);
                    add(found, folder);
                }
            }
        }
        AgentType::Pi => {
            if let Some(found) =
                relocate::find_pi_session_file(&env.pi_sessions_dir, &manifest.session_id)
            {
                let folder = found.with_extension("");
                add(found, folder);
            }
        }
        _ => {}
    }
    out
}

/// The moves of [`commit_files`], each recorded in `committed`.
#[allow(clippy::too_many_arguments)]
fn place_all(
    committed: &mut Committed,
    staging: &Path,
    plan: &[(PathBuf, PathBuf, bool)],
    elsewhere: &[PathBuf],
    manifest: &BundleManifest,
    resolved: &Resolved,
    env: &TargetEnv,
) -> io::Result<()> {
    for path in elsewhere {
        committed.set_aside(path)?;
    }
    if manifest.copies_folder {
        if let Some(parent) = resolved.root.parent() {
            committed.made_dirs(parent, false)?;
        }
        committed.place(&staged_folder_path(staging), &resolved.root)?;
    } else if manifest.creates_folder && fs::symlink_metadata(&resolved.root).is_err() {
        // Only the history goes: the folder, and the agent's directory in
        // it, are made empty so the session opens there. Each one made is
        // undone (when still empty) if the import fails.
        committed.made_dirs(&resolved.cwd, false)?;
        committed.folder_made = true;
    }
    for (from, to, occupied) in plan {
        if let Some(parent) = to.parent() {
            // Claude Code keeps its project folders owner-only.
            committed.made_dirs(parent, true)?;
        }
        if *occupied {
            committed.set_aside(to)?;
        }
        committed.place(from, to)?;
    }
    if manifest.agent_type == AgentType::Pi {
        repoint_pi_session_map(manifest, resolved, env, committed)?;
    }
    Ok(())
}

/// pi-acp opens a session by the file its map remembers: an entry for this
/// session (an earlier copy here) is pointed at the new file. With no entry
/// it finds the file itself.
fn repoint_pi_session_map(
    manifest: &BundleManifest,
    resolved: &Resolved,
    env: &TargetEnv,
    committed: &mut Committed,
) -> io::Result<()> {
    let Some(map) = env.pi_session_map.as_ref().filter(|p| p.is_file()) else {
        return Ok(());
    };
    let Some(previous) = relocate::read_session_map_entry(map, &manifest.session_id) else {
        return Ok(());
    };
    let Some(file) = manifest
        .files
        .iter()
        .find(|f| f.root == HistoryRoot::PiSession && !f.path.contains('/'))
    else {
        return Ok(());
    };
    let Some(dir) = resolved.destinations.get(&HistoryRoot::PiSession) else {
        return Ok(());
    };
    let mut entry = previous.clone();
    if let Some(obj) = entry.as_object_mut() {
        obj.insert(
            "sessionFile".into(),
            serde_json::Value::String(dir.join(&file.path).to_string_lossy().to_string()),
        );
        obj.insert(
            "cwd".into(),
            serde_json::Value::String(resolved.real_cwd.to_string_lossy().to_string()),
        );
    }
    relocate::write_session_map_entry(map, &manifest.session_id, Some(entry))?;
    committed.steps.push(Undo::SessionMap {
        path: map.clone(),
        session_id: manifest.session_id.clone(),
        entry: Some(previous),
    });
    Ok(())
}

/// The stored form of a status the source sent; an unknown one lands as an
/// import does, pending review.
fn parse_status(raw: &str) -> conversation::ConversationStatus {
    serde_json::from_value(serde_json::Value::String(raw.to_string()))
        .unwrap_or(conversation::ConversationStatus::PendingReview)
}

/// Write the conversation row (a new one, or the copy being replaced) and
/// its tags. Returns `(conversation id, folder id)`.
///
/// The folder and conversation rows are one transaction: when the
/// conversation cannot be written, no folder row is left (or reopened)
/// beside the files the import puts back.
async fn register(
    db: &AppDatabase,
    manifest: &BundleManifest,
    resolved: &Resolved,
    existing_id: Option<i32>,
) -> Result<(i32, i32), crate::db::error::DbError> {
    use sea_orm::{EntityTrait, TransactionTrait};
    let conn = &db.conn;
    let txn = conn.begin().await?;
    let folder = folder_service::add_folder_in(&txn, &resolved.root.to_string_lossy()).await?;
    let origin_cwd =
        (resolved.cwd != resolved.root).then(|| resolved.real_cwd.to_string_lossy().to_string());
    let meta = &manifest.conversation;
    let status = parse_status(&meta.status);
    let id = match existing_id {
        Some(id) => {
            let row = conversation::Entity::find_by_id(id)
                .one(&txn)
                .await?
                .ok_or_else(|| {
                    crate::db::error::DbError::Validation(format!("conversation {id} is gone"))
                })?;
            let mut active: conversation::ActiveModel = row.into();
            active.folder_id = Set(folder.id);
            active.origin_cwd = Set(origin_cwd);
            active.title = Set(meta.title.clone());
            active.title_locked = Set(meta.title_locked);
            active.model = Set(meta.model.clone());
            active.git_branch = Set(meta.git_branch.clone());
            active.message_count = Set(meta.message_count);
            active.status = Set(status);
            active.updated_at = Set(meta.updated_at);
            active.turn_state = Set(None);
            active.moved_from_cwd = Set(None);
            active.update(&txn).await?;
            // It moved away from here once; now it is back.
            record::clear_moved_to(&txn, id).await?;
            id
        }
        None => {
            let row = conversation::ActiveModel {
                id: NotSet,
                folder_id: Set(folder.id),
                title: Set(meta.title.clone()),
                title_locked: Set(meta.title_locked),
                agent_type: Set(manifest.agent_type.as_wire().into_owned()),
                status: Set(status),
                kind: Set(conversation::ConversationKind::Regular),
                model: Set(meta.model.clone()),
                git_branch: Set(meta.git_branch.clone()),
                external_id: Set(Some(manifest.session_id.clone())),
                parent_id: Set(None),
                parent_tool_use_id: Set(None),
                delegation_call_id: Set(None),
                message_count: Set(meta.message_count),
                created_at: Set(meta.created_at),
                updated_at: Set(meta.updated_at),
                deleted_at: Set(None),
                pinned_at: Set(None),
                pin_order: Set(None),
                archived_at: Set(None),
                origin_cwd: Set(origin_cwd),
                turn_state: Set(None),
                selector_state: Set(None),
                auto_resume: Set(None),
                critical: Set(false),
                critical_stall: Set(true),
                limit_resume_at: Set(None),
                limit_resume_state: Set(None),
                limit_resume_attempts: Set(0),
                limit_auto_continue: Set(true),
                limit_resume_reason: Set(None),
                last_viewed_at: Set(None),
                talk_state: Set(None),
                moved_from_cwd: Set(None),
                background_snapshot: Set(None),
                auto_resume_reason: Set(None),
                auto_resume_count: Set(0),
                assistant_id: Set(None),
                assistant_snapshot: Set(None),
                bot_uid: Set(None),
                source: Set(None),
                continued_from_id: Set(None),
            };
            row.insert(&txn).await?.id
        }
    };
    txn.commit().await?;
    apply_tags(conn, id, folder.id, &meta.tags).await;
    Ok((id, folder.id))
}

/// Put the source's tags on the conversation: the tag of the same name in
/// the same scope (global, or the folder's), made when missing. Best-effort.
async fn apply_tags(
    conn: &DatabaseConnection,
    conversation_id: i32,
    folder_id: i32,
    tags: &[super::TagMeta],
) {
    if tags.is_empty() {
        return;
    }
    let existing = conversation_tag_service::list_tags(conn)
        .await
        .unwrap_or_default();
    let root = conversation_tag_service::root_folder_id(conn, folder_id)
        .await
        .ok()
        .flatten()
        .unwrap_or(folder_id);
    let mut ids = Vec::new();
    for tag in tags {
        let scope = if tag.global { None } else { Some(root) };
        let key = tag.name.to_lowercase();
        if let Some(found) = existing
            .iter()
            .find(|t| t.folder_id == scope && t.name.to_lowercase() == key)
        {
            ids.push(found.id);
            continue;
        }
        let owner = if tag.global { None } else { Some(folder_id) };
        match conversation_tag_service::create_tag(conn, owner, &tag.name, &tag.color).await {
            Ok(created) => ids.push(created.id),
            Err(e) => tracing::warn!("[session-transfer] tag {:?} not made: {e}", tag.name),
        }
    }
    if let Err(e) =
        conversation_tag_service::update_conversation_tags(conn, conversation_id, &ids, &[]).await
    {
        tracing::warn!("[session-transfer] tags not applied: {e}");
    }
}
