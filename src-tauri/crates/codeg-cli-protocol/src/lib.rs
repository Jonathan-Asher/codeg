//! The contract shared between codeg's runtime (`codeg-lib::cli_run`) and the
//! standalone `codeg-cli` client (`crates/codeg-cli`).
//!
//! Both packages depend on this crate so `codeg-cli` compiles in seconds
//! without linking the app's library. `codeg-lib` re-exports every item at its
//! original path (`cli_run::wire`, `cli_run::discovery`, `cli_run::hello`,
//! `cli_run::PermissionPolicy`, `runtime_lock::*`, …).

pub mod discovery;
pub mod hello;
pub mod output_schema;
pub mod policy;
pub mod runtime_lock;
pub mod wire;
pub mod worktree;

pub use policy::PermissionPolicy;

/// The variable every agent process, and every command it runs through an ACP
/// terminal, gets: the id of the connection it belongs to. A `codeg-cli` run
/// from inside it sends this as its caller, so the runtime — not the caller —
/// decides its depth and its policy ceiling from that connection's record.
pub const CLI_CALLER_ENV: &str = "CODEG_CLI_CALLER";

/// The largest prompt a `codeg-cli` run accepts, in bytes.
pub const MAX_PROMPT_BYTES: usize = 10 * 1024 * 1024;

/// Shortest run id prefix accepted by `codeg-cli result` / `cancel`.
pub const MIN_RUN_PREFIX: usize = 8;
