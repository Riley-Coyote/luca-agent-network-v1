//! Ephemeral owner answers to runtime questions, independent of permissions.

use std::{
    collections::{BTreeMap, HashMap},
    sync::{mpsc, Mutex, OnceLock},
    time::{Duration, Instant},
};

use luca_protocol::{
    ManagedInputActionV1, ManagedInputDecisionV1, ManagedInputRequestV1, ManagedInputValueV1,
};
use tauri::{AppHandle, Emitter, Manager};

use super::managed_dispatch_store::PersonWaitLink;

const PENDING_EVENT: &str = "managed-input-pending";
const RESOLVED_EVENT: &str = "managed-input-resolved";
const MAX_PENDING: usize = 64;
const POLL_INTERVAL: Duration = Duration::from_millis(100);

struct Pending {
    owner: String,
    request: ManagedInputRequestV1,
    request_hash: String,
    deadline: Instant,
    /// When the desktop raised this card (unix ms, the desktop's own clock).
    asked_at_unix_ms: u64,
    /// The day-long ceiling of the dispatch this card is linked to (unix
    /// seconds), when it is linked to one.
    ceiling_unix_secs: Option<u64>,
    // Taking the sender leaves an answer-free tombstone until waiter cleanup.
    tx: Option<mpsc::Sender<Delivery>>,
}

/// One answer on its way to the waiting card.
struct Delivery {
    decision: ManagedInputDecisionV1,
    /// When the owner gave it (unix ms, the desktop's clock); `None` when it
    /// is not the owner's answer but the card being closed.
    owner_answered_at_unix_ms: Option<u64>,
}

/// May an owner's answer to a card count, and so (once it has reached the
/// waiting turn) extend that turn's dispatch? One rule for questions and
/// approvals: the one answering is the owner the card was raised for, the
/// card is not past its deadline, it is still waiting, and its dispatch's
/// day has not passed (`past_ceiling`, from [`ceiling_passed`]): after that
/// day no answer can lead anywhere (WP-82).
pub(crate) fn answer_may_count(
    raised_for: &str,
    answering: Option<&str>,
    deadline: Instant,
    now: Instant,
    still_waiting: bool,
    past_ceiling: bool,
) -> bool {
    answering == Some(raised_for) && now < deadline && still_waiting && !past_ceiling
}

/// Whether a card's dispatch day has passed at `now_unix_ms`, the desktop's
/// wall clock (WP-82). The card's own deadline runs on the steady clock,
/// which stops while the Mac sleeps; this one does not. A card linked to no
/// dispatch has no such day.
pub(crate) fn ceiling_passed(ceiling_unix_secs: Option<u64>, now_unix_ms: u64) -> bool {
    ceiling_unix_secs.is_some_and(|ceiling| now_unix_ms / 1000 >= ceiling)
}

/// What an owner's answer that reached its turn may renew: the turn's
/// dispatch, by the time between the desktop's own two stamps. It travels
/// with the answer and is applied only once the answer has been written to
/// the waiting turn and was not withdrawn (WP-82).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OwnerCredit {
    pub(crate) link: PersonWaitLink,
    pub(crate) asked_at_unix_ms: u64,
    pub(crate) answered_at_unix_ms: u64,
}

impl OwnerCredit {
    /// The credit for an owner's answer to a linked card; nothing for a card
    /// no dispatch is linked to, or for a close that was not the owner's.
    pub(crate) fn for_answer(
        link: Option<&PersonWaitLink>,
        asked_at_unix_ms: u64,
        owner_answered_at_unix_ms: Option<u64>,
    ) -> Option<Self> {
        Some(Self {
            link: link?.clone(),
            asked_at_unix_ms,
            answered_at_unix_ms: owner_answered_at_unix_ms?,
        })
    }

    /// Move the dispatch's window by the wait. Call only after the answer was
    /// written to the waiting turn and nothing withdrew it.
    pub(crate) fn apply(&self) {
        super::managed_dispatch_store::extend_for_owner_answer_global(self);
    }
}

#[derive(Default)]
struct InputRegistry {
    entries: HashMap<String, Pending>,
}

