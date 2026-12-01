//! The pool's estimate of where each account's use came from: reading
//! `GET /maxpool/usage/attribution`, putting it on the pool reading, and
//! asking a pool without the route only once per version.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};

use super::*;
use crate::commands::usage_pool::{build_pool, status_url, ProxyKey, RawStatus};

/// 2027-01-15T08:00:00Z.
const NOW: i64 = 1_800_000_000;
const HOUR: i64 = 3_600;
const DAY: i64 = 86_400;
const KEY: &str = "test-pool-key-not-real";

fn ms(secs: i64) -> i64 {
    secs * 1000
}

fn config_at(base: &str) -> PoolConfig {
    PoolConfig {
        status_url: format!("{base}/maxpool/status"),
        key: Some(ProxyKey(KEY.into())),
        switch_threshold: Some(90.0),
        preferred_account: None,
        routing_mode: None,
        accounts: BTreeMap::new(),
    }
}

/// What a pool with the route answers (`src/usage-attribution.js`): times in
/// epoch milliseconds, percents of the window.
fn estimate() -> Value {
    json!({
        "ok": true,
        "schema": 1,
        "computedAt": ms(NOW),
        "dataSince": ms(NOW - 8 * DAY),
        "accounts": [
            {
                "name": "primary",
                "windows": {
                    "seven_day": {
                        "state": "estimated", "usedPct": 50, "poolPct": 38, "elsewherePct": 12,
                        "elsewhereLow": 9.5, "elsewhereHigh": 14.2, "evidencePct": 6,
                        "confidence": "medium", "reasons": ["seen_directly"],
                        "periodStart": ms(NOW - 3 * DAY), "resetsAt": ms(NOW + 4 * DAY),
                        "poolUsd": 1180.4, "poolRequests": 9000,
                        "rate": { "usdPerPct": 31.1, "samples": 80, "fableUsdPerPct": 13.1, "fableSource": "ratio" }
                    },
                    "five_hour": {
                        "state": "learning", "usedPct": 63, "poolPct": null, "elsewherePct": null,
                        "elsewhereLow": 0, "elsewhereHigh": null, "evidencePct": 0, "confidence": null,
                        "reasons": ["few_samples"], "periodStart": ms(NOW - 2 * HOUR), "resetsAt": ms(NOW + 3 * HOUR)
                    }
                }
            },
            {
                "name": "office",
                "windows": {
                    "seven_day": {
                        "state": "estimated", "usedPct": 18, "poolPct": 0, "elsewherePct": 18,
                        "elsewhereLow": 18, "elsewhereHigh": 18, "evidencePct": 17, "confidence": "high",
                        "reasons": ["no_pool_use"], "periodStart": ms(NOW - DAY)
                    },
                    "five_hour": null
                }
            },
            { "name": "box ☁", "linked": true, "windows": null },
            {
                "name": "partial",
                "windows": {
                    "seven_day": {
                        "state": "estimated", "usedPct": 40, "poolPct": 30, "elsewherePct": 10,
                        "elsewhereLow": 0, "elsewhereHigh": 11, "evidencePct": 0, "confidence": "low",
                        "reasons": ["partial_period"], "periodStart": ms(NOW - 6 * DAY)
                    }
                }
            }
        ]
    })
}

fn listed(body: Value) -> SourcesListing {
    parse_sources(&serde_json::to_vec(&body).unwrap()).expect("an estimate")
}

fn windows<'a>(
    list: &'a [(String, BTreeMap<String, PoolWindowSources>)],
    name: &str,
) -> &'a BTreeMap<String, PoolWindowSources> {
    &list.iter().find(|(n, _)| n == name).expect(name).1
}

#[test]
fn each_accounts_windows_are_read_from_the_estimate() {
    let list = listed(estimate());
    assert_eq!(
        list.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>(),
        ["primary", "office", "partial"],
        "a row mirrored from a linked pool has no estimate here"
    );

    let weekly = &windows(&list, "primary")["seven_day"];
    assert_eq!(weekly.state, PoolSourcesState::Estimated);
    assert_eq!(weekly.used_percent, 50.0);
    assert_eq!(weekly.pool_percent, Some(38.0));
    assert_eq!(weekly.elsewhere_percent, Some(12.0));
    assert_eq!(weekly.elsewhere_low, Some(9.5));
    assert_eq!(weekly.elsewhere_high, Some(14.2));
    assert_eq!(weekly.evidence_percent, 6.0);
    assert_eq!(weekly.confidence, Some(PoolSourcesConfidence::Medium));
    assert_eq!(weekly.period_start, Some(NOW - 3 * DAY), "epoch seconds");
    assert!(!weekly.partial && !weekly.no_pool_use);

    let session = &windows(&list, "primary")["five_hour"];
    assert_eq!(session.state, PoolSourcesState::Learning);
    assert_eq!(session.used_percent, 63.0);
    assert_eq!(session.pool_percent, None);
    assert_eq!(session.elsewhere_percent, None);
    assert_eq!(session.confidence, None);

    let office = windows(&list, "office");
    assert!(
        office.get("five_hour").is_none(),
        "a login without a 5-hour window"
    );
    assert!(office["seven_day"].no_pool_use);
    assert_eq!(office["seven_day"].pool_percent, Some(0.0));
    assert_eq!(
        office["seven_day"].confidence,
        Some(PoolSourcesConfidence::High)
    );

    assert!(windows(&list, "partial")["seven_day"].partial);
}

