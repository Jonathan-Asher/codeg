//! A model the attach could not put back (see `acp::config_restore`), against
//! a fake Claude Code that refuses a model it cannot confirm with its API.

use super::*;
use agent_client_protocol::schema::v1::SetSessionConfigOptionResponse;
use std::sync::atomic::AtomicUsize;

const FABLE: &str = "claude-fable-5-2";

/// The selectors a Claude session shows: `model` and the `effort` hanging off
/// it.
fn claude_options(model: &str, effort: &str) -> Vec<SessionConfigOption> {
    serde_json::from_value(serde_json::json!([
        {
            "type": "select",
            "id": "model",
            "name": "Model",
            "category": "model",
            "currentValue": model,
            "options": [
                {"value": "default", "name": "Opus 5.5"},
                {"value": "sonnet", "name": "Sonnet 5.5"},
                {"value": FABLE, "name": "Fable 5.2"}
            ]
        },
        {
            "type": "select",
            "id": "effort",
            "name": "Effort",
            "category": "thought_level",
            "currentValue": effort,
            "options": [
                {"value": "low", "name": "Low"},
                {"value": "medium", "name": "Medium"},
                {"value": "high", "name": "High"}
            ]
        }
    ]))
    .expect("parses")
}

/// What a test does once the session is established.
enum Then {
    /// One pass of `retry_config_restores`, its answer recorded.
    Retry { last_try: bool },
    /// The user picks a model in the composer.
    Pick(&'static str),
    /// The agent pushes its option list on its own, running `model`.
    AgentRuns(&'static str),
}

struct Run {
    state: Arc<RwLock<SessionState>>,
    retries: Vec<bool>,
    /// `configId=value` for each `set_config_option` the agent got.
    sent: Vec<String>,
}

/// Open a session on Sonnet, replay the conversation's Fable and high effort
/// over it, then run `then`. The agent refuses the first `model_failures`
/// switches to Fable as Claude Code does when its API does not answer, and
/// takes every other set.
async fn run(model_failures: usize, then: Vec<Then>) -> Run {
    let failures = Arc::new(AtomicUsize::new(model_failures));
    let sent = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let agent_runs = Arc::new(std::sync::Mutex::new((
        "sonnet".to_string(),
        "medium".to_string(),
    )));
    let (client_end, agent_end) = agent_client_protocol::Channel::duplex();
    let agent = tokio::spawn({
        let (failures, sent, agent_runs) = (
            Arc::clone(&failures),
            Arc::clone(&sent),
            Arc::clone(&agent_runs),
        );
        async move {
            let _ = Agent
                .builder()
                .on_receive_request(
                    async |_req: NewSessionRequest,
                           responder: Responder<NewSessionResponse>,
                           _cx: ConnectionTo<Client>| {
                        responder.respond(
                            NewSessionResponse::new(SessionId::new("s1"))
                                .config_options(claude_options("sonnet", "medium")),
                        )
                    },
                    on_receive_request!(),
                )
                .on_receive_request(
                    async move |req: SetSessionConfigOptionRequest,
                                responder: Responder<SetSessionConfigOptionResponse>,
                                _cx: ConnectionTo<Client>| {
                        let wire = serde_json::to_value(&req).expect("serializes");
                        let id = wire["configId"].as_str().unwrap_or_default().to_string();
                        let value = wire["value"].as_str().unwrap_or_default().to_string();
                        sent.lock().unwrap().push(format!("{id}={value}"));
                        if id == "model"
                            && value == FABLE
                            && failures
                                .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                                    n.checked_sub(1)
                                })
                                .is_ok()
                        {
                            return responder.respond_with_error(
                                agent_client_protocol::util::internal_error(format!(
                                    "Couldn't confirm model \"{FABLE}\" with the API, so the \
                                     model was not changed."
                                )),
                            );
                        }
                        let (model, effort) = {
                            let mut runs = agent_runs.lock().unwrap();
                            if id == "model" {
                                // A model switch re-scopes effort to the
                                // model's default.
                                *runs = (value.clone(), "medium".to_string());
                            } else {
                                runs.1 = value.clone();
                            }
                            runs.clone()
                        };
                        responder.respond(SetSessionConfigOptionResponse::new(claude_options(
                            &model, &effort,
                        )))
                    },
                    on_receive_request!(),
                )
                .connect_with(agent_end, async |_cx: ConnectionTo<Client>| {
                    std::future::pending::<Result<(), agent_client_protocol::Error>>().await
                })
                .await;
        }
    });

