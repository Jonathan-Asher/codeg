//! What a remote-workspace window asks of the copies kept on this machine (see
//! `crate::kept_media`). The bytes of a video go through the `codeg-media://`
//! scheme (`commands::workspace_media`), which fills and reads the same copies;
//! these commands fetch a picture or a document whole, finish a video that was
//! played, and find a file that was delivered to Downloads.
//!
//! No server call is new here: a file comes through the download ticket and the
//! byte endpoint a remote already has.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, State};

use crate::app_error::AppCommandError;
use crate::commands::remote_proxy::{remote_download_to, RemoteProxyState};
use crate::commands::workspace_media::fetch_missing_span;
use crate::db::service::remote_workspace_connection_service;
use crate::db::AppDatabase;
use crate::kept_media::{find_delivered, KeptFile, KEPT_MEDIA_DIR};
use crate::models::RemoteWorkspaceConnectionInfo;
use crate::workspace_media::is_valid_media_token;
use crate::workspace_transfer::WorkspaceTransferManager;

/// One version of one file of a saved connection's machine, as `stat_paths`
/// described it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeptMediaRef {
    pub connection_id: i32,
    /// Absolute, on the remote.
    pub path: String,
    pub size: u64,
    pub modified_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeptMediaState {
    pub size: u64,
    pub modified_ms: i64,
    /// All of it is here.
    pub whole: bool,
    /// How much of it is.
    pub held_bytes: u64,
}

impl KeptMediaState {
    fn of(file: &KeptFile) -> Self {
        Self {
            size: file.size(),
            modified_ms: file.modified_ms(),
            whole: file.is_whole(),
            held_bytes: file.held_bytes(),
        }
    }
}

fn kept_root<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, AppCommandError> {
    let cache = app.path().app_cache_dir().map_err(|e| {
        AppCommandError::io_error("Failed to locate the app cache folder")
            .with_detail(e.to_string())
    })?;
    Ok(cache.join(KEPT_MEDIA_DIR))
}

/// The remote a copy belongs to. The address is part of it: a deleted
/// connection's id can come back as another machine's.
fn connection_name(conn: &RemoteWorkspaceConnectionInfo) -> String {
    format!("{}\n{}", conn.id, conn.base_url.trim_end_matches('/'))
}

pub(crate) fn kept_file<R: Runtime>(
    app: &AppHandle<R>,
    conn: &RemoteWorkspaceConnectionInfo,
    path: &str,
    size: u64,
    modified_ms: i64,
) -> Result<KeptFile, AppCommandError> {
    Ok(KeptFile::new(
        &kept_root(app)?,
        &connection_name(conn),
        path,
        size,
        modified_ms,
    ))
}

async fn connection(
    db: &AppDatabase,
    connection_id: i32,
) -> Result<RemoteWorkspaceConnectionInfo, AppCommandError> {
    remote_workspace_connection_service::get(&db.conn, connection_id)
        .await
        .map_err(AppCommandError::db)?
        .ok_or_else(|| {
            AppCommandError::not_found(format!("Remote connection {connection_id} not found"))
        })
}

/// Run file work off the async threads.
pub(crate) async fn blocking<T, F>(work: F) -> Result<T, AppCommandError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, AppCommandError> + Send + 'static,
{
    tokio::task::spawn_blocking(work).await.map_err(|e| {
        AppCommandError::task_execution_failed("Kept file task failed").with_detail(e.to_string())
    })?
}

/// The final component of a remote path, whichever way its slashes lean.
fn remote_file_name(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or_default()
}

/// The folder and the name within it, as the download endpoints take a file.
fn split_remote_path(path: &str) -> Result<(String, String), AppCommandError> {
    let name = remote_file_name(path);
    let dir = &path[..path.len() - name.len()];
    if name.is_empty() || dir.is_empty() {
        return Err(AppCommandError::invalid_input("The path names no file"));
    }
    let trimmed = dir.trim_end_matches(['/', '\\']);
    // A root keeps its slash: `/`, `C:/`.
    let root = if trimmed.is_empty() || trimmed.ends_with(':') {
        dir
    } else {
        trimmed
    };
    Ok((root.to_string(), name.to_string()))
}

/// What is kept of a file. Without a version (the remote was never asked about
/// it), its newest whole copy, or nothing.
#[tauri::command]
pub async fn kept_media_state(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    connection_id: i32,
    path: String,
    size: Option<u64>,
    modified_ms: Option<i64>,
) -> Result<Option<KeptMediaState>, AppCommandError> {
    let conn = connection(&db, connection_id).await?;
    let root = kept_root(&app)?;
    blocking(move || {
        let name = connection_name(&conn);
        Ok(match (size, modified_ms) {
            (Some(size), Some(modified_ms)) => Some(KeptMediaState::of(&KeptFile::new(
                &root,
                &name,
                &path,
                size,
                modified_ms,
            ))),
            _ => KeptFile::newest(&root, &name, &path).map(|file| KeptMediaState::of(&file)),
        })
    })
    .await
}

