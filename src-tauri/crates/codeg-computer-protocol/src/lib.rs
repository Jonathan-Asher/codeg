//! Wire protocol, driver pins, grant rules, and OS primitives shared between
//! `codeg-lib::computer` and the standalone `codeg-computer-helper` executable.
//!
//! Both depend on this crate so `codeg-computer-helper` compiles in seconds
//! without linking `codeg-lib`. `codeg-lib` re-exports every module at its
//! original path under `computer::*`.

pub mod agent;
pub mod appident;
#[cfg(target_os = "macos")]
pub mod codesign;
pub mod driver;
pub mod keys {
    pub use codeg_mcp_protocol::computer::keys::*;
}
#[cfg(target_os = "macos")]
pub mod launch_req;
pub mod procinfo;
pub mod protocol;
#[cfg(target_os = "macos")]
pub mod spawn;
#[cfg(target_os = "macos")]
pub mod tcc;
pub mod types {
    pub use codeg_mcp_protocol::computer::types::*;
}
