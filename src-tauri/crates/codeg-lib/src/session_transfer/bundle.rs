//! The bundle a move streams: a zstd-compressed tar.
//!
//! ```text
//! manifest.json                    the BundleManifest, first
//! history/<root>/<path>            the agent's files, raw
//! folder/<path>                    the session's folder, when copied
//! ```
//!
//! A move of only the history carries no `folder/` entries: the manifest's
//! `creates_folder` asks the target to make the missing folder empty.
//!
//! The source writes it from a blocking thread into a channel the HTTP
//! upload reads ([`ChannelWriter`]); the target reads the request body
//! through another ([`ChannelReader`]) and unpacks it into a staging
//! directory ([`extract_bundle`]), checking every entry against the manifest
//! and its limits and rewriting the paths inside the history files as they
//! land.

use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};

use axum::body::Bytes;
use tokio::sync::mpsc;

use super::paths::{relative_components, rewrite_lines, PathMap};
use super::{BundleManifest, HistoryRoot, TransferRefusal, MANIFEST_ENTRY};
use crate::app_error::AppCommandError;

/// Bytes per message on the upload channel.
const CHUNK_BYTES: usize = 256 * 1024;

/// What the channels carry.
pub type ChunkResult = Result<Bytes, io::Error>;

// ─── Channels between blocking I/O and the HTTP body ─────────────────────

/// A blocking [`Write`] whose bytes go, in chunks, to an async receiver (the
/// upload's body). Writing fails once the receiver is gone.
pub struct ChannelWriter {
    tx: mpsc::Sender<ChunkResult>,
    buf: Vec<u8>,
    sent: u64,
}

impl ChannelWriter {
    pub fn new(tx: mpsc::Sender<ChunkResult>) -> Self {
        Self {
            tx,
            buf: Vec::with_capacity(CHUNK_BYTES),
            sent: 0,
        }
    }

    /// Bytes handed to the receiver so far.
    pub fn sent(&self) -> u64 {
        self.sent
    }

    fn send_buffer(&mut self) -> io::Result<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        let chunk = std::mem::replace(&mut self.buf, Vec::with_capacity(CHUNK_BYTES));
        self.sent += chunk.len() as u64;
        self.tx
            .blocking_send(Ok(Bytes::from(chunk)))
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "the upload stopped"))
    }
}

impl Write for ChannelWriter {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.buf.extend_from_slice(data);
        if self.buf.len() >= CHUNK_BYTES {
            self.send_buffer()?;
        }
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.send_buffer()
    }
}

/// The async side of a [`ChannelWriter`]: a stream for an HTTP body.
pub fn receiver_stream(
    rx: mpsc::Receiver<ChunkResult>,
) -> impl futures::Stream<Item = ChunkResult> + Send + 'static {
    futures::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    })
}

/// A blocking [`Read`] over chunks an async sender delivers (a request body).
pub struct ChannelReader {
    rx: mpsc::Receiver<ChunkResult>,
    current: Bytes,
}

impl ChannelReader {
    pub fn new(rx: mpsc::Receiver<ChunkResult>) -> Self {
        Self {
            rx,
            current: Bytes::new(),
        }
    }
}

impl Read for ChannelReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        while self.current.is_empty() {
            match self.rx.blocking_recv() {
                Some(Ok(chunk)) => self.current = chunk,
                Some(Err(e)) => return Err(e),
                None => return Ok(0),
            }
        }
        let n = out.len().min(self.current.len());
        out[..n].copy_from_slice(&self.current[..n]);
        self.current = self.current.slice(n..);
        Ok(n)
    }
}

