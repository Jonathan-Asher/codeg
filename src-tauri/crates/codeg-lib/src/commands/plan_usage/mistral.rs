//! Mistral's plan budget (Vibe Pro), estimated from Pi's own session logs.
//!
//! Mistral publishes no endpoint for what is left of a Vibe plan's monthly
//! API credits, and codeg does not call Mistral with the user's key. What
//! codeg can count is every Mistral call Pi made on this machine: each Pi
//! assistant record names the `provider` that served it, its `model` and
//! the call's tokens. So this card adds up, for the current billing month,
//! the calls whose provider is Mistral, prices them at Mistral's list
//! prices ([`PRICES`]) and sets that against the plan's included credits
//! (a setting, [`DEFAULT_MONTHLY_CREDITS_USD`] by default).
//!
//! Why codeg's stored token counts can't answer this: a usage fact keeps a
//! model id per turn and no provider, and the Mistral-hosted model Pi runs
//! is `zai-glm-5-3` (Z.ai's GLM 5.3), so nothing stored says "Mistral". The
//! provider is read here from the records themselves.
//!
//! Every call is counted once: Pi stamps each reply with the provider's
//! `responseId`, so a forked sub-agent's copy of its parent's history (the
//! same records, in another file) is not counted again.

use std::collections::{BTreeMap, HashSet};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use chrono::{DateTime, Datelike, Local, NaiveDate, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::app_error::AppCommandError;
use crate::db::service::app_metadata_service;
use crate::db::AppDatabase;

/// Vibe Pro's monthly API credits on mistral.ai/pricing ("$25.5 /mo in API
/// credits", down from $30 on 2026-10-26; checked 2026-12-07). The page also
/// shows $15 in a second list, which is the Education plan's figure.
pub(crate) const DEFAULT_MONTHLY_CREDITS_USD: f64 = 25.5;
/// Used share at which the card warns.
pub(crate) const WARN_USED_PERCENT: f64 = 80.0;
/// Where Mistral shows the account's real usage.
pub(crate) const CONSOLE_USAGE_URL: &str = "https://console.mistral.ai/usage";
/// The day [`PRICES`] were checked.
pub(crate) const PRICES_AS_OF: &str = "2026-12-07";
/// The app-metadata key the settings are kept under.
const SETTINGS_KEY: &str = "plan_usage.mistral";
/// How long a count is reused before the logs are read again.
const CACHE_TTL: Duration = Duration::from_secs(60);
/// pi-subagents' own records beside a session; no model calls in them.
const SUBAGENT_ARTIFACTS_DIR: &str = "subagent-artifacts";

/// USD per million tokens.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Rates {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
}

const fn r(input: f64, output: f64, cache_read: f64) -> Rates {
    Rates {
        input,
        output,
        cache_read,
    }
}

/// Mistral's API list prices, by the model id Pi records.
///
/// Source: Pi 1.6.0's built-in Mistral catalog (`@earendil-works/pi-ai`,
/// `dist/providers/data/mistral.json`), the prices Pi itself costs each call
/// at, checked against mistral.ai/pricing (Mistral Large 3: $0.5 in / $1.5
/// out) and public trackers for GLM 5.3 on Mistral ($1.40 / $4.40, cached
/// input $0.14) on [`PRICES_AS_OF`]. Mistral charges nothing for writing the
/// cache. A model not listed here is shown with its tokens and no price.
pub(crate) const PRICES: &[(&str, Rates)] = &[
    ("zai-glm-5-3", r(1.4, 4.4, 0.14)),
    ("zai-glm-5-3-flash", r(0.15, 0.5, 0.03)),
    ("zai-glm-5-2", r(1.4, 4.4, 0.14)),
    ("glm-5-2", r(1.4, 4.4, 0.14)),
    ("devstral-2512", r(0.4, 2.0, 0.04)),
    ("devstral-latest", r(0.4, 2.0, 0.04)),
    ("devstral-medium-latest", r(0.4, 2.0, 0.04)),
    ("labs-devstral-small-2512", r(0.0, 0.0, 0.0)),
    ("codestral-2508", r(0.3, 0.9, 0.03)),
    ("codestral-latest", r(0.3, 0.9, 0.03)),
    ("mistral-large-2512", r(0.5, 1.5, 0.05)),
    ("mistral-large-4", r(0.7, 2.1, 0.07)),
    ("mistral-large-4-0-8", r(0.7, 2.1, 0.07)),
    ("mistral-large-latest", r(0.7, 2.1, 0.07)),
    ("mistral-medium-2604", r(1.5, 7.5, 0.15)),
    ("mistral-medium-3.5", r(1.5, 7.5, 0.15)),
    ("mistral-medium-latest", r(1.5, 7.5, 0.15)),
    ("mistral-medium-2508", r(0.4, 2.0, 0.04)),
    ("mistral-medium-2505", r(0.4, 2.0, 0.04)),
    ("mistral-small-2603", r(0.15, 0.6, 0.015)),
    ("mistral-small-latest", r(0.15, 0.6, 0.015)),
    ("mistral-small-2506", r(0.1, 0.3, 0.01)),
    ("magistral-medium-latest", r(2.0, 5.0, 0.2)),
    ("ministral-14b-2512", r(0.2, 0.2, 0.02)),
    ("ministral-8b-2512", r(0.15, 0.15, 0.015)),
    ("ministral-8b-latest", r(0.15, 0.15, 0.015)),
    ("ministral-3b-2512", r(0.1, 0.1, 0.01)),
    ("ministral-3b-latest", r(0.1, 0.1, 0.01)),
    ("deepseek-v4-1-flash-1017", r(0.3, 1.2, 0.007)),
];

