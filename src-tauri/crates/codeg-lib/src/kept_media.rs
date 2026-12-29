//! Copies of a remote machine's pictures and videos kept on this one, so what
//! was shown or played once opens again without the network.
//!
//! A copy is of one version of one file: it is found by the connection, the
//! path, the size and the modification time, never by the path alone. A file
//! written again on the remote is another copy, and nothing here is ever
//! handed out for a version it is not.
//!
//! Layout, under the app's cache folder:
//!
//! ```text
//! kept-media/<hash of connection and path>/<size>-<modified ms>        whole
//!                                          <size>-<modified ms>.part   filling
//!                                          <size>-<modified ms>.spans  what of it
//! ```
//!
//! A video fills its copy as it plays: each range the player asked the remote
//! for is written at its place in the `.part` file, and `.spans` says which
//! bytes are there. Once they all are, the file is renamed to its whole name.
//! The names on disk are digits and a hash, so no remote path reaches the file
//! system. The store is bounded (`KEPT_MEDIA_MAX_BYTES`), the copies opened
//! longest ago going first; the system may clear it at any time.
//!
//! Everything here blocks: callers run it off the async threads.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use sha2::{Digest, Sha256};

/// The store's folder in the app's cache folder.
pub const KEPT_MEDIA_DIR: &str = "kept-media";
/// All copies together. The ones opened longest ago go first.
pub const KEPT_MEDIA_MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// A larger file is played but not kept: it would push out most of the rest.
pub const KEPT_FILE_MAX_BYTES: u64 = 1024 * 1024 * 1024;

/// How deep below Downloads a delivered copy is looked for, and how many
/// entries are looked at before giving up.
const DELIVERED_MAX_DEPTH: usize = 4;
const DELIVERED_MAX_ENTRIES: usize = 50_000;

/// Being opened again within this long doesn't count as opened later.
const TOUCH_EVERY: Duration = Duration::from_secs(60 * 60);

const PART: &str = "part";
const SPANS: &str = "spans";

/// Held while a copy's files change: two ranges of one video can arrive
/// together, and each adds itself to the same list of spans.
static CHANGES: Mutex<()> = Mutex::new(());

fn changes() -> MutexGuard<'static, ()> {
    CHANGES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Inclusive byte spans, sorted, with no two touching.
type Spans = Vec<(u64, u64)>;

/// `spans` with `start..=end` added.
fn add_span(spans: &[(u64, u64)], start: u64, end: u64) -> Spans {
    let mut out = Spans::with_capacity(spans.len() + 1);
    let (mut start, mut end) = (start, end);
    for &(a, b) in spans {
        if b.saturating_add(1) < start || end.saturating_add(1) < a {
            out.push((a, b));
        } else {
            start = start.min(a);
            end = end.max(b);
        }
    }
    out.push((start, end));
    out.sort_unstable();
    out
}

fn parse_spans(text: &str, size: u64) -> Spans {
    let mut spans = Spans::new();
    for line in text.lines() {
        let Some((a, b)) = line.split_once('-') else {
            return Spans::new();
        };
        match (a.parse::<u64>(), b.parse::<u64>()) {
            (Ok(a), Ok(b)) if a <= b && b < size => spans = add_span(&spans, a, b),
            // Not what this module wrote: nothing in the file can be trusted.
            _ => return Spans::new(),
        }
    }
    spans
}

fn format_spans(spans: &[(u64, u64)]) -> String {
    let lines: Vec<String> = spans.iter().map(|(a, b)| format!("{a}-{b}")).collect();
    lines.join("\n")
}

/// The copy of one version of one remote file, there or not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeptFile {
    dir: PathBuf,
    name: String,
    size: u64,
    modified_ms: i64,
}

/// The folder of every version of `path` on `connection`.
fn file_dir(root: &Path, connection: &str, path: &str) -> PathBuf {
    let mut hash = Sha256::new();
    // Length first, so no two pairs run together to the same text.
    for field in [connection, path] {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field.as_bytes());
    }
    root.join(format!("{:x}", hash.finalize()))
}

