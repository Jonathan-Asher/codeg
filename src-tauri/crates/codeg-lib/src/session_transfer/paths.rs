//! Paths of a move: the relative paths a bundle may carry, where the folder
//! lands on the target, and the rewriting of the source's paths inside the
//! agents' history.

use std::path::{Component, Path, PathBuf};

use super::{FolderSpec, TransferRefusal};

/// Longest relative path a bundle may carry, in bytes.
pub const MAX_RELATIVE_PATH_BYTES: usize = 4096;
/// Longest single path component, in bytes.
pub const MAX_COMPONENT_BYTES: usize = 255;

/// The components of `path`, a bundle-relative path: `/`-separated, not
/// empty, no empty, `.` or `..` component, no leading `/`, no backslash, no
/// NUL or other control character. `None` for anything else.
pub fn relative_components(path: &str) -> Option<Vec<&str>> {
    if path.is_empty()
        || path.len() > MAX_RELATIVE_PATH_BYTES
        || path.starts_with('/')
        || path.contains('\\')
        || path.chars().any(char::is_control)
    {
        return None;
    }
    let parts: Vec<&str> = path.split('/').collect();
    if parts.iter().any(|part| {
        part.is_empty() || *part == "." || *part == ".." || part.len() > MAX_COMPONENT_BYTES
    }) {
        return None;
    }
    Some(parts)
}

/// `path` with `.` dropped and `..` applied, without touching the disk.
/// `None` when a `..` would climb above the root.
pub fn normalize_lexically(path: &Path) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() || out.as_os_str().is_empty() {
                    return None;
                }
            }
            Component::Normal(part) => out.push(part),
        }
    }
    Some(out)
}

/// `path` with symlinks resolved as far as it exists: its nearest existing
/// ancestor canonicalized, the rest appended as given. What a directory not
/// made yet will resolve to once it is.
pub fn resolve_existing_prefix(path: &Path) -> PathBuf {
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    let mut current = path.to_path_buf();
    loop {
        if let Ok(real) = std::fs::canonicalize(&current) {
            let mut out = real;
            for part in missing.iter().rev() {
                out.push(part);
            }
            return out;
        }
        match (
            current.file_name().map(|n| n.to_os_string()),
            current.parent(),
        ) {
            (Some(name), Some(parent)) => {
                missing.push(name);
                current = parent.to_path_buf();
            }
            _ => return path.to_path_buf(),
        }
    }
}