#[test]
fn the_split_always_adds_up_to_the_reading_and_junk_is_dropped() {
    let body = json!({
        "ok": true,
        "accounts": [
            { "name": "over", "windows": { "seven_day": {
                "state": "estimated", "usedPct": 20, "poolPct": 5, "elsewherePct": 35,
                "elsewhereLow": 40, "elsewhereHigh": 90, "evidencePct": 50, "confidence": "certain" } } },
            { "name": "junk", "windows": {
                "seven_day": { "state": "estimated", "usedPct": "lots", "elsewherePct": 3 },
                "five_hour": { "state": "estimated", "usedPct": 30 },
                "seven_day_opus": { "state": "estimated", "usedPct": 30, "elsewherePct": 3 } } },
            { "name": "unread", "windows": { "seven_day": { "state": "no_reading", "usedPct": 10 } } },
            { "name": "  \u{7}spaced\u{1b}  ", "windows": { "five_hour": {
                "state": "future_state", "usedPct": 10, "elsewherePct": 1 } } },
            { "windows": { "seven_day": { "state": "estimated", "usedPct": 10, "elsewherePct": 1 } } },
            "not an account"
        ]
    });
    let list = listed(body);
    let over = &windows(&list, "over")["seven_day"];
    assert_eq!(
        over.elsewhere_percent,
        Some(20.0),
        "never more than the reading"
    );
    assert_eq!(over.pool_percent, Some(0.0));
    assert_eq!(over.elsewhere_low, Some(20.0));
    assert_eq!(over.elsewhere_high, Some(20.0));
    assert_eq!(over.evidence_percent, 20.0);
    assert_eq!(
        over.confidence, None,
        "a confidence this client doesn't know"
    );
    assert!(
        windows(&list, "junk").is_empty(),
        "no reading, no split, or a window it doesn't split"
    );
    assert!(windows(&list, "unread").is_empty());
    assert!(
        windows(&list, "spaced").is_empty(),
        "names are cleaned like the status's"
    );
    assert_eq!(list.len(), 4, "an account without a name is skipped");
}

#[test]
fn an_answer_that_is_not_an_estimate_reads_as_none() {
    for body in [
        json!([]),
        json!({ "ok": false, "error": "disabled" }),
        json!({ "ok": true }),
        json!("text"),
    ] {
        assert!(
            parse_sources(&serde_json::to_vec(&body).unwrap()).is_none(),
            "{body}"
        );
    }
    assert!(parse_sources(b"<html>").is_none());
}

fn status_with(accounts: Value) -> RawStatus {
    serde_json::from_value(json!({ "runningVersion": "1.24.90", "accounts": accounts })).unwrap()
}

fn claude(name: &str) -> Value {
    json!({ "name": name, "enabled": true, "status": "active", "type": "oauth",
            "quota": { "unified7d": 0.5, "unified7dReset": ms(NOW + DAY) } })
}