/// Forward a request body to a [`ChannelReader`], refusing more than
/// `max_bytes`. Once the reader has stopped (it refused the bundle), up to
/// `drain_bytes` more are read and dropped, so the sender can still read the
/// answer rather than a reset connection.
pub async fn pump_body(
    body: axum::body::Body,
    tx: mpsc::Sender<ChunkResult>,
    max_bytes: u64,
    drain_bytes: u64,
) {
    use futures::StreamExt;
    let mut stream = body.into_data_stream();
    let mut total: u64 = 0;
    let mut draining: Option<u64> = None;
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(chunk) => chunk,
            Err(e) => {
                if draining.is_none() {
                    let _ = tx
                        .send(Err(io::Error::new(
                            io::ErrorKind::ConnectionAborted,
                            format!("the upload was cut off: {e}"),
                        )))
                        .await;
                }
                return;
            }
        };
        if let Some(drained) = draining.as_mut() {
            *drained += chunk.len() as u64;
            if *drained > drain_bytes {
                return;
            }
            continue;
        }
        total += chunk.len() as u64;
        if total > max_bytes {
            let _ = tx
                .send(Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "the bundle is larger than this server accepts",
                )))
                .await;
            draining = Some(0);
            continue;
        }
        if tx.send(Ok(chunk)).await.is_err() {
            draining = Some(0);
        }
    }
}

/// A reader that fails past `limit` bytes.
struct CappedReader<R> {
    inner: R,
    left: u64,
}

impl<R: Read> Read for CappedReader<R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(out)?;
        if n as u64 > self.left {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "the bundle unpacks to more than this server accepts",
            ));
        }
        self.left -= n as u64;
        Ok(n)
    }
}

/// A reader of exactly `size` bytes of `inner`: an error, rather than a
/// short entry, when the file ends early (it changed while being sent).
struct ExactReader<R> {
    inner: R,
    left: u64,
}

impl<R: Read> Read for ExactReader<R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if self.left == 0 {
            return Ok(0);
        }
        let want = out.len().min(self.left.min(usize::MAX as u64) as usize);
        let n = self.inner.read(&mut out[..want])?;
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "a file got shorter while it was being sent",
            ));
        }
        self.left -= n as u64;
        Ok(n)
    }
}

// ─── The folder ──────────────────────────────────────────────────────────

/// Folder names never copied: dependencies and caches the target rebuilds.
const ALWAYS_EXCLUDED: &[&str] = &[
    "node_modules",
    ".venv",
    "__pycache__",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".turbo",
    ".parcel-cache",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".gradle",
    "DerivedData",
    ".dart_tool",
    ".cache",
    ".DS_Store",
];

/// Build outputs, excluded only beside the file that makes them a build
/// output (a `build/` folder of sources stays).
const BUILD_OUTPUTS: &[(&str, &[&str])] = &[
    ("target", &["Cargo.toml"]),
    (".build", &["Package.swift"]),
    (
        "dist",
        &[
            "package.json",
            "pyproject.toml",
            "setup.py",
            "build.gradle",
            "build.gradle.kts",
        ],
    ),
    (
        "build",
        &[
            "package.json",
            "pyproject.toml",
            "setup.py",
            "build.gradle",
            "build.gradle.kts",
            "CMakeLists.txt",
        ],
    ),
    ("out", &["package.json", "next.config.js", "next.config.ts"]),
    ("venv", &["pyvenv.cfg"]),
];

/// Whether `path` (named `name`) is left out of a folder copy.
pub fn is_excluded(path: &Path, name: &str, is_dir: bool) -> bool {
    if ALWAYS_EXCLUDED.contains(&name) {
        return true;
    }
    if !is_dir {
        return false;
    }
    BUILD_OUTPUTS.iter().any(|(dir, markers)| {
        *dir == name
            && markers.iter().any(|marker| {
                // `venv`'s marker is inside it; the others sit beside it.
                if name == "venv" {
                    path.join(marker).is_file()
                } else {
                    path.parent()
                        .is_some_and(|parent| parent.join(marker).is_file())
                }
            })
    })
}

/// One thing a folder copy carries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FolderItem {
    Dir,
    File { size: u64 },
    Symlink { target: PathBuf },
}

#[derive(Debug, Clone)]
pub struct FolderEntry {
    /// Relative to the folder, `/`-separated.
    pub rel: String,
    pub abs: PathBuf,
    pub item: FolderItem,
}

/// What a folder copy would carry.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderScan {
    pub files: u64,
    pub dirs: u64,
    pub symlinks: u64,
    pub bytes: u64,
    /// Left out (dependencies, caches, build outputs): the first few, by
    /// relative path.
    pub excluded: Vec<String>,
    pub excluded_count: u64,
    /// Could not be read (permissions), or not a file, folder or link, or a
    /// name that is not text.
    pub skipped: u64,
}

