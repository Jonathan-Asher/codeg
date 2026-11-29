use sea_orm::entity::prelude::*;

/// The message being written in one conversation's composer, shared by every
/// client of this server. See `m20261129_000001_conversation_draft`.
#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "conversation_draft")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub conversation_id: i32,
    /// What every client shows; empty once the message was sent.
    #[sea_orm(column_type = "Text")]
    pub text: String,
    /// The desktop composer's document (JSON), kept as it came.
    #[sea_orm(column_type = "Text", nullable)]
    pub doc: Option<String>,
    /// Grows by one on every save.
    pub rev: i64,
    pub client_id: Option<String>,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub device_kind: Option<String>,
    pub updated_at: DateTimeUtc,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
