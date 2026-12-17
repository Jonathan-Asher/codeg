//! Accounts another machine's pool holds, and the codeg next to that pool.
//!
//! maxpool can link to another machine's pool (`pools` in its config) and
//! lists that pool's accounts among its own rows, named `<name> ☁` (`remote`
//! in its status, with the links and their accounts under `pools`). Such a
//! row carries the other pool's usage but nothing else of it: a request this
//! pool hands to the linked one is routed by THAT pool's order (a pool
//! linked with its legacy key drops the account pin the request carries), so
//! an order of mirrored rows kept here decides nothing. The order, and every
//! other setting of those accounts, belong to the pool that holds them: one
//! shared order, kept where the accounts are.
//!
//! So codeg treats the mirrored rows as that pool's:
//!
//! * **What the page shows.** Each mirrored row takes its place in the
//!   owning pool's order (its `priority` there), and the rows come in the
//!   owner's list order. When every Claude row here is one linked pool's,
//!   the reading also takes that pool's routing: the account it prefers and
//!   the one it serves from. Read from the owner's codeg every
//!   [`OWNER_MAX_AGE`] off the reading's own path ([`refresh_if_due`]); the
//!   last order stays on show for [`OWNER_KEEP`] while the owner doesn't
//!   answer.
//! * **Changes.** Reordering, pausing or resuming, a reserve, the preferred
//!   account and a recheck are sent to the owner's codeg through its own
//!   API (`usage_pool_set_order`, …) with the names the owner knows the
//!   accounts by, so they land in the pool that holds them. An order this
//!   machine shows only part of (the owner's paused accounts aren't
//!   mirrored) goes with the rest put back where they stood.
//! * **What only the owner's machine does** — signing an account in,
//!   renaming, removing it, using one of its resets — is refused with a line
//!   naming the owner ([`refuse_if_linked`]).
//!
//! **Finding the owner.** It is one of the remote servers saved here (the
//! desktop's `remote_workspace_connection`): the one found before while it
//! still holds the accounts, else one whose address is the link's host, else
//! the first whose own pool holds every account the link lists. A link
//! usually runs through a tunnel on loopback, so the host rarely decides.
//! The owner's reading comes from its `usage_pool_reading` (the full
//! `get_plan_usage` report from a codeg too old to have it).
//!
//! **Secrets.** A saved server's token goes only in the `Authorization`
//! header of a request to that server's own address, with no redirect
//! followed. Nothing here logs it or hands it to a client; [`Server`]'s
//! `Debug` leaves it out.

use std::collections::BTreeMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use sea_orm::DatabaseConnection;
use serde::Deserialize;
use serde_json::{json, Value};

use super::manage::{PoolApply, PoolChange};
use super::{clean_label, clean_word, lenient, lenient_list, PlanUsagePool, PREFERRED_ROUTING};
use crate::app_error::{AppCommandError, AppErrorCode};

/// How maxpool names a row it mirrors from a linked pool: the account's name
/// there, then this.
pub(crate) const MIRROR_SUFFIX: &str = " \u{2601}";

/// An owner's reading is asked for again after this long.
const OWNER_MAX_AGE: Duration = Duration::from_secs(30);
/// An owner that stopped answering keeps its last order on show this long.
const OWNER_KEEP: Duration = Duration::from_secs(10 * 60);
/// A change asks the owner for a reading at most this old (it needs the
/// owner's accounts as they are).
const CHANGE_FRESH: Duration = Duration::from_secs(5);
/// The owner's codeg re-reads its pool right after a change and again this
/// long after it: then this machine asks once more.
const SETTLE: Duration = Duration::from_secs(17);

const READ_TIMEOUT: Duration = Duration::from_secs(8);
const CHANGE_TIMEOUT: Duration = Duration::from_secs(30);
/// The owner's own recheck waits up to 40 s for the pool.
const RECHECK_TIMEOUT: Duration = Duration::from_secs(50);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

const REPLY_MAX_BYTES: usize = 4 * 1024 * 1024;
const MESSAGE_MAX_CHARS: usize = 400;
const MAX_LINKS: usize = 8;
const MAX_SERVERS: usize = 16;

/// The owner's light reading of its pool, and the full report a codeg too
/// old to have it answers instead.
const READING_COMMAND: &str = "usage_pool_reading";
const LEGACY_READING_COMMAND: &str = "get_plan_usage";

/// i18n keys (under `PlanUsage`) of the errors below.
const I18N_OWNED: &str = "pool.manage.ownedElsewhere";
const I18N_OWNED_UNNAMED: &str = "pool.manage.ownedElsewhereUnnamed";
const I18N_UNREACHABLE: &str = "pool.manage.error.ownerUnreachable";
const I18N_UNKNOWN: &str = "pool.manage.error.ownerUnknown";
const I18N_UNAUTHORIZED: &str = "pool.manage.error.ownerToken";
const I18N_OUTDATED: &str = "pool.manage.error.ownerOutdated";
const I18N_CHANGED: &str = "pool.manage.error.changedMeanwhile";