pub(crate) fn rates_for(model: &str) -> Option<Rates> {
    let key = model.trim().to_ascii_lowercase();
    let key = key.rsplit('/').next().unwrap_or(&key);
    PRICES
        .iter()
        .find(|(id, _)| *id == key)
        .map(|(_, rates)| *rates)
}

// ─── Settings ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct MistralPlanSettings {
    /// The plan's included API credits per billing month, in US dollars.
    pub monthly_credits_usd: f64,
    /// The day of the month the credits renew (1–31; a shorter month renews
    /// on its last day).
    pub billing_day: u32,
}

impl Default for MistralPlanSettings {
    fn default() -> Self {
        Self {
            monthly_credits_usd: DEFAULT_MONTHLY_CREDITS_USD,
            billing_day: 1,
        }
    }
}

impl MistralPlanSettings {
    pub(crate) fn validated(self) -> Result<Self, AppCommandError> {
        if !self.monthly_credits_usd.is_finite()
            || !(0.0..=100_000.0).contains(&self.monthly_credits_usd)
        {
            return Err(AppCommandError::invalid_input(
                "The monthly credits must be between 0 and 100,000 dollars",
            ));
        }
        if !(1..=31).contains(&self.billing_day) {
            return Err(AppCommandError::invalid_input(
                "The billing day must be between 1 and 31",
            ));
        }
        Ok(self)
    }
}

/// The stored settings, and whether the user ever saved any.
pub(crate) async fn load_settings(db: &AppDatabase) -> (MistralPlanSettings, bool) {
    let stored = app_metadata_service::get_value(&db.conn, SETTINGS_KEY)
        .await
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<MistralPlanSettings>(&raw).ok())
        .and_then(|s| s.validated().ok());
    match stored {
        Some(settings) => (settings, true),
        None => (MistralPlanSettings::default(), false),
    }
}

pub(crate) async fn save_settings(
    db: &AppDatabase,
    settings: MistralPlanSettings,
) -> Result<MistralPlanSettings, AppCommandError> {
    let settings = settings.validated()?;
    let raw =
        serde_json::to_string(&settings).map_err(|e| AppCommandError::io_error(e.to_string()))?;
    app_metadata_service::upsert_value(&db.conn, SETTINGS_KEY, &raw)
        .await
        .map_err(AppCommandError::from)?;
    Ok(settings)
}

// ─── The billing month ──────────────────────────────────────────────────

fn days_in_month(year: i32, month: u32) -> u32 {
    let (next_year, next_month) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    NaiveDate::from_ymd_opt(next_year, next_month, 1)
        .and_then(|d| d.pred_opt())
        .map(|d| d.day())
        .unwrap_or(28)
}

/// The renewal date in `year`/`month` for `billing_day`.
fn anchor(year: i32, month: u32, billing_day: u32) -> NaiveDate {
    let day = billing_day.clamp(1, days_in_month(year, month));
    NaiveDate::from_ymd_opt(year, month, day).unwrap_or_default()
}

fn shift_month(year: i32, month: u32, by: i32) -> (i32, u32) {
    let index = year * 12 + month as i32 - 1 + by;
    (index.div_euclid(12), index.rem_euclid(12) as u32 + 1)
}

/// The billing month `today` falls in: its first day and the day the
/// credits renew next.
pub(crate) fn billing_period(today: NaiveDate, billing_day: u32) -> (NaiveDate, NaiveDate) {
    let this = anchor(today.year(), today.month(), billing_day);
    let (start_year, start_month) = if today >= this {
        (today.year(), today.month())
    } else {
        shift_month(today.year(), today.month(), -1)
    };
    let start = anchor(start_year, start_month, billing_day);
    let (next_year, next_month) = shift_month(start_year, start_month, 1);
    (start, anchor(next_year, next_month, billing_day))
}

