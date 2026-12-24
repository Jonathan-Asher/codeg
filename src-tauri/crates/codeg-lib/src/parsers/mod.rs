//! Re-export of `codeg_parsers::parsers`, plus the desktop/runtime Antigravity
//! background watcher which bridges trajectory polling onto `acp::session_state`
//! and `web::event_bridge`.

pub use codeg_parsers::parsers::*;

pub mod antigravity {
    pub use codeg_parsers::parsers::antigravity::*;

    #[path = "antigravity_background.rs"]
    pub(crate) mod background;
}