// ─── The links, as this pool's status lists them ────────────────────────

/// A pool this one links to: its name, the host of its address (only the
/// host: no port, path or credentials are kept) and the accounts it holds,
/// by their names there.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Link {
    pub name: String,
    pub host: Option<String>,
    pub accounts: Vec<String>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct RawLink {
    #[serde(deserialize_with = "lenient")]
    name: Option<String>,
    #[serde(deserialize_with = "lenient")]
    url: Option<String>,
    #[serde(deserialize_with = "lenient_list")]
    accounts: Vec<RawLinkAccount>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct RawLinkAccount {
    #[serde(deserialize_with = "lenient")]
    name: Option<String>,
}

pub(super) fn links_from(raw: Vec<RawLink>) -> Vec<Link> {
    raw.into_iter()
        .filter_map(|link| {
            Some(Link {
                name: clean_label(link.name)?,
                host: link.url.as_deref().and_then(host_of),
                accounts: link
                    .accounts
                    .into_iter()
                    .filter_map(|a| clean_label(a.name))
                    .take(super::MAX_ACCOUNTS)
                    .collect(),
            })
        })
        .take(MAX_LINKS)
        .collect()
}

fn host_of(url: &str) -> Option<String> {
    let url = url::Url::parse(url.trim()).ok()?;
    let host = url
        .host_str()?
        .trim_matches(['[', ']'])
        .to_ascii_lowercase();
    (!host.is_empty()).then_some(host)
}

fn is_loopback(host: &str) -> bool {
    host == "localhost"
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// The name a mirrored row's account has in the pool that holds it.
pub(crate) fn remote_name(mirror: &str) -> &str {
    mirror.strip_suffix(MIRROR_SUFFIX).unwrap_or(mirror)
}

fn mirror_name(remote: &str) -> String {
    format!("{remote}{MIRROR_SUFFIX}")
}

fn link_for<'a>(links: &'a [Link], mirror: &str) -> Option<&'a Link> {
    let remote = remote_name(mirror);
    links
        .iter()
        .find(|link| link.accounts.iter().any(|name| name == remote))
}

/// The key a mirrored row's owner is kept under: its link's name, or `""`
/// when the status names no link for it.
fn key_of(links: &[Link], mirror: &str) -> String {
    link_for(links, mirror)
        .map(|link| link.name.clone())
        .unwrap_or_default()
}

/// One linked pool whose accounts show here.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Group {
    key: String,
    /// The link's name; empty when unknown.
    label: String,
    host: Option<String>,
    /// Every account the link lists, by its name there (the rows here when
    /// it lists none): what the owner's pool must hold.
    accounts: Vec<String>,
}

/// The group of the mirrored row `mirror`.
fn group_of(pool: &PlanUsagePool, mirror: &str) -> Group {
    match link_for(&pool.links, mirror).filter(|link| !link.accounts.is_empty()) {
        Some(link) => Group {
            key: link.name.clone(),
            label: link.name.clone(),
            host: link.host.clone(),
            accounts: link.accounts.clone(),
        },
        None => {
            let key = key_of(&pool.links, mirror);
            Group {
                accounts: pool
                    .accounts
                    .iter()
                    .filter(|a| a.linked && key_of(&pool.links, &a.name) == key)
                    .map(|a| remote_name(&a.name).to_string())
                    .collect(),
                label: key.clone(),
                key,
                host: None,
            }
        }
    }
}

/// Every linked pool with a row here.
fn groups(pool: &PlanUsagePool) -> Vec<Group> {
    let mut groups: Vec<Group> = Vec::new();
    for account in pool.accounts.iter().filter(|a| a.linked) {
        let key = key_of(&pool.links, &account.name);
        if !groups.iter().any(|g| g.key == key) {
            groups.push(group_of(pool, &account.name));
        }
    }
    groups
}

/// The one linked pool every Claude row here belongs to, if that is what
/// this pool is: then the routing shown and set is that pool's.
pub(super) fn mirrors_only(pool: &PlanUsagePool) -> Option<Group> {
    let mut claude = pool.accounts.iter().filter(|a| !a.provider);
    let first = claude.next()?;
    let key = key_of(&pool.links, &first.name);
    (first.linked && claude.all(|a| a.linked && key_of(&pool.links, &a.name) == key))
        .then(|| group_of(pool, &first.name))
}

// ─── The owner's reading ────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq)]
pub(super) struct OwnerAccount {
    name: String,
    priority: Option<f64>,
    enabled: bool,
    provider: bool,
}

