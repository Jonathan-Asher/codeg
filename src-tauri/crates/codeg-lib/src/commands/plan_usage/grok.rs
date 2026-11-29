//! Grok's plan usage, asked of Grok itself.
//!
//! `grok agent stdio` (the ACP server codeg's Grok sessions run on) answers
//! an extension method, `_x.ai/billing`, with the account's billing config:
//!
//! ```json
//! {"config": {
//!   "creditUsagePercent": 100.0,
//!   "currentPeriod": {"type": "USAGE_PERIOD_TYPE_WEEKLY",
//!                     "start": "2026-11-25T10:21:16Z", "end": "2026-12-02T10:21:16Z"},
//!   "onDemandCap": {"val": 0}, "onDemandUsed": {"val": 0},
//!   "prepaidBalance": {"val": 0},
//!   "isUnifiedBillingUser": true,
//!   "billingPeriodStart": "…", "billingPeriodEnd": "…"}}
//! ```
//!
//! It is the same data Grok's own `/usage` screen draws ("Weekly limit left",
//! "Pay-as-you-go: … used of … limit", "Credits: $…"). The method needs no
//! session, so asking spends nothing: codeg starts the agent, sends
//! `initialize` and the one request, and closes it. Grok signs itself in from
//! its own stored login as it does for every session; codeg never sees the
//! credentials.
//!
//! Money comes as `{"val": n}`, xAI's billing shape, in US cents. xAI's
//! ledger signs a credit negative, so a prepaid balance is read by its size.

use std::path::Path;
use std::time::Duration;

use chrono::DateTime;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, Lines};

use super::{
    clamp_percent, PlanUsageAgent, PlanUsageBalance, PlanUsageBalanceUnit, PlanUsageSnapshot,
    PlanUsageSource, PlanUsageWindow, PlanUsageWindowKind,
};

/// The ACP extension method (wire name, with the `_` prefix ACP gives
/// extension methods).
pub(crate) const BILLING_METHOD: &str = "_x.ai/billing";
/// How long Grok gets to start and answer `initialize`.
const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the billing request gets (it is one call to xAI).
const BILLING_TIMEOUT: Duration = Duration::from_secs(20);
/// How long a closed Grok gets to exit before it is killed.
const EXIT_GRACE: Duration = Duration::from_secs(3);
/// JSON-RPC "method not found": a Grok without the billing method.
const METHOD_NOT_FOUND: i64 = -32601;

// ─── Reading the answer ─────────────────────────────────────────────────

/// A `{"val": n}` money field (or a bare number / numeric string) in dollars.
fn money(value: Option<&Value>) -> Option<f64> {
    let raw = value?;
    let inner = raw.get("val").unwrap_or(raw);
    let cents = match inner {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    cents.is_finite().then_some(cents / 100.0)
}

fn epoch_of(value: Option<&Value>) -> Option<i64> {
    let text = value?.as_str()?;
    DateTime::parse_from_rfc3339(text.trim())
        .ok()
        .map(|t| t.timestamp())
}

fn field<'a>(object: &'a Value, camel: &str, snake: &str) -> Option<&'a Value> {
    object
        .get(camel)
        .or_else(|| object.get(snake))
        .filter(|v| !v.is_null())
}

/// The window the credit percentage is about, from `currentPeriod.type`.
fn period_window(
    period_type: Option<&str>,
    used_percent: f64,
    resets_at: Option<i64>,
    observed_at: i64,
) -> PlanUsageWindow {
    let kind = period_type.unwrap_or_default().to_ascii_uppercase();
    let (id, kind, label, window_minutes) = if kind.ends_with("WEEKLY") {
        (
            "weekly",
            PlanUsageWindowKind::Weekly,
            "7d".to_string(),
            Some(10_080),
        )
    } else if kind.ends_with("MONTHLY") {
        (
            "monthly",
            PlanUsageWindowKind::Other,
            "Month".to_string(),
            None,
        )
    } else if kind.ends_with("DAILY") {
        (
            "daily",
            PlanUsageWindowKind::Other,
            "1d".to_string(),
            Some(1_440),
        )
    } else {
        ("period", PlanUsageWindowKind::Other, String::new(), None)
    };
    PlanUsageWindow {
        id: id.to_string(),
        kind,
        label,
        used_percent,
        resets_at,
        window_minutes,
        observed_at: Some(observed_at),
    }
}