const EXCLUDED_LISTED: usize = 12;

/// Every entry a copy of `root` carries, in a stable order, with what it
/// left out. `on_entry` sees each; returning an error stops the walk.
pub fn walk_folder<F>(root: &Path, mut on_entry: F) -> io::Result<FolderScan>
where
    F: FnMut(&FolderEntry) -> io::Result<()>,
{
    let mut scan = FolderScan::default();
    let mut excluded: Vec<String> = Vec::new();
    let walker = walkdir::WalkDir::new(root)
        .follow_links(false)
        .min_depth(1)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            let keep = !is_excluded(entry.path(), &name, entry.file_type().is_dir());
            if !keep {
                if let Ok(rel) = entry.path().strip_prefix(root) {
                    excluded.push(rel.to_string_lossy().to_string());
                }
            }
            keep
        });
    for entry in walker {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => {
                scan.skipped += 1;
                continue;
            }
        };
        let Some(rel) = entry
            .path()
            .strip_prefix(root)
            .ok()
            .and_then(|rel| rel.to_str())
            .map(|rel| rel.replace(std::path::MAIN_SEPARATOR, "/"))
            .filter(|rel| relative_components(rel).is_some())
        else {
            scan.skipped += 1;
            continue;
        };
        let file_type = entry.file_type();
        let item = if file_type.is_symlink() {
            match fs::read_link(entry.path()) {
                Ok(target) => FolderItem::Symlink { target },
                Err(_) => {
                    scan.skipped += 1;
                    continue;
                }
            }
        } else if file_type.is_dir() {
            FolderItem::Dir
        } else if file_type.is_file() {
            match entry.metadata() {
                Ok(meta) => FolderItem::File { size: meta.len() },
                Err(_) => {
                    scan.skipped += 1;
                    continue;
                }
            }
        } else {
            scan.skipped += 1;
            continue;
        };
        let folder_entry = FolderEntry {
            rel,
            abs: entry.path().to_path_buf(),
            item,
        };
        on_entry(&folder_entry)?;
        match &folder_entry.item {
            FolderItem::Dir => scan.dirs += 1,
            FolderItem::File { size } => {
                scan.files += 1;
                scan.bytes += size;
            }
            FolderItem::Symlink { .. } => scan.symlinks += 1,
        }
    }
    scan.excluded_count = excluded.len() as u64;
    excluded.truncate(EXCLUDED_LISTED);
    scan.excluded = excluded;
    Ok(scan)
}

/// What [`walk_folder`] would carry, without carrying it.
pub fn scan_folder(root: &Path) -> io::Result<FolderScan> {
    walk_folder(root, |_| Ok(()))
}

/// Names that make a folder one project (a repository or a build of its
/// own). A folder holding one of these at its top is a project, however
/// many others it holds.
const PROJECT_FILES: &[&str] = &[
    ".git",
    "package.json",
    "Cargo.toml",
    "pyproject.toml",
    "setup.py",
    "go.mod",
    "Package.swift",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "Gemfile",
    "composer.json",
    "CMakeLists.txt",
    "deno.json",
    "pubspec.yaml",
    "mix.exs",
];

/// Notes an agent keeps for one project: a sign of a project in a folder
/// inside, though not of the folder itself (a parent such as `~/Work` often
/// has its own).
const PROJECT_NOTES: &[&str] = &["CLAUDE.md", "AGENTS.md"];

/// Most top-level folders [`folder_shape`] looks into, and most names it
/// reads in each.
const SHAPE_MAX_DIRS: usize = 2_000;
const SHAPE_MAX_NAMES: usize = 2_000;

/// A folder's top level: whether it is a project itself, and how many of
/// the folders right inside it are projects of their own.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderShape {
    /// The folder itself is a repository or a project build.
    pub is_project: bool,
    /// Folders right inside it that are git repositories.
    pub repos: u64,
    /// Folders right inside it that are projects: a repository, a project
    /// build (`package.json`, `Cargo.toml`, an Xcode project, …) or an
    /// agent's project notes.
    pub projects: u64,
}

