use crate::models::agent::AgentType;

pub fn registry_id_for(agent_type: AgentType) -> &'static str {
    match agent_type {
        AgentType::ClaudeCode => "claude-acp",
        AgentType::Codex => "codex-acp",
        AgentType::Gemini => "gemini",
        AgentType::OpenClaw => "openclaw-acp",
        AgentType::OpenCode => "opencode",
        AgentType::Cline => "cline",
        AgentType::Hermes => "hermes",
        AgentType::CodeBuddy => "codebuddy-code",
        AgentType::KimiCode => "kimi-code",
        AgentType::Pi => "pi-acp",
        AgentType::Grok => "grok-build",
        AgentType::Cursor => "cursor",
        AgentType::DeepSeek => "deepseek-acp",
        AgentType::Qoder => "qoder-cli",
        AgentType::Antigravity => "antigravity-acp",
        AgentType::Kiro => "kiro-cli",
        // Keep the pre-integration custom:zcode-acp registry and history distinct.
        AgentType::ZCode => "codeg-zcode-acp",
        // Prefixed so hand-registered custom TRAE agents keep their own ids
        // and ACP transcript directories.
        AgentType::Trae => "codeg-trae-cli",
        // Prefixed so hand-registered custom Command Code agents keep theirs.
        AgentType::CommandCode => "codeg-command-code",
        // Preserve pre-existing hand-registered mcode / minimax-code agents.
        AgentType::MiniMaxCode => "codeg-minimax-code",
        // Prefixed so a Vibe added from the registry as a custom agent keeps
        // its own identity and transcript directory.
        AgentType::MistralVibe => "codeg-mistral-vibe",
        // A custom agent's registry id IS its identity.
        AgentType::Custom(id) => id,
    }
}
