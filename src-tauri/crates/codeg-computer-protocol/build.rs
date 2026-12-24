//! Compute the fingerprint of the computer-use helper sources
//! (`CODEG_COMPUTER_SOURCE`), compiled into `codeg-computer-protocol` so both
//! `codeg-lib` and `codeg-computer-helper` inherit the exact same value.

fn main() {
    fingerprint_helper_sources();
}

/// FNV-1a over each file's path and bytes across `codeg-computer-protocol/src`
/// and `codeg-computer-helper/src`, in sorted path order — the same on every
/// toolchain, which `DefaultHasher` does not promise.
///
/// A development codeg refuses a helper whose fingerprint does not match its
/// own: `pnpm tauri dev` builds the helper once as it starts (not at all under
/// `CODEG_SKIP_SIDECAR=1`), so a stale helper left over from before an edit
/// would otherwise go on answering with old code.
fn fingerprint_helper_sources() {
    use std::path::{Path, PathBuf};

    fn collect(path: &Path, files: &mut Vec<PathBuf>) {
        if path.is_dir() {
            if let Ok(entries) = std::fs::read_dir(path) {
                for entry in entries.flatten() {
                    collect(&entry.path(), files);
                }
            }
        } else if path.is_file() {
            files.push(path.to_path_buf());
        }
    }

    let mut files = Vec::new();
    for source in ["src", "../codeg-computer-helper/src"] {
        println!("cargo:rerun-if-changed={source}");
        collect(Path::new(source), &mut files);
    }
    files.sort();
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut feed = |bytes: &[u8]| {
        for byte in bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
    };
    for file in &files {
        feed(file.to_string_lossy().replace('\\', "/").as_bytes());
        feed(&[0]);
        feed(&std::fs::read(file).unwrap_or_default());
        feed(&[0]);
    }
    println!("cargo:rustc-env=CODEG_COMPUTER_SOURCE={hash:016x}");
}