impl InputRegistry {
    #[cfg(test)]
    fn insert(
        &mut self,
        bound_owner: String,
        request: ManagedInputRequestV1,
        deadline: Instant,
    ) -> Result<(String, mpsc::Receiver<Delivery>), String> {
        self.insert_card(bound_owner, request, deadline, 0, None)
    }

    fn insert_card(
        &mut self,
        bound_owner: String,
        request: ManagedInputRequestV1,
        deadline: Instant,
        asked_at_unix_ms: u64,
        ceiling_unix_secs: Option<u64>,
    ) -> Result<(String, mpsc::Receiver<Delivery>), String> {
        request.validate().map_err(str::to_owned)?;
        let request_hash = luca_protocol::canonical_sha256(&request)
            .map_err(|_| "Question encoding is invalid.".to_owned())?;
        if self.entries.len() >= MAX_PENDING
            || self
                .entries
                .values()
                .any(|p| p.request_hash == request_hash)
        {
            return Err("This question is already waiting or the registry is full.".into());
        }
        // A stale renderer answer cannot target an identical later question.
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = mpsc::channel();
        self.entries.insert(
            id.clone(),
            Pending {
                owner: bound_owner,
                request,
                request_hash,
                deadline,
                asked_at_unix_ms,
                ceiling_unix_secs,
                tx: Some(tx),
            },
        );
        Ok((id, rx))
    }

    fn list(&self, current_owner: &str, now: Instant) -> Vec<PendingManagedInput> {
        self.entries
            .iter()
            .filter(|(_, p)| p.owner == current_owner && p.tx.is_some() && now < p.deadline)
            .map(|(id, p)| PendingManagedInput {
                pending_id: id.clone(),
                request: p.request.clone(),
                asked_at_ms: p.asked_at_unix_ms,
            })
            .collect()
    }

    fn contains_scope(&self, id: &str) -> bool {
        self.entries.contains_key(id)
    }

    fn resolve(
        &mut self,
        current_owner: &str,
        pending_id: &str,
        action: ManagedInputActionV1,
        answers: BTreeMap<String, ManagedInputValueV1>,
        now: Instant,
    ) -> Result<(), String> {
        self.resolve_at(
            current_owner,
            pending_id,
            action,
            answers,
            now,
            now_unix_ms(),
        )
    }

    /// [`resolve`](Self::resolve), stamping the owner's answer with
    /// `answered_at_unix_ms`.
    fn resolve_at(
        &mut self,
        current_owner: &str,
        pending_id: &str,
        action: ManagedInputActionV1,
        answers: BTreeMap<String, ManagedInputValueV1>,
        now: Instant,
        answered_at_unix_ms: u64,
    ) -> Result<(), String> {
        let pending = self
            .entries
            .get_mut(pending_id)
            .filter(|p| {
                answer_may_count(
                    &p.owner,
                    Some(current_owner),
                    p.deadline,
                    now,
                    p.tx.is_some(),
                    ceiling_passed(p.ceiling_unix_secs, answered_at_unix_ms),
                )
            })
            .ok_or("This question is expired, cancelled or belongs to another owner.")?;
        let answer = decision(&pending.request, action, answers);
        answer
            .validate_for(&pending.request)
            .map_err(str::to_owned)?;
        let tx = pending
            .tx
            .take()
            .ok_or("This question is no longer waiting.")?;
        tx.send(Delivery {
            decision: answer,
            owner_answered_at_unix_ms: Some(answered_at_unix_ms),
        })
        .map_err(|_| "This question is no longer waiting.".to_owned())?;
        Ok(())
    }

    fn cancel_matching(&mut self, matches: impl Fn(&Pending) -> bool) {
        self.entries.retain(|_, p| {
            if !matches(p) {
                return true;
            }
            if let Some(tx) = p.tx.take() {
                let closed = decision(&p.request, ManagedInputActionV1::Cancelled, BTreeMap::new());
                let _ = tx.send(Delivery {
                    decision: closed,
                    owner_answered_at_unix_ms: None,
                });
            }
            false
        });
    }
}