impl FolderShape {
    /// A folder of many projects rather than one: not a project itself, and
    /// several repositories or projects right inside it.
    pub fn holds_many_projects(&self) -> bool {
        !self.is_project && (self.repos >= 3 || self.projects >= 4)
    }
}

/// The names right inside `dir` (at most [`SHAPE_MAX_NAMES`]).
fn names_in(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .take(SHAPE_MAX_NAMES)
                .map(|entry| entry.file_name().to_string_lossy().to_string())
                .collect()
        })
        .unwrap_or_default()
}

fn has_project_file(names: &[String]) -> bool {
    names.iter().any(|name| {
        PROJECT_FILES.contains(&name.as_str())
            || name.ends_with(".xcodeproj")
            || name.ends_with(".xcworkspace")
    })
}

/// What `root` looks like from its top level, read without walking it:
/// its own names, and the names in each folder right inside it (not
/// hidden, not a dependency or cache folder, not a link).
pub fn folder_shape(root: &Path) -> FolderShape {
    let mut shape = FolderShape {
        is_project: has_project_file(&names_in(root)),
        ..Default::default()
    };
    let Ok(entries) = fs::read_dir(root) else {
        return shape;
    };
    let dirs = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            !name.starts_with('.') && !is_excluded(&entry.path(), &name, true)
        })
        .take(SHAPE_MAX_DIRS);
    for entry in dirs {
        let names = names_in(&entry.path());
        if names.iter().any(|name| name == ".git") {
            shape.repos += 1;
        }
        if has_project_file(&names)
            || names
                .iter()
                .any(|name| PROJECT_NOTES.contains(&name.as_str()))
        {
            shape.projects += 1;
        }
    }
    shape
}

// ─── Writing (the source) ────────────────────────────────────────────────

/// A history file the source sends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceFile {
    pub root: HistoryRoot,
    /// Relative, `/`-separated.
    pub rel: String,
    pub abs: PathBuf,
    pub size: u64,
}

/// What a written bundle held.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WrittenBundle {
    pub history_files: u64,
    pub folder: Option<FolderScan>,
}

fn entry_mtime(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(unix)]
fn entry_mode(meta: &fs::Metadata) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o777
}

#[cfg(not(unix))]
fn entry_mode(meta: &fs::Metadata) -> u32 {
    if meta.is_dir() {
        0o755
    } else {
        0o644
    }
}

fn regular_header(size: u64, mode: u32, mtime: u64) -> tar::Header {
    let mut header = tar::Header::new_gnu();
    header.set_entry_type(tar::EntryType::Regular);
    header.set_size(size);
    header.set_mode(mode);
    header.set_mtime(mtime);
    header
}

/// Write the bundle for `manifest` into `out`: the manifest, `history` (each
/// file must still be the size the manifest declares), and the folder at
/// `folder` when the manifest copies it.
pub fn write_bundle<W: Write>(
    out: W,
    manifest: &BundleManifest,
    history: &[SourceFile],
    folder: Option<&Path>,
) -> io::Result<(W, WrittenBundle)> {
    let encoder = zstd::stream::write::Encoder::new(out, 3)?;
    let mut tar = tar::Builder::new(encoder);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let json =
        serde_json::to_vec(manifest).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    let mut header = regular_header(json.len() as u64, 0o600, now);
    tar.append_data(&mut header, MANIFEST_ENTRY, json.as_slice())?;

    let mut written = WrittenBundle::default();
    for file in history {
        let handle = fs::File::open(&file.abs)?;
        let meta = handle.metadata()?;
        if meta.len() != file.size {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "{} changed while the move was prepared; try again",
                    file.abs.display()
                ),
            ));
        }
        let mut header = regular_header(file.size, entry_mode(&meta), entry_mtime(&meta));
        let path = format!("history/{}/{}", file.root.as_str(), file.rel);
        tar.append_data(
            &mut header,
            path,
            ExactReader {
                inner: handle,
                left: file.size,
            },
        )?;
        written.history_files += 1;
    }

    if let (true, Some(root)) = (manifest.copies_folder, folder) {
        let scan = walk_folder(root, |entry| {
            let path = format!("folder/{}", entry.rel);
            match &entry.item {
                FolderItem::Dir => {
                    let meta = fs::symlink_metadata(&entry.abs)?;
                    let mut header = tar::Header::new_gnu();
                    header.set_entry_type(tar::EntryType::Directory);
                    header.set_size(0);
                    header.set_mode(entry_mode(&meta));
                    header.set_mtime(entry_mtime(&meta));
                    tar.append_data(&mut header, path, io::empty())
                }
                FolderItem::File { .. } => {
                    // A file that cannot be opened now is left out, as the
                    // scan leaves out what it cannot read.
                    let Ok(handle) = fs::File::open(&entry.abs) else {
                        return Ok(());
                    };
                    let meta = handle.metadata()?;
                    let size = meta.len();
                    let mut header = regular_header(size, entry_mode(&meta), entry_mtime(&meta));
                    tar.append_data(
                        &mut header,
                        path,
                        ExactReader {
                            inner: handle,
                            left: size,
                        },
                    )
                }
                FolderItem::Symlink { target } => {
                    let mut header = tar::Header::new_gnu();
                    header.set_entry_type(tar::EntryType::Symlink);
                    header.set_size(0);
                    header.set_mode(0o777);
                    header.set_mtime(now);
                    tar.append_link(&mut header, path, target)
                }
            }
        })?;
        written.folder = Some(scan);
    }

    let encoder = tar.into_inner()?;
    let out = encoder.finish()?;
    Ok((out, written))
}

