use crate::models::agent::AgentType;

pub fn native_title_from_session_info(title: Option<&str>) -> Option<String> {
    crate::parsers::claude::displayed_session_title(title?)
}

/// The title `agent_type` published in `session_info_update.title`, as codeg
/// shows it: [`native_title_from_session_info`], except for Kimi Code.
pub fn wire_title(agent_type: AgentType, title: Option<&str>) -> Option<String> {
    match agent_type {
        AgentType::KimiCode => crate::parsers::kimi_code::displayed_session_title(title?),
        _ => native_title_from_session_info(title),
    }
}