fn local_midnight(date: NaiveDate) -> DateTime<Utc> {
    let naive = date.and_hms_opt(0, 0, 0).unwrap_or_default();
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(|t| t.with_timezone(&Utc))
        .unwrap_or_else(|| Utc.from_utc_datetime(&naive))
}

// ─── Reading Pi's logs ──────────────────────────────────────────────────

/// One Mistral call Pi made.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct MistralCall {
    /// The provider's response id, else the entry's id and time.
    pub key: String,
    pub at: DateTime<Utc>,
    pub model: String,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

/// Which provider ids are Mistral: Pi's built-in `mistral`, plus any
/// provider of the user's `models.json` whose base URL is Mistral's API.
#[derive(Debug, Clone, Default)]
pub(crate) struct MistralProviders {
    custom: HashSet<String>,
}

impl MistralProviders {
    /// Reads only each provider's id and `baseUrl` from `models.json`.
    pub(crate) fn from_models_json(raw: Option<&str>) -> Self {
        let custom = raw
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .and_then(|v| v.get("providers").and_then(Value::as_object).cloned())
            .map(|providers| {
                providers
                    .iter()
                    .filter(|(_, p)| {
                        p.get("baseUrl")
                            .and_then(Value::as_str)
                            .is_some_and(|url| url.to_ascii_lowercase().contains("mistral.ai"))
                    })
                    .map(|(id, _)| id.clone())
                    .collect()
            })
            .unwrap_or_default();
        Self { custom }
    }

    pub(crate) fn is_mistral(&self, provider: Option<&str>, api: Option<&str>) -> bool {
        provider.is_some_and(|p| p == "mistral" || self.custom.contains(p))
            || api.is_some_and(|a| a.starts_with("mistral"))
    }
}

fn count(usage: &Value, key: &str) -> u64 {
    usage
        .get(key)
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n > 0.0)
        .map(|n| n as u64)
        .unwrap_or(0)
}

fn record_time(record: &Value, message: Option<&Value>) -> Option<DateTime<Utc>> {
    record
        .get("timestamp")
        .and_then(Value::as_str)
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|t| t.with_timezone(&Utc))
        .or_else(|| {
            let ms = message?.get("timestamp")?.as_i64()?;
            Utc.timestamp_millis_opt(ms).single()
        })
}