/// `path` relative to `home`, `/`-separated, when it is strictly inside it
/// (the home itself is not). Compared as given and with symlinks resolved.
pub fn home_relative(home: &Path, path: &Path) -> Option<String> {
    let as_given = path.strip_prefix(home).ok();
    let resolved;
    let rel = match as_given {
        Some(rel) => rel,
        None => {
            let real_home = std::fs::canonicalize(home).ok()?;
            resolved = std::fs::canonicalize(path).ok()?;
            resolved.strip_prefix(&real_home).ok()?
        }
    };
    let parts: Vec<String> = rel
        .components()
        .map(|c| match c {
            Component::Normal(part) => part.to_str().map(str::to_string),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()?;
    if parts.is_empty() {
        return None;
    }
    let joined = parts.join("/");
    relative_components(&joined)?;
    Some(joined)
}

/// Names under the home folder no move may land in (or copy from): the
/// system's and the agents' own.
fn is_protected_top_level(name: &str) -> bool {
    name.starts_with('.') || name == "Library"
}

/// Whether a source folder may be copied: inside the home folder (not the
/// home itself, nor a hidden or system folder under it), or outside it
/// altogether but not an ancestor of it.
pub fn source_folder_is_safe(home: &Path, folder: &Path) -> bool {
    if home.starts_with(folder) {
        // The home itself, or a folder holding it.
        return false;
    }
    match home_relative(home, folder) {
        Some(rel) => rel
            .split('/')
            .next()
            .is_some_and(|first| !is_protected_top_level(first)),
        None => {
            // Outside the home: fine unless its real path is the home's.
            match (std::fs::canonicalize(home), std::fs::canonicalize(folder)) {
                (Ok(real_home), Ok(real_folder)) => !real_home.starts_with(&real_folder),
                _ => true,
            }
        }
    }
}

/// Where `spec` puts the folder under `home` on the target: absolute, inside
/// the home (also with symlinks resolved), not the home itself, and not in a
/// hidden or system folder.
pub fn resolve_target_folder(home: &Path, spec: &FolderSpec) -> Result<PathBuf, TransferRefusal> {
    let candidate = match (spec.absolute.as_deref(), spec.home_relative.as_deref()) {
        (Some(absolute), _) if !absolute.trim().is_empty() => {
            let absolute = absolute.trim();
            if absolute.chars().any(char::is_control) {
                return Err(TransferRefusal::TargetFolderInvalid);
            }
            let path = PathBuf::from(expand_tilde(absolute, home));
            if !path.is_absolute() {
                return Err(TransferRefusal::TargetFolderInvalid);
            }
            normalize_lexically(&path).ok_or(TransferRefusal::TargetFolderInvalid)?
        }
        (_, Some(rel)) => {
            let parts = relative_components(rel).ok_or(TransferRefusal::TargetFolderInvalid)?;
            let mut path = home.to_path_buf();
            for part in parts {
                path.push(part);
            }
            path
        }
        _ => return Err(TransferRefusal::TargetFolderRequired),
    };
    let rel = candidate
        .strip_prefix(home)
        .map_err(|_| TransferRefusal::TargetFolderInvalid)?;
    let first = rel
        .components()
        .next()
        .and_then(|c| match c {
            Component::Normal(part) => part.to_str(),
            _ => None,
        })
        .ok_or(TransferRefusal::TargetFolderInvalid)?;
    if is_protected_top_level(first) {
        return Err(TransferRefusal::TargetFolderInvalid);
    }
    // A symlink on the way must not lead out of the home.
    let real_home = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let resolved = resolve_existing_prefix(&candidate);
    if !resolved.starts_with(&real_home) || resolved == real_home {
        return Err(TransferRefusal::TargetFolderInvalid);
    }
    Ok(candidate)
}

/// `~` and `~/…` against `home`; anything else as given.
fn expand_tilde(value: &str, home: &Path) -> String {
    if value == "~" {
        return home.to_string_lossy().to_string();
    }
    match value.strip_prefix("~/") {
        Some(rest) => home.join(rest).to_string_lossy().to_string(),
        None => value.to_string(),
    }
}

/// Whether `path` is `root` or inside it.
pub fn is_within(root: &Path, path: &Path) -> bool {
    path.starts_with(root)
}

// ─── Rewriting the history ───────────────────────────────────────────────

/// Source-to-target path prefixes, applied to the bytes of the agents'
/// history files. The longest prefix wins, so a project folder inside the
/// home maps to its own target before the home does.
///
/// A prefix is replaced only where a path starts and ends: preceded by
/// something that is not part of a path (start, quote, space, `=`, `:`, …,
/// or `file://`), and followed by `/`, the end, or a character that cannot
/// continue the name. `/Users/me/Work/app` therefore leaves
/// `/Users/me/Work/app2`, `/Users/me/Work/app.bak` and
/// `https://host/Users/me/…` alone. The bytes are not parsed: the prefixes
/// hold no quote, backslash or control character, so a replacement can never
/// change a JSON record's structure, and every other byte stays as the agent
/// wrote it.
#[derive(Debug, Clone, Default)]
pub struct PathMap {
    pairs: Vec<(Vec<u8>, Vec<u8>)>,
}

impl PathMap {
    /// Build from `(source, target)` pairs. A pair is dropped when it maps a
    /// path to itself, when either side is not an absolute path, or holds a
    /// quote, a backslash or a control character. Trailing `/` are trimmed.
    pub fn new<I, A, B>(pairs: I) -> Self
    where
        I: IntoIterator<Item = (A, B)>,
        A: AsRef<str>,
        B: AsRef<str>,
    {
        let clean = |value: &str| -> Option<Vec<u8>> {
            let trimmed = value.trim_end_matches('/');
            if !trimmed.starts_with('/')
                || trimmed.len() < 2
                || trimmed
                    .chars()
                    .any(|c| c == '"' || c == '\\' || c.is_control())
            {
                return None;
            }
            Some(trimmed.as_bytes().to_vec())
        };
        let mut out: Vec<(Vec<u8>, Vec<u8>)> = Vec::new();
        for (from, to) in pairs {
            let (Some(from), Some(to)) = (clean(from.as_ref()), clean(to.as_ref())) else {
                continue;
            };
            if from == to || out.iter().any(|(existing, _)| *existing == from) {
                continue;
            }
            out.push((from, to));
        }
        out.sort_by_key(|pair| std::cmp::Reverse(pair.0.len()));
        Self { pairs: out }
    }

    pub fn is_empty(&self) -> bool {
        self.pairs.is_empty()
    }

    /// The pairs, longest source first (tests, logs).
    pub fn pairs(&self) -> Vec<(String, String)> {
        self.pairs
            .iter()
            .map(|(a, b)| {
                (
                    String::from_utf8_lossy(a).to_string(),
                    String::from_utf8_lossy(b).to_string(),
                )
            })
            .collect()
    }

    /// `input` with every mapped path replaced; `None` when nothing was.
    pub fn rewrite(&self, input: &[u8]) -> Option<Vec<u8>> {
        if self.pairs.is_empty() || !input.contains(&b'/') {
            return None;
        }
        let mut out: Option<Vec<u8>> = None;
        let mut i = 0;
        let mut copied_to = 0;
        while i < input.len() {
            if input[i] == b'/' && starts_path(input, i) {
                if let Some((from, to)) = self.pairs.iter().find(|(from, _)| {
                    input[i..].starts_with(from) && ends_path(input, i + from.len())
                }) {
                    let buf = out.get_or_insert_with(|| Vec::with_capacity(input.len() + 64));
                    buf.extend_from_slice(&input[copied_to..i]);
                    buf.extend_from_slice(to);
                    i += from.len();
                    copied_to = i;
                    continue;
                }
            }
            i += 1;
        }
        let mut buf = out?;
        buf.extend_from_slice(&input[copied_to..]);
        Some(buf)
    }
}

/// A byte that may be part of a path name.
fn is_name_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'~') || b >= 0x80
}

