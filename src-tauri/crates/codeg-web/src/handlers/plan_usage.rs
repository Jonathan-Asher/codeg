use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use codeg_lib::app_error::AppCommandError;
use codeg_lib::app_state::AppState;
use codeg_lib::commands::plan_usage::antigravity::AntigravityQuotaRead;
use codeg_lib::commands::plan_usage::mistral::{MistralPlanRead, MistralPlanSettings};
use codeg_lib::commands::plan_usage::providers::{
    get_antigravity_quota_core, get_provider_usage_core, set_mistral_plan_settings_core,
    ProviderUsageReport,
};
use codeg_lib::commands::plan_usage::{get_plan_usage_core, PlanUsageReport};

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GetPlanUsageParams {
    /// Skip the Codex rollout cache (the screen's refresh button).
    #[serde(default)]
    pub force: Option<bool>,
}

pub async fn get_plan_usage(
    Json(params): Json<GetPlanUsageParams>,
) -> Result<Json<PlanUsageReport>, AppCommandError> {
    let report = get_plan_usage_core(params.force.unwrap_or(false)).await?;
    Ok(Json(report))
}

/// Grok's plan usage (asked of Grok) and the agents that report none.
/// `force` asks Grok again instead of reusing the last two minutes' answer.
pub async fn get_provider_usage(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<GetPlanUsageParams>,
) -> Result<Json<ProviderUsageReport>, AppCommandError> {
    get_provider_usage_core(
        &state.db,
        &state.data_dir,
        &state.emitter,
        params.force.unwrap_or(false),
    )
    .await
    .map(Json)
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GetAntigravityQuotaParams {
    /// May start the CLI when the last answer no longer stands.
    #[serde(default)]
    pub ask: Option<bool>,
}

/// Antigravity's last quota answer, for a session's composer.
pub async fn get_antigravity_quota(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<GetAntigravityQuotaParams>,
) -> Result<Json<Option<AntigravityQuotaRead>>, AppCommandError> {
    Ok(Json(
        get_antigravity_quota_core(&state.db, params.ask.unwrap_or(false)).await,
    ))
}

#[derive(Deserialize)]
pub struct SetMistralPlanSettingsParams {
    pub settings: MistralPlanSettings,
}

/// Save the Mistral plan's monthly credits and billing day.
pub async fn set_mistral_plan_settings(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SetMistralPlanSettingsParams>,
) -> Result<Json<MistralPlanRead>, AppCommandError> {
    set_mistral_plan_settings_core(&state.db, params.settings)
        .await
        .map(Json)
}

// ─── Managing the account pool ──────────────────────────────────────────

use codeg_lib::commands::usage_pool::PoolReserveMode;
use codeg_lib::commands::usage_pool::manage::{
    self, LoginOutcome, LoginState, PoolChange, PoolLoginStart, PoolManageInfo,
};

pub async fn usage_pool_manage_info() -> Result<Json<PoolManageInfo>, AppCommandError> {
    Ok(Json(manage::manage_info()))
}

/// This server's reading of its account pool, alone (`null` with no pool):
/// what another codeg that mirrors this pool's accounts shows of their
/// order (`usage_pool::owner`). Read-only.
pub async fn usage_pool_reading(
) -> Result<Json<Option<codeg_lib::commands::usage_pool::PlanUsagePool>>, AppCommandError> {
    Ok(Json(
        codeg_lib::commands::usage_pool::report_reading(false).await,
    ))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PoolLoginStartParams {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub reconnect: Option<String>,
}

pub async fn usage_pool_login_start(
    Json(params): Json<PoolLoginStartParams>,
) -> Result<Json<PoolLoginStart>, AppCommandError> {
    manage::login_start(params.name, params.reconnect)
        .await
        .map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolLoginFinishParams {
    pub handle: String,
    pub pasted: String,
}

pub async fn usage_pool_login_finish(
    Json(params): Json<PoolLoginFinishParams>,
) -> Result<Json<LoginOutcome>, AppCommandError> {
    Ok(Json(manage::login_finish(&params.handle, &params.pasted).await))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolLoginHandleParams {
    pub handle: String,
}

pub async fn usage_pool_login_state(
    Json(params): Json<PoolLoginHandleParams>,
) -> Result<Json<LoginState>, AppCommandError> {
    Ok(Json(manage::login_state(&params.handle).await))
}

pub async fn usage_pool_login_cancel(
    Json(params): Json<PoolLoginHandleParams>,
) -> Result<Json<()>, AppCommandError> {
    manage::login_cancel(&params.handle).await;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolRenameParams {
    pub name: String,
    pub new_name: String,
}

pub async fn usage_pool_rename(
    Json(params): Json<PoolRenameParams>,
) -> Result<Json<PoolChange>, AppCommandError> {
    manage::rename(&params.name, &params.new_name).await.map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolSetEnabledParams {
    pub name: String,
    pub enabled: bool,
}

pub async fn usage_pool_set_enabled(
    Json(params): Json<PoolSetEnabledParams>,
) -> Result<Json<PoolChange>, AppCommandError> {
    manage::set_enabled(&params.name, params.enabled)
        .await
        .map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolSetPreferredParams {
    /// `None` goes back to automatic balancing.
    pub name: Option<String>,
}

pub async fn usage_pool_set_preferred(
    Json(params): Json<PoolSetPreferredParams>,
) -> Result<Json<PoolChange>, AppCommandError> {
    manage::set_preferred(params.name.as_deref())
        .await
        .map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolSetOrderParams {
    /// Every Claude account, first to last; `None` clears the order.
    pub names: Option<Vec<String>>,
}

pub async fn usage_pool_set_order(
    Json(params): Json<PoolSetOrderParams>,
) -> Result<Json<PoolChange>, AppCommandError> {
    manage::set_order(params.names).await.map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolSetReserveParams {
    pub name: String,
    /// Percent of each window kept back; `None` removes the reserve.
    pub percent: Option<f64>,
    pub mode: Option<PoolReserveMode>,
}

pub async fn usage_pool_set_reserve(
    Json(params): Json<PoolSetReserveParams>,
) -> Result<Json<PoolChange>, AppCommandError> {
    manage::set_reserve(
        &params.name,
        params.percent,
        params.mode.unwrap_or(PoolReserveMode::Fixed),
    )
    .await
    .map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolAccountParams {
    pub name: String,
}

pub async fn usage_pool_remove(
    Json(params): Json<PoolAccountParams>,
) -> Result<Json<PoolChange>, AppCommandError> {
    manage::remove(&params.name).await.map(Json)
}

pub async fn usage_pool_restart_now() -> Result<Json<PoolManageInfo>, AppCommandError> {
    manage::restart_now().await.map(Json)
}

// ─── The pool's usage-limit resets ──────────────────────────────────────

use codeg_lib::commands::usage_pool::resets::{self, PoolRecheckResult, PoolRedeemResult};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolRedeemResetParams {
    pub name: String,
    /// The grant to use; the provider's next one when absent.
    #[serde(default)]
    pub grant_id: Option<String>,
    /// A session paused at its limit, to continue once the reset lands.
    #[serde(default)]
    pub conversation_id: Option<i32>,
    /// Go ahead though the account's limit renews by itself soon.
    #[serde(default)]
    pub force: Option<bool>,
}

pub async fn usage_pool_redeem_reset(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<PoolRedeemResetParams>,
) -> Result<Json<PoolRedeemResult>, AppCommandError> {
    resets::redeem_reset(
        &state.db,
        &params.name,
        params.grant_id,
        params.conversation_id,
        params.force.unwrap_or(false),
    )
    .await
    .map(Json)
}

pub async fn usage_pool_recheck(
    Json(params): Json<PoolAccountParams>,
) -> Result<Json<PoolRecheckResult>, AppCommandError> {
    resets::recheck_account(&params.name).await.map(Json)
}