#[test]
fn the_estimate_goes_on_the_accounts_and_stays_while_the_pool_does_not_answer() {
    let config = config_at("http://127.0.0.1:9");
    let accounts = json!([claude("primary"), claude("other"),
        { "name": "office", "type": "provider", "status": "active", "quota": {} }]);
    let mut pool = build_pool(status_with(accounts.clone()), &config, NOW);
    attach(&mut pool, SourcesRead::Listed(listed(estimate())), None);
    let primary = pool.accounts[0].sources.as_ref().expect("primary's split");
    assert_eq!(primary["seven_day"].elsewhere_percent, Some(12.0));
    assert!(
        pool.accounts[1].sources.is_none(),
        "an account the estimate doesn't name has none"
    );
    assert!(
        pool.accounts[2].sources.is_none(),
        "an API provider has no subscription to split"
    );

    let json = serde_json::to_value(&pool).unwrap();
    let weekly = &json["accounts"][0]["sources"]["seven_day"];
    assert_eq!(weekly["state"], "estimated");
    assert_eq!(weekly["pool_percent"], 38.0);
    assert_eq!(weekly["elsewhere_percent"], 12.0);
    assert_eq!(weekly["confidence"], "medium");
    assert_eq!(weekly["period_start"], NOW - 3 * DAY);
    assert!(weekly.get("partial").is_none(), "false flags are left out");
    assert_eq!(
        json["accounts"][0]["sources"]["five_hour"]["state"],
        "learning"
    );
    assert!(json["accounts"][1].get("sources").is_none());

    let mut next = build_pool(status_with(accounts.clone()), &config, NOW + 60);
    attach(&mut next, SourcesRead::Unavailable, Some(&pool));
    assert_eq!(next.accounts[0].sources, pool.accounts[0].sources);

    let mut old = build_pool(status_with(accounts), &config, NOW);
    attach(&mut old, SourcesRead::Unsupported, Some(&pool));
    assert!(old.accounts.iter().all(|a| a.sources.is_none()));
    let json = serde_json::to_value(&old).unwrap();
    assert!(
        json["accounts"][0].get("sources").is_none(),
        "an older pool's reading is unchanged"
    );
}

#[derive(Default)]
struct Seen {
    gets: u32,
    keyed: u32,
}

type Shared = Arc<Mutex<Seen>>;

async fn stand_in_pool(status: StatusCode) -> (String, Shared) {
    let seen: Shared = Arc::default();
    async fn attribution(
        State((seen, status)): State<(Shared, StatusCode)>,
        headers: HeaderMap,
    ) -> axum::response::Response {
        let mut seen = seen.lock().unwrap();
        seen.gets += 1;
        if headers.get("x-api-key").and_then(|v| v.to_str().ok()) != Some(KEY) {
            return (StatusCode::UNAUTHORIZED, "{}").into_response();
        }
        seen.keyed += 1;
        if status != StatusCode::OK {
            return (status, r#"{"ok":false,"error":"not_found"}"#).into_response();
        }
        axum::Json(estimate()).into_response()
    }
    let app = Router::new()
        .route("/maxpool/usage/attribution", get(attribution))
        .with_state((seen.clone(), status));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), seen)
}

#[tokio::test]
async fn the_estimate_is_read_with_the_key_and_a_pool_without_the_route_is_asked_once_per_version()
{
    // Each stand-in pool has its own address, so other tests' pools can't
    // touch what is noted for these.
    let (base, seen) = stand_in_pool(StatusCode::OK).await;
    let config = config_at(&base);
    let SourcesRead::Listed(list) = read_sources(&config, Some("test-patched")).await else {
        panic!("a pool with the route answers its estimate");
    };
    assert_eq!(list.len(), 3);
    assert_eq!(seen.lock().unwrap().keyed, 1, "asked with the pool's key");

    let (old_base, old_seen) = stand_in_pool(StatusCode::NOT_FOUND).await;
    let old = config_at(&old_base);
    assert!(matches!(
        read_sources(&old, Some("test-old")).await,
        SourcesRead::Unsupported
    ));
    assert!(matches!(
        read_sources(&old, Some("test-old")).await,
        SourcesRead::Unsupported
    ));
    assert_eq!(
        old_seen.lock().unwrap().gets,
        1,
        "an older pool is asked once, not every poll"
    );
    let _ = read_sources(&old, Some("test-old-2")).await;
    assert_eq!(
        old_seen.lock().unwrap().gets,
        2,
        "a new version is asked again"
    );

    // A failing pool is no answer: it is asked again next time.
    let (busy_base, busy_seen) = stand_in_pool(StatusCode::INTERNAL_SERVER_ERROR).await;
    let busy = config_at(&busy_base);
    assert!(matches!(
        read_sources(&busy, Some("test-busy")).await,
        SourcesRead::Unavailable
    ));
    assert!(matches!(
        read_sources(&busy, Some("test-busy")).await,
        SourcesRead::Unavailable
    ));
    assert_eq!(busy_seen.lock().unwrap().gets, 2);

    // Nothing listening: no answer, nothing decided.
    let closed = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    };
    let down = PoolConfig {
        status_url: status_url(Some("127.0.0.1"), Some(closed)),
        ..config
    };
    assert!(matches!(
        read_sources(&down, Some("test-down")).await,
        SourcesRead::Unavailable
    ));
}