/// `SUBSCRIPTION_TIER_SUPER_GROK` → `Super Grok`; whatever Grok names the
/// plan, without inventing one when it names none.
fn tier_label(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix("SUBSCRIPTION_TIER_")
        .unwrap_or(trimmed)
        .trim_matches('_');
    if stripped.is_empty() || stripped.eq_ignore_ascii_case("unspecified") {
        return None;
    }
    if !stripped.contains('_') && stripped.chars().any(|c| c.is_ascii_lowercase()) {
        return Some(stripped.to_string());
    }
    let words: Vec<String> = stripped
        .split('_')
        .filter(|w| !w.is_empty())
        .map(|w| {
            let lower = w.to_ascii_lowercase();
            let mut chars = lower.chars();
            chars
                .next()
                .map(|c| c.to_ascii_uppercase().to_string() + chars.as_str())
                .unwrap_or_default()
        })
        .collect();
    (!words.is_empty()).then(|| words.join(" "))
}

/// The snapshot one `_x.ai/billing` answer describes. `None` when it states
/// neither a credit percentage nor a balance.
pub(crate) fn snapshot_from_billing(result: &Value, observed_at: i64) -> Option<PlanUsageSnapshot> {
    let config = result
        .get("config")
        .filter(|c| c.is_object())
        .unwrap_or(result);
    if !config.is_object() {
        return None;
    }

    let period = field(config, "currentPeriod", "current_period");
    let resets_at = period
        .and_then(|p| epoch_of(p.get("end")))
        .or_else(|| epoch_of(field(config, "billingPeriodEnd", "billing_period_end")));
    let used_percent = field(config, "creditUsagePercent", "credit_usage_percent")
        .and_then(Value::as_f64)
        .filter(|p| p.is_finite())
        .map(clamp_percent);
    let windows: Vec<PlanUsageWindow> = used_percent
        .map(|used| {
            period_window(
                period.and_then(|p| p.get("type")).and_then(Value::as_str),
                used,
                resets_at,
                observed_at,
            )
        })
        .into_iter()
        .collect();

    let mut balances = Vec::new();
    let cap = money(field(config, "onDemandCap", "on_demand_cap"));
    let spent = money(field(config, "onDemandUsed", "on_demand_used"));
    if cap.is_some() || spent.is_some() {
        let cap = cap.map(|c| c.max(0.0));
        let spent = spent.map(|s| s.max(0.0));
        balances.push(PlanUsageBalance {
            id: "pay_as_you_go".into(),
            unit: PlanUsageBalanceUnit::Usd,
            remaining: match (cap, spent) {
                (Some(cap), Some(spent)) => Some((cap - spent).max(0.0)),
                (Some(cap), None) => Some(cap),
                _ => None,
            },
            used: spent,
            limit: cap,
            unlimited: false,
        });
    }
    let prepaid = money(field(config, "prepaidBalance", "prepaid_balance")).map(f64::abs);
    if let Some(prepaid) = prepaid {
        balances.push(PlanUsageBalance {
            id: "prepaid".into(),
            unit: PlanUsageBalanceUnit::Usd,
            remaining: Some(prepaid),
            used: None,
            limit: None,
            unlimited: false,
        });
    }

    if windows.is_empty() && balances.is_empty() {
        return None;
    }

    // Spent means stopped only when nothing else can pay: no pay-as-you-go
    // room left and no prepaid credits.
    let payg_room = balances
        .iter()
        .find(|b| b.id == "pay_as_you_go")
        .and_then(|b| b.remaining)
        .is_some_and(|r| r > 0.0);
    let prepaid_room = prepaid.is_some_and(|p| p > 0.0);
    let status = used_percent.map(|used| {
        let status = if used < 90.0 {
            "ok"
        } else if used < 100.0 {
            "warning"
        } else if payg_room || prepaid_room {
            "overage"
        } else {
            "limited"
        };
        status.to_string()
    });

    let plan_label = field(result, "subscriptionTier", "subscription_tier")
        .or_else(|| field(config, "subscriptionTier", "subscription_tier"))
        .and_then(Value::as_str)
        .and_then(tier_label);

    Some(PlanUsageSnapshot {
        agent: PlanUsageAgent::Grok,
        windows,
        plan_label,
        status,
        observed_at,
        source: PlanUsageSource::Asked,
        balances,
    })
}

