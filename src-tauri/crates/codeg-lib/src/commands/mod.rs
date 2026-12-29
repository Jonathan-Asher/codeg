pub mod acp;
#[cfg(feature = "tauri-runtime")]
pub mod app_update;
pub mod assistants;
#[cfg(feature = "tauri-runtime")]
pub mod auto_resume;
#[cfg(feature = "tauri-runtime")]
pub mod critical_sessions;
#[cfg(feature = "tauri-runtime")]
pub mod claude_plan_mode;
#[cfg(feature = "tauri-runtime")]
pub mod limit_continue;
#[cfg(feature = "tauri-runtime")]
pub mod push;
#[cfg(feature = "tauri-runtime")]
pub mod session_move;
/// Moving a session to another computer (desktop commands).
#[cfg(feature = "tauri-runtime")]
pub mod session_transfer;
/// "Continue in another agent": the handoff turn and the plain handoff
/// (desktop commands).
#[cfg(feature = "tauri-runtime")]
pub mod continuation;
/// `/btw` side questions and prompt suggestions (desktop commands).
#[cfg(feature = "tauri-runtime")]
pub mod side_question;
#[cfg(feature = "tauri-runtime")]
pub mod talk;
/// Talk on this Mac: the voice helper's relay, models and shortcut (desktop).
#[cfg(feature = "tauri-runtime")]
pub mod talk_voice;
pub mod automation;
pub mod background;
pub mod backup;
#[cfg(feature = "tauri-runtime")]
pub mod browser;
/// The browser tool group's on/off switch. Unlike `browser` itself this is not
/// desktop-only: the shared codeg-mcp plumbing reads it in both runtimes.
pub mod browser_tools;
pub mod canvas;
pub mod chat_authoring;
pub mod chat_channel;
pub mod claude_auth;
/// A Claude Code sub-agent's own thread, read for its tab (both runtimes).
pub mod claude_subagent;
/// The `codeg-cli` access switch (desktop; the server's is a web handler).
#[cfg(feature = "tauri-runtime")]
pub mod cli_access;
/// Files-onto-the-OS-clipboard. Only the command itself is desktop-gated; the
/// path validation and URI encoding stay compiled in every mode so their tests
/// run without the tauri stack.
pub mod clipboard;
/// Codex's model list: user saves through the commit coordinator, and the
/// provider-list commands (both runtimes).
pub mod codex_catalog;
/// The ✨ commit message generator (both runtimes).
pub mod commit_message;
/// The ✨ pull request title and description generator of a task's delivery
/// (both runtimes).
pub mod pr_text;
/// Computer use: sharing windows, the helper, the agent reads — the desktop
/// app's, and codeg-server's where it is let share the screen it runs on.
pub mod computer;
/// The computer-use switches. Like `browser_tools`, compiled in both runtimes:
/// the shared codeg-mcp plumbing reads them.
pub mod computer_tools;
pub mod config_sync;
pub mod attention;
/// Composer drafts shared by every client of this server (both runtimes).
pub mod conversation_drafts;
pub mod conversation_export;
pub mod conversation_tags;
pub mod message_search;
/// Sessions whose agent deleted their history: detection, the saved text, and
/// the connect guard (both runtimes; the iPhone app reads the verdict too).
pub mod lost_history;
pub mod conversations;
/// "New folder" in the directory browser (both runtimes).
pub mod create_directory;
pub mod custom_agents;
pub mod custom_skills;
pub mod deepseek_settings;
pub mod delegation;
/// Dictation clean-up and translation. Compiled in every runtime: the iOS app
/// calls it on codeg-server.
pub mod dictation_refine;
pub mod experts;
/// Natural read-aloud (models, sidecar, audio streams). Both runtimes: a
/// browser reads aloud through its server.
pub mod tts;
pub mod feedback;
#[cfg(feature = "tauri-runtime")]
pub mod file_io;
pub mod folder_commands;
pub mod folder_links;
pub mod folders;
pub mod forge;
/// The `ui-render` skill and the agents it is enabled for (Skill Packs > UI).
pub mod generative_ui;
/// The Harness browse commands (Discover) and the SpaceRing image proxy
/// (both runtimes).
pub mod harness;
/// Installing MCP servers from Harness, and the record of what was installed
/// (both runtimes).
pub mod harness_mcp;
/// Installing plugins from Harness, updating, switching and repairing them
/// (both runtimes).
pub mod harness_plugins;
/// Installing skills from Harness through the skills engine (both
/// runtimes).
pub mod harness_skills;
/// The update check of what was installed from Harness (both runtimes).
pub mod harness_updates;
/// The copies of a remote's pictures and videos kept on this machine
/// (desktop only).
#[cfg(feature = "tauri-runtime")]
pub mod kept_media;
/// Folder commands set to run on the desktop's own machine ("Run on this
/// computer"), even from a remote-desktop window. Desktop-only by design.
#[cfg(feature = "tauri-runtime")]
pub mod local_command;
/// Usage-limit resets for Claude Code and Codex (both runtimes).
pub mod limit_resets;
pub mod logging;
pub mod client_diagnostics;
pub mod mcp;
/// The MCP engine behind the Harness page: the per-agent inventory, the
/// operations that change an agent's MCP servers, and the write lock every
/// writer of those files takes.
pub mod mcp_engine;
pub mod mcp_service;
pub mod model_provider;
pub mod office_tools;
/// OpenCode 2's provider credentials, through OpenCode's own API (both
/// runtimes).
pub mod opencode_credentials;
pub mod open_in;
/// `stat_paths`: existence, kind, size and mtime for a batch of paths.
pub mod path_stat;
/// The personal agent's page (both runtimes).
pub mod personal_agent;
#[cfg(feature = "tauri-runtime")]
pub mod notification;
/// What a pending item's macOS notification answers, and when it is stale.
#[cfg(feature = "tauri-runtime")]
pub mod notification_answers;
pub mod pet;
pub mod plan_usage;
pub mod prepared_prompts;
pub mod project_boot;
pub mod question;
/// Quick Ask: the global-shortcut question window (desktop) and the cleanup
/// of its private questions (every runtime).
pub mod quick_ask;
pub mod quick_messages;
#[cfg(feature = "tauri-runtime")]
pub mod remote_proxy;
#[cfg(feature = "tauri-runtime")]
pub mod remote_workspace;
pub mod science;
pub mod session_info;
/// Spaces: named sets of open tabs, one shown per window.
pub mod spaces;
/// "Same on all my servers": personal settings applied from another codeg
/// (both runtimes), and the desktop's push to its saved servers.
pub mod settings_sync;
/// The desktop's SRN account (`srn_*`). Desktop-only by design: the account
/// belongs to this app, and no Web route exposes it.
#[cfg(feature = "tauri-runtime")]
pub mod srn;
pub mod system_settings;
pub mod terminal;
pub mod token_usage;
pub mod token_usage_accounts;
pub mod turn_window;
pub mod usage_pool;
pub mod version_control;
/// "Run without a window": the persisted switch (both runtimes answer; only
/// the macOS app supports it).
pub mod windowless;
#[cfg(feature = "tauri-runtime")]
pub mod windows;
pub mod work_task;
#[cfg(feature = "tauri-runtime")]
pub mod workspace_media;
pub mod workspace_file_search;
/// Content search for the file tree tab (both runtimes).
pub mod workspace_search;
pub mod workspace_state;
/// Which workspace window a label names (every runtime).
pub mod workspace_window_kind;
/// Where a workspace window sits, and where it goes back to (desktop).
#[cfg(feature = "tauri-runtime")]
pub mod workspace_window_bounds;
#[cfg(feature = "tauri-runtime")]
pub mod workspace_windows;
/// What a removed worktree does to the workspace — shared by the branch
/// selector's delete and the to-do task engine's cleanup.
pub mod worktree_convergence;
