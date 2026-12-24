//! Web-mode handlers for spaces: the same `_core` functions as the desktop
//! commands in `commands/spaces.rs`.

use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use codeg_lib::app_error::AppCommandError;
use codeg_lib::app_state::AppState;
use codeg_lib::commands::spaces as space_commands;
use codeg_lib::models::agent::AgentType;
use codeg_lib::models::{DeleteSpaceResult, OpenedTab, SaveTabsOutcome, SpaceInfo, SpaceTabsSnapshot};

pub async fn list_spaces(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<SpaceInfo>>, AppCommandError> {
    Ok(Json(space_commands::list_spaces_core(&state.db).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindConversationSpacesParams {
    pub conversation_id: i32,
    pub agent_type: AgentType,
}

pub async fn find_conversation_spaces(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<FindConversationSpacesParams>,
) -> Result<Json<Vec<i32>>, AppCommandError> {
    Ok(Json(
        space_commands::find_conversation_spaces_core(
            &state.db,
            params.conversation_id,
            params.agent_type,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSpaceParams {
    pub name: String,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
}

pub async fn create_space(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CreateSpaceParams>,
) -> Result<Json<SpaceInfo>, AppCommandError> {
    Ok(Json(
        space_commands::create_space_core(
            &state.emitter,
            &state.db,
            params.name,
            params.color,
            params.icon,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSpaceParams {
    pub id: i32,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
}

pub async fn update_space(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UpdateSpaceParams>,
) -> Result<Json<SpaceInfo>, AppCommandError> {
    Ok(Json(
        space_commands::update_space_core(
            &state.emitter,
            &state.db,
            params.id,
            params.name,
            params.color,
            params.icon,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReorderSpacesParams {
    pub ordered_ids: Vec<i32>,
}

pub async fn reorder_spaces(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ReorderSpacesParams>,
) -> Result<Json<Vec<SpaceInfo>>, AppCommandError> {
    Ok(Json(
        space_commands::reorder_spaces_core(&state.emitter, &state.db, params.ordered_ids).await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceIdParams {
    pub id: i32,
}

pub async fn delete_space(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SpaceIdParams>,
) -> Result<Json<DeleteSpaceResult>, AppCommandError> {
    Ok(Json(
        space_commands::delete_space_core(&state.emitter, &state.db, params.id).await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListSpaceTabsParams {
    pub space_id: i32,
}

pub async fn list_space_tabs(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListSpaceTabsParams>,
) -> Result<Json<SpaceTabsSnapshot>, AppCommandError> {
    Ok(Json(
        space_commands::list_space_tabs_core(&state.db, params.space_id).await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSpaceTabsParams {
    pub space_id: i32,
    pub tabs: Vec<OpenedTab>,
    pub expected_version: i64,
    pub origin: String,
}

pub async fn save_space_tabs(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SaveSpaceTabsParams>,
) -> Result<Json<SaveTabsOutcome>, AppCommandError> {
    Ok(Json(
        space_commands::save_space_tabs_core(
            &state.emitter,
            &state.db,
            params.space_id,
            params.tabs,
            params.expected_version,
            params.origin,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppendSpaceTabsParams {
    pub space_id: i32,
    pub tabs: Vec<OpenedTab>,
}

pub async fn append_space_tabs(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AppendSpaceTabsParams>,
) -> Result<Json<SpaceTabsSnapshot>, AppCommandError> {
    Ok(Json(
        space_commands::append_space_tabs_core(
            &state.emitter,
            &state.db,
            params.space_id,
            params.tabs,
        )
        .await?,
    ))
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use codeg_lib::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use codeg_lib::models::agent::AgentType;
    use crate::event_bridge::{
        WebEvent, SPACES_CHANGED_EVENT, SPACE_TABS_CHANGED_EVENT, TABS_CHANGED_EVENT,
    };

    const TOKEN: &str = "spaces-token";

    struct Server {
        server: axum_test::TestServer,
        events: tokio::sync::broadcast::Receiver<WebEvent>,
        _dirs: Vec<tempfile::TempDir>,
    }

    impl Server {
        /// POST `body` to `/api/<command>` the way the web transport does.
        async fn call(&self, command: &str, body: Value) -> axum_test::TestResponse {
            self.server
                .post(&format!("/api/{command}"))
                .add_header("authorization", format!("Bearer {TOKEN}"))
                .json(&body)
                .await
        }

        async fn ok(&self, command: &str, body: Value) -> Value {
            let response = self.call(command, body).await;
            assert_eq!(
                response.status_code(),
                200,
                "{command}: {}",
                response.text()
            );
            response.json::<Value>()
        }

        fn channels(&mut self) -> Vec<String> {
            std::iter::from_fn(|| self.events.try_recv().ok())
                .map(|e| e.channel)
                .collect()
        }
    }

    /// The whole contract through the real router, with the JSON bodies
    /// `src/lib/api.ts` sends: every command answers on `/api/<name>` and
    /// speaks camelCase.
    #[tokio::test]
    async fn every_space_route_answers_through_the_real_router() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-spaces-web").await;
        let (a, b) = (
            seed_conversation(&db, folder, AgentType::ClaudeCode).await,
            seed_conversation(&db, folder, AgentType::ClaudeCode).await,
        );
        let data_dir = tempfile::tempdir().unwrap();
        let static_dir = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState::new_for_test(db, data_dir.path().to_path_buf()));
        let events = state.event_broadcaster.subscribe();
        let router = crate::router::build_router(
            state,
            TOKEN.to_string(),
            static_dir.path().to_path_buf(),
            Arc::new(crate::shutdown::ShutdownSignal::new()),
        );
        let mut s = Server {
            server: axum_test::TestServer::new(router).unwrap(),
            events,
            _dirs: vec![data_dir, static_dir],
        };
        let tab = |conversation_id: i32, position: i32| {
            json!({
                "id": 0,
                "folder_id": folder,
                "conversation_id": conversation_id,
                "agent_type": "claude_code",
                "position": position,
                "is_active": position == 0,
                "is_pinned": true,
                "is_anchored": false,
            })
        };

        let listed = s.ok("list_spaces", json!({})).await;
        assert_eq!(listed.as_array().unwrap().len(), 1);
        let default = &listed[0];
        assert_eq!(default["isDefault"], true);
        assert_eq!(default["name"], "Default");
        assert_eq!(default["color"], Value::Null);
        assert_eq!(default["icon"], Value::Null);
        assert_eq!(default["sortOrder"], 0);
        assert_eq!(default["tabsVersion"], 0);
        let default_id = default["id"].as_i64().unwrap();

        let work = s
            .ok(
                "create_space",
                json!({ "name": "Work", "color": "blue", "icon": "💼" }),
            )
            .await;
        assert_eq!(work["name"], "Work");
        assert_eq!(work["color"], "blue");
        assert_eq!(work["icon"], "💼");
        assert_eq!(work["isDefault"], false);
        assert_eq!(work["tabsVersion"], 0);
        let work_id = work["id"].as_i64().unwrap();
        let home = s.ok("create_space", json!({ "name": "Home" })).await;
        let home_id = home["id"].as_i64().unwrap();
        assert_eq!(s.channels(), [SPACES_CHANGED_EVENT, SPACES_CHANGED_EVENT]);

        let edited = s
            .ok("update_space", json!({ "id": work_id, "color": "" }))
            .await;
        assert_eq!(edited["color"], Value::Null);
        assert_eq!(edited["icon"], "💼");

        let order = s
            .ok(
                "reorder_spaces",
                json!({ "orderedIds": [home_id, work_id] }),
            )
            .await;
        let ids: Vec<i64> = order
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["id"].as_i64().unwrap())
            .collect();
        assert_eq!(ids, [home_id, work_id, default_id]);
        s.channels();

        let saved = s
            .ok(
                "save_space_tabs",
                json!({
                    "spaceId": work_id,
                    "tabs": [tab(a, 0), tab(b, 1)],
                    "expectedVersion": 0,
                    "origin": "win-a",
                }),
            )
            .await;
        assert_eq!(saved["accepted"], true);
        assert_eq!(saved["version"], 1);
        assert_eq!(saved["tabs"].as_array().unwrap().len(), 2);
        assert_eq!(s.channels(), [SPACE_TABS_CHANGED_EVENT]);

        let conflict = s
            .ok(
                "save_space_tabs",
                json!({
                    "spaceId": work_id,
                    "tabs": [],
                    "expectedVersion": 0,
                    "origin": "win-b",
                }),
            )
            .await;
        assert_eq!(conflict["accepted"], false);
        assert_eq!(conflict["version"], 1);
        assert_eq!(conflict["tabs"].as_array().unwrap().len(), 2);
        assert!(s.channels().is_empty());

        let listed = s.ok("list_space_tabs", json!({ "spaceId": work_id })).await;
        assert_eq!(listed["version"], 1);
        assert_eq!(listed["tabs"][1]["conversation_id"], b);

        // The old routes still see the Default set only.
        let old = s.ok("list_opened_tabs", json!({})).await;
        assert_eq!(old["items"], json!([]));
        let old_save = s
            .ok(
                "save_opened_tabs",
                json!({ "items": [tab(b, 0)], "expectedVersion": 0, "origin": "phone" }),
            )
            .await;
        assert_eq!(old_save["accepted"], true);
        assert_eq!(s.channels(), [TABS_CHANGED_EVENT]);
        let via_default = s
            .ok("list_space_tabs", json!({ "spaceId": default_id }))
            .await;
        assert_eq!(via_default["version"], 1);
        assert_eq!(via_default["tabs"][0]["conversation_id"], b);

        // Where a session is open, in bar order, Default by its real id.
        let found = s
            .ok(
                "find_conversation_spaces",
                json!({ "conversationId": b, "agentType": "claude_code" }),
            )
            .await;
        assert_eq!(found, json!([work_id, default_id]));
        let found = s
            .ok(
                "find_conversation_spaces",
                json!({ "conversationId": b, "agentType": "codex" }),
            )
            .await;
        assert_eq!(found, json!([]));

        let appended = s
            .ok(
                "append_space_tabs",
                json!({ "spaceId": home_id, "tabs": [tab(a, 0), tab(a, 1)] }),
            )
            .await;
        assert_eq!(appended["version"], 1);
        assert_eq!(appended["tabs"].as_array().unwrap().len(), 1);
        assert_eq!(s.channels(), [SPACE_TABS_CHANGED_EVENT]);

        let deleted = s.ok("delete_space", json!({ "id": work_id })).await;
        assert_eq!(deleted, json!({ "closedTabs": 2 }));
        assert_eq!(s.channels(), [SPACES_CHANGED_EVENT]);

        let refused = s.call("delete_space", json!({ "id": default_id })).await;
        assert_eq!(refused.status_code(), 400, "{}", refused.text());
        assert_eq!(refused.json::<Value>()["code"], "invalid_input");
        let missing = s
            .call("list_space_tabs", json!({ "spaceId": work_id }))
            .await;
        assert_eq!(missing.status_code(), 404, "{}", missing.text());
        assert!(s.channels().is_empty());
    }
}