fn str_of<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// The Mistral calls in one Pi transcript (JSONL).
///
/// A reply counts with its own provider and model. A compaction's, branch
/// summary's or `usage` entry's tokens are counted under the provider the
/// session was on (their own when they name one).
///
/// Each call is keyed so a copy of it elsewhere is recognized: by the
/// provider's response id, else by the entry's id and time (a fork copies
/// both), else by `file_key` and line.
pub(crate) fn calls_in_transcript<R: BufRead>(
    reader: R,
    file_key: &str,
    providers: &MistralProviders,
) -> Vec<MistralCall> {
    let mut calls = Vec::new();
    // The provider, api and model the session is on.
    let mut current: (Option<String>, Option<String>, Option<String>) = (None, None, None);
    for (line_no, line) in reader.lines().map_while(Result::ok).enumerate() {
        if !line.contains("\"usage\"") && !line.contains("model_change") {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let kind = record.get("type").and_then(Value::as_str).unwrap_or("");
        let entry_key = match str_of(&record, "id") {
            Some(id) => format!(
                "entry:{id}@{}",
                record
                    .get("timestamp")
                    .map(Value::to_string)
                    .unwrap_or_default()
            ),
            None => format!("{file_key}#{line_no}"),
        };
        match kind {
            "model_change" => {
                current = (
                    str_of(&record, "provider").map(String::from),
                    None,
                    str_of(&record, "modelId").map(String::from),
                );
            }
            "message" => {
                let Some(message) = record.get("message") else {
                    continue;
                };
                if message.get("role").and_then(Value::as_str) != Some("assistant") {
                    continue;
                }
                let provider = str_of(message, "provider");
                let api = str_of(message, "api");
                let model = str_of(message, "model");
                if provider.is_some() || model.is_some() {
                    current = (
                        provider.map(String::from),
                        api.map(String::from),
                        model.map(String::from),
                    );
                }
                if !providers.is_mistral(provider, api) {
                    continue;
                }
                let (Some(usage), Some(at)) =
                    (message.get("usage"), record_time(&record, Some(message)))
                else {
                    continue;
                };
                let key = str_of(message, "responseId")
                    .map(|id| format!("response:{id}"))
                    .unwrap_or_else(|| entry_key.clone());
                calls.push(MistralCall {
                    key,
                    at,
                    model: model.unwrap_or("unknown").to_string(),
                    input: count(usage, "input"),
                    output: count(usage, "output"),
                    cache_read: count(usage, "cacheRead"),
                    cache_write: count(usage, "cacheWrite"),
                });
            }
            "compaction" | "branch_summary" | "usage" => {
                let Some(usage) = record.get("usage") else {
                    continue;
                };
                let provider = str_of(&record, "provider").or(current.0.as_deref());
                let api = if str_of(&record, "provider").is_some() {
                    None
                } else {
                    current.1.as_deref()
                };
                if !providers.is_mistral(provider, api) {
                    continue;
                }
                let Some(at) = record_time(&record, None) else {
                    continue;
                };
                let model = str_of(&record, "model")
                    .or(current.2.as_deref())
                    .unwrap_or("unknown");
                calls.push(MistralCall {
                    key: entry_key,
                    at,
                    model: model.to_string(),
                    input: count(usage, "input"),
                    output: count(usage, "output"),
                    cache_read: count(usage, "cacheRead"),
                    cache_write: count(usage, "cacheWrite"),
                });
            }
            _ => {}
        }
    }
    calls.retain(|c| c.input + c.output + c.cache_read + c.cache_write > 0);
    calls
}

/// Every Mistral call in the transcripts under `dir` written to since
/// `since`, each once, with the file it was found in.
pub(crate) fn scan_sessions(
    dir: &Path,
    since: SystemTime,
    providers: &MistralProviders,
) -> Vec<(PathBuf, MistralCall)> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    if !dir.is_dir() {
        return out;
    }
    let walker = walkdir::WalkDir::new(dir)
        .into_iter()
        .filter_entry(|e| e.file_name() != SUBAGENT_ARTIFACTS_DIR)
        .filter_map(Result::ok);
    for entry in walker {
        let path = entry.path();
        if !entry.file_type().is_file()
            || path.extension().and_then(|e| e.to_str()) != Some("jsonl")
        {
            continue;
        }
        let fresh = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .is_some_and(|modified| modified >= since);
        if !fresh {
            continue;
        }
        let Ok(file) = std::fs::File::open(path) else {
            continue;
        };
        let key = path.to_string_lossy();
        for call in calls_in_transcript(BufReader::new(file), &key, providers) {
            if seen.insert(call.key.clone()) {
                out.push((path.to_path_buf(), call));
            }
        }
    }
    out
}

// ─── The card ───────────────────────────────────────────────────────────

/// One model's share of the month.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MistralModelSpend {
    pub model: String,
    pub calls: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    /// At [`PRICES`]; `None` for a model without a known price.
    #[serde(default)]
    pub cost_usd: Option<f64>,
}