/// What the owner's codeg reads of its own pool: its own accounts (none it
/// mirrors itself), in its list's order, and its routing.
#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct OwnerReading {
    accounts: Vec<OwnerAccount>,
    routing_mode: Option<String>,
    preferred: Option<String>,
    serving: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct RawOwnerPool {
    #[serde(deserialize_with = "lenient_list")]
    accounts: Vec<RawOwnerAccount>,
    #[serde(deserialize_with = "lenient")]
    routing_mode: Option<String>,
    #[serde(deserialize_with = "lenient")]
    preferred_account: Option<String>,
    #[serde(deserialize_with = "lenient")]
    current_account: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct RawOwnerAccount {
    #[serde(deserialize_with = "lenient")]
    name: Option<String>,
    #[serde(deserialize_with = "lenient")]
    priority: Option<f64>,
    #[serde(deserialize_with = "lenient")]
    enabled: Option<bool>,
    #[serde(deserialize_with = "lenient")]
    provider: Option<bool>,
    #[serde(deserialize_with = "lenient")]
    linked: Option<bool>,
}

fn rank(priority: Option<f64>) -> f64 {
    priority.filter(|p| p.is_finite()).unwrap_or(f64::INFINITY)
}

impl OwnerReading {
    /// From a serialized pool reading (`null`: no pool there).
    fn parse(value: &Value) -> Self {
        let Ok(raw) = serde_json::from_value::<RawOwnerPool>(value.clone()) else {
            return Self::default();
        };
        let accounts: Vec<OwnerAccount> = raw
            .accounts
            .into_iter()
            .filter_map(|a| {
                let name = clean_label(a.name)?;
                let mirrored = a.linked == Some(true) || name.ends_with(MIRROR_SUFFIX);
                (!mirrored).then(|| OwnerAccount {
                    name,
                    priority: a.priority.filter(|p| p.is_finite()),
                    enabled: a.enabled.unwrap_or(true),
                    provider: a.provider.unwrap_or(false),
                })
            })
            .take(super::MAX_ACCOUNTS)
            .collect();
        let own = |name: Option<String>| {
            clean_label(name).filter(|n| accounts.iter().any(|a| &a.name == n))
        };
        Self {
            preferred: own(raw.preferred_account),
            serving: own(raw.current_account),
            routing_mode: clean_word(raw.routing_mode),
            accounts,
        }
    }

    fn account(&self, name: &str) -> Option<&OwnerAccount> {
        self.accounts.iter().find(|a| a.name == name)
    }

    /// Its pool holds every one of `names` itself.
    fn holds(&self, names: &[String]) -> bool {
        !names.is_empty() && names.iter().all(|name| self.account(name).is_some())
    }

    /// Its Claude accounts first to last, as its own page lists them: by
    /// place in the order, else its preferred account first; then its list.
    fn order(&self) -> Vec<String> {
        let mut claude: Vec<(usize, &OwnerAccount)> = self
            .accounts
            .iter()
            .filter(|a| !a.provider)
            .enumerate()
            .collect();
        if claude.iter().any(|(_, a)| a.priority.is_some()) {
            claude.sort_by(|(i, a), (j, b)| {
                rank(a.priority).total_cmp(&rank(b.priority)).then(i.cmp(j))
            });
        } else if let Some(preferred) = self.preferred.as_deref() {
            claude.sort_by_key(|(i, a)| (a.name != preferred, *i));
        }
        claude.into_iter().map(|(_, a)| a.name.clone()).collect()
    }

    /// Every Claude account has a place in its order.
    fn ranked(&self) -> bool {
        self.accounts
            .iter()
            .filter(|a| !a.provider)
            .all(|a| a.priority.is_some())
    }

    /// What its codeg writes for `order` (`None` clears it): each listed
    /// account's place, and the first switched-on one preferred.
    fn apply_order(&mut self, order: Option<&[String]>) {
        match order {
            None => {
                for account in self.accounts.iter_mut().filter(|a| !a.provider) {
                    account.priority = None;
                }
                self.routing_mode = Some("automatic".to_string());
                self.preferred = None;
            }
            Some(order) => {
                for account in self.accounts.iter_mut().filter(|a| !a.provider) {
                    account.priority = order
                        .iter()
                        .position(|name| *name == account.name)
                        .map(|index| index as f64);
                }
                self.preferred = order
                    .iter()
                    .find(|name| self.account(name).is_some_and(|a| a.enabled))
                    .cloned();
                self.routing_mode = Some(if self.preferred.is_some() {
                    PREFERRED_ROUTING.to_string()
                } else {
                    "automatic".to_string()
                });
            }
        }
    }
}

/// `requested` (the owner's Claude accounts shown here, first to last) with
/// those not shown here put back where they stand in the owner's order, so
/// the owner gets every one of its accounts once. `None` when it names one
/// the owner doesn't hold (any more).
fn complete_order(requested: &[String], owner: &OwnerReading) -> Option<Vec<String>> {
    let order = owner.order();
    if requested.iter().any(|name| !order.contains(name)) {
        return None;
    }
    let mut full = requested.to_vec();
    for (index, name) in order.iter().enumerate() {
        if !full.contains(name) {
            full.insert(index.min(full.len()), name.clone());
        }
    }
    Some(full)
}

// ─── Laying the owners' order over the reading ──────────────────────────

/// What is known of one linked pool's owner.
#[derive(Debug, Clone, Default)]
struct Entry {
    /// The saved server found next to the pool.
    server: Option<ServerRef>,
    reading: Option<OwnerReading>,
    /// When `reading` came.
    read_at: Option<Instant>,
    /// When the owner was last asked; `None` asks at the next reading.
    asked_at: Option<Instant>,
}

#[derive(Debug, Clone, PartialEq)]
struct ServerRef {
    id: i32,
    name: String,
}

static OWNERS: Mutex<BTreeMap<String, Entry>> = Mutex::new(BTreeMap::new());
/// One background ask of the owners at a time.
static ASKING: AtomicBool = AtomicBool::new(false);
static DB: OnceLock<DatabaseConnection> = OnceLock::new();

fn owners() -> MutexGuard<'static, BTreeMap<String, Entry>> {
    OWNERS.lock().unwrap_or_else(|e| e.into_inner())
}