// ─── Asking ─────────────────────────────────────────────────────────────

/// Why a read came back without numbers.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum GrokReadError {
    /// Grok could not be started.
    NotInstalled(String),
    /// Grok has no sign-in to read with.
    NotSignedIn(String),
    /// A team or deployment meters its own use ("Usage limits are managed by
    /// your team").
    TeamManaged(String),
    /// This Grok has no billing method.
    Unsupported,
    /// Anything else: a timeout, an error, an answer with nothing in it.
    Failed(String),
}

#[derive(Debug)]
pub(crate) enum RpcError {
    Server { code: i64, message: String },
    Timeout,
    Closed,
    Io(String),
}

impl RpcError {
    fn describe(&self) -> String {
        match self {
            RpcError::Server { message, .. } => message.clone(),
            RpcError::Timeout => "Grok didn't answer in time.".into(),
            RpcError::Closed => "Grok stopped before it answered.".into(),
            RpcError::Io(e) => e.clone(),
        }
    }
}

/// What a failed request means for the screen.
pub(crate) fn error_from_rpc(error: &RpcError) -> GrokReadError {
    match error {
        RpcError::Server { code, .. } if *code == METHOD_NOT_FOUND => GrokReadError::Unsupported,
        RpcError::Server { message, .. } => {
            let lower = message.to_ascii_lowercase();
            if lower.contains("managed by your team") {
                GrokReadError::TeamManaged(message.clone())
            } else if [
                "not signed in",
                "not logged in",
                "sign in",
                "log in",
                "login",
                "unauthenticated",
                "unauthorized",
                "auth_required",
                "authentication required",
            ]
            .iter()
            .any(|needle| lower.contains(needle))
            {
                GrokReadError::NotSignedIn(message.clone())
            } else {
                GrokReadError::Failed(message.clone())
            }
        }
        other => GrokReadError::Failed(other.describe()),
    }
}

/// One ACP connection, newline-delimited JSON-RPC 2.0. Generic over the
/// pipe so tests can stand a scripted agent on the other end.
pub(crate) struct AcpPipe<R, W> {
    lines: Lines<BufReader<R>>,
    writer: W,
    next_id: i64,
}

impl<R: AsyncRead + Unpin, W: AsyncWrite + Unpin> AcpPipe<R, W> {
    pub(crate) fn new(reader: R, writer: W) -> Self {
        Self {
            lines: BufReader::new(reader).lines(),
            writer,
            next_id: 0,
        }
    }

    async fn send(&mut self, message: &Value) -> Result<(), RpcError> {
        let mut line = serde_json::to_vec(message).map_err(|e| RpcError::Io(e.to_string()))?;
        line.push(b'\n');
        self.writer
            .write_all(&line)
            .await
            .map_err(|e| RpcError::Io(e.to_string()))?;
        self.writer
            .flush()
            .await
            .map_err(|e| RpcError::Io(e.to_string()))
    }