impl KeptFile {
    /// `connection` names the remote (its saved connection and address).
    pub fn new(root: &Path, connection: &str, path: &str, size: u64, modified_ms: i64) -> Self {
        Self {
            dir: file_dir(root, connection, path),
            name: format!("{size}-{modified_ms}"),
            size,
            modified_ms,
        }
    }

    /// The newest whole copy of `path`, whatever its version: what there is to
    /// show when the remote can't be asked which one is current.
    pub fn newest(root: &Path, connection: &str, path: &str) -> Option<Self> {
        let dir = file_dir(root, connection, path);
        let mut newest: Option<Self> = None;
        for entry in fs::read_dir(&dir).ok()?.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some((size, modified)) = name.split_once('-') else {
                continue;
            };
            let (Ok(size), Ok(modified_ms)) = (size.parse::<u64>(), modified.parse::<i64>()) else {
                continue;
            };
            let file = Self {
                dir: dir.clone(),
                name,
                size,
                modified_ms,
            };
            let newer = newest
                .as_ref()
                .is_none_or(|other| modified_ms > other.modified_ms);
            if newer && file.is_whole() {
                newest = Some(file);
            }
        }
        newest
    }

    pub fn size(&self) -> u64 {
        self.size
    }

    pub fn modified_ms(&self) -> i64 {
        self.modified_ms
    }

    /// Where the whole file is, or will be.
    pub fn whole_path(&self) -> PathBuf {
        self.dir.join(&self.name)
    }

    fn sibling(&self, extension: &str) -> PathBuf {
        self.dir.join(format!("{}.{extension}", self.name))
    }

    pub fn is_whole(&self) -> bool {
        fs::symlink_metadata(self.whole_path())
            .is_ok_and(|meta| meta.is_file() && meta.len() == self.size)
    }

    fn spans(&self) -> Spans {
        if !self.sibling(PART).is_file() {
            return Spans::new();
        }
        fs::read_to_string(self.sibling(SPANS))
            .map(|text| parse_spans(&text, self.size))
            .unwrap_or_default()
    }

    /// Bytes of it that are here.
    pub fn held_bytes(&self) -> u64 {
        if self.is_whole() {
            return self.size;
        }
        self.spans().iter().map(|(a, b)| b - a + 1).sum()
    }

    /// The file holding the bytes from `start` on, and the last of them up to
    /// `end` that is there. `None` when not even the first is.
    pub fn held(&self, start: u64, end: u64) -> Option<(PathBuf, u64)> {
        if start > end || start >= self.size {
            return None;
        }
        let end = end.min(self.size - 1);
        if self.is_whole() {
            return Some((self.whole_path(), end));
        }
        let (_, last) = *self
            .spans()
            .iter()
            .find(|(a, b)| *a <= start && start <= *b)?;
        Some((self.sibling(PART), end.min(last)))
    }

    /// The first stretch from `start` on that is not here yet.
    pub fn gap_from(&self, start: u64) -> Option<(u64, u64)> {
        if start >= self.size || self.is_whole() {
            return None;
        }
        let mut from = start;
        for (a, b) in self.spans() {
            if from < a {
                return Some((from, a - 1));
            }
            if from <= b {
                from = b + 1;
            }
        }
        (from < self.size).then(|| (from, self.size - 1))
    }

    /// Make the copy's folder, readable by this user only, with room in the
    /// store for the whole of it.
    pub fn prepare(&self) -> io::Result<()> {
        let _guard = changes();
        self.prepare_locked()
    }

    fn prepare_locked(&self) -> io::Result<()> {
        if self.size > KEPT_FILE_MAX_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "the file is too large to keep",
            ));
        }
        fs::create_dir_all(&self.dir)?;
        if let Some(root) = self.dir.parent() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(root, fs::Permissions::from_mode(0o700))?;
            }
            prune(root, KEPT_MEDIA_MAX_BYTES - self.size, Some(self));
        }
        Ok(())
    }

    /// Add bytes the remote sent, at their place. `true` once the file is
    /// whole.
    pub fn write(&self, start: u64, bytes: &[u8]) -> io::Result<bool> {
        let _guard = changes();
        if self.is_whole() || bytes.is_empty() {
            return Ok(self.is_whole());
        }
        let end = start.saturating_add(bytes.len() as u64 - 1);
        if end >= self.size {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "more bytes than the file has",
            ));
        }
        let part = self.sibling(PART);
        if !part.is_file() {
            self.prepare_locked()?;
        }
        let known = self.spans();
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(&part)?;
        file.seek(SeekFrom::Start(start))?;
        file.write_all(bytes)?;
        // The bytes first, then the word that they are there.
        let spans = add_span(&known, start, end);
        if spans == [(0, self.size - 1)] {
            file.set_len(self.size)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&part, self.whole_path())?;
            let _ = fs::remove_file(self.sibling(SPANS));
            return Ok(true);
        }
        fs::write(self.sibling(SPANS), format_spans(&spans))?;
        Ok(false)
    }

    /// Settle a whole file a download put at `whole_path`: kept if it is the
    /// version asked for, removed if the remote's file changed meanwhile.
    pub fn settle_download(&self) -> bool {
        let _guard = changes();
        if !self.is_whole() {
            let _ = fs::remove_file(self.whole_path());
            return false;
        }
        self.forget_part();
        true
    }

    /// Keep `source`, a file of this machine that is the same one.
    pub fn adopt(&self, source: &Path) -> io::Result<()> {
        let _guard = changes();
        self.prepare_locked()?;
        let staged = self.sibling("adopting");
        let _ = fs::remove_file(&staged);
        let copied = fs::copy(source, &staged).and_then(|bytes| {
            if bytes == self.size {
                fs::rename(&staged, self.whole_path())
            } else {
                Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "the copy has another size",
                ))
            }
        });
        if copied.is_err() {
            let _ = fs::remove_file(&staged);
            return copied;
        }
        self.forget_part();
        self.touch(SystemTime::now());
        Ok(())
    }

    fn forget_part(&self) {
        let _ = fs::remove_file(self.sibling(PART));
        let _ = fs::remove_file(self.sibling(SPANS));
    }

    /// Note that the copy was opened now, which is what keeps it from being
    /// the next one out.
    pub fn touch(&self, now: SystemTime) {
        let path = if self.is_whole() {
            self.whole_path()
        } else {
            self.sibling(PART)
        };
        let recent = fs::metadata(&path)
            .and_then(|meta| meta.modified())
            .is_ok_and(|then| now.duration_since(then).is_ok_and(|age| age < TOUCH_EVERY));
        if recent {
            return;
        }
        if let Ok(file) = File::options().write(true).open(&path) {
            let _ = file.set_modified(now);
        }
    }
}