// ─── Reading (the target) ────────────────────────────────────────────────

/// The limits a target holds a bundle to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExtractLimits {
    /// Every entry's bytes together.
    pub max_bytes: u64,
    /// Entries (files, folders, links).
    pub max_entries: u64,
    pub max_manifest_bytes: u64,
}

/// What [`extract_bundle`] unpacked.
#[derive(Debug, Clone, PartialEq)]
pub struct ExtractedBundle {
    pub manifest: BundleManifest,
    pub history_files: u64,
    pub folder_entries: u64,
    pub bytes: u64,
    /// History lines whose paths were rewritten.
    pub rewritten_lines: u64,
}

/// Where an entry of the staging directory sits: `history/<root>/<path>` or
/// `folder/<path>`.
pub fn staged_history_path(staging: &Path, root: HistoryRoot, rel: &str) -> PathBuf {
    let mut path = staging.join("history").join(root.as_str());
    for part in rel.split('/') {
        path.push(part);
    }
    path
}

pub fn staged_folder_path(staging: &Path) -> PathBuf {
    staging.join("folder")
}

fn invalid(detail: impl Into<String>) -> AppCommandError {
    TransferRefusal::BundleInvalid.error_with(Some(detail.into()))
}

fn io_failure(e: io::Error) -> AppCommandError {
    if e.kind() == io::ErrorKind::InvalidData && e.to_string().contains("accepts") {
        return TransferRefusal::BundleTooLarge.error_with(Some(e.to_string()));
    }
    TransferRefusal::TransferFailed.error_with(Some(e.to_string()))
}

/// Make the directories of `parts` under `base`, refusing a symlink or a
/// non-directory anywhere on the way: nothing a bundle wrote earlier can
/// redirect a later entry out of the staging directory.
fn make_dirs_under(base: &Path, parts: &[&str]) -> Result<PathBuf, AppCommandError> {
    let mut path = base.to_path_buf();
    for part in parts {
        path.push(part);
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_dir() => {}
            Ok(_) => return Err(invalid(format!("{} is not a folder", path.display()))),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                fs::create_dir(&path).map_err(io_failure)?;
            }
            Err(e) => return Err(io_failure(e)),
        }
    }
    Ok(path)
}

fn create_new_file(path: &Path) -> Result<fs::File, AppCommandError> {
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| {
            if e.kind() == io::ErrorKind::AlreadyExists {
                invalid(format!("{} appears twice", path.display()))
            } else {
                io_failure(e)
            }
        })
}

fn finish_file(file: fs::File, path: &Path, mode: u32, mtime: u64) -> Result<(), AppCommandError> {
    file.sync_all().map_err(io_failure)?;
    if mtime > 0 {
        let _ = file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(mtime));
    }
    drop(file);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Owner always reads and writes; no setuid, setgid or sticky bit.
        let mode = (mode & 0o777) | 0o600;
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(io_failure)?;
    }
    #[cfg(not(unix))]
    let _ = (path, mode);
    Ok(())
}