pub(super) fn set_database(db: DatabaseConnection) {
    let _ = DB.set(db);
}

/// Mark the reading's mirrored rows with their owner and lay each owner's
/// order (and, when the pool is all one owner's, its routing) over them.
pub(super) fn attach(pool: &mut PlanUsagePool) {
    if !pool.accounts.iter().any(|a| a.linked) {
        return;
    }
    let known = owners().clone();
    overlay(pool, &known, Instant::now());
}

fn overlay(pool: &mut PlanUsagePool, known: &BTreeMap<String, Entry>, now: Instant) {
    let links = pool.links.clone();
    // An owner's last reading, while it may still be shown.
    let usable = |key: &str| {
        known
            .get(key)
            .filter(|e| {
                e.read_at
                    .is_some_and(|at| now.saturating_duration_since(at) < OWNER_KEEP)
            })
            .and_then(|e| e.reading.as_ref())
    };
    // This pool's own ranked accounts go first, each owner's after them.
    let offset = pool
        .accounts
        .iter()
        .filter(|a| !a.linked && !a.provider)
        .filter_map(|a| a.priority)
        .fold(None, |top: Option<f64>, p| {
            Some(top.map_or(p, |t| t.max(p)))
        })
        .map_or(0.0, |top| top.floor() + 1.0);
    for account in pool.accounts.iter_mut().filter(|a| a.linked) {
        let key = key_of(&links, &account.name);
        account.owner = known
            .get(&key)
            .and_then(|e| e.server.as_ref())
            .map(|s| s.name.clone())
            .or_else(|| (!key.is_empty()).then(|| key.clone()));
        account.priority = usable(&key)
            .and_then(|r| r.account(remote_name(&account.name)))
            .and_then(|a| a.priority)
            .map(|p| p + offset);
    }

    // Each owner's rows in its own list order, in the places they hold.
    let mut keys: Vec<String> = Vec::new();
    for account in pool.accounts.iter().filter(|a| a.linked) {
        let key = key_of(&links, &account.name);
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    for key in &keys {
        let Some(reading) = usable(key) else {
            continue;
        };
        let slots: Vec<usize> = pool
            .accounts
            .iter()
            .enumerate()
            .filter(|(_, a)| a.linked && key_of(&links, &a.name) == *key)
            .map(|(index, _)| index)
            .collect();
        let mut rows: Vec<_> = slots.iter().map(|&i| pool.accounts[i].clone()).collect();
        rows.sort_by_key(|row| {
            reading
                .accounts
                .iter()
                .position(|a| a.name == remote_name(&row.name))
                .unwrap_or(usize::MAX)
        });
        for (slot, row) in slots.into_iter().zip(rows) {
            pool.accounts[slot] = row;
        }
    }

    // A pool that is all one owner's accounts routes as that pool does: its
    // preferred account, and the one it serves from (this pool's own pick
    // among the mirrored rows is overruled there).
    let Some(group) = mirrors_only(pool) else {
        return;
    };
    let Some(reading) = usable(&group.key) else {
        return;
    };
    let row_of = |remote: &str| {
        pool.accounts
            .iter()
            .find(|a| a.linked && remote_name(&a.name) == remote)
            .map(|a| a.name.clone())
    };
    let preferred = reading.preferred.as_deref().and_then(row_of);
    let serves_mirror = pool
        .current_account
        .as_deref()
        .is_none_or(|current| pool.accounts.iter().any(|a| a.name == current && a.linked));
    let serving = reading
        .serving
        .as_deref()
        .and_then(row_of)
        .filter(|_| serves_mirror);
    pool.routing_mode = reading.routing_mode.clone();
    pool.preferred_account = preferred.clone();
    if serving.is_some() {
        pool.current_account = serving.clone();
    }
    for account in pool.accounts.iter_mut().filter(|a| a.linked) {
        account.preferred = preferred.as_deref() == Some(account.name.as_str());
        if let Some(serving) = &serving {
            account.serving = *serving == account.name;
        }
    }
}

/// Ask the owners of the reading's mirrored rows again when due, off the
/// caller's path; the held reading is laid over again once they answered.
pub(super) fn refresh_if_due(pool: &PlanUsagePool) {
    let groups = groups(pool);
    if groups.is_empty() || DB.get().is_none() {
        return;
    }
    let due = {
        let known = owners();
        groups.iter().any(|g| {
            known
                .get(&g.key)
                .and_then(|e| e.asked_at)
                .is_none_or(|at| at.elapsed() >= OWNER_MAX_AGE)
        })
    };
    if !due || ASKING.swap(true, Ordering::AcqRel) {
        return;
    }
    tokio::spawn(async move {
        let servers = saved_servers().await;
        for group in &groups {
            let _ = find_owner(group, &servers, Duration::ZERO, &http_send).await;
        }
        ASKING.store(false, Ordering::Release);
        super::reapply_owners();
    });
}

// ─── The saved servers ──────────────────────────────────────────────────

/// A codeg server saved here (a remote connection). Its token never shows
/// in `Debug`.
#[derive(Clone)]
pub(super) struct Server {
    id: i32,
    name: String,
    base_url: String,
    token: String,
    headers: reqwest::header::HeaderMap,
}

impl std::fmt::Debug for Server {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Server")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("base_url", &self.base_url)
            .finish_non_exhaustive()
    }
}