/// What a file really takes on disk: a video that is still filling has holes.
fn disk_bytes(meta: &fs::Metadata) -> u64 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        meta.blocks().saturating_mul(512)
    }
    #[cfg(not(unix))]
    {
        meta.len()
    }
}

/// Remove copies, the ones opened longest ago first, until the store takes at
/// most `max_bytes`. `spare` is the copy the room is for. Best effort: what
/// can't be read or removed is left. Returns how many copies went.
fn prune(root: &Path, max_bytes: u64, spare: Option<&KeptFile>) -> usize {
    struct Stored {
        files: Vec<PathBuf>,
        bytes: u64,
        opened: SystemTime,
    }
    let mut copies: Vec<Stored> = Vec::new();
    for dir in fs::read_dir(root).into_iter().flatten().flatten() {
        let dir = dir.path();
        // Never through a link: only what this module made is its to remove.
        if !fs::symlink_metadata(&dir).is_ok_and(|meta| meta.is_dir()) {
            continue;
        }
        let mut versions: std::collections::BTreeMap<String, Stored> = Default::default();
        for file in fs::read_dir(&dir).into_iter().flatten().flatten() {
            let path = file.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            let name = file.file_name().to_string_lossy().into_owned();
            let version = name.split('.').next().unwrap_or_default().to_string();
            if spare.is_some_and(|spare| spare.dir == dir && spare.name == version) {
                continue;
            }
            let copy = versions.entry(version).or_insert(Stored {
                files: Vec::new(),
                bytes: 0,
                opened: SystemTime::UNIX_EPOCH,
            });
            copy.files.push(path);
            copy.bytes = copy.bytes.saturating_add(disk_bytes(&meta));
            copy.opened = copy.opened.max(meta.modified().unwrap_or(copy.opened));
        }
        copies.extend(versions.into_values());
    }
    let mut total = copies
        .iter()
        .fold(0u64, |sum, copy| sum.saturating_add(copy.bytes));
    copies.sort_by_key(|copy| copy.opened);
    let mut removed = 0;
    for copy in copies {
        if total <= max_bytes {
            break;
        }
        for file in &copy.files {
            let _ = fs::remove_file(file);
        }
        // Only goes if it is empty now.
        if let Some(dir) = copy.files.first().and_then(|file| file.parent()) {
            let _ = fs::remove_dir(dir);
        }
        total = total.saturating_sub(copy.bytes);
        removed += 1;
    }
    removed
}

