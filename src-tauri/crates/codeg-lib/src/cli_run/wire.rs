//! Re-exported from `codeg-cli-protocol`, plus the runtime's instance-aware `session_link`.

pub use codeg_cli_protocol::wire::*;

/// The deep link a run's conversation opens at, naming this instance
/// (`?server=`), so that a click on another computer opens it here.
pub fn session_link(conversation_id: i32) -> String {
    crate::deep_link::session_link(conversation_id)
}