/// Private current-question projection; no answer is retained here.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingManagedInput {
    pub pending_id: String,
    pub request: ManagedInputRequestV1,
    /// When the desktop raised the card (unix ms), for "Waiting 12 min".
    pub asked_at_ms: u64,
}

/// The desktop's own wall clock, in unix milliseconds.
pub(crate) fn now_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
        })
}

fn registry() -> &'static Mutex<InputRegistry> {
    static REGISTRY: OnceLock<Mutex<InputRegistry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(InputRegistry::default()))
}

fn owner(app: &AppHandle) -> Result<String, String> {
    Ok(app
        .state::<crate::app_state::AppState>()
        .signing_keys()?
        .public_key()
        .to_hex())
}

fn decision(
    request: &ManagedInputRequestV1,
    action: ManagedInputActionV1,
    answers: BTreeMap<String, ManagedInputValueV1>,
) -> ManagedInputDecisionV1 {
    ManagedInputDecisionV1 {
        protocol: request.protocol.clone(),
        resident_pubkey: request.resident_pubkey.clone(),
        session_epoch: request.session_epoch,
        turn_id: request.turn_id.clone(),
        conversation_id: request.conversation_id.clone(),
        provider_session_id: request.provider_session_id.clone(),
        acp_request_id: request.acp_request_id.clone(),
        tool_call_id: request.tool_call_id.clone(),
        action,
        answers,
    }
}

/// Where one open question stands while it waits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CardScope {
    /// Still wanted: the same owner, nothing closed, inside its limit.
    Wanted,
    /// Everything else held, but it ran out its whole limit unanswered, or
    /// its dispatch's day passed (WP-82).
    RanOut,
    /// Closed some other way first: the owner changed, the asking side let
    /// it go, or the app is shutting down.
    Closed,
}

fn card_scope(
    bound_owner: &str,
    current_owner: Option<&str>,
    closed: bool,
    shutdown: bool,
    deadline: Instant,
    now: Instant,
    past_ceiling: bool,
) -> CardScope {
    if current_owner != Some(bound_owner) || closed || shutdown {
        CardScope::Closed
    } else if now >= deadline || past_ceiling {
        CardScope::RanOut
    } else {
        CardScope::Wanted
    }
}

#[cfg(test)]
fn scope_survives(
    bound_owner: &str,
    current_owner: Option<&str>,
    closed: bool,
    shutdown: bool,
    deadline: Instant,
    now: Instant,
) -> bool {
    card_scope(
        bound_owner,
        current_owner,
        closed,
        shutdown,
        deadline,
        now,
        false,
    ) == CardScope::Wanted
}

/// A question that ran out leaves the same trail line an approval does
/// (WP-82): once, owner and room alike, with no word of the question in it.
fn record_ran_out(app: &AppHandle, request: &ManagedInputRequestV1) {
    let Ok(scope) = super::activity_trace::host_scope(app) else {
        return;
    };
    super::activity_trace::record_permission(
        app,
        &scope,
        request.resident_pubkey.as_str(),
        request.conversation_id.as_str(),
        None,
        request.turn_id.as_str(),
        super::managed_permission::NO_ANSWER_IN_TIME,
        super::managed_permission::NO_ANSWER_IN_TIME,
        false,
    );
}