/// Whether a path can start at `at` (which holds `/`).
fn starts_path(input: &[u8], at: usize) -> bool {
    if at == 0 {
        return true;
    }
    let prev = input[at - 1];
    if prev == b'/' {
        // `file:///Users/…`
        return input[..at].ends_with(b"file://");
    }
    // A path at the start of a line inside a JSON string: `…\n/Users/…`.
    if matches!(prev, b'n' | b't' | b'r') && at >= 2 && input[at - 2] == b'\\' {
        return true;
    }
    !is_name_byte(prev)
}

/// Whether a matched prefix ending at `end` ends a path segment there.
fn ends_path(input: &[u8], end: usize) -> bool {
    let Some(&next) = input.get(end) else {
        return true;
    };
    if next == b'/' {
        return true;
    }
    if next == b'.' {
        // `app.` ends a sentence; `app.bak` is another name.
        return input
            .get(end + 1)
            .is_none_or(|&after| !(after.is_ascii_alphanumeric() || matches!(after, b'_' | b'-')));
    }
    !is_name_byte(next)
}

/// Rewrite a whole JSON-lines stream with `map`, line by line, into `out`.
/// Returns how many lines changed. A line that parsed as JSON before and
/// would not after is kept as it was (never the case for a well-formed map;
/// the check is cheap insurance).
pub fn rewrite_lines<R: std::io::BufRead, W: std::io::Write>(
    map: &PathMap,
    mut input: R,
    out: &mut W,
) -> std::io::Result<u64> {
    let mut changed = 0u64;
    let mut line: Vec<u8> = Vec::new();
    loop {
        line.clear();
        let read = input.read_until(b'\n', &mut line)?;
        if read == 0 {
            break;
        }
        match map.rewrite(&line) {
            Some(rewritten) if still_json(&line, &rewritten) => {
                out.write_all(&rewritten)?;
                changed += 1;
            }
            _ => out.write_all(&line)?,
        }
    }
    Ok(changed)
}

/// `after` parses as JSON wherever `before` did.
fn still_json(before: &[u8], after: &[u8]) -> bool {
    let trim = |bytes: &[u8]| -> Vec<u8> {
        let mut v = bytes.to_vec();
        while v.last().is_some_and(|b| *b == b'\n' || *b == b'\r') {
            v.pop();
        }
        v
    };
    let (before, after) = (trim(before), trim(after));
    if serde_json::from_slice::<serde::de::IgnoredAny>(&before).is_err() {
        return true;
    }
    serde_json::from_slice::<serde::de::IgnoredAny>(&after).is_ok()
}
