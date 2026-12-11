use sea_orm::entity::prelude::*;

/// One `/btw` exchange of a conversation (see `crate::acp::side_question`).
/// Hard-deleted. See `m20261112_000002_side_question`.
#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "side_question")]
pub struct Model {
    #[sea_orm(primary_key)]
    pub id: i32,
    pub conversation_id: i32,
    #[sea_orm(column_type = "Text")]
    pub question: String,
    /// `None` when the agent answered with nothing at all.
    #[sea_orm(column_type = "Text", nullable)]
    pub answer: Option<String>,
    /// The answer is a notice from Claude Code, not the model's own words.
    pub synthetic: bool,
    /// Claude Code's note that a fallback model answered after a refusal.
    #[sea_orm(column_type = "Text", nullable)]
    pub fallback_notice: Option<String>,
    pub created_at: DateTimeUtc,
    /// Another agent session asked it, not the user (see
    /// `crate::acp::side_question::AskedBy` and
    /// `m20261211_000001_side_question_asked_by`): its name, its address
    /// (e.g. `334@box`) and its machine. The address is set whenever the
    /// asker is; all three are `None` for the user's own `/btw`.
    #[sea_orm(column_type = "Text", nullable)]
    pub asked_by_name: Option<String>,
    #[sea_orm(column_type = "Text", nullable)]
    pub asked_by_address: Option<String>,
    #[sea_orm(column_type = "Text", nullable)]
    pub asked_by_machine: Option<String>,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
