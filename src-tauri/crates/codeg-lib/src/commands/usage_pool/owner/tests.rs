use std::sync::{Arc, Mutex as StdMutex};

use serde_json::json;

use super::*;
use crate::commands::usage_pool::{build_pool, PoolAccount, PoolConfig, RawStatus};

/// 2027-01-15T08:00:00Z.
const NOW: i64 = 1_800_000_000;
const FAKE_LINK_KEY: &str = "test-link-key-not-real";
const FAKE_TOKEN: &str = "test-server-token-not-real";

/// How maxpool names the row it mirrors for the linked pool's `remote`.
fn mirror_name(remote: &str) -> String {
    format!("{remote}{MIRROR_SUFFIX}")
}

fn mirror(name: &str, enabled: bool) -> Value {
    json!({
        "name": mirror_name(name), "type": "oauth", "enabled": enabled, "status": "active",
        "remote": true, "priority": 0,
        "quota": { "unified5h": 0.1, "unified7d": 0.2 }
    })
}

fn own(name: &str) -> Value {
    json!({
        "name": name, "type": "oauth", "enabled": true, "status": "active",
        "quota": { "unified5h": 0.1, "unified7d": 0.2 }
    })
}

/// The box's accounts in its own list's order.
const BOX: [&str; 4] = [
    "eliamarlawoffice",
    "jonathanashur@gmail.com",
    "eliamarlaw",
    "jasher.work@gmail.com",
];

fn link(accounts: &[&str]) -> Value {
    json!({
        "name": "box", "url": "http://127.0.0.1:3457", "key": FAKE_LINK_KEY, "ok": true,
        "accounts": accounts.iter().map(|n| json!({ "name": n })).collect::<Vec<_>>()
    })
}

/// A machine whose pool holds no account of its own: every row mirrors the
/// box's, in an order of its own, and its routing prefers one of them.
fn mac_status() -> Value {
    json!({
        "currentAccount": mirror_name("jonathanashur@gmail.com"),
        "switchThreshold": 0.9,
        "routing": { "mode": "preferred", "preferredAccount": mirror_name("jonathanashur@gmail.com") },
        "accounts": [
            mirror("jonathanashur@gmail.com", true),
            mirror("eliamarlawoffice", true),
            mirror("jasher.work@gmail.com", true),
            mirror("eliamarlaw", false),
        ],
        "pools": [link(&BOX)]
    })
}

fn pool_of(status: Value) -> PlanUsagePool {
    let raw: RawStatus = serde_json::from_value(status).unwrap();
    build_pool(raw, &PoolConfig::from_raw(Default::default()), NOW)
}

/// The box's codeg reading of its own pool: jasher first, jonathanashur
/// second, the other two unplaced; it prefers and serves jasher.
fn box_reading() -> Value {
    json!({
        "routing_mode": "preferred",
        "preferred_account": "jasher.work@gmail.com",
        "current_account": "jasher.work@gmail.com",
        "accounts": [
            { "name": "eliamarlawoffice", "enabled": true, "priority": null },
            { "name": "jonathanashur@gmail.com", "enabled": true, "priority": 1.0 },
            { "name": "eliamarlaw", "enabled": false, "priority": null },
            { "name": "jasher.work@gmail.com", "enabled": true, "priority": 0.0 },
            { "name": "glm", "enabled": true, "provider": true, "priority": 5.0 }
        ]
    })
}

fn known(reading: Value, read_at: Instant) -> BTreeMap<String, Entry> {
    BTreeMap::from([(
        "box".to_string(),
        Entry {
            server: Some(ServerRef {
                id: 1,
                name: "Johnnysclawd".into(),
            }),
            reading: Some(OwnerReading::parse(&reading)),
            read_at: Some(read_at),
            asked_at: Some(read_at),
        },
    )])
}

fn row<'a>(pool: &'a PlanUsagePool, name: &str) -> &'a PoolAccount {
    pool.accounts.iter().find(|a| a.name == name).unwrap()
}

/// The rows as a page lists them: by place in the order, then as listed.
fn page_order(pool: &PlanUsagePool) -> Vec<String> {
    let mut rows: Vec<(usize, &PoolAccount)> = pool
        .accounts
        .iter()
        .filter(|a| !a.provider)
        .enumerate()
        .collect();
    rows.sort_by(|(i, a), (j, b)| rank(a.priority).total_cmp(&rank(b.priority)).then(i.cmp(j)));
    rows.into_iter().map(|(_, a)| a.name.clone()).collect()
}