/// Whether a history file is text the paths inside of are rewritten in.
fn rewrite_kind(rel: &str) -> Option<bool> {
    // Some(compressed)
    if rel.ends_with(".jsonl.zst") {
        Some(true)
    } else if rel.ends_with(".jsonl") || rel.ends_with(".json") {
        Some(false)
    } else {
        None
    }
}

/// Unpack a bundle from `input` into `staging` (an empty directory). The
/// manifest comes first; `prepare` checks it against this machine and
/// answers the path map its history is rewritten with. Then every entry is
/// checked: a declared history file of the declared size, or (when the
/// manifest copies the folder) a folder entry; a relative path with no
/// `..`; within the limits. Nothing outside `staging` is written.
pub fn extract_bundle<R, F>(
    input: R,
    staging: &Path,
    limits: &ExtractLimits,
    prepare: F,
) -> Result<ExtractedBundle, AppCommandError>
where
    R: Read,
    F: FnOnce(&BundleManifest) -> Result<PathMap, AppCommandError>,
{
    let decoder = zstd::stream::read::Decoder::new(input).map_err(io_failure)?;
    // Headers and padding on top of the entries' own bytes.
    let overhead = limits
        .max_entries
        .saturating_mul(1536)
        .saturating_add(limits.max_manifest_bytes)
        .saturating_add(1 << 20);
    let capped = CappedReader {
        inner: decoder,
        left: limits.max_bytes.saturating_add(overhead),
    };
    let mut archive = tar::Archive::new(capped);
    let mut entries = archive.entries().map_err(io_failure)?;

    // The manifest.
    let mut first = entries
        .next()
        .ok_or_else(|| invalid("the bundle is empty"))?
        .map_err(io_failure)?;
    if &*first.path_bytes() != MANIFEST_ENTRY.as_bytes() {
        return Err(invalid("the bundle does not start with its manifest"));
    }
    if first.size() > limits.max_manifest_bytes {
        return Err(TransferRefusal::BundleTooLarge.error_with(Some("manifest".into())));
    }
    let mut raw = Vec::with_capacity(first.size() as usize);
    first.read_to_end(&mut raw).map_err(io_failure)?;
    drop(first);
    let manifest: BundleManifest =
        serde_json::from_slice(&raw).map_err(|e| invalid(format!("manifest: {e}")))?;
    check_manifest(&manifest, limits)?;
    let map = prepare(&manifest)?;

    let declared: HashMap<(HistoryRoot, &str), u64> = manifest
        .files
        .iter()
        .map(|file| ((file.root, file.path.as_str()), file.size))
        .collect();
    let mut seen: BTreeSet<(HistoryRoot, String)> = BTreeSet::new();
    let history_base = staging.join("history");
    fs::create_dir(&history_base).map_err(io_failure)?;
    let folder_base = staged_folder_path(staging);
    if manifest.copies_folder {
        fs::create_dir(&folder_base).map_err(io_failure)?;
    }
    let mut bytes: u64 = 0;
    let mut count: u64 = 0;
    let mut folder_entries: u64 = 0;
    let mut rewritten_lines: u64 = 0;

    for entry in entries {
        let mut entry = entry.map_err(io_failure)?;
        count += 1;
        if count > limits.max_entries {
            return Err(TransferRefusal::BundleTooLarge.error_with(Some("too many entries".into())));
        }
        let entry_type = entry.header().entry_type();
        if matches!(
            entry_type,
            tar::EntryType::XGlobalHeader | tar::EntryType::XHeader
        ) {
            continue;
        }
        let size = entry.size();
        bytes = bytes.saturating_add(size);
        if bytes > limits.max_bytes {
            return Err(TransferRefusal::BundleTooLarge.error_with(None));
        }
        let path_bytes = entry.path_bytes().into_owned();
        let path = std::str::from_utf8(&path_bytes)
            .map_err(|_| invalid("an entry's name is not text"))?
            .trim_end_matches('/')
            .to_string();
        let mode = entry.header().mode().unwrap_or(0o644);
        let mtime = entry.header().mtime().unwrap_or(0);

        if let Some(rest) = path.strip_prefix("history/") {
            let (root_name, rel) = rest
                .split_once('/')
                .ok_or_else(|| invalid(format!("{path}: no file")))?;
            let root = HistoryRoot::parse(root_name)
                .ok_or_else(|| invalid(format!("{path}: unknown history root")))?;
            if entry_type != tar::EntryType::Regular {
                return Err(invalid(format!("{path}: history entries are files")));
            }
            match declared.get(&(root, rel)) {
                Some(expected) if *expected == size => {}
                Some(_) => return Err(invalid(format!("{path}: not the declared size"))),
                None => return Err(invalid(format!("{path}: not in the manifest"))),
            }
            if !seen.insert((root, rel.to_string())) {
                return Err(invalid(format!("{path} appears twice")));
            }
            let parts = relative_components(rel).ok_or_else(|| invalid(path.clone()))?;
            let (name, dirs) = parts.split_last().expect("non-empty");
            let mut base_parts = vec![root.as_str()];
            base_parts.extend_from_slice(dirs);
            let dir = make_dirs_under(&history_base, &base_parts)?;
            let dest = dir.join(name);
            let file = create_new_file(&dest)?;
            let mut writer = io::BufWriter::new(file);
            match rewrite_kind(rel) {
                Some(false) => {
                    rewritten_lines += rewrite_lines(&map, BufReader::new(&mut entry), &mut writer)
                        .map_err(io_failure)?;
                }
                Some(true) => {
                    let decoder =
                        zstd::stream::read::Decoder::new(&mut entry).map_err(io_failure)?;
                    let mut encoder =
                        zstd::stream::write::Encoder::new(&mut writer, 3).map_err(io_failure)?;
                    rewritten_lines += rewrite_lines(&map, BufReader::new(decoder), &mut encoder)
                        .map_err(io_failure)?;
                    encoder.finish().map_err(io_failure)?;
                }
                None => {
                    io::copy(&mut entry, &mut writer).map_err(io_failure)?;
                }
            }
            let file = writer
                .into_inner()
                .map_err(|e| io_failure(e.into_error()))?;
            finish_file(file, &dest, mode, mtime)?;
            continue;
        }

        if let Some(rel) = path.strip_prefix("folder/") {
            if !manifest.copies_folder {
                return Err(invalid(format!("{path}: the manifest copies no folder")));
            }
            let parts = relative_components(rel).ok_or_else(|| invalid(path.clone()))?;
            let (name, dirs) = parts.split_last().expect("non-empty");
            folder_entries += 1;
            match entry_type {
                tar::EntryType::Directory => {
                    make_dirs_under(&folder_base, &parts)?;
                }
                tar::EntryType::Regular | tar::EntryType::Continuous => {
                    let dir = make_dirs_under(&folder_base, dirs)?;
                    let dest = dir.join(name);
                    let mut file = create_new_file(&dest)?;
                    io::copy(&mut entry, &mut file).map_err(io_failure)?;
                    finish_file(file, &dest, mode, mtime)?;
                }
                tar::EntryType::Symlink => {
                    let target = entry
                        .link_name()
                        .map_err(io_failure)?
                        .ok_or_else(|| invalid(format!("{path}: a link to nothing")))?
                        .into_owned();
                    let dir = make_dirs_under(&folder_base, dirs)?;
                    let dest = dir.join(name);
                    #[cfg(unix)]
                    std::os::unix::fs::symlink(&target, &dest).map_err(|e| {
                        if e.kind() == io::ErrorKind::AlreadyExists {
                            invalid(format!("{path} appears twice"))
                        } else {
                            io_failure(e)
                        }
                    })?;
                    #[cfg(not(unix))]
                    let _ = (target, dest);
                }
                other => {
                    return Err(invalid(format!("{path}: unsupported entry ({other:?})")));
                }
            }
            continue;
        }

        return Err(invalid(format!("{path}: outside the bundle's places")));
    }

    drop(declared);
    if seen.len() != manifest.files.len() {
        return Err(invalid(format!(
            "{} of {} history files arrived",
            seen.len(),
            manifest.files.len()
        )));
    }
    Ok(ExtractedBundle {
        history_files: seen.len() as u64,
        manifest,
        folder_entries,
        bytes,
        rewritten_lines,
    })
}