    let state = Arc::new(RwLock::new(SessionState::new(
        "conn-config-restore".to_string(),
        AgentType::ClaudeCode,
        None,
        "config-restore".to_string(),
        None,
    )));
    let session_state = Arc::clone(&state);
    let retries = Client
        .builder()
        .connect_with(client_end, async move |cx: ConnectionTo<Agent>| {
            let raw = cx
                .send_request_to(
                    Agent,
                    UntypedMessage::new("session/new", NewSessionRequest::new("/tmp"))?,
                )
                .block_task()
                .await?;
            let response: NewSessionResponse = serde_json::from_value(raw)
                .map_err(agent_client_protocol::Error::into_internal_error)?;
            let initial = response.config_options.clone().unwrap_or_default();
            let mut session = AgentSession::attach(&cx, response)?;
            let preferred = BTreeMap::from([
                ("model".to_string(), FABLE.to_string()),
                ("effort".to_string(), "high".to_string()),
            ]);
            apply_and_emit_session_config_options(
                &cx,
                &mut session,
                &session_state,
                &EventEmitter::Noop,
                AgentType::ClaudeCode,
                None,
                None,
                None,
                None,
                &preferred,
                initial,
            )
            .await;
            let sid = session.session_id().clone();
            let mut retries = Vec::new();
            for step in then {
                match step {
                    Then::Retry { last_try } => retries.push(
                        retry_config_restores(
                            &cx,
                            &sid,
                            &session_state,
                            &EventEmitter::Noop,
                            None,
                            last_try,
                        )
                        .await,
                    ),
                    Then::Pick(model) => {
                        // A refused pick is the case under test too.
                        let _ = set_config_option_for_agent(
                            AgentType::ClaudeCode,
                            &cx,
                            &sid,
                            &session_state,
                            &EventEmitter::Noop,
                            "model".to_string(),
                            model.to_string(),
                        )
                        .await;
                    }
                    Then::AgentRuns(model) => {
                        emit_session_config_options_update(
                            &session_state,
                            &EventEmitter::Noop,
                            claude_options(model, "high"),
                        )
                        .await;
                    }
                }
            }
            Ok(retries)
        })
        .await
        .expect("the session runs");
    agent.abort();
    let sent = sent.lock().unwrap().clone();
    Run {
        state,
        retries,
        sent,
    }
}

fn running(state: &SessionState) -> BTreeMap<String, String> {
    current_config_option_values(state.config_options.as_deref().unwrap_or_default())
}

fn stored(state: &SessionState) -> BTreeMap<String, String> {
    crate::acp::selection::selection_snapshot(state).config_values
}

/// The attach could not confirm Fable: the session runs Sonnet, but the
/// conversation's stored model, and what a fork inherits, stay Fable — even
/// when the agent then pushes Sonnet on its own.
#[tokio::test]
async fn a_failed_config_restore_does_not_store_the_agents_model() {
    let Run { state, sent, .. } = run(1, vec![Then::AgentRuns("sonnet")]).await;
    let state = state.read().await;

    assert_eq!(sent, ["model=claude-fable-5-2", "effort=high"]);
    assert_eq!(running(&state)["model"], "sonnet");
    assert_eq!(running(&state)["effort"], "high");

    let [restore] = state.config_restores.as_slice() else {
        panic!("one pending restore, got {:?}", state.config_restores);
    };
    assert_eq!(restore.config_id, "model");
    assert_eq!(restore.wanted, "Fable 5.2");
    assert_eq!(restore.actual, "Sonnet 5.5");
    assert!(restore.retrying, "codeg still retries: no notice yet");
    assert!(restore
        .error
        .as_deref()
        .is_some_and(|e| e.contains("Couldn't confirm model")));

    assert_eq!(stored(&state)["model"], FABLE);
    assert_eq!(stored(&state)["effort"], "high");
}

/// A retry that lands ends the restore without a trace, and puts back the
/// effort the model switch re-scoped.
#[tokio::test]
async fn a_config_restore_retry_that_succeeds_leaves_nothing_behind() {
    let Run {
        state,
        retries,
        sent,
    } = run(
        2,
        vec![
            Then::Retry { last_try: false },
            Then::Retry { last_try: false },
        ],
    )
    .await;
    assert_eq!(retries, [false, true]);
    assert_eq!(
        sent,
        [
            "model=claude-fable-5-2",
            "effort=high",
            "model=claude-fable-5-2",
            "model=claude-fable-5-2",
            "effort=high",
        ]
    );
    let state = state.read().await;
    assert!(state.config_restores.is_empty());
    assert_eq!(running(&state)["model"], FABLE);
    assert_eq!(running(&state)["effort"], "high");
    assert_eq!(stored(&state)["model"], FABLE);
}

/// Once codeg stops retrying on its own the restore shows (it stops reading
/// as retrying) and is still the conversation's choice.
#[tokio::test]
async fn a_config_restore_that_keeps_failing_shows_after_the_last_try() {
    let Run { state, retries, .. } = run(
        usize::MAX,
        vec![
            Then::Retry { last_try: false },
            Then::Retry { last_try: true },
        ],
    )
    .await;
    assert_eq!(retries, [false, false]);
    let state = state.read().await;
    let [restore] = state.config_restores.as_slice() else {
        panic!("one pending restore, got {:?}", state.config_restores);
    };
    assert!(!restore.retrying);
    assert_eq!(stored(&state)["model"], FABLE);
}

/// A model the user picks is stored as ever, the fallback itself included,
/// and ends the restore.
#[tokio::test]
async fn a_config_pick_by_the_user_still_persists_over_a_pending_restore() {
    let Run { state, .. } = run(usize::MAX, vec![Then::Pick("sonnet")]).await;
    let state = state.read().await;
    assert!(state.config_restores.is_empty());
    assert_eq!(stored(&state)["model"], "sonnet");

    let Run { state, .. } = run(usize::MAX, vec![Then::Pick("default")]).await;
    let state = state.read().await;
    assert!(state.config_restores.is_empty());
    assert_eq!(stored(&state)["model"], "default");
}

/// A pick the agent refuses leaves the restore as it was.
#[tokio::test]
async fn a_refused_config_pick_keeps_the_pending_restore() {
    let Run { state, .. } = run(usize::MAX, vec![Then::Pick(FABLE)]).await;
    let state = state.read().await;
    assert_eq!(state.config_restores.len(), 1);
    assert_eq!(stored(&state)["model"], FABLE);
}