    pub(crate) async fn request(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, RpcError> {
        self.next_id += 1;
        let id = self.next_id;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await?;
        tokio::time::timeout(timeout, self.answer(id))
            .await
            .map_err(|_| RpcError::Timeout)?
    }

    async fn answer(&mut self, id: i64) -> Result<Value, RpcError> {
        loop {
            let line = self
                .lines
                .next_line()
                .await
                .map_err(|e| RpcError::Io(e.to_string()))?
                .ok_or(RpcError::Closed)?;
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let Some(message_id) = message.get("id").filter(|v| !v.is_null()) else {
                // A notification (`_x.ai/mcp/servers_updated`, …).
                continue;
            };
            if message.get("method").is_some() {
                // A request from the agent. codeg opens no session here and
                // answers nothing: decline it rather than leave Grok waiting.
                let reply = json!({
                    "jsonrpc": "2.0",
                    "id": message_id.clone(),
                    "error": { "code": METHOD_NOT_FOUND, "message": "not supported by this client" },
                });
                self.send(&reply).await?;
                continue;
            }
            if message_id.as_i64() != Some(id) {
                continue;
            }
            if let Some(error) = message.get("error") {
                return Err(RpcError::Server {
                    code: error.get("code").and_then(Value::as_i64).unwrap_or(0),
                    message: error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                });
            }
            return Ok(message.get("result").cloned().unwrap_or(Value::Null));
        }
    }

    /// `initialize`, as every ACP client starts, with no capabilities: this
    /// client reads one answer and opens nothing.
    pub(crate) async fn initialize(&mut self, version: &str) -> Result<Value, RpcError> {
        self.request(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {
                    "fs": { "readTextFile": false, "writeTextFile": false },
                    "terminal": false,
                },
                "clientInfo": { "name": "codeg", "version": version },
            }),
            INITIALIZE_TIMEOUT,
        )
        .await
    }

    /// Ask for the billing config and read it.
    pub(crate) async fn read_billing(
        &mut self,
        observed_at: i64,
    ) -> Result<PlanUsageSnapshot, GrokReadError> {
        let result = self
            .request(BILLING_METHOD, json!({}), BILLING_TIMEOUT)
            .await
            .map_err(|e| error_from_rpc(&e))?;
        snapshot_from_billing(&result, observed_at)
            .ok_or_else(|| GrokReadError::Failed("Grok's answer carried no usage numbers.".into()))
    }
}