/// What the manifest must say before anything is unpacked.
pub fn check_manifest(
    manifest: &BundleManifest,
    limits: &ExtractLimits,
) -> Result<(), AppCommandError> {
    if manifest.version != super::BUNDLE_VERSION {
        return Err(TransferRefusal::TargetOutdated.error_with(Some(format!(
            "bundle version {} (this server reads {})",
            manifest.version,
            super::BUNDLE_VERSION
        ))));
    }
    if !super::is_supported_agent(manifest.agent_type) {
        return Err(TransferRefusal::UnsupportedAgent.into());
    }
    if !crate::commands::quick_ask::is_safe_session_id(&manifest.session_id) {
        return Err(invalid("the session id"));
    }
    if manifest.files.is_empty() {
        return Err(invalid("no history files"));
    }
    if !manifest.cwd_relative.is_empty() && relative_components(&manifest.cwd_relative).is_none() {
        return Err(invalid("the agent's directory"));
    }
    if manifest.copies_folder && manifest.creates_folder {
        return Err(invalid("the folder is both copied and made empty"));
    }
    let mut total: u64 = manifest.folder_bytes;
    let mut seen: BTreeSet<(HistoryRoot, &str)> = BTreeSet::new();
    for file in &manifest.files {
        if !file.root.allowed_for(manifest.agent_type) {
            return Err(invalid(format!(
                "{}: not a {} store",
                file.path,
                manifest.agent_type.as_wire()
            )));
        }
        if !history_path_is_valid(file.root, &file.path, &manifest.session_id) {
            return Err(invalid(format!("{}: not a valid path", file.path)));
        }
        if !seen.insert((file.root, file.path.as_str())) {
            return Err(invalid(format!("{} is listed twice", file.path)));
        }
        total = total.saturating_add(file.size);
    }
    if total > limits.max_bytes {
        return Err(TransferRefusal::BundleTooLarge.into());
    }
    if manifest
        .folder_entries
        .saturating_add(manifest.files.len() as u64)
        > limits.max_entries
    {
        return Err(TransferRefusal::BundleTooLarge.error_with(Some("too many entries".into())));
    }
    Ok(())
}