fn names(list: &[&str]) -> Vec<String> {
    list.iter().map(|n| n.to_string()).collect()
}

#[test]
fn mirrored_rows_are_marked_and_the_link_keeps_only_its_host() {
    let mut status = mac_status();
    status["pools"][0]["url"] = json!("http://someone:secret@127.0.0.1:3457/x");
    let pool = pool_of(status);
    assert!(pool.accounts.iter().all(|a| a.linked));
    assert_eq!(
        pool.links,
        vec![Link {
            name: "box".into(),
            host: Some("127.0.0.1".into()),
            accounts: names(&BOX),
        }]
    );
    // This pool's own pick among the mirrors, before any owner is known.
    let jonathan = row(&pool, &mirror_name("jonathanashur@gmail.com"));
    assert!(jonathan.serving && jonathan.preferred);
    assert_eq!(
        jonathan.priority, None,
        "a mirror's own priority is not its place"
    );
    let text = serde_json::to_string(&pool).unwrap();
    for leak in [FAKE_LINK_KEY, "secret", "pools", "links"] {
        assert!(!text.contains(leak), "{leak} in {text}");
    }
    assert!(text.contains(r#""linked":true"#));
    // A pool's own account says nothing of either.
    let home = pool_of(json!({ "accounts": [own("home")] }));
    let text = serde_json::to_string(&home).unwrap();
    assert!(
        !text.contains("linked") && !text.contains("owner"),
        "{text}"
    );
}

#[test]
fn a_pool_of_one_owners_accounts_shows_that_pools_order_and_routing() {
    let mut pool = pool_of(mac_status());
    overlay(
        &mut pool,
        &known(box_reading(), Instant::now()),
        Instant::now(),
    );
    // The rows come in the box's list order, placed as the box places them.
    let listed: Vec<&str> = pool.accounts.iter().map(|a| a.name.as_str()).collect();
    assert_eq!(
        listed,
        BOX.iter().map(|n| mirror_name(n)).collect::<Vec<_>>()
    );
    assert_eq!(
        page_order(&pool),
        [
            "jasher.work@gmail.com",
            "jonathanashur@gmail.com",
            "eliamarlawoffice",
            "eliamarlaw"
        ]
        .map(mirror_name)
    );
    let jasher = row(&pool, &mirror_name("jasher.work@gmail.com"));
    assert_eq!(jasher.priority, Some(0.0));
    assert!(jasher.preferred && jasher.serving);
    let jonathan = row(&pool, &mirror_name("jonathanashur@gmail.com"));
    assert_eq!(jonathan.priority, Some(1.0));
    assert!(!jonathan.preferred && !jonathan.serving);
    assert_eq!(
        pool.current_account.as_deref(),
        Some(mirror_name("jasher.work@gmail.com").as_str())
    );
    assert_eq!(pool.preferred_account, pool.current_account);
    assert!(pool
        .accounts
        .iter()
        .all(|a| a.owner.as_deref() == Some("Johnnysclawd")));

    // Laid over again, nothing moves.
    let before = pool.clone();
    overlay(
        &mut pool,
        &known(box_reading(), Instant::now()),
        Instant::now(),
    );
    assert_eq!(pool, before);
    let text = serde_json::to_string(&pool).unwrap();
    assert!(text.contains(r#""owner":"Johnnysclawd""#), "{text}");
}

#[test]
fn an_owner_that_stopped_answering_keeps_its_order_a_while() {
    let now = Instant::now();
    let mut pool = pool_of(mac_status());
    overlay(
        &mut pool,
        &known(box_reading(), now - Duration::from_secs(5 * 60)),
        now,
    );
    assert_eq!(
        row(&pool, &mirror_name("jasher.work@gmail.com")).priority,
        Some(0.0)
    );
    let mut pool = pool_of(mac_status());
    overlay(&mut pool, &known(box_reading(), now - OWNER_KEEP), now);
    assert!(pool.accounts.iter().all(|a| a.priority.is_none()));
    // Still named, and this pool's own pick stands.
    assert!(pool
        .accounts
        .iter()
        .all(|a| a.owner.as_deref() == Some("Johnnysclawd")));
    assert!(row(&pool, &mirror_name("jonathanashur@gmail.com")).serving);
}

#[test]
fn without_a_known_owner_a_mirrored_row_is_named_by_its_link() {
    let mut pool = pool_of(mac_status());
    overlay(&mut pool, &BTreeMap::new(), Instant::now());
    assert!(pool
        .accounts
        .iter()
        .all(|a| a.owner.as_deref() == Some("box")));
    // No link in the status: no name, but still another pool's.
    let mut status = mac_status();
    status.as_object_mut().unwrap().remove("pools");
    let mut pool = pool_of(status);
    overlay(&mut pool, &BTreeMap::new(), Instant::now());
    assert!(pool.accounts.iter().all(|a| a.linked && a.owner.is_none()));
}

#[test]
fn a_pool_with_accounts_of_its_own_lists_the_owners_after_them_and_keeps_its_routing() {
    let mut status = mac_status();
    let accounts = status["accounts"].as_array_mut().unwrap();
    accounts.insert(0, own("home"));
    accounts.push(own("work"));
    status["currentAccount"] = json!("home");
    status["routing"] = json!({ "mode": "preferred", "preferredAccount": "home" });
    let raw: RawStatus = serde_json::from_value(status).unwrap();
    let config: super::super::RawConfig = serde_json::from_value(json!({
        "accounts": [{ "name": "home", "priority": 1 }, { "name": "work", "priority": 0 }]
    }))
    .unwrap();
    let mut pool = build_pool(raw, &PoolConfig::from_raw(config), NOW);
    overlay(
        &mut pool,
        &known(box_reading(), Instant::now()),
        Instant::now(),
    );
    assert_eq!(
        page_order(&pool),
        vec![
            "work".to_string(),
            "home".into(),
            mirror_name("jasher.work@gmail.com"),
            mirror_name("jonathanashur@gmail.com"),
            mirror_name("eliamarlawoffice"),
            mirror_name("eliamarlaw"),
        ]
    );
    assert_eq!(
        row(&pool, &mirror_name("jasher.work@gmail.com")).priority,
        Some(2.0)
    );
    // This pool's routing is its own.
    assert_eq!(pool.current_account.as_deref(), Some("home"));
    assert!(row(&pool, "home").preferred && row(&pool, "home").serving);
    assert!(!row(&pool, &mirror_name("jasher.work@gmail.com")).serving);
    assert!(mirrors_only(&pool).is_none());
    assert_eq!(mirrors_only(&pool_of(mac_status())).unwrap().key, "box");
}

#[test]
fn an_order_splits_into_this_pools_part_and_each_owners() {
    let mut status = mac_status();
    status["accounts"]
        .as_array_mut()
        .unwrap()
        .insert(0, own("home"));
    let pool = pool_of(status);
    let plan = plan_order(
        &pool,
        &[
            mirror_name("jasher.work@gmail.com"),
            "home".into(),
            mirror_name("eliamarlawoffice"),
            "nobody".into(),
        ],
    );
    assert_eq!(plan.local, names(&["home", "nobody"]));
    assert_eq!(plan.linked.len(), 1);
    assert_eq!(plan.linked[0].0.key, "box");
    assert_eq!(plan.linked[0].0.accounts, names(&BOX));
    assert_eq!(
        plan.linked[0].1,
        names(&["jasher.work@gmail.com", "eliamarlawoffice"])
    );
}

#[test]
fn an_order_shown_in_part_goes_whole_to_the_owner() {
    let owner = OwnerReading::parse(&box_reading());
    assert_eq!(
        owner.order(),
        names(&[
            "jasher.work@gmail.com",
            "jonathanashur@gmail.com",
            "eliamarlawoffice",
            "eliamarlaw"
        ])
    );
    assert!(!owner.ranked());
    // eliamarlaw is paused there and not mirrored: it keeps its place.
    assert_eq!(
        complete_order(
            &names(&[
                "jonathanashur@gmail.com",
                "jasher.work@gmail.com",
                "eliamarlawoffice"
            ]),
            &owner
        ),
        Some(names(&[
            "jonathanashur@gmail.com",
            "jasher.work@gmail.com",
            "eliamarlawoffice",
            "eliamarlaw"
        ]))
    );
    // One it doesn't hold: the accounts changed meanwhile.
    assert_eq!(
        complete_order(&names(&["jasher.work@gmail.com", "gone"]), &owner),
        None
    );
    // An unordered owner lists its preferred account first.
    let mut unordered = owner.clone();
    unordered.apply_order(None);
    unordered.preferred = Some("eliamarlaw".into());
    assert_eq!(unordered.order()[0], "eliamarlaw");
}

#[test]
fn a_new_order_shows_as_the_owners_codeg_writes_it() {
    let mut owner = OwnerReading::parse(&box_reading());
    let order = names(&[
        "eliamarlaw",
        "jonathanashur@gmail.com",
        "jasher.work@gmail.com",
        "eliamarlawoffice",
    ]);
    owner.apply_order(Some(&order));
    assert_eq!(owner.order(), order);
    assert!(owner.ranked());
    // The first one switched on is preferred; the provider keeps its own.
    assert_eq!(owner.preferred.as_deref(), Some("jonathanashur@gmail.com"));
    assert_eq!(owner.routing_mode.as_deref(), Some("preferred"));
    assert_eq!(owner.account("glm").unwrap().priority, Some(5.0));
    owner.apply_order(None);
    assert!(!owner
        .accounts
        .iter()
        .any(|a| !a.provider && a.priority.is_some()));
    assert_eq!(owner.preferred, None);
    assert_eq!(owner.routing_mode.as_deref(), Some("automatic"));
}

#[test]
fn an_owners_reading_skips_what_it_mirrors_itself() {
    let reading = OwnerReading::parse(&json!({
        "accounts": [
            { "name": "a" },
            { "name": "b", "linked": true },
            { "name": mirror_name("c") },
            { "name": 7 }
        ],
        "preferred_account": "b",
        "routing_mode": "preferred"
    }));
    assert_eq!(reading.accounts.len(), 1);
    assert!(reading.holds(&names(&["a"])));
    assert!(!reading.holds(&names(&["a", "b"])));
    assert!(!reading.holds(&[]));
    assert_eq!(reading.preferred, None, "not one of its own");
    assert_eq!(OwnerReading::parse(&Value::Null), OwnerReading::default());
}

// ─── Finding the owner and talking to it ─────────────────────────────────

fn server(id: i32, name: &str, base_url: &str) -> Server {
    Server {
        id,
        name: name.into(),
        base_url: base_url.into(),
        token: FAKE_TOKEN.into(),
        headers: Default::default(),
    }
}

fn reply(status: u16, body: Value) -> Result<Reply, String> {
    Ok(Reply {
        status,
        body: serde_json::to_vec(&body).unwrap(),
    })
}

type Calls = Arc<StdMutex<Vec<(i32, &'static str)>>>;

/// A stand-in for the saved servers' APIs: `answer(server id, command)`.
fn fake(
    calls: &Calls,
    answer: impl Fn(i32, &str) -> Result<Reply, String> + Send + Sync + 'static,
) -> impl Fn(Server, &'static str, Value, Duration) -> std::future::Ready<Result<Reply, String>> {
    let calls = calls.clone();
    move |server: Server, command: &'static str, _body: Value, _timeout: Duration| {
        calls.lock().unwrap().push((server.id, command));
        std::future::ready(answer(server.id, command))
    }
}

fn group(key: &str, host: Option<&str>) -> Group {
    Group {
        key: key.into(),
        label: "box".into(),
        host: host.map(str::to_string),
        accounts: names(&BOX),
    }
}

#[tokio::test]
async fn the_owner_is_the_saved_server_whose_pool_holds_the_links_accounts() {
    let calls = Calls::default();
    let send = fake(&calls, |id, _| match id {
        // Another server with a pool of its own.
        1 => reply(200, json!({ "accounts": [{ "name": "other" }] })),
        _ => reply(200, box_reading()),
    });
    let servers = [
        server(1, "Laptop", "http://laptop:3080"),
        server(2, "Johnnysclawd", "http://box.tailnet:3080"),
    ];
    let group = group("test-find-owner", Some("127.0.0.1"));
    let (found, reading) = find_owner(&group, &servers, Duration::ZERO, &send)
        .await
        .unwrap();
    assert_eq!(found.name, "Johnnysclawd");
    assert!(reading.holds(&names(&BOX)));
    assert_eq!(
        *calls.lock().unwrap(),
        vec![(1, READING_COMMAND), (2, READING_COMMAND)]
    );
    // Kept: a recent enough reading isn't asked again, and the one found
    // is asked first from then on.
    calls.lock().unwrap().clear();
    find_owner(&group, &servers, Duration::from_secs(60), &send)
        .await
        .unwrap();
    assert!(calls.lock().unwrap().is_empty());
    find_owner(&group, &servers, Duration::ZERO, &send)
        .await
        .unwrap();
    assert_eq!(*calls.lock().unwrap(), vec![(2, READING_COMMAND)]);
    let kept = owners().get("test-find-owner").cloned().unwrap();
    assert_eq!(kept.server.unwrap().name, "Johnnysclawd");
}

#[tokio::test]
async fn the_links_own_host_is_asked_first_but_never_a_loopback_one() {
    let calls = Calls::default();
    let send = fake(&calls, |_, _| reply(200, box_reading()));
    let servers = [
        server(1, "Laptop", "http://laptop:3080"),
        server(2, "Johnnysclawd", "http://Box.Tailnet:3080/"),
    ];
    let (found, _) = find_owner(
        &group("test-host-first", Some("box.tailnet")),
        &servers,
        Duration::ZERO,
        &send,
    )
    .await
    .unwrap();
    assert_eq!(found.name, "Johnnysclawd");
    let (found, _) = find_owner(
        &group("test-loopback", Some("127.0.0.1")),
        &[
            server(1, "Laptop", "http://127.0.0.1:3080"),
            server(2, "Box", "http://box:3080"),
        ],
        Duration::ZERO,
        &send,
    )
    .await
    .unwrap();
    assert_eq!(found.name, "Laptop", "listed first; loopback says nothing");
}

#[tokio::test]
async fn an_older_owner_is_read_through_its_full_report() {
    let calls = Calls::default();
    let send = fake(&calls, |_, command| match command {
        READING_COMMAND => reply(
            501,
            json!({ "code": "not_implemented", "message": "API endpoint 'x' is not available" }),
        ),
        _ => reply(200, json!({ "snapshots": [], "pool": box_reading() })),
    });
    let servers = [server(2, "Johnnysclawd", "http://box:3080")];
    let (_, reading) = find_owner(&group("test-older", None), &servers, Duration::ZERO, &send)
        .await
        .unwrap();
    assert_eq!(reading.order()[0], "jasher.work@gmail.com");
    assert_eq!(
        *calls.lock().unwrap(),
        vec![(2, READING_COMMAND), (2, LEGACY_READING_COMMAND)]
    );
}

#[tokio::test]
async fn an_owner_that_doesnt_answer_is_named_and_none_found_says_so() {
    let calls = Calls::default();
    let down = fake(&calls, |_, _| Err("unreachable".into()));
    let servers = [server(2, "Johnnysclawd", "http://box:3080")];
    let error = find_owner(&group("test-down", None), &servers, Duration::ZERO, &down)
        .await
        .unwrap_err()
        .into_app_error();
    assert!(matches!(error.code, AppErrorCode::NetworkError));
    assert_eq!(
        error.message,
        "Johnnysclawd isn't answering, so the change can't reach the pool that holds these \
         accounts. Try again once it's back."
    );
    assert_eq!(error.i18n_key.as_deref(), Some(I18N_UNREACHABLE));
    assert_eq!(
        error.i18n_params.unwrap()["owner"],
        "Johnnysclawd".to_string()
    );

    let none = find_owner(&group("test-none", None), &[], Duration::ZERO, &down)
        .await
        .unwrap_err()
        .into_app_error();
    assert_eq!(none.i18n_key.as_deref(), Some(I18N_UNKNOWN));
    let elsewhere = fake(&calls, |_, _| {
        reply(200, json!({ "accounts": [{ "name": "x" }] }))
    });
    let none = find_owner(
        &group("test-none-2", None),
        &servers,
        Duration::ZERO,
        &elsewhere,
    )
    .await
    .unwrap_err()
    .into_app_error();
    assert_eq!(none.i18n_key.as_deref(), Some(I18N_UNKNOWN));
}

#[test]
fn a_servers_answers_are_read_as_codeg_words_them() {
    let s = server(2, "Johnnysclawd", "http://box:3080");
    assert_eq!(
        classify(&s, reply(200, json!({ "ok": 1 }))).unwrap(),
        br#"{"ok":1}"#
    );
    let error = |result: Result<Vec<u8>, OwnerError>| result.unwrap_err().into_app_error();
    let token = error(classify(&s, reply(401, json!({ "error": "unauthorized" }))));
    assert_eq!(token.i18n_key.as_deref(), Some(I18N_UNAUTHORIZED));
    assert!(token
        .message
        .starts_with("Johnnysclawd didn't accept the token"));
    let old = error(classify(
        &s,
        reply(501, json!({ "code": "not_implemented", "message": "x" })),
    ));
    assert_eq!(old.i18n_key.as_deref(), Some(I18N_OUTDATED));
    // The owner's own refusal comes through in its words.
    let refused = error(classify(
        &s,
        reply(
            400,
            json!({
                "code": "invalid_input",
                "message": "The pool's accounts changed while you were ordering them. Try again.",
                "detail": "ignored"
            }),
        ),
    ));
    assert!(matches!(refused.code, AppErrorCode::InvalidInput));
    assert_eq!(
        refused.message,
        "The pool's accounts changed while you were ordering them. Try again."
    );
    let soon = error(classify(
        &s,
        reply(
            400,
            json!({
                "code": "some_new_code", "message": "This account was just checked.",
                "i18n_key": "pool.resets.error.tooSoon", "i18n_params": { "reason": "too_soon" }
            }),
        ),
    ));
    assert!(matches!(soon.code, AppErrorCode::TaskExecutionFailed));
    assert_eq!(soon.i18n_key.as_deref(), Some("pool.resets.error.tooSoon"));
    let missing = error(classify(&s, reply(404, json!("not here"))));
    assert_eq!(missing.i18n_key.as_deref(), Some(I18N_OUTDATED));
    let gone = error(classify(
        &s,
        reply(
            404,
            json!({ "code": "not_found", "message": "No such account." }),
        ),
    ));
    assert_eq!(gone.message, "No such account.");
    // A tunnel in front that couldn't reach codeg.
    let tunnel = error(classify(&s, reply(502, json!("bad gateway"))));
    assert_eq!(tunnel.i18n_key.as_deref(), Some(I18N_UNREACHABLE));
}

#[test]
fn a_change_reads_how_the_owners_pool_applies_it() {
    assert_eq!(
        parse_change(br#"{"applied":"restarting"}"#).applied,
        PoolApply::Restarting
    );
    assert_eq!(
        parse_change(br#"{"applied":"needs_restart"}"#).applied,
        PoolApply::NeedsRestart
    );
    assert_eq!(
        parse_change(br#"{"applied":"live"}"#).applied,
        PoolApply::Live
    );
    assert_eq!(parse_change(b"garbage").applied, PoolApply::Live);
    assert!(
        PoolApply::Live < PoolApply::Restarting && PoolApply::Restarting < PoolApply::NeedsRestart
    );
}

#[test]
fn what_only_the_owners_machine_does_is_refused_naming_it() {
    let error = owned_elsewhere(Some("Johnnysclawd"));
    assert_eq!(
        error.message,
        "This account belongs to Johnnysclawd's pool; change it there."
    );
    assert_eq!(error.i18n_key.as_deref(), Some(I18N_OWNED));
    let unnamed = owned_elsewhere(Some(""));
    assert_eq!(unnamed.i18n_key.as_deref(), Some(I18N_OWNED_UNNAMED));
    assert_eq!(changed_meanwhile().i18n_key.as_deref(), Some(I18N_CHANGED));
}

#[test]
fn a_saved_servers_token_stays_out_of_its_debug() {
    let text = format!("{:?}", server(2, "Johnnysclawd", "http://box:3080"));
    assert!(text.contains("Johnnysclawd"));
    assert!(!text.contains(FAKE_TOKEN), "{text}");
}

#[test]
fn mirror_names_and_hosts() {
    assert_eq!(remote_name(&mirror_name("a@b.c")), "a@b.c");
    assert_eq!(remote_name("plain"), "plain");
    assert_eq!(host_of("http://[::1]:3457").as_deref(), Some("::1"));
    assert!(is_loopback("::1") && is_loopback("localhost") && is_loopback("127.0.0.1"));
    assert!(!is_loopback("box.tailnet"));
    assert_eq!(host_of("not a url"), None);
}