impl MistralModelSpend {
    fn tokens(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_read_tokens)
            .saturating_add(self.cache_write_tokens)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MistralPlanRead {
    pub settings: MistralPlanSettings,
    /// The user saved the settings (else they are the defaults).
    pub configured: bool,
    /// Epoch seconds the billing month began (local midnight).
    pub period_start: i64,
    /// Epoch seconds the credits renew.
    pub resets_at: i64,
    /// The month's priced spend, in US dollars.
    pub spent_usd: f64,
    /// `spent_usd` against the monthly credits; `None` when they are 0.
    #[serde(default)]
    pub used_percent: Option<f64>,
    /// `ok` | `warning` (≥ [`WARN_USED_PERCENT`]) | `limited` (≥ 100%).
    pub status: String,
    /// Largest spend first.
    pub models: Vec<MistralModelSpend>,
    /// Tokens of models without a known price.
    pub unpriced_tokens: u64,
    pub calls: u64,
    /// Pi sessions (and sub-agent runs) with a Mistral call this month.
    pub sessions: u64,
    #[serde(default)]
    pub last_used_at: Option<i64>,
    /// Calls in the month before, which keeps the card up at a month's start.
    pub previous_period_calls: u64,
    pub prices_as_of: String,
    pub console_url: String,
    pub checked_at: i64,
}

/// The month's numbers from its calls. Pure.
pub(crate) fn summarize(
    calls: &[(PathBuf, MistralCall)],
    settings: MistralPlanSettings,
    configured: bool,
    previous_start: DateTime<Utc>,
    start: DateTime<Utc>,
    resets: DateTime<Utc>,
    checked_at: i64,
) -> MistralPlanRead {
    let mut by_model: BTreeMap<String, MistralModelSpend> = BTreeMap::new();
    let mut sessions = HashSet::new();
    let mut last: Option<DateTime<Utc>> = None;
    let mut previous_period_calls = 0;
    let mut month_calls = 0;
    for (path, call) in calls {
        if call.at >= previous_start && call.at < start {
            previous_period_calls += 1;
            continue;
        }
        if call.at < start || call.at >= resets {
            continue;
        }
        month_calls += 1;
        sessions.insert(path);
        last = Some(last.map_or(call.at, |l| l.max(call.at)));
        let row = by_model
            .entry(call.model.clone())
            .or_insert_with(|| MistralModelSpend {
                model: call.model.clone(),
                calls: 0,
                input_tokens: 0,
                output_tokens: 0,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                cost_usd: None,
            });
        row.calls += 1;
        row.input_tokens = row.input_tokens.saturating_add(call.input);
        row.output_tokens = row.output_tokens.saturating_add(call.output);
        row.cache_read_tokens = row.cache_read_tokens.saturating_add(call.cache_read);
        row.cache_write_tokens = row.cache_write_tokens.saturating_add(call.cache_write);
    }
    let m = 1_000_000.0;
    let mut spent = 0.0;
    let mut unpriced = 0u64;
    let mut models: Vec<MistralModelSpend> = by_model
        .into_values()
        .map(|mut row| {
            match rates_for(&row.model) {
                Some(rates) => {
                    // Mistral bills no cache writes; a written prompt is input.
                    let cost = (row.input_tokens + row.cache_write_tokens) as f64 * rates.input / m
                        + row.output_tokens as f64 * rates.output / m
                        + row.cache_read_tokens as f64 * rates.cache_read / m;
                    spent += cost;
                    row.cost_usd = Some(cost);
                }
                None => unpriced = unpriced.saturating_add(row.tokens()),
            }
            row
        })
        .collect();
    models.sort_by(|a, b| {
        b.cost_usd
            .unwrap_or(-1.0)
            .total_cmp(&a.cost_usd.unwrap_or(-1.0))
            .then_with(|| b.tokens().cmp(&a.tokens()))
    });
    let used_percent =
        (settings.monthly_credits_usd > 0.0).then(|| spent / settings.monthly_credits_usd * 100.0);
    let status = match used_percent {
        Some(p) if p >= 100.0 => "limited",
        Some(p) if p >= WARN_USED_PERCENT => "warning",
        _ => "ok",
    };
    MistralPlanRead {
        settings,
        configured,
        period_start: start.timestamp(),
        resets_at: resets.timestamp(),
        spent_usd: spent,
        used_percent,
        status: status.to_string(),
        models,
        unpriced_tokens: unpriced,
        calls: month_calls,
        sessions: sessions.len() as u64,
        last_used_at: last.map(|t| t.timestamp()),
        previous_period_calls,
        prices_as_of: PRICES_AS_OF.to_string(),
        console_url: CONSOLE_USAGE_URL.to_string(),
        checked_at,
    }
}

static CACHE: std::sync::Mutex<Option<(Instant, MistralPlanSettings, MistralPlanRead)>> =
    std::sync::Mutex::new(None);

/// The card's numbers: reused for [`CACHE_TTL`] unless `force` or the
/// settings changed, else Pi's logs read again (off the async runtime).
pub(crate) async fn mistral_read(db: &AppDatabase, force: bool) -> MistralPlanRead {
    let (settings, configured) = load_settings(db).await;
    if !force {
        let cache = CACHE.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, cached_settings, read)) = cache.as_ref() {
            if at.elapsed() < CACHE_TTL
                && *cached_settings == settings
                && read.configured == configured
            {
                return read.clone();
            }
        }
    }
    let env = crate::db::service::agent_setting_service::load_agent_env(
        &db.conn,
        crate::models::AgentType::Pi,
    )
    .await;
    let sessions_dir = crate::parsers::pi::resolve_pi_sessions_dir_for_env(&env);
    let agent_dir = crate::parsers::pi::resolve_pi_agent_dir_for_env(&env);

    let today = Local::now().date_naive();
    let (start_date, next_date) = billing_period(today, settings.billing_day);
    let (prev_year, prev_month) = shift_month(start_date.year(), start_date.month(), -1);
    let previous_date = anchor(prev_year, prev_month, settings.billing_day);
    let start = local_midnight(start_date);
    let resets = local_midnight(next_date);
    let previous_start = local_midnight(previous_date);
    let since = SystemTime::from(previous_start);

    let calls = tokio::task::spawn_blocking(move || {
        let models_json = std::fs::read_to_string(agent_dir.join("models.json")).ok();
        let providers = MistralProviders::from_models_json(models_json.as_deref());
        scan_sessions(&sessions_dir, since, &providers)
    })
    .await
    .unwrap_or_default();
    let read = summarize(
        &calls,
        settings,
        configured,
        previous_start,
        start,
        resets,
        super::now_secs(),
    );
    *CACHE.lock().unwrap_or_else(|p| p.into_inner()) =
        Some((Instant::now(), settings, read.clone()));
    read
}