/// Whether `path` has the shape its store gives its files.
pub fn history_path_is_valid(root: HistoryRoot, path: &str, session_id: &str) -> bool {
    let Some(parts) = relative_components(path) else {
        return false;
    };
    let first = parts[0];
    match root {
        // `<id>.jsonl` (the transcript and its `/clear` successors) or
        // `<id>/…` (sub-agents, tool results).
        HistoryRoot::ClaudeProject => {
            let id = if parts.len() == 1 {
                match first.strip_suffix(".jsonl") {
                    Some(id) => id,
                    None => return false,
                }
            } else {
                first
            };
            crate::commands::quick_ask::is_safe_session_id(id)
        }
        HistoryRoot::ClaudeFileHistory => {
            parts.len() >= 2 && crate::commands::quick_ask::is_safe_session_id(first)
        }
        // `YYYY/MM/DD/rollout-….jsonl[.zst]`.
        HistoryRoot::CodexSessions => {
            parts.len() == 4
                && parts[..3]
                    .iter()
                    .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
                && is_rollout_name(parts[3])
        }
        HistoryRoot::CodexArchived => parts.len() == 1 && is_rollout_name(first),
        // `<stem>.jsonl` or `<stem>/…`, the stem naming the session (or one
        // of its runs); never a hidden name.
        HistoryRoot::PiSession => {
            let stem = if parts.len() == 1 {
                match first.strip_suffix(".jsonl") {
                    Some(stem) => stem,
                    None => return false,
                }
            } else {
                first
            };
            !stem.starts_with('.') && stem.ends_with(session_id)
        }
    }
}

fn is_rollout_name(name: &str) -> bool {
    name.starts_with("rollout-")
        && (name.ends_with(".jsonl") || name.ends_with(".jsonl.zst"))
        && !name.contains('/')
}