impl Server {
    fn host(&self) -> Option<String> {
        host_of(&self.base_url)
    }

    fn reference(&self) -> ServerRef {
        ServerRef {
            id: self.id,
            name: self.name.clone(),
        }
    }
}

async fn saved_servers() -> Vec<Server> {
    use crate::models::ToHeaderMap;
    let Some(db) = DB.get() else {
        return Vec::new();
    };
    match crate::db::service::remote_workspace_connection_service::list(db).await {
        Ok(rows) => rows
            .into_iter()
            .filter(|row| !row.token.trim().is_empty() && !row.base_url.trim().is_empty())
            .take(MAX_SERVERS)
            .map(|row| Server {
                id: row.id,
                name: row.name.trim().to_string(),
                base_url: row.base_url.trim().trim_end_matches('/').to_string(),
                token: row.token.trim().to_string(),
                headers: row.headers.to_header_map(),
            })
            .collect(),
        Err(e) => {
            tracing::warn!("[usage-pool] could not read the saved servers: {e}");
            Vec::new()
        }
    }
}

// ─── Talking to a server ────────────────────────────────────────────────

/// One answer from a server: its status and body.
#[derive(Debug, Clone)]
pub(super) struct Reply {
    status: u16,
    body: Vec<u8>,
}

/// No redirect is followed, so the token goes nowhere but the saved
/// address.
static CLIENT: LazyLock<Option<reqwest::Client>> = LazyLock::new(|| {
    reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()
});

/// POST `command` to the server's API; its answer, or why there was none.
async fn http_send(
    server: Server,
    command: &'static str,
    body: Value,
    timeout: Duration,
) -> Result<Reply, String> {
    let client = CLIENT.as_ref().ok_or("no HTTP client")?;
    let mut response = client
        .post(format!("{}/api/{command}", server.base_url))
        .bearer_auth(&server.token)
        .headers(server.headers.clone())
        .json(&body)
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| {
            (if e.is_timeout() {
                "timeout"
            } else {
                "unreachable"
            })
            .to_string()
        })?;
    let status = response.status().as_u16();
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "unreadable".to_string())?
    {
        if bytes.len() + chunk.len() > REPLY_MAX_BYTES {
            return Err("answer too large".to_string());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(Reply {
        status,
        body: bytes,
    })
}

/// Why the owner couldn't be asked, or what it said instead.
#[derive(Debug, Clone)]
enum OwnerError {
    /// No saved server holds these accounts.
    Unknown,
    /// The server gave no answer.
    Unreachable(String),
    /// It didn't accept the token saved for it.
    Unauthorized(String),
    /// Its codeg has no such route.
    Outdated(String),
    /// Its codeg refused the change, in its own words.
    Refused(AppCommandError),
}

impl OwnerError {
    fn into_app_error(self) -> AppCommandError {
        let named = |key: &str, owner: &str| BTreeMap::from([(key.to_string(), owner.to_string())]);
        match self {
            OwnerError::Unknown => AppCommandError::not_found(
                "None of the codeg servers saved here holds the pool these accounts belong to. \
                 Change them on the machine that runs that pool.",
            )
            .with_i18n(I18N_UNKNOWN, BTreeMap::new()),
            OwnerError::Unreachable(owner) => AppCommandError::network(format!(
                "{owner} isn't answering, so the change can't reach the pool that holds these \
                 accounts. Try again once it's back."
            ))
            .with_i18n(I18N_UNREACHABLE, named("owner", &owner)),
            OwnerError::Unauthorized(owner) => AppCommandError::permission_denied(format!(
                "{owner} didn't accept the token saved here for it. Update that server's \
                 connection, then try again."
            ))
            .with_i18n(I18N_UNAUTHORIZED, named("owner", &owner)),
            OwnerError::Outdated(owner) => AppCommandError::dependency_missing(format!(
                "{owner} runs an older codeg that can't take this change. Update it, or make \
                 the change there."
            ))
            .with_i18n(I18N_OUTDATED, named("owner", &owner)),
            OwnerError::Refused(error) => error,
        }
    }
}

/// The parts of a codeg error read back; anything else is dropped.
#[derive(Default, Deserialize)]
#[serde(default)]
struct RawError {
    #[serde(deserialize_with = "lenient")]
    code: Option<String>,
    #[serde(deserialize_with = "lenient")]
    message: Option<String>,
    #[serde(deserialize_with = "lenient")]
    i18n_key: Option<String>,
    #[serde(deserialize_with = "lenient")]
    i18n_params: Option<BTreeMap<String, String>>,
}

fn short(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_control())
        .take(MESSAGE_MAX_CHARS)
        .collect::<String>()
        .trim()
        .to_string()
}

