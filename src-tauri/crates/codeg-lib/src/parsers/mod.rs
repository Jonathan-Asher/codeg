//! Re-export of `codeg_parsers::parsers`, plus the desktop/runtime Antigravity
//! background watcher which bridges trajectory polling onto `acp::session_state`
//! and `web::event_bridge`.

pub use codeg_parsers::parsers::{
    acp_native, add_unplaced_usage_to_total, add_usage_to_turn_current_at,
    attach_compaction_summary, backfill_turn_durations, build_agent_parser,
    build_agent_parser_with_text, claude, cline, codebuddy, codex, codex_code_mode,
    compute_session_stats, cursor, deepseek, detail_cache, expand_home_prefix,
    external_transcript_sources, file_lines_contain, fold_reference_links,
    folder_name_from_path, gemini, grok, hermes, infer_context_window_max_tokens,
    is_safe_subagent_id, kimi_code, kiro, latest_turn_prompt_usage_tokens,
    latest_turn_total_usage_tokens, load_file_lines, merge_context_window_stats,
    message_turn_count, normalize_path_for_matching, openclaw, opencode, path_eq_for_matching, pi,
    presence_in_buckets, presence_of_file, qoder, relocate_orphaned_tool_results,
    resolve_patch_line_numbers, resolve_patch_text, sanitize_detail, sanitize_turns,
    strip_numbered_lines, structurize_read_tool_output, subagent_transcript_paths,
    subagent_transcripts_in, title_from_user_text, truncate_str, turn_current_at,
    turn_error_message, user_turn_block, user_turn_block_from_wire, with_reported_context_percent,
    AgentEnv, AgentEnvs, AgentParser, AppendOnlyIndex, CacheUse, ExternalSource, Need, ParseError,
    TranscriptPresence, COMPACTION_SUMMARY_META_KEY,
};

#[cfg(any(test, feature = "test-utils"))]
pub use codeg_parsers::parsers::sanitized;

pub mod antigravity {
    pub use codeg_parsers::parsers::antigravity::*;
    pub(crate) mod background;
}