/// A whole file as base64: from its copy, or fetched into one first.
#[tauri::command]
pub async fn kept_media_load(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    transfers: State<'_, Arc<WorkspaceTransferManager>>,
    file: KeptMediaRef,
    max_bytes: u64,
) -> Result<String, AppCommandError> {
    if file.size > max_bytes {
        return Err(AppCommandError::invalid_input("File is too large to show")
            .with_detail(format!("max_bytes={max_bytes}")));
    }
    let conn = connection(&db, file.connection_id).await?;
    let kept = kept_file(&app, &conn, &file.path, file.size, file.modified_ms)?;

    let ready = kept.clone();
    let whole = blocking(move || {
        let whole = ready.is_whole();
        if whole {
            ready.touch(SystemTime::now());
        } else {
            ready.prepare().map_err(AppCommandError::io)?;
        }
        Ok(whole)
    })
    .await?;
    if !whole {
        let (root_path, name) = split_remote_path(&file.path)?;
        remote_download_to(
            app.clone(),
            db,
            proxy,
            transfers,
            file.connection_id,
            root_path,
            name,
            kept.whole_path().to_string_lossy().into_owned(),
            max_bytes,
        )
        .await?;
    }
    blocking(move || {
        if !whole && !kept.settle_download() {
            return Err(AppCommandError::io_error(
                "The file changed while it was being fetched",
            ));
        }
        let bytes = std::fs::read(kept.whole_path()).map_err(AppCommandError::io)?;
        Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
    })
    .await
}

/// Fetch what is still missing of a video that was opened, through the
/// capability it played from. `true` once it is whole.
#[tauri::command]
pub async fn kept_media_fill(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    file: KeptMediaRef,
    token: String,
) -> Result<bool, AppCommandError> {
    if !is_valid_media_token(&token) {
        return Err(AppCommandError::not_found("Media link is invalid"));
    }
    let conn = connection(&db, file.connection_id).await?;
    let kept = kept_file(&app, &conn, &file.path, file.size, file.modified_ms)?;
    let mut filled_to = None;
    loop {
        let next = kept.clone();
        let Some((start, _)) = blocking(move || Ok(next.gap_from(0))).await? else {
            let done = kept.clone();
            return blocking(move || Ok(done.is_whole())).await;
        };
        // The last slice did not stay (a full disk, the store cleared): asking
        // for it again and again would only load the line.
        if filled_to.is_some_and(|before| start <= before) {
            return Ok(false);
        }
        filled_to = Some(start);
        fetch_missing_span(&proxy, &conn, &token, &kept, start).await?;
    }
}

/// Look in Downloads for a file that was delivered to this machine (the same
/// name and size), and keep it. Only on the user's click: macOS may ask them
/// whether the app may read the folder.
#[tauri::command]
pub async fn kept_media_find_delivered(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    file: KeptMediaRef,
) -> Result<bool, AppCommandError> {
    let conn = connection(&db, file.connection_id).await?;
    let kept = kept_file(&app, &conn, &file.path, file.size, file.modified_ms)?;
    let Ok(downloads) = app.path().download_dir() else {
        return Ok(false);
    };
    blocking(move || {
        let name = remote_file_name(&file.path);
        if name.is_empty() {
            return Ok(false);
        }
        let Some(source) = find_delivered(&downloads, name, file.size) else {
            return Ok(false);
        };
        kept.adopt(&source).map_err(AppCommandError::io)?;
        Ok(true)
    })
    .await
}

/// Save a kept file where the user chose.
#[tauri::command]
pub async fn kept_media_save(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    file: KeptMediaRef,
    save_path: String,
) -> Result<(), AppCommandError> {
    let conn = connection(&db, file.connection_id).await?;
    let kept = kept_file(&app, &conn, &file.path, file.size, file.modified_ms)?;
    blocking(move || {
        if !kept.is_whole() {
            return Err(AppCommandError::not_found(
                "The file is not kept on this computer",
            ));
        }
        std::fs::copy(kept.whole_path(), Path::new(&save_path)).map_err(AppCommandError::io)?;
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_remote_path_splits_as_the_download_endpoints_take_it() {
        let split = |path: &str| split_remote_path(path).unwrap();
        assert_eq!(split("/w/out/a b.png"), ("/w/out".into(), "a b.png".into()));
        assert_eq!(split("/a.png"), ("/".into(), "a.png".into()));
        assert_eq!(split("C:/a.png"), ("C:/".into(), "a.png".into()));
        assert_eq!(split("C:\\w\\a.png"), ("C:\\w".into(), "a.png".into()));
        for path in ["", "a.png", "/w/"] {
            assert!(split_remote_path(path).is_err(), "{path}");
        }
    }
}
