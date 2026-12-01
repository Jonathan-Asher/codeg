//! Where each pool account's used quota came from: the pool's own requests,
//! or elsewhere. Read from the pool's `GET /maxpool/usage/attribution`.
//!
//! An account's 5-hour and weekly readings count every use of the
//! subscription: claude.ai on the web, the desktop and mobile apps, Claude
//! Code run outside the pool, and anyone else signed in to it. The pool knows
//! only its own requests, so it estimates the split from them (the method is
//! in maxpool's `src/usage-attribution.js`: each account's cost per percent
//! learned from its own meter steps, times what the pool spent this period)
//! and says how sure it is. codeg reads that estimate with each status poll
//! and puts it on the account; it never estimates anything itself.
//!
//! Same rules as the pool's other routes: the key goes only to the address
//! the config names, as a sensitive header; the body is capped and parsed
//! into the allow-listed structs below. A pool without the route (an older
//! or unpatched maxpool, or one with its usage records switched off) answers
//! 404 and is not asked again for ten minutes unless its version changes.

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::resets::{read_capped, with_key};
use super::{
    clean_label, is_false, lenient, lenient_list, lenient_map, lenient_time, PlanUsagePool,
    PoolConfig, CLIENT,
};

const ATTRIBUTION_PATH: &str = "/maxpool/usage/attribution";
const ATTRIBUTION_MAX_BYTES: usize = 256 * 1024;
/// How long a pool found without the route is left alone (per version). Its
/// version doesn't change when a patch is added, so this is short.
const UNSUPPORTED_BACKOFF: Duration = Duration::from_secs(10 * 60);
const SUPPORT_KEPT: usize = 8;
const MAX_ACCOUNTS: usize = 32;
/// The windows the pool splits, by the ids the readings give them.
const WINDOWS: [&str; 2] = ["five_hour", "seven_day"];

/// How far the pool got with an account's window.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PoolSourcesState {
    /// The split is estimated.
    Estimated,
    /// The pool sent requests on the account this period but has not seen
    /// enough of its meter yet to say what they used.
    Learning,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PoolSourcesConfidence {
    High,
    Medium,
    Low,
}

/// One window of one account: how much of what it used came from the pool.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PoolWindowSources {
    pub state: PoolSourcesState,
    /// The reading the pool split (percent of the window).
    pub used_percent: f64,
    /// From the pool's requests and from elsewhere (percent of the window);
    /// both absent while learning.
    pub pool_percent: Option<f64>,
    pub elsewhere_percent: Option<f64>,
    /// The band the pool puts elsewhere in.
    pub elsewhere_low: Option<f64>,
    pub elsewhere_high: Option<f64>,
    /// Use elsewhere seen for certain: the reading rose while the pool sent
    /// nothing on the account.
    pub evidence_percent: f64,
    pub confidence: Option<PoolSourcesConfidence>,
    /// The pool's records begin after the period did, so elsewhere may hold
    /// some of the pool's own use from before them.
    #[serde(default, skip_serializing_if = "is_false")]
    pub partial: bool,
    /// Nothing went through the pool this period: all of it is elsewhere.
    #[serde(default, skip_serializing_if = "is_false")]
    pub no_pool_use: bool,
    /// When the period the split covers began (epoch seconds).
    pub period_start: Option<i64>,
}