/// The owner's own error, as codeg words errors.
fn owner_error(body: &[u8]) -> Option<AppCommandError> {
    let raw = serde_json::from_slice::<RawError>(body).ok()?;
    let message = short(raw.message.as_deref()?);
    if message.is_empty() {
        return None;
    }
    let code = raw
        .code
        .and_then(|c| serde_json::from_value::<AppErrorCode>(Value::String(c)).ok())
        .unwrap_or(AppErrorCode::TaskExecutionFailed);
    let mut error = AppCommandError::new(code, message);
    if let Some(key) = raw.i18n_key.filter(|k| {
        k.len() <= 80
            && k.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_')
    }) {
        let params = raw
            .i18n_params
            .unwrap_or_default()
            .into_iter()
            .take(8)
            .map(|(k, v)| (short(&k), short(&v)))
            .collect();
        error = error.with_i18n(key, params);
    }
    Some(error)
}

fn classify(server: &Server, reply: Result<Reply, String>) -> Result<Vec<u8>, OwnerError> {
    let reply = reply.map_err(|_| OwnerError::Unreachable(server.name.clone()))?;
    match reply.status {
        200..=299 => Ok(reply.body),
        401 => Err(OwnerError::Unauthorized(server.name.clone())),
        // codeg's answer to an API it doesn't have.
        405 | 501 => Err(OwnerError::Outdated(server.name.clone())),
        status => match owner_error(&reply.body) {
            Some(error) => Err(OwnerError::Refused(error)),
            None if status == 404 => Err(OwnerError::Outdated(server.name.clone())),
            // A tunnel or proxy in front that couldn't reach codeg.
            None if status >= 500 => Err(OwnerError::Unreachable(server.name.clone())),
            None => Err(OwnerError::Refused(AppCommandError::task_execution_failed(
                format!("{} answered HTTP {status}.", server.name),
            ))),
        },
    }
}

async fn fetch_reading<F, Fut>(server: &Server, send: &F) -> Result<OwnerReading, OwnerError>
where
    F: Fn(Server, &'static str, Value, Duration) -> Fut,
    Fut: Future<Output = Result<Reply, String>>,
{
    let light = send(server.clone(), READING_COMMAND, json!({}), READ_TIMEOUT).await;
    let pool = match classify(server, light) {
        Ok(body) => serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null),
        Err(OwnerError::Outdated(_)) => {
            let full = send(
                server.clone(),
                LEGACY_READING_COMMAND,
                json!({}),
                READ_TIMEOUT,
            )
            .await;
            let body = classify(server, full)?;
            serde_json::from_slice::<Value>(&body)
                .ok()
                .and_then(|report| report.get("pool").cloned())
                .unwrap_or(Value::Null)
        }
        Err(error) => return Err(error),
    };
    Ok(OwnerReading::parse(&pool))
}

// ─── Finding the owner ──────────────────────────────────────────────────

