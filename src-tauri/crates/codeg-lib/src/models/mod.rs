pub use codeg_parsers::models::agent;
pub mod assistant;
pub mod automation;
pub mod background;
pub mod canvas;
pub mod chat_channel;
pub mod conversation;
pub mod conversation_draft;
pub mod folder;
pub use codeg_parsers::models::message;
pub mod model_provider;
pub mod personal_agent;
pub mod personal_agent_bots;
pub mod personal_agent_overview;
pub mod personal_agent_prefs;
pub mod personal_agent_roster;
pub mod pet;
pub mod prepared_prompt;
pub mod quick_message;
pub mod remote_workspace_connection;
pub mod space;
pub mod system;
pub mod token_usage;
pub mod work_task;

pub use agent::AgentType;
pub use assistant::{
    AssistantAgentConfig, AssistantAvatar, AssistantDraft, AssistantInfo, AssistantLabelSnapshot,
    AssistantOptionKind, AssistantOptionLabel, AssistantPatch, AssistantRunSnapshot,
};
pub use automation::{
    AutomationAction, AutomationConfig, AutomationDraft, AutomationInfo, AutomationRunInfo,
    AutomationRunStatus, IsolationMode, TriggerKind,
};
pub use canvas::{CanvasBoard, CanvasBoardSummary, CanvasMutation, CanvasNode, CanvasSnapshot};
#[allow(unused_imports)]
pub use chat_channel::{ChannelStatusInfo, ChatChannelInfo, ChatChannelMessageLogInfo};
pub use conversation::{
    AgentConversationCount, AgentStats, ConversationBranchTag, ConversationDetail,
    ConversationSelection,
    ConversationOutline, ConversationSummary, ConversationTagDetail, ConversationTurnsPage,
    DbConversationDetail, DbConversationSummary, FolderInfo, HistoryUnavailable,
    HistoryUnavailableReason, ImportFolderOutcome, ImportResult, ImportSelectedResult,
    LimitPause, ScanFolder, ScanResult, ScanSession, ScanSessionStatus, SelectedSessionKey,
    SessionStats, SidebarData,
};
pub use conversation_draft::{
    ConversationDraftInfo, ConversationDraftSaveResult, ConversationDraftSaveStatus,
};
pub use folder::{
    FolderCommandInfo, FolderDetail, FolderGroupDetail, FolderHistoryEntry, OpenedTab,
    OpenedTabsSnapshot, SaveTabsOutcome, SidebarEntryKind, SidebarLayoutEntry,
};
pub use message::{
    AgentExecutionStats, AgentTimelineEntry, AgentToolCall, ContentBlock, ImageData, MessageRole,
    MessageTurn, RewindBlock, TurnRole, TurnUsage, UnifiedMessage,
};
pub use prepared_prompt::PreparedPromptInfo;
pub use quick_message::QuickMessageInfo;
pub use remote_workspace_connection::{
    RemoteWorkspaceConnectionInfo, RemoteWorkspaceHeader, ToHeaderMap,
};
pub use space::{DeleteSpaceResult, SpaceInfo, SpaceTabsSnapshot};
pub use token_usage::{
    TokenUsageBreakdownItem, TokenUsageBucket, TokenUsageConversationItem, TokenUsageFacets,
    TokenUsageFilter, TokenUsageFolderFacet, TokenUsageHeatCell, TokenUsagePoint,
    TokenUsageReport, TokenUsageStreak, TokenUsageSyncProgress, TokenUsageSyncResult,
    TokenUsageSyncStatus, TokenUsageTotals,
};
pub use work_task::{
    FollowUpIntent, WorkTaskBackgroundWait, WorkTaskChangedFile, WorkTaskConfig, WorkTaskDraft,
    WorkTaskEventInfo, WorkTaskFolderSettings, WorkTaskInfo, WorkTaskMergeOp, WorkTaskMergeState,
    WorkTaskPreflight, WorkTaskQueuedMerge, WorkTaskSource, WorkTaskStatus, WorkTaskTemplateDraft,
    WorkTaskTemplateInfo, WorkTaskUncommittedFile, DELIVERABLE_REPORT, STAGE_PROMPT_ALL,
};
#[cfg(feature = "tauri-runtime")]
pub use system::{
    CloseWindowBehavior, SystemAutostartSettings, SystemCloseBehaviorSettings,
    SystemCloseBehaviorSettingsView, SystemRenderingSettings, SystemStartupWorkspaceSettings,
};
pub use system::{
    AvailableTerminalShells, GitCredentials, GitDetectResult, GitHubAccount,
    GitHubAccountsSettings, GitHubTokenValidation, GitSettings, SystemLanguageSettings,
    SystemProxySettings, SystemTerminalSettings, TerminalShellOption,
};