/// A file delivered to this machine by other means: one with the same name and
/// size a few levels below `downloads`, the newest if there are several.
/// Hidden folders, apps and links are not looked into.
pub fn find_delivered(downloads: &Path, name: &str, size: u64) -> Option<PathBuf> {
    let walk = walkdir::WalkDir::new(downloads)
        .max_depth(DELIVERED_MAX_DEPTH)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            entry.depth() == 0
                || !(entry.file_type().is_dir()
                    && (name.starts_with('.') || name.ends_with(".app") || name == "node_modules"))
        });
    walk.take(DELIVERED_MAX_ENTRIES)
        .flatten()
        .filter(|entry| entry.file_type().is_file() && entry.file_name() == name)
        .filter_map(|entry| {
            let meta = entry.metadata().ok()?;
            (meta.len() == size).then(|| (meta.modified().ok(), entry.into_path()))
        })
        .max_by_key(|(modified, _)| *modified)
        .map(|(_, path)| path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kept(root: &Path, path: &str, size: u64, modified_ms: i64) -> KeptFile {
        KeptFile::new(root, "3\nhttp://box.example", path, size, modified_ms)
    }

    fn whole(root: &Path, path: &str, bytes: &[u8], opened: SystemTime) -> KeptFile {
        let file = kept(root, path, bytes.len() as u64, 1);
        assert!(file.write(0, bytes).unwrap());
        File::options()
            .write(true)
            .open(file.whole_path())
            .unwrap()
            .set_modified(opened)
            .unwrap();
        file
    }

    #[test]
    fn spans_merge_where_they_touch() {
        let spans = add_span(&[], 10, 19);
        let spans = add_span(&spans, 30, 39);
        assert_eq!(spans, [(10, 19), (30, 39)]);
        assert_eq!(add_span(&spans, 20, 29), [(10, 39)]);
        assert_eq!(add_span(&spans, 0, 9), [(0, 19), (30, 39)]);
        assert_eq!(add_span(&spans, 15, 32), [(10, 39)]);
        assert_eq!(add_span(&spans, 21, 28), [(10, 19), (21, 28), (30, 39)]);
        assert_eq!(parse_spans(&format_spans(&spans), 100), spans);
        // Past the end of the file, or not spans at all: nothing is trusted.
        assert!(parse_spans("10-19\n30-100", 100).is_empty());
        assert!(parse_spans("10-19\nx", 100).is_empty());
    }

    #[test]
    fn ranges_in_any_order_fill_the_copy() {
        let root = tempfile::tempdir().unwrap();
        let file = kept(root.path(), "/w/clip.mp4", 10, 7);
        assert_eq!(file.held(0, 9), None);
        assert_eq!(file.gap_from(0), Some((0, 9)));

        assert!(!file.write(6, b"678").unwrap());
        assert!(!file.write(0, b"01").unwrap());
        assert_eq!(file.held_bytes(), 5);
        assert_eq!(file.gap_from(0), Some((2, 5)));
        assert_eq!(file.gap_from(7), Some((9, 9)));
        // Only as far as the bytes go.
        let (path, end) = file.held(0, 9).unwrap();
        assert_eq!(end, 1);
        assert_eq!(&fs::read(path).unwrap()[..2], b"01");
        assert_eq!(file.held(2, 9), None);
        assert_eq!(file.held(7, 7).unwrap().1, 7);

        assert!(!file.write(2, b"2345").unwrap());
        assert!(file.write(9, b"9").unwrap());
        assert!(file.is_whole());
        assert_eq!(fs::read(file.whole_path()).unwrap(), b"0123456789");
        assert_eq!(file.gap_from(0), None);
        assert_eq!(file.held(4, 100), Some((file.whole_path(), 9)));
        assert_eq!(file.held(10, 12), None);
        // Nothing but the whole file is left of it.
        assert_eq!(fs::read_dir(&file.dir).unwrap().count(), 1);
        // Late and repeated ranges change nothing.
        assert!(file.write(0, b"xx").unwrap());
        assert_eq!(fs::read(file.whole_path()).unwrap(), b"0123456789");
    }

    #[test]
    fn bytes_past_the_end_are_refused() {
        let root = tempfile::tempdir().unwrap();
        let file = kept(root.path(), "/w/clip.mp4", 4, 7);
        assert!(file.write(2, b"234").is_err());
        assert_eq!(file.held_bytes(), 0);
    }

    #[test]
    fn a_lost_or_broken_list_of_spans_starts_over() {
        let root = tempfile::tempdir().unwrap();
        let file = kept(root.path(), "/w/clip.mp4", 6, 7);
        file.write(0, b"012").unwrap();
        fs::write(file.sibling(SPANS), "0-zz").unwrap();
        assert_eq!(file.held(0, 5), None);
        assert!(!file.write(3, b"345").unwrap());
        assert_eq!(file.gap_from(0), Some((0, 2)));
        // Without its bytes the list means nothing either.
        fs::remove_file(file.sibling(PART)).unwrap();
        assert_eq!(file.held(3, 5), None);
    }

    #[test]
    fn versions_connections_and_paths_are_kept_apart() {
        let root = tempfile::tempdir().unwrap();
        let old = kept(root.path(), "/w/a.png", 3, 100);
        let new = kept(root.path(), "/w/a.png", 3, 200);
        assert!(old.write(0, b"old").unwrap());
        assert!(!new.is_whole());
        assert!(new.write(0, b"new").unwrap());
        assert_eq!(fs::read(old.whole_path()).unwrap(), b"old");
        assert!(!kept(root.path(), "/w/b.png", 3, 100).is_whole());
        let elsewhere = KeptFile::new(root.path(), "4\nhttp://other.example", "/w/a.png", 3, 100);
        assert!(!elsewhere.is_whole());

        let newest = KeptFile::newest(root.path(), "3\nhttp://box.example", "/w/a.png").unwrap();
        assert_eq!(newest, new);
        assert_eq!((newest.size(), newest.modified_ms()), (3, 200));
        // A copy still filling is not one to show.
        kept(root.path(), "/w/a.png", 9, 300)
            .write(0, b"x")
            .unwrap();
        let newest = KeptFile::newest(root.path(), "3\nhttp://box.example", "/w/a.png").unwrap();
        assert_eq!(newest.modified_ms(), 200);
        assert!(KeptFile::newest(root.path(), "3\nhttp://box.example", "/w/c.png").is_none());
    }

    #[test]
    fn no_part_of_a_remote_path_reaches_the_disk() {
        let root = tempfile::tempdir().unwrap();
        for path in ["../../etc/passwd", "/w/..", "", "/w/a\nb.png"] {
            let file = kept(root.path(), path, 1, 1);
            assert_eq!(file.dir.parent(), Some(root.path()));
            let name = file.dir.file_name().unwrap().to_string_lossy().into_owned();
            assert!(name.len() == 64 && name.bytes().all(|b| b.is_ascii_hexdigit()));
        }
    }

    #[test]
    fn the_copies_opened_longest_ago_go_first() {
        let root = tempfile::tempdir().unwrap();
        let now = SystemTime::now();
        let day = Duration::from_secs(24 * 60 * 60);
        let bytes = vec![1u8; 64 * 1024];
        let first = whole(root.path(), "/w/1.png", &bytes, now - day * 3);
        let second = whole(root.path(), "/w/2.png", &bytes, now - day * 2);
        let third = whole(root.path(), "/w/3.png", &bytes, now - day);
        // Opened again: no longer the oldest.
        first.touch(now);

        assert_eq!(prune(root.path(), u64::MAX, None), 0);
        let room = disk_bytes(&fs::metadata(first.whole_path()).unwrap()) * 2;
        assert_eq!(prune(root.path(), room, None), 1);
        assert!(first.is_whole() && !second.is_whole() && third.is_whole());
        assert!(!second.dir.exists(), "its folder goes with it");
        // The one the room is for stays, however old.
        assert_eq!(prune(root.path(), 0, Some(&third)), 1);
        assert!(!first.is_whole() && third.is_whole());
    }

    #[test]
    fn a_file_too_large_to_keep_is_refused() {
        let root = tempfile::tempdir().unwrap();
        let file = kept(root.path(), "/w/film.mp4", KEPT_FILE_MAX_BYTES + 1, 1);
        assert!(file.prepare().is_err());
        assert!(file.write(0, b"x").is_err());
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[test]
    fn a_download_of_another_version_is_not_kept() {
        let root = tempfile::tempdir().unwrap();
        let file = kept(root.path(), "/w/a.png", 3, 1);
        file.prepare().unwrap();
        fs::write(file.whole_path(), b"longer").unwrap();
        assert!(!file.settle_download());
        assert!(!file.whole_path().exists());
        fs::write(file.whole_path(), b"abc").unwrap();
        assert!(file.settle_download() && file.is_whole());
    }

    #[test]
    fn a_delivered_copy_is_found_by_name_and_size() {
        let downloads = tempfile::tempdir().unwrap();
        let folder = downloads.path().join("Reels").join("final");
        fs::create_dir_all(&folder).unwrap();
        fs::create_dir_all(downloads.path().join(".hidden")).unwrap();
        fs::create_dir_all(downloads.path().join("a/b/c/d")).unwrap();
        fs::write(downloads.path().join("reel.mp4"), b"another size").unwrap();
        fs::write(downloads.path().join(".hidden/reel.mp4"), b"12345").unwrap();
        fs::write(downloads.path().join("a/b/c/d/reel.mp4"), b"12345").unwrap();
        assert_eq!(find_delivered(downloads.path(), "reel.mp4", 5), None);
        fs::write(folder.join("reel.mp4"), b"12345").unwrap();
        assert_eq!(
            find_delivered(downloads.path(), "reel.mp4", 5),
            Some(folder.join("reel.mp4"))
        );
        assert_eq!(find_delivered(downloads.path(), "Reels", 5), None);
        assert_eq!(
            find_delivered(&downloads.path().join("gone"), "reel.mp4", 5),
            None
        );

        let store = tempfile::tempdir().unwrap();
        let file = kept(store.path(), "/w/reel.mp4", 5, 9);
        file.write(0, b"1").unwrap();
        file.adopt(&folder.join("reel.mp4")).unwrap();
        assert!(file.is_whole());
        assert_eq!(fs::read_dir(&file.dir).unwrap().count(), 1);
        assert!(folder.join("reel.mp4").exists(), "the delivered file stays");
        let other = kept(store.path(), "/w/reel.mp4", 6, 9);
        assert!(other.adopt(&folder.join("reel.mp4")).is_err());
        assert!(!other.is_whole());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_neither_a_copy_nor_a_delivery() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("reel.mp4");
        fs::write(&secret, b"12345").unwrap();
        let file = kept(root.path(), "/w/reel.mp4", 5, 9);
        file.prepare().unwrap();
        std::os::unix::fs::symlink(&secret, file.whole_path()).unwrap();
        assert!(!file.is_whole());

        let downloads = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(&secret, downloads.path().join("reel.mp4")).unwrap();
        std::os::unix::fs::symlink(outside.path(), downloads.path().join("folder")).unwrap();
        assert_eq!(find_delivered(downloads.path(), "reel.mp4", 5), None);
    }
}
