use std::path::Path;

pub use codeg_parsers::acp::opencode_config::*;

/// Write `text` to `path` atomically (a sibling temp file renamed over it), so
/// a crash mid-write never leaves OpenCode a truncated config.
///
/// Otherwise it acts like writing the file in place: a symlinked config (a
/// dotfiles checkout) is written through the link, which stays a link, and an
/// existing file keeps its permissions. The config can hold credentials (an
/// MCP server's headers, a provider's `apiKey`), so the temp file is readable
/// by its owner only while it is written, and a file codeg creates stays so.
pub(crate) fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    // The one writer every agent config goes through: a sibling temp file,
    // synced, renamed over the target a symlink resolves to.
    crate::commands::mcp_engine::fsio::write_atomic(path, text.as_bytes())
        .map_err(|e| format!("write {}: {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::path::PathBuf;

    use crate::parsers::AgentEnv;

    #[test]
    fn the_dir_follows_opencode_config_dir_then_xdg() {
        let env = AgentEnv::from_overrides(BTreeMap::from([
            (
                "OPENCODE_CONFIG_DIR".to_string(),
                "/srv/oc-config".to_string(),
            ),
            ("XDG_CONFIG_HOME".to_string(), "/srv/xdg".to_string()),
        ]));
        assert_eq!(
            config_dir_for_env(&env),
            Some(PathBuf::from("/srv/oc-config"))
        );

        let env = AgentEnv::from_overrides(BTreeMap::from([
            ("OPENCODE_CONFIG_DIR".to_string(), String::new()),
            ("XDG_CONFIG_HOME".to_string(), "/srv/xdg".to_string()),
        ]));
        assert_eq!(
            config_dir_for_env(&env),
            Some(PathBuf::from("/srv/xdg/opencode"))
        );
    }

    #[test]
    fn the_jsonc_file_wins_when_it_exists() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert_eq!(config_file_in(dir.path()), dir.path().join("opencode.json"));
        std::fs::write(dir.path().join("opencode.json"), "{}").expect("write");
        assert_eq!(config_file_in(dir.path()), dir.path().join("opencode.json"));
        std::fs::write(dir.path().join("opencode.jsonc"), "{}").expect("write");
        assert_eq!(
            config_file_in(dir.path()),
            dir.path().join("opencode.jsonc")
        );
    }

    #[test]
    fn parsing_takes_comments_and_trailing_commas_but_not_json5() {
        let text = "\u{feff}{\n  // the model\n  \"model\": \"a/b\", /* inline */\n  \"list\": [1, 2,],\n}\n";
        let value = parse(text).expect("jsonc");
        assert_eq!(value["model"], "a/b");
        assert_eq!(value["list"], serde_json::json!([1, 2]));
        assert!(parse("{'model': 'a/b'}").is_err());
        assert!(parse("{\"n\": 0x10}").is_err());
        assert!(parse("{\"a\": 1 \"b\": 2}").is_err());
        assert_eq!(parse("  \n").expect("empty"), serde_json::json!({}));
        assert!(parse_object("[1]").is_err());
    }

    #[test]
    fn an_edit_keeps_comments_and_untouched_keys() {
        let text = "{\n  // keep me\n  \"model\": \"a/b\", // trailing\n  \"mcp\": {\n    /* servers */\n    \"servers\": {}\n  },\n}\n";
        let out = edit_object(text, |root| {
            set_property(root, "model", &serde_json::json!("c/d"));
            let mcp = root.object_value("mcp").expect("mcp");
            let servers = mcp.object_value("servers").expect("servers");
            set_property(
                &servers,
                "x",
                &serde_json::json!({"type": "local", "command": ["x", "--flag \"q\""]}),
            );
            set_property(root, "share", &serde_json::json!("disabled"));
        })
        .expect("edit");
        assert!(out.contains("// keep me"), "{out}");
        assert!(out.contains("// trailing"), "{out}");
        assert!(out.contains("/* servers */"), "{out}");
        let value = parse(&out).expect("still parses");
        assert_eq!(value["model"], "c/d");
        assert_eq!(value["share"], "disabled");
        assert_eq!(
            value["mcp"]["servers"]["x"]["command"],
            serde_json::json!(["x", "--flag \"q\""])
        );

        let removed = edit_object(&out, |root| {
            assert!(remove_property(root, "share"));
            assert!(!remove_property(root, "missing"));
        })
        .expect("remove");
        assert!(parse(&removed).expect("parses").get("share").is_none());
        assert!(removed.contains("// keep me"), "{removed}");
    }

    #[test]
    fn an_edit_refuses_text_it_cannot_parse_and_starts_empty_files_fresh() {
        assert!(edit_object("{ \"a\": ", |_| {}).is_err());
        assert!(edit_object("[1, 2]", |_| {}).is_err());
        let fresh =
            edit_object("", |root| set_property(root, "a", &serde_json::json!(1))).expect("fresh");
        assert_eq!(parse(&fresh).expect("parses"), serde_json::json!({"a": 1}));
    }

    #[test]
    fn writes_replace_the_file_atomically() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("nested").join("opencode.json");
        write_atomic(&path, "{\"a\": 1}\n").expect("write");
        write_atomic(&path, "{\"a\": 2}\n").expect("rewrite");
        assert_eq!(
            std::fs::read_to_string(&path).expect("read"),
            "{\"a\": 2}\n"
        );
        let leftovers: Vec<_> = std::fs::read_dir(path.parent().unwrap())
            .expect("list")
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_rewrite_keeps_the_files_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().expect("tempdir");
        let mode =
            |path: &Path| std::fs::metadata(path).expect("stat").permissions().mode() & 0o777;

        // A file codeg creates is private: it may hold credentials.
        let created = dir.path().join("opencode.json");
        write_atomic(&created, "{}\n").expect("create");
        assert_eq!(mode(&created), 0o600);

        // A file that exists keeps whatever the user gave it.
        for kept in [0o600, 0o640, 0o644] {
            std::fs::set_permissions(&created, std::fs::Permissions::from_mode(kept))
                .expect("chmod");
            write_atomic(&created, "{\"a\": 1}\n").expect("rewrite");
            assert_eq!(mode(&created), kept);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_config_is_written_through_its_link() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dotfiles = dir.path().join("dotfiles");
        std::fs::create_dir_all(&dotfiles).expect("mkdir");
        let real = dotfiles.join("opencode.jsonc");
        std::fs::write(&real, "{}\n").expect("seed");
        let config_dir = dir.path().join("config");
        std::fs::create_dir_all(&config_dir).expect("mkdir");
        let link = config_dir.join("opencode.jsonc");
        std::os::unix::fs::symlink("../dotfiles/opencode.jsonc", &link).expect("link");

        write_atomic(&link, "{\"a\": 1}\n").expect("write");
        assert!(std::fs::symlink_metadata(&link)
            .expect("lstat")
            .file_type()
            .is_symlink());
        assert_eq!(
            std::fs::read_to_string(&real).expect("read"),
            "{\"a\": 1}\n"
        );

        // A dangling link gets its target created.
        let dangling = config_dir.join("opencode.json");
        std::os::unix::fs::symlink("../dotfiles/opencode.json", &dangling).expect("link");
        write_atomic(&dangling, "{}\n").expect("write");
        assert!(std::fs::symlink_metadata(&dangling)
            .expect("lstat")
            .file_type()
            .is_symlink());
        assert_eq!(
            std::fs::read_to_string(dotfiles.join("opencode.json")).expect("read"),
            "{}\n"
        );
    }
}