/// Start `grok --no-auto-update agent stdio` (root flags go before the
/// subcommand, as for sessions), ask once, and close it.
pub(crate) async fn ask_grok(
    program: &Path,
    env: &[(String, String)],
    cwd: &Path,
    observed_at: i64,
) -> Result<PlanUsageSnapshot, GrokReadError> {
    let mut command = crate::process::tokio_command(program);
    command
        .args(["--no-auto-update", "agent", "stdio"])
        .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .current_dir(cwd)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|e| GrokReadError::NotInstalled(format!("Couldn't start Grok: {e}")))?;
    let (Some(stdout), Some(stdin)) = (child.stdout.take(), child.stdin.take()) else {
        let _ = child.kill().await;
        return Err(GrokReadError::Failed("Couldn't talk to Grok.".into()));
    };
    let mut pipe = AcpPipe::new(stdout, stdin);
    let read = match pipe.initialize(env!("CARGO_PKG_VERSION")).await {
        Ok(_) => pipe.read_billing(observed_at).await,
        Err(e) => Err(GrokReadError::Failed(e.describe())),
    };
    // End of input ends `agent stdio`; kill it if it lingers.
    drop(pipe);
    if tokio::time::timeout(EXIT_GRACE, child.wait())
        .await
        .is_err()
    {
        let _ = child.kill().await;
    }
    read
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The answer grok 1.0.92 gave on a SuperGrok-style account whose weekly
    /// credits were spent (2026-11-29).
    fn spent_week() -> Value {
        json!({"config": {
            "creditUsagePercent": 100.0,
            "currentPeriod": {
                "type": "USAGE_PERIOD_TYPE_WEEKLY",
                "start": "2026-11-25T10:21:16.995983+00:00",
                "end": "2026-12-02T10:21:16.995983+00:00"
            },
            "onDemandCap": {"val": 0},
            "onDemandUsed": {"val": 0},
            "prepaidBalance": {"val": 0},
            "isUnifiedBillingUser": true,
            "billingPeriodStart": "2026-11-25T10:21:16.995983+00:00",
            "billingPeriodEnd": "2026-12-02T10:21:16.995983+00:00"
        }})
    }

    #[test]
    fn a_spent_week_reads_as_limited_with_its_reset() {
        let s = snapshot_from_billing(&spent_week(), 1_796_000_000).expect("snapshot");
        assert_eq!(s.agent, PlanUsageAgent::Grok);
        assert_eq!(s.source, PlanUsageSource::Asked);
        assert_eq!(s.status.as_deref(), Some("limited"));
        assert_eq!(s.plan_label, None);
        assert_eq!(s.windows.len(), 1);
        let w = &s.windows[0];
        assert_eq!(w.id, "weekly");
        assert_eq!(w.kind, PlanUsageWindowKind::Weekly);
        assert_eq!(w.window_minutes, Some(10_080));
        assert!((w.used_percent - 100.0).abs() < 1e-9);
        assert_eq!(w.resets_at, Some(1_796_206_876));
        assert_eq!(w.observed_at, Some(1_796_000_000));

        let payg = s.balances.iter().find(|b| b.id == "pay_as_you_go").unwrap();
        assert_eq!(payg.limit, Some(0.0));
        assert_eq!(payg.used, Some(0.0));
        assert_eq!(payg.remaining, Some(0.0));
        let prepaid = s.balances.iter().find(|b| b.id == "prepaid").unwrap();
        assert_eq!(prepaid.remaining, Some(0.0));
        assert_eq!(prepaid.unit, PlanUsageBalanceUnit::Usd);
    }

    #[test]
    fn money_is_read_in_cents_and_a_credit_by_its_size() {
        let s = snapshot_from_billing(
            &json!({"config": {
                "creditUsagePercent": 100,
                "currentPeriod": {"type": "USAGE_PERIOD_TYPE_MONTHLY", "end": "2026-12-31T00:00:00Z"},
                "onDemandCap": {"val": "5000"},
                "onDemandUsed": {"val": 1250},
                "prepaidBalance": {"val": "-1735"}
            }, "subscriptionTier": "SUBSCRIPTION_TIER_SUPER_GROK_HEAVY"}),
            1,
        )
        .unwrap();
        let payg = s.balances.iter().find(|b| b.id == "pay_as_you_go").unwrap();
        assert_eq!(payg.limit, Some(50.0));
        assert_eq!(payg.used, Some(12.5));
        assert_eq!(payg.remaining, Some(37.5));
        let prepaid = s.balances.iter().find(|b| b.id == "prepaid").unwrap();
        assert_eq!(prepaid.remaining, Some(17.35));
        // Spent credits, but pay-as-you-go can still pay.
        assert_eq!(s.status.as_deref(), Some("overage"));
        assert_eq!(s.plan_label.as_deref(), Some("Super Grok Heavy"));
        let w = &s.windows[0];
        assert_eq!(w.id, "monthly");
        assert_eq!(w.kind, PlanUsageWindowKind::Other);
        assert_eq!(w.window_minutes, None);
    }

    #[test]
    fn partial_answers_keep_only_what_they_state() {
        let s = snapshot_from_billing(&json!({"config": {"creditUsagePercent": 42.5}}), 9).unwrap();
        assert_eq!(s.status.as_deref(), Some("ok"));
        assert!(s.balances.is_empty());
        assert_eq!(s.windows[0].id, "period");
        assert_eq!(s.windows[0].resets_at, None);

        let s = snapshot_from_billing(&json!({"config": {"creditUsagePercent": 93}}), 9).unwrap();
        assert_eq!(s.status.as_deref(), Some("warning"));

        // Balances without a percentage: no window, no status.
        let s =
            snapshot_from_billing(&json!({"config": {"prepaidBalance": {"val": 300}}}), 9).unwrap();
        assert!(s.windows.is_empty());
        assert_eq!(s.status, None);

        // Nothing usable at all.
        assert!(snapshot_from_billing(&json!({"config": {}}), 9).is_none());
        assert!(snapshot_from_billing(&json!(null), 9).is_none());
        assert!(
            snapshot_from_billing(&json!({"config": {"creditUsagePercent": "x"}}), 9).is_none()
        );
    }

    #[test]
    fn tiers_are_named_only_when_grok_names_them() {
        assert_eq!(
            tier_label("SUBSCRIPTION_TIER_SUPER_GROK").as_deref(),
            Some("Super Grok")
        );
        assert_eq!(tier_label("SuperGrok").as_deref(), Some("SuperGrok"));
        assert_eq!(tier_label("SUBSCRIPTION_TIER_UNSPECIFIED"), None);
        assert_eq!(tier_label(""), None);
    }

    #[test]
    fn errors_say_what_to_do() {
        let e = |code: i64, message: &str| {
            error_from_rpc(&RpcError::Server {
                code,
                message: message.into(),
            })
        };
        assert_eq!(e(-32601, "Method not found"), GrokReadError::Unsupported);
        assert!(matches!(
            e(-32000, "You are not signed in. Run grok login."),
            GrokReadError::NotSignedIn(_)
        ));
        assert!(matches!(
            e(-32000, "Usage limits are managed by your team."),
            GrokReadError::TeamManaged(_)
        ));
        assert!(matches!(e(-32603, "boom"), GrokReadError::Failed(_)));
        assert!(matches!(
            error_from_rpc(&RpcError::Timeout),
            GrokReadError::Failed(_)
        ));
    }

    /// A scripted agent: notifications and an agent request before the
    /// answer, as Grok sends them.
    #[tokio::test]
    async fn the_pipe_skips_notifications_and_declines_agent_requests() {
        let (client_side, agent_side) = tokio::io::duplex(64 * 1024);
        let (client_read, client_write) = tokio::io::split(client_side);
        let (agent_read, mut agent_write) = tokio::io::split(agent_side);

        let agent = tokio::spawn(async move {
            let mut lines = BufReader::new(agent_read).lines();
            // initialize
            let init: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(init["method"], "initialize");
            assert_eq!(init["jsonrpc"], "2.0");
            let reply =
                json!({"jsonrpc": "2.0", "id": init["id"], "result": {"protocolVersion": 1}});
            agent_write
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
            // billing
            let billing: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(billing["method"], BILLING_METHOD);
            let noise = [
                json!({"jsonrpc": "2.0", "method": "_x.ai/mcp/servers_updated", "params": {}}),
                json!({"jsonrpc": "2.0", "id": 900, "method": "fs/read_text_file", "params": {}}),
            ];
            for n in noise {
                agent_write
                    .write_all(format!("{n}\n").as_bytes())
                    .await
                    .unwrap();
            }
            agent_write.write_all(b"not json\n").await.unwrap();
            // The decline of the agent's own request comes back first.
            let decline: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(decline["id"], 900);
            assert_eq!(decline["error"]["code"], METHOD_NOT_FOUND);
            let answer = json!({"jsonrpc": "2.0", "id": billing["id"], "result": spent_week()});
            agent_write
                .write_all(format!("{answer}\n").as_bytes())
                .await
                .unwrap();
        });

        let mut pipe = AcpPipe::new(client_read, client_write);
        pipe.initialize("0.0.0").await.expect("initialize");
        let snapshot = pipe.read_billing(5).await.expect("billing");
        assert_eq!(snapshot.status.as_deref(), Some("limited"));
        agent.await.unwrap();
    }

    #[tokio::test]
    async fn a_grok_without_the_method_reads_as_unsupported() {
        let (client_side, agent_side) = tokio::io::duplex(16 * 1024);
        let (client_read, client_write) = tokio::io::split(client_side);
        let (agent_read, mut agent_write) = tokio::io::split(agent_side);
        let agent = tokio::spawn(async move {
            let mut lines = BufReader::new(agent_read).lines();
            let request: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            let reply = json!({"jsonrpc": "2.0", "id": request["id"],
                "error": {"code": -32601, "message": "Method not found"}});
            agent_write
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
        });
        let mut pipe = AcpPipe::new(client_read, client_write);
        assert_eq!(pipe.read_billing(1).await, Err(GrokReadError::Unsupported));
        agent.await.unwrap();
    }

    #[tokio::test]
    async fn an_agent_that_exits_reads_as_failed() {
        let (client_side, agent_side) = tokio::io::duplex(1024);
        drop(agent_side);
        let (client_read, client_write) = tokio::io::split(client_side);
        let mut pipe = AcpPipe::new(client_read, client_write);
        assert!(matches!(
            pipe.read_billing(1).await,
            Err(GrokReadError::Failed(_))
        ));
    }
}