/// Await one answer while the host, active owner and exact task scope survive.
///
/// Returns the answer for the waiting turn and, when it is the owner's own
/// answer to a linked card, the credit the caller applies once the answer
/// has been written to that turn and nothing withdrew it.
pub(crate) fn await_response(
    app: &AppHandle,
    request: ManagedInputRequestV1,
    mut closed: impl FnMut() -> bool,
) -> (ManagedInputDecisionV1, Option<OwnerCredit>) {
    let cancelled = || {
        (
            decision(&request, ManagedInputActionV1::Cancelled, BTreeMap::new()),
            None,
        )
    };
    if request.validate().is_err() || closed() {
        return cancelled();
    }
    let Ok(bound_owner) = owner(app) else {
        return cancelled();
    };
    let deadline =
        Instant::now() + Duration::from_secs(luca_protocol::MANAGED_PERMISSION_TIMEOUT_SECS);
    let asked_at_unix_ms = now_unix_ms();
    let link = PersonWaitLink::for_card(
        request.resident_pubkey.as_str(),
        request.session_epoch.get(),
        request.conversation_id.as_str(),
        request.turn_id.as_str(),
    );
    let ceiling_unix_secs = link.as_ref().map(|link| link.ceiling_unix_secs);
    let (id, rx) = {
        let Ok(mut entries) = registry().lock() else {
            return cancelled();
        };
        if closed()
            || !owner(app).is_ok_and(|current| current == bound_owner)
            || app
                .state::<crate::app_state::AppState>()
                .shutdown_started
                .load(std::sync::atomic::Ordering::Acquire)
        {
            return cancelled();
        }
        let Ok(pending) = entries.insert_card(
            bound_owner.clone(),
            request.clone(),
            deadline,
            asked_at_unix_ms,
            ceiling_unix_secs,
        ) else {
            return cancelled();
        };
        pending
    };
    let _ = app.emit(
        PENDING_EVENT,
        PendingManagedInput {
            pending_id: id.clone(),
            request: request.clone(),
            asked_at_ms: asked_at_unix_ms,
        },
    );
    let mut survives = || {
        card_scope(
            &bound_owner,
            owner(app).ok().as_deref(),
            closed(),
            app.state::<crate::app_state::AppState>()
                .shutdown_started
                .load(std::sync::atomic::Ordering::Acquire),
            deadline,
            Instant::now(),
            ceiling_passed(ceiling_unix_secs, now_unix_ms()),
        )
    };
    let mut ran_out = false;
    let response = loop {
        match survives() {
            CardScope::Wanted => {}
            state => {
                ran_out = state == CardScope::RanOut;
                break cancelled();
            }
        }
        match rx.recv_timeout(POLL_INTERVAL) {
            Ok(delivery) => {
                if survives() != CardScope::Wanted
                    || !registry()
                        .lock()
                        .is_ok_and(|entries| entries.contains_scope(&id))
                    || delivery.decision.validate_for(&request).is_err()
                {
                    break cancelled();
                }
                let credit = OwnerCredit::for_answer(
                    link.as_ref(),
                    asked_at_unix_ms,
                    delivery.owner_answered_at_unix_ms,
                );
                break (delivery.decision, credit);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break cancelled(),
        }
    };
    if let Ok(mut entries) = registry().lock() {
        entries.entries.remove(&id);
    }
    let _ = app.emit(
        RESOLVED_EVENT,
        serde_json::json!({"pendingId":id,"action":response.0.action}),
    );
    if ran_out {
        record_ran_out(app, &request);
    }
    response
}

/// Return only the active owner's current questions, not prior answer history.
pub(crate) fn list_pending(app: &AppHandle) -> Result<Vec<PendingManagedInput>, String> {
    let current = owner(app)?;
    let entries = registry()
        .lock()
        .map_err(|_| "Question registry is unavailable.".to_owned())?;
    Ok(entries.list(&current, Instant::now()))
}

/// Resolve one exact request, validating every value before consuming its slot.
pub(crate) fn resolve(
    app: &AppHandle,
    pending_id: &str,
    action: ManagedInputActionV1,
    answers: BTreeMap<String, ManagedInputValueV1>,
) -> Result<(), String> {
    let current = owner(app)?;
    // The owner's answer carries when it was given; what it may renew is
    // applied only once it reaches the waiting turn (`await_response`).
    registry()
        .lock()
        .map_err(|_| "Question registry is unavailable.".to_owned())?
        .resolve(&current, pending_id, action, answers, Instant::now())
}

/// Cancel only questions attached to an exited/replaced exact host epoch.
pub(crate) fn cancel_session(resident: &str, epoch: u64) {
    if let Ok(mut entries) = registry().lock() {
        entries.cancel_matching(|p| {
            p.request.resident_pubkey.as_str() == resident && p.request.session_epoch.get() == epoch
        });
    }
}

/// Closing the app cancels every ephemeral question without granting anything.
pub(crate) fn cancel_all() {
    if let Ok(mut entries) = registry().lock() {
        entries.cancel_matching(|_| true);
    }
}

#[cfg(test)]
#[path = "managed_input_tests.rs"]
mod tests;
