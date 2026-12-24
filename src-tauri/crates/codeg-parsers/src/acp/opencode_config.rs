//! Where OpenCode 2 reads its global config, and how codeg reads and edits it
//! without losing what the user wrote.
//!
//! OpenCode 2 loads `opencode.json` and then `opencode.jsonc` from each config
//! directory (`core/src/config/discovery.ts`: `names = ["opencode.json",
//! "opencode.jsonc"]`), so the `.jsonc` file wins where both set a key, and it
//! no longer reads 1.x's `config.json` at all. Both files may hold comments and
//! trailing commas. Its own writers (`opencode mcp add`, `opencode plugin add`,
//! the `shell` setting) edit the last of the two that exists, creating
//! `opencode.jsonc` when neither does, and keep comments and formatting through
//! `jsonc-parser`'s edit operations.
//!
//! codeg follows the same rules: it edits the file that wins, and its own
//! writers change only the keys they own, through [`edit_object`], so a user's
//! comments and formatting survive. When codeg has to create the file it
//! creates `opencode.json`, the name its earlier releases used.
//!
//! The global directory is `$OPENCODE_CONFIG_DIR` when set (in 2.x it REPLACES
//! the default rather than adding a second directory, `util/src/global.ts`:
//! `config: process.env.OPENCODE_CONFIG_DIR ?? Path.config`), else
//! `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode` — on every platform,
//! macOS included.

use std::path::{Path, PathBuf};

use jsonc_parser::cst::{CstInputValue, CstObject, CstRootNode};
use jsonc_parser::ParseOptions;
use serde_json::Value;

use crate::parsers::AgentEnv;

/// The config file names OpenCode 2 loads from a directory, in load order: the
/// later one wins.
pub const CONFIG_FILE_NAMES: [&str; 2] = ["opencode.json", "opencode.jsonc"];

/// The global config directory of an OpenCode launched with `env`.
pub fn config_dir_for_env(env: &AgentEnv) -> Option<PathBuf> {
    if let Some(dir) = env.var_os("OPENCODE_CONFIG_DIR").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    crate::acp::opencode_plugins::xdg_config_home_for_env(env).map(|home| home.join("opencode"))
}

/// [`config_dir_for_env`] for an OpenCode launched with codeg's own
/// environment.
pub fn config_dir() -> Option<PathBuf> {
    config_dir_for_env(&AgentEnv::inherited())
}

/// The file codeg reads and edits in `dir`: `opencode.jsonc` when it exists,
/// since it is loaded last and wins, else `opencode.json`.
pub fn config_file_in(dir: &Path) -> PathBuf {
    let jsonc = dir.join(CONFIG_FILE_NAMES[1]);
    if jsonc.is_file() {
        jsonc
    } else {
        dir.join(CONFIG_FILE_NAMES[0])
    }
}

/// The global config file of an OpenCode launched with codeg's own
/// environment (see [`config_file_in`]).
pub fn config_file() -> Option<PathBuf> {
    config_dir().map(|dir| config_file_in(&dir))
}

/// What OpenCode's parser accepts: JSON plus comments and trailing commas.
/// The crate's defaults also take JSON5 forms (single quotes, hex numbers, …)
/// that OpenCode rejects, so those stay off: text codeg accepts must load.
pub fn parse_options() -> ParseOptions {
    ParseOptions {
        allow_comments: true,
        allow_trailing_commas: true,
        allow_loose_object_property_names: false,
        allow_missing_commas: false,
        allow_single_quoted_strings: false,
        allow_hexadecimal_numbers: false,
        allow_unary_plus_numbers: false,
        allow_bare_decimal_point_numbers: false,
        allow_non_finite_numbers: false,
        allow_extended_string_escapes: false,
    }
}

fn strip_bom(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

/// `text` (JSON with comments and trailing commas allowed) as a value, or the
/// parse error. Empty text is `{}`: an empty file is no config.
pub fn parse(text: &str) -> Result<Value, String> {
    let text = strip_bom(text);
    if text.trim().is_empty() {
        return Ok(Value::Object(Default::default()));
    }
    jsonc_parser::parse_to_serde_value::<Value>(text, &parse_options()).map_err(|e| e.to_string())
}

/// [`parse`], requiring an object at the root, as a config file must have.
pub fn parse_object(text: &str) -> Result<serde_json::Map<String, Value>, String> {
    match parse(text)? {
        Value::Object(map) => Ok(map),
        _ => Err("the root must be a JSON object".to_string()),
    }
}

/// `value` as input for the CST editor.
pub fn cst_value(value: &Value) -> CstInputValue {
    match value {
        Value::Null => CstInputValue::Null,
        Value::Bool(b) => CstInputValue::Bool(*b),
        Value::Number(n) => CstInputValue::Number(n.to_string()),
        Value::String(s) => CstInputValue::String(s.clone()),
        Value::Array(items) => CstInputValue::Array(items.iter().map(cst_value).collect()),
        Value::Object(map) => CstInputValue::Object(
            map.iter()
                .map(|(key, value)| (key.clone(), cst_value(value)))
                .collect(),
        ),
    }
}

/// Set `key` on `object` to `value`, in place when the key exists (keeping its
/// position and the comments around it), appended otherwise.
pub fn set_property(object: &CstObject, key: &str, value: &Value) {
    match object.get(key) {
        Some(prop) => prop.set_value(cst_value(value)),
        None => {
            object.append(key, cst_value(value));
        }
    }
}

/// Remove `key` from `object`; whether it was there.
pub fn remove_property(object: &CstObject, key: &str) -> bool {
    match object.get(key) {
        Some(prop) => {
            prop.remove();
            true
        }
        None => false,
    }
}

/// Edit the root object of `text` through the CST, so everything the edit does
/// not touch — comments, formatting, key order — is kept byte for byte. Text
/// that is empty becomes `{}` first; text that does not parse, or whose root is
/// not an object, is refused rather than replaced.
pub fn edit_object(text: &str, edit: impl FnOnce(&CstObject)) -> Result<String, String> {
    let body = strip_bom(text);
    let source = if body.trim().is_empty() { "{}\n" } else { body };
    parse_object(source)?;
    let root = CstRootNode::parse(source, &parse_options()).map_err(|e| e.to_string())?;
    let object = root
        .object_value()
        .ok_or_else(|| "the root must be a JSON object".to_string())?;
    edit(&object);
    let mut out = root.to_string();
    if !out.ends_with('\n') {
        out.push('\n');
    }
    Ok(out)
}