/// Drop the cached count (after the settings change).
pub(crate) fn forget_cached() {
    *CACHE.lock().unwrap_or_else(|p| p.into_inner()) = None;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn d(y: i32, m: u32, day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, day).unwrap()
    }

    #[test]
    fn the_billing_month_runs_from_the_billing_day() {
        assert_eq!(
            billing_period(d(2026, 12, 7), 1),
            (d(2026, 12, 1), d(2027, 1, 1))
        );
        assert_eq!(
            billing_period(d(2026, 12, 7), 15),
            (d(2026, 11, 15), d(2026, 12, 15))
        );
        assert_eq!(
            billing_period(d(2026, 12, 15), 15),
            (d(2026, 12, 15), d(2027, 1, 15))
        );
        // Across the new year.
        assert_eq!(
            billing_period(d(2027, 1, 3), 20),
            (d(2026, 12, 20), d(2027, 1, 20))
        );
        // A day the month doesn't have renews on its last day.
        assert_eq!(
            billing_period(d(2027, 2, 28), 31),
            (d(2027, 2, 28), d(2027, 3, 31))
        );
        assert_eq!(
            billing_period(d(2027, 2, 27), 31),
            (d(2027, 1, 31), d(2027, 2, 28))
        );
        assert_eq!(
            billing_period(d(2028, 2, 29), 30),
            (d(2028, 2, 29), d(2028, 3, 30))
        );
    }

    #[test]
    fn settings_are_checked() {
        assert!(MistralPlanSettings::default().validated().is_ok());
        assert_eq!(MistralPlanSettings::default().monthly_credits_usd, 25.5);
        for bad in [
            MistralPlanSettings {
                monthly_credits_usd: -1.0,
                billing_day: 1,
            },
            MistralPlanSettings {
                monthly_credits_usd: f64::NAN,
                billing_day: 1,
            },
            MistralPlanSettings {
                monthly_credits_usd: 25.5,
                billing_day: 0,
            },
            MistralPlanSettings {
                monthly_credits_usd: 25.5,
                billing_day: 32,
            },
        ] {
            assert!(bad.validated().is_err(), "{bad:?}");
        }
    }

    #[test]
    fn prices_are_looked_up_by_the_recorded_id() {
        assert_eq!(rates_for("zai-glm-5-3"), Some(r(1.4, 4.4, 0.14)));
        assert_eq!(rates_for(" Devstral-2512 "), Some(r(0.4, 2.0, 0.04)));
        assert_eq!(
            rates_for("mistral/mistral-large-latest"),
            Some(r(0.7, 2.1, 0.07))
        );
        assert_eq!(rates_for("some-new-model"), None);
    }

    /// A Pi session as Pi 1.6.0 writes it (2026-12): on Baseten first, then
    /// switched to Mistral's GLM 5.3; a compaction and a cache-warm `usage`
    /// entry while on Mistral.
    fn transcript() -> String {
        [
            json!({"type":"session","version":3,"id":"s1","timestamp":"2026-12-02T11:40:00.000Z","cwd":"/w"}),
            json!({"type":"model_change","id":"m0","parentId":null,"timestamp":"2026-12-02T11:40:01.000Z","provider":"baseten","modelId":"zai-org/GLM-5.3"}),
            json!({"type":"message","id":"a0","parentId":"m0","timestamp":"2026-12-02T11:40:05.000Z",
                   "message":{"role":"assistant","api":"openai-completions","provider":"baseten","model":"zai-org/GLM-5.3",
                              "usage":{"input":11125,"output":120,"cacheRead":704,"cacheWrite":0,"totalTokens":11949},
                              "timestamp":1796200805000_i64}}),
            json!({"type":"model_change","id":"m1","parentId":"a0","timestamp":"2026-12-02T11:42:35.648Z","provider":"mistral","modelId":"zai-glm-5-3"}),
            json!({"type":"message","id":"a1","parentId":"m1","timestamp":"2026-12-02T11:42:45.557Z",
                   "message":{"role":"assistant","api":"mistral-conversations","provider":"mistral","model":"zai-glm-5-3",
                              "usage":{"input":3200,"output":213,"cacheRead":5696,"cacheWrite":0,"totalTokens":9109,
                                       "cost":{"total":0.0062}},
                              "responseId":"81f8a5941a7d4f2887530571b8696176","timestamp":1796200965557_i64}}),
            json!({"type":"message","id":"u1","parentId":"a1","timestamp":"2026-12-02T11:42:46.000Z",
                   "message":{"role":"user","content":"go on"}}),
            json!({"type":"compaction","id":"c1","parentId":"u1","timestamp":"2026-12-02T12:00:00.000Z",
                   "summary":"…","usage":{"input":97604,"output":2159,"cacheRead":0,"cacheWrite":0}}),
            json!({"type":"usage","id":"w1","parentId":"c1","timestamp":"2026-12-02T12:00:01.000Z",
                   "kind":"cache_warm","provider":"mistral","model":"zai-glm-5-3",
                   "usage":{"input":0,"output":0,"cacheRead":5000,"cacheWrite":0}}),
            json!({"type":"message","id":"a2","parentId":"w1","timestamp":"2026-12-02T12:01:00.000Z",
                   "message":{"role":"assistant","api":"mistral-conversations","provider":"mistral","model":"zai-glm-5-3",
                              "usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0},"stopReason":"error",
                              "responseId":"empty"}}),
        ]
        .iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join("\n")
    }

    #[test]
    fn only_mistral_calls_count_each_with_its_model() {
        let calls = calls_in_transcript(
            transcript().as_bytes(),
            "/s/a.jsonl",
            &MistralProviders::default(),
        );
        let keys: Vec<_> = calls.iter().map(|c| c.key.as_str()).collect();
        assert_eq!(
            keys,
            [
                "response:81f8a5941a7d4f2887530571b8696176",
                "entry:c1@\"2026-12-02T12:00:00.000Z\"",
                "entry:w1@\"2026-12-02T12:00:01.000Z\"",
            ]
        );
        assert!(calls.iter().all(|c| c.model == "zai-glm-5-3"));
        assert_eq!(calls[0].input, 3200);
        assert_eq!(calls[0].cache_read, 5696);
        assert_eq!(
            calls[0].at,
            DateTime::parse_from_rfc3339("2026-12-02T11:42:45.557Z").unwrap()
        );
        assert_eq!(calls[1].input, 97_604);
        assert_eq!(calls[2].cache_read, 5_000);
    }

    #[test]
    fn a_custom_provider_on_mistral_s_api_counts_too() {
        let providers = MistralProviders::from_models_json(Some(
            r#"{"providers":{"mine":{"baseUrl":"https://api.mistral.ai/v1","apiKey":"MISTRAL_KEY"},
                             "other":{"baseUrl":"https://api.example.com"}}}"#,
        ));
        assert!(providers.is_mistral(Some("mine"), Some("openai-completions")));
        assert!(!providers.is_mistral(Some("other"), Some("openai-completions")));
        assert!(providers.is_mistral(Some("mistral"), None));
        assert!(providers.is_mistral(None, Some("mistral-conversations")));
        assert!(
            !MistralProviders::from_models_json(Some("not json")).is_mistral(Some("mine"), None)
        );
    }

    fn call(key: &str, at: &str, model: &str, input: u64, output: u64, read: u64) -> MistralCall {
        MistralCall {
            key: key.into(),
            at: DateTime::parse_from_rfc3339(at)
                .unwrap()
                .with_timezone(&Utc),
            model: model.into(),
            input,
            output,
            cache_read: read,
            cache_write: 0,
        }
    }

    fn utc(at: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(at)
            .unwrap()
            .with_timezone(&Utc)
    }

    #[test]
    fn the_month_is_priced_against_the_credits() {
        let a = PathBuf::from("/s/a.jsonl");
        let b = PathBuf::from("/s/b.jsonl");
        // 3.43M input, 0.25M output and 54.4M cached tokens of GLM 5.3 on
        // Mistral: Pi's own per-call costs for the same calls add up to
        // $13.53.
        let calls = vec![
            (
                a.clone(),
                call(
                    "1",
                    "2026-12-02T12:00:00Z",
                    "zai-glm-5-3",
                    3_432_459,
                    251_979,
                    54_421_568,
                ),
            ),
            (
                b.clone(),
                call("2", "2026-12-06T22:50:54Z", "brand-new-model", 1_000, 10, 0),
            ),
            // Last month: counted apart, not in the spend.
            (
                b.clone(),
                call("3", "2026-11-20T10:00:00Z", "zai-glm-5-3", 9_999_999, 0, 0),
            ),
            // Before the month before: ignored.
            (
                b.clone(),
                call("4", "2026-10-02T10:00:00Z", "zai-glm-5-3", 1, 0, 0),
            ),
        ];
        let read = summarize(
            &calls,
            MistralPlanSettings::default(),
            false,
            utc("2026-11-01T00:00:00Z"),
            utc("2026-12-01T00:00:00Z"),
            utc("2027-01-01T00:00:00Z"),
            7,
        );
        assert!(
            (read.spent_usd - 13.533_169_72).abs() < 1e-6,
            "{}",
            read.spent_usd
        );
        let used = read.used_percent.unwrap();
        assert!((used - 13.533_169_72 / 25.5 * 100.0).abs() < 1e-6);
        assert_eq!(read.status, "ok");
        assert_eq!(read.calls, 2);
        assert_eq!(read.sessions, 2);
        assert_eq!(read.previous_period_calls, 1);
        assert_eq!(read.unpriced_tokens, 1_010);
        assert_eq!(read.models[0].model, "zai-glm-5-3");
        assert_eq!(read.models[1].model, "brand-new-model");
        assert_eq!(read.models[1].cost_usd, None);
        assert_eq!(
            read.last_used_at,
            Some(utc("2026-12-06T22:50:54Z").timestamp())
        );
        assert_eq!(read.console_url, "https://console.mistral.ai/usage");
        assert_eq!(read.prices_as_of, "2026-12-07");
    }

    #[test]
    fn the_card_warns_from_eighty_percent() {
        let a = PathBuf::from("/s/a.jsonl");
        // 1M output tokens of GLM 5.3 = $4.40.
        let calls = vec![(
            a,
            call("1", "2026-12-02T12:00:00Z", "zai-glm-5-3", 0, 1_000_000, 0),
        )];
        let status = |credits: f64| {
            summarize(
                &calls,
                MistralPlanSettings {
                    monthly_credits_usd: credits,
                    billing_day: 1,
                },
                true,
                utc("2026-11-01T00:00:00Z"),
                utc("2026-12-01T00:00:00Z"),
                utc("2027-01-01T00:00:00Z"),
                0,
            )
        };
        assert_eq!(status(10.0).status, "ok");
        assert_eq!(status(5.5).status, "warning");
        assert_eq!(status(4.4).status, "limited");
        let free = status(0.0);
        assert_eq!(free.used_percent, None);
        assert_eq!(free.status, "ok");
    }

    /// A forked sub-agent's file repeats its parent's records, response ids
    /// and entry ids included: they count once. Files not written since the
    /// window began are not read at all.
    #[test]
    fn the_scan_counts_each_response_once_and_skips_old_files() {
        let root = tempfile::tempdir().unwrap();
        let bucket = root.path().join("--w--");
        let child = bucket.join("2026-12-02_parent").join("agent").join("run-0");
        std::fs::create_dir_all(&child).unwrap();
        std::fs::create_dir_all(bucket.join(SUBAGENT_ARTIFACTS_DIR)).unwrap();
        std::fs::write(bucket.join("2026-12-02_parent.jsonl"), transcript()).unwrap();
        std::fs::write(child.join("session.jsonl"), transcript()).unwrap();
        std::fs::write(
            bucket.join(SUBAGENT_ARTIFACTS_DIR).join("x.jsonl"),
            transcript(),
        )
        .unwrap();
        std::fs::write(bucket.join("notes.txt"), transcript()).unwrap();
        let calls = scan_sessions(
            root.path(),
            SystemTime::now() - Duration::from_secs(3600),
            &MistralProviders::default(),
        );
        // The reply, the compaction and the cache warm-up, once each.
        assert_eq!(calls.len(), 3);
        assert!(calls
            .iter()
            .all(|(p, _)| !p.to_string_lossy().contains(SUBAGENT_ARTIFACTS_DIR)));

        let none = scan_sessions(
            root.path(),
            SystemTime::now() + Duration::from_secs(3600),
            &MistralProviders::default(),
        );
        assert!(none.is_empty());
        assert!(scan_sessions(
            &root.path().join("missing"),
            SystemTime::UNIX_EPOCH,
            &MistralProviders::default()
        )
        .is_empty());
    }

    #[test]
    fn the_read_serializes_in_the_shape_the_frontend_reads() {
        let read = summarize(
            &[],
            MistralPlanSettings::default(),
            false,
            utc("2026-11-01T00:00:00Z"),
            utc("2026-12-01T00:00:00Z"),
            utc("2027-01-01T00:00:00Z"),
            3,
        );
        let value = serde_json::to_value(&read).unwrap();
        assert_eq!(
            value["settings"],
            json!({"monthly_credits_usd": 25.5, "billing_day": 1})
        );
        assert_eq!(value["spent_usd"], json!(0.0));
        assert_eq!(value["used_percent"], json!(0.0));
        assert_eq!(value["status"], "ok");
        assert_eq!(value["models"], json!([]));
        assert_eq!(
            value["resets_at"],
            json!(utc("2027-01-01T00:00:00Z").timestamp())
        );
        assert_eq!(value["checked_at"], 3);
    }
}