/// The saved server next to `group`'s pool, and its reading at most
/// `max_age` old: the one found before while it still holds the accounts,
/// else one at the link's host, else the first that holds them. What is
/// found is kept for the reading.
async fn find_owner<F, Fut>(
    group: &Group,
    servers: &[Server],
    max_age: Duration,
    send: &F,
) -> Result<(Server, OwnerReading), OwnerError>
where
    F: Fn(Server, &'static str, Value, Duration) -> Fut,
    Fut: Future<Output = Result<Reply, String>>,
{
    let known = owners().get(&group.key).cloned().unwrap_or_default();
    let previous = known.server.as_ref().map(|s| s.id);
    if let (Some(id), Some(reading), Some(read_at)) = (previous, &known.reading, known.read_at) {
        if read_at.elapsed() < max_age {
            if let Some(server) = servers.iter().find(|s| s.id == id) {
                return Ok((server.clone(), reading.clone()));
            }
        }
    }
    let at_host = |server: &Server| {
        group
            .host
            .as_deref()
            .is_some_and(|host| !is_loopback(host) && server.host().as_deref() == Some(host))
    };
    let mut candidates: Vec<&Server> = servers.iter().collect();
    candidates.sort_by_key(|server| {
        if Some(server.id) == previous {
            0
        } else if at_host(server) {
            1
        } else {
            2
        }
    });
    let mut failure: Option<OwnerError> = None;
    for server in candidates {
        match fetch_reading(server, send).await {
            Ok(reading) if reading.holds(&group.accounts) => {
                let now = Instant::now();
                owners().insert(
                    group.key.clone(),
                    Entry {
                        server: Some(server.reference()),
                        reading: Some(reading.clone()),
                        read_at: Some(now),
                        asked_at: Some(now),
                    },
                );
                return Ok((server.clone(), reading));
            }
            Ok(_) => {}
            Err(error) => {
                if failure.is_none() {
                    failure = Some(error);
                }
            }
        }
    }
    // Keep what was known (the last order stays on show a while), asked now.
    owners().entry(group.key.clone()).or_default().asked_at = Some(Instant::now());
    Err(failure.unwrap_or(OwnerError::Unknown))
}

// ─── Changes ────────────────────────────────────────────────────────────

/// The owner of a linked pool, found for a change.
pub(super) struct Owner {
    key: String,
    server: Server,
    reading: OwnerReading,
}

/// The owner of `group`'s pool, with its reading as it is now.
pub(super) async fn owner_of(group: &Group) -> Result<Owner, AppCommandError> {
    let servers = saved_servers().await;
    let (server, reading) = find_owner(group, &servers, CHANGE_FRESH, &http_send)
        .await
        .map_err(OwnerError::into_app_error)?;
    Ok(Owner {
        key: group.key.clone(),
        server,
        reading,
    })
}

/// `name` when it is a row mirrored from a linked pool: its owner, found
/// now, and its name there. `None` for this pool's own account, or for a
/// name the pool doesn't list (the local path says so).
pub(super) async fn owned(name: &str) -> Result<Option<(Owner, String)>, AppCommandError> {
    let Some(pool) = super::refresh(Duration::from_secs(5)).await else {
        return Ok(None);
    };
    let Some(row) = pool
        .accounts
        .iter()
        .find(|a| a.linked && a.name == name.trim())
    else {
        return Ok(None);
    };
    let owner = owner_of(&group_of(&pool, &row.name)).await?;
    Ok(Some((owner, remote_name(&row.name).to_string())))
}

/// This account belongs to another machine's pool: change it there.
fn owned_elsewhere(owner: Option<&str>) -> AppCommandError {
    match owner.filter(|o| !o.is_empty()) {
        Some(owner) => AppCommandError::invalid_input(format!(
            "This account belongs to {owner}'s pool; change it there."
        ))
        .with_i18n(
            I18N_OWNED,
            BTreeMap::from([("owner".to_string(), owner.to_string())]),
        ),
        None => AppCommandError::invalid_input(
            "This account belongs to another machine's pool; change it there.",
        )
        .with_i18n(I18N_OWNED_UNNAMED, BTreeMap::new()),
    }
}

/// Refuse what only the machine holding a mirrored row can do with it:
/// sign it in, rename or remove it, use one of its resets.
pub(super) async fn refuse_if_linked(name: &str) -> Result<(), AppCommandError> {
    let Some(pool) = super::refresh(Duration::from_secs(5)).await else {
        return Ok(());
    };
    match pool
        .accounts
        .iter()
        .find(|a| a.linked && a.name == name.trim())
    {
        Some(row) => {
            let label = group_of(&pool, &row.name).label;
            Err(owned_elsewhere(
                row.owner.as_deref().or(Some(label.as_str())),
            ))
        }
        None => Ok(()),
    }
}

/// An order that names an account the owner no longer holds.
fn changed_meanwhile() -> AppCommandError {
    AppCommandError::invalid_input(
        "The pool's accounts changed while you were ordering them. Try again.",
    )
    .with_i18n(I18N_CHANGED, BTreeMap::new())
}

fn parse_change(body: &[u8]) -> PoolChange {
    #[derive(Default, Deserialize)]
    #[serde(default)]
    struct RawChange {
        #[serde(deserialize_with = "lenient")]
        applied: Option<String>,
    }
    let applied = serde_json::from_slice::<RawChange>(body)
        .ok()
        .and_then(|c| c.applied);
    PoolChange {
        applied: match applied.as_deref() {
            Some("restarting") => PoolApply::Restarting,
            Some("needs_restart") => PoolApply::NeedsRestart,
            _ => PoolApply::Live,
        },
    }
}

/// Where an order goes: the names of this pool's own accounts, and each
/// linked pool's part, by the names there.
pub(super) struct OrderPlan {
    pub local: Vec<String>,
    pub linked: Vec<(Group, Vec<String>)>,
}

pub(super) fn plan_order(pool: &PlanUsagePool, names: &[String]) -> OrderPlan {
    let mut plan = OrderPlan {
        local: Vec::new(),
        linked: Vec::new(),
    };
    for name in names {
        let Some(row) = pool.accounts.iter().find(|a| a.linked && a.name == *name) else {
            plan.local.push(name.clone());
            continue;
        };
        let group = group_of(pool, &row.name);
        let remote = remote_name(&row.name).to_string();
        match plan.linked.iter_mut().find(|(g, _)| g.key == group.key) {
            Some((_, part)) => part.push(remote),
            None => plan.linked.push((group, vec![remote])),
        }
    }
    plan
}

impl Owner {
    async fn post(
        &self,
        command: &'static str,
        body: Value,
        timeout: Duration,
    ) -> Result<Vec<u8>, AppCommandError> {
        let reply = http_send(self.server.clone(), command, body, timeout).await;
        let body = classify(&self.server, reply).map_err(OwnerError::into_app_error)?;
        tracing::info!(
            "[usage-pool] sent {command} for a linked pool's account to {}",
            self.server.name
        );
        Ok(body)
    }

    /// Send a change of one of its accounts (`command`, with the names
    /// there) to the owner's codeg.
    pub(super) async fn change(
        &self,
        command: &'static str,
        body: Value,
    ) -> Result<PoolChange, AppCommandError> {
        let reply = self.post(command, body, CHANGE_TIMEOUT).await?;
        after_change(&self.key, None);
        Ok(parse_change(&reply))
    }

    /// Set the owner's order from `part` (its accounts shown here, first to
    /// last), or clear it (`None`). Nothing is sent when it would change
    /// nothing.
    pub(super) async fn set_order(
        &self,
        part: Option<&[String]>,
    ) -> Result<PoolChange, AppCommandError> {
        let full = match part {
            Some(part) => Some(complete_order(part, &self.reading).ok_or_else(changed_meanwhile)?),
            None => None,
        };
        if full
            .as_ref()
            .is_some_and(|full| *full == self.reading.order() && self.reading.ranked())
        {
            return Ok(PoolChange {
                applied: PoolApply::Live,
            });
        }
        let reply = self
            .post(
                "usage_pool_set_order",
                json!({ "names": full }),
                CHANGE_TIMEOUT,
            )
            .await?;
        after_change(&self.key, Some(full.as_deref()));
        Ok(parse_change(&reply))
    }

    /// Have the owner read one of its accounts again now: whether it read
    /// it, and whether a hold was lifted.
    pub(super) async fn recheck(&self, remote: &str) -> Result<(bool, bool), AppCommandError> {
        #[derive(Default, Deserialize)]
        #[serde(default)]
        struct RawRecheck {
            #[serde(deserialize_with = "lenient")]
            read: Option<bool>,
            #[serde(deserialize_with = "lenient")]
            lifted: Option<bool>,
        }
        let reply = self
            .post(
                "usage_pool_recheck",
                json!({ "name": remote }),
                RECHECK_TIMEOUT,
            )
            .await?;
        after_change(&self.key, None);
        let answer = serde_json::from_slice::<RawRecheck>(&reply).unwrap_or_default();
        Ok((answer.read.unwrap_or(false), answer.lifted.unwrap_or(false)))
    }
}

/// A change reached the owner: an order shows at once as its codeg wrote
/// it; anything else once the owner is asked again, now. This pool's own
/// reading follows now and again once the owner has surely applied it.
fn after_change(key: &str, order: Option<Option<&[String]>>) {
    {
        let mut known = owners();
        if let Some(entry) = known.get_mut(key) {
            match (order, entry.reading.as_mut()) {
                (Some(order), Some(reading)) => {
                    reading.apply_order(order);
                    let now = Instant::now();
                    entry.read_at = Some(now);
                    entry.asked_at = Some(now);
                }
                _ => entry.asked_at = None,
            }
        }
    }
    super::reapply_owners();
    let key = key.to_string();
    tokio::spawn(async move {
        let _ = super::refresh(Duration::ZERO).await;
        tokio::time::sleep(SETTLE).await;
        ask_again(&key);
        let _ = super::refresh(Duration::ZERO).await;
    });
}

/// Have the next reading ask the owner kept under `key` again.
fn ask_again(key: &str) {
    if let Some(entry) = owners().get_mut(key) {
        entry.asked_at = None;
    }
}

#[cfg(test)]
mod tests;