// ─── What the pool sends (allow-listed) ─────────────────────────────────

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawAttribution {
    #[serde(deserialize_with = "lenient")]
    ok: Option<bool>,
    /// Required: a body without it is not an estimate.
    #[serde(deserialize_with = "lenient")]
    accounts: Option<Vec<Value>>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawSourcesAccount {
    #[serde(deserialize_with = "lenient")]
    name: Option<String>,
    #[serde(deserialize_with = "lenient")]
    linked: Option<bool>,
    #[serde(deserialize_with = "lenient_map")]
    windows: BTreeMap<String, Option<RawWindowSources>>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawWindowSources {
    #[serde(deserialize_with = "lenient")]
    state: Option<String>,
    #[serde(deserialize_with = "lenient")]
    used_pct: Option<f64>,
    #[serde(deserialize_with = "lenient")]
    elsewhere_pct: Option<f64>,
    #[serde(deserialize_with = "lenient")]
    elsewhere_low: Option<f64>,
    #[serde(deserialize_with = "lenient")]
    elsewhere_high: Option<f64>,
    #[serde(deserialize_with = "lenient")]
    evidence_pct: Option<f64>,
    #[serde(deserialize_with = "lenient")]
    confidence: Option<String>,
    #[serde(deserialize_with = "lenient_list")]
    reasons: Vec<String>,
    #[serde(deserialize_with = "lenient_time")]
    period_start: Option<i64>,
}

fn percent(raw: Option<f64>) -> Option<f64> {
    raw.filter(|p| p.is_finite() && (0.0..=100.0).contains(p))
}

fn confidence(raw: Option<&str>) -> Option<PoolSourcesConfidence> {
    match raw? {
        "high" => Some(PoolSourcesConfidence::High),
        "medium" => Some(PoolSourcesConfidence::Medium),
        "low" => Some(PoolSourcesConfidence::Low),
        _ => None,
    }
}

fn window_from(raw: RawWindowSources) -> Option<PoolWindowSources> {
    let used = percent(raw.used_pct)?;
    let evidence = percent(raw.evidence_pct).unwrap_or(0.0).min(used);
    let has = |reason: &str| raw.reasons.iter().any(|r| r == reason);
    let state = match raw.state.as_deref() {
        Some("estimated") => PoolSourcesState::Estimated,
        Some("learning") => PoolSourcesState::Learning,
        // `no_reading`, or a state this client doesn't know: nothing to show.
        _ => return None,
    };
    let (pool, elsewhere, low, high, sure) = match state {
        PoolSourcesState::Estimated => {
            // The two parts are the reading, split: elsewhere decides, the
            // pool's part is what is left of the reading.
            let elsewhere = percent(raw.elsewhere_pct)?.min(used);
            let low = percent(raw.elsewhere_low)
                .unwrap_or(elsewhere)
                .min(elsewhere);
            let high = percent(raw.elsewhere_high)
                .unwrap_or(elsewhere)
                .clamp(elsewhere, used);
            (
                Some(used - elsewhere),
                Some(elsewhere),
                Some(low),
                Some(high),
                confidence(raw.confidence.as_deref()),
            )
        }
        PoolSourcesState::Learning => (None, None, None, None, None),
    };
    Some(PoolWindowSources {
        state,
        used_percent: used,
        pool_percent: pool,
        elsewhere_percent: elsewhere,
        elsewhere_low: low,
        elsewhere_high: high,
        evidence_percent: evidence,
        confidence: sure,
        partial: has("partial_period"),
        no_pool_use: has("no_pool_use"),
        period_start: raw.period_start,
    })
}

/// Each account's windows by window id, with the account's name.
pub(crate) type SourcesListing = Vec<(String, BTreeMap<String, PoolWindowSources>)>;

/// Each account's windows, by name, from the route's body; `None` when the
/// body is not an estimate.
pub(crate) fn parse_sources(body: &[u8]) -> Option<SourcesListing> {
    let raw: RawAttribution = match serde_json::from_slice::<Value>(body).ok()? {
        value @ Value::Object(_) => serde_json::from_value(value).ok()?,
        _ => return None,
    };
    if raw.ok == Some(false) {
        return None;
    }
    let accounts = raw.accounts?;
    let mut out = Vec::new();
    for value in accounts.into_iter().take(MAX_ACCOUNTS) {
        let Ok(account) = serde_json::from_value::<RawSourcesAccount>(value) else {
            continue;
        };
        let Some(name) = clean_label(account.name) else {
            continue;
        };
        if account.linked == Some(true) || out.iter().any(|(n, _)| *n == name) {
            continue;
        }
        let mut windows = BTreeMap::new();
        for (id, window) in account.windows {
            let Some(id) = WINDOWS.iter().find(|w| **w == id) else {
                continue;
            };
            if let Some(window) = window.and_then(window_from) {
                windows.insert((*id).to_string(), window);
            }
        }
        out.push((name, windows));
    }
    Some(out)
}

// ─── Reading it with the status ─────────────────────────────────────────

/// What asking `GET /maxpool/usage/attribution` came to.
pub(crate) enum SourcesRead {
    /// Each account's windows, by name.
    Listed(SourcesListing),
    /// A pool without the route.
    Unsupported,
    /// No answer this time: keep what was shown.
    Unavailable,
}

/// What a pool (by its status address) was last found to have, for the
/// version it ran.
struct Support {
    pool: String,
    version: Option<String>,
    supported: bool,
    at: Instant,
}

static SUPPORT: Mutex<Vec<Support>> = Mutex::new(Vec::new());

fn support_known(pool: &str, version: Option<&str>) -> Option<bool> {
    let guard = SUPPORT.lock().unwrap_or_else(|e| e.into_inner());
    let support = guard.iter().find(|s| s.pool == pool)?;
    if support.version.as_deref() != version {
        return None;
    }
    if !support.supported && support.at.elapsed() >= UNSUPPORTED_BACKOFF {
        return None;
    }
    Some(support.supported)
}

fn note_support(pool: &str, version: Option<&str>, supported: bool) {
    let mut guard = SUPPORT.lock().unwrap_or_else(|e| e.into_inner());
    guard.retain(|s| s.pool != pool);
    if guard.len() >= SUPPORT_KEPT {
        guard.remove(0);
    }
    guard.push(Support {
        pool: pool.to_string(),
        version: version.map(str::to_string),
        supported,
        at: Instant::now(),
    });
}

/// Ask the pool for its estimate, unless it is known not to have the route.
pub(super) async fn read_sources(config: &PoolConfig, version: Option<&str>) -> SourcesRead {
    let pool = config.status_url.as_str();
    if support_known(pool, version) == Some(false) {
        return SourcesRead::Unsupported;
    }
    let Some(client) = CLIENT.as_ref() else {
        return SourcesRead::Unavailable;
    };
    let request = with_key(client.get(config.route_url(ATTRIBUTION_PATH)), config);
    // The first ask after a restart reads the pool's records from disk and
    // can be slow: a timeout is no answer, not a missing route.
    let Ok(response) = request.send().await else {
        return SourcesRead::Unavailable;
    };
    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return SourcesRead::Unavailable;
    }
    if status.is_server_error() {
        return SourcesRead::Unavailable;
    }
    if !status.is_success() {
        note_support(pool, version, false);
        return SourcesRead::Unsupported;
    }
    let Some(body) = read_capped(response, ATTRIBUTION_MAX_BYTES).await else {
        return SourcesRead::Unavailable;
    };
    match parse_sources(&body) {
        Some(listed) => {
            note_support(pool, version, true);
            SourcesRead::Listed(listed)
        }
        None => {
            note_support(pool, version, false);
            SourcesRead::Unsupported
        }
    }
}

/// Put what the ask came to on a new reading. With no answer, each
/// account keeps what the previous reading had.
pub(crate) fn attach(
    pool: &mut PlanUsagePool,
    read: SourcesRead,
    previous: Option<&PlanUsagePool>,
) {
    match read {
        SourcesRead::Listed(listed) => {
            for account in pool.accounts.iter_mut().filter(|a| !a.provider) {
                account.sources = listed
                    .iter()
                    .find(|(name, _)| *name == account.name)
                    .map(|(_, windows)| windows.clone())
                    .filter(|windows| !windows.is_empty());
            }
        }
        SourcesRead::Unsupported => {
            for account in pool.accounts.iter_mut() {
                account.sources = None;
            }
        }
        SourcesRead::Unavailable => {
            let Some(previous) = previous else {
                return;
            };
            for account in pool.accounts.iter_mut().filter(|a| !a.provider) {
                account.sources = previous
                    .accounts
                    .iter()
                    .find(|p| p.name == account.name)
                    .and_then(|p| p.sources.clone());
            }
        }
    }
}

#[cfg(test)]
mod tests;
