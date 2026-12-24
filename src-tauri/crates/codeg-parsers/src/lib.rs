//! Agent transcript parsers, core message/agent/conversation models, and
//! stateless ACP framing helpers.
//!
//! Separated below `codeg-lib` with no `tauri-runtime` feature so desktop
//! (`codeg`) and server (`codeg-server`) share one compiled artifact, and edits
//! in `codeg-lib` never recompile the ~109k LOC parser layer or its unit tests.

#![cfg_attr(debug_assertions, allow(linker_messages))]

pub mod acp;
pub mod acp_transcript;
pub mod intern;
pub mod models;
pub mod parsers;
pub mod paths;
pub mod session_model;
pub mod turn_timings;
