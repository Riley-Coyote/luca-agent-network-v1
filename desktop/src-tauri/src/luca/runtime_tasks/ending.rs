//! Luca says when a hand-off ends (WP-84).
//!
//! When a message the owner confirmed into one of their Claude Code or Codex
//! sessions finishes, fails or is stopped, one note goes to the conversation
//! it was confirmed in, signed by the resident that proposed it, tagging the
//! owner, through the private delivery lane as it is: no thread, no tools,
//! waking nobody. Nothing is said for any other state.
//!
//! Authority is the owner's confirmation of that very send, stored when the
//! confirmation starts the send (`authorize`); a send confirmed before this
//! version has none and never gets a note. The note is made from exactly what
//! `check_runtime_task_session` answers at that moment (the one shared reader,
//! `session_check::answer_now`) plus the send's own summary. The reply is read
//! for the request only: never stored with the authority, logged, emitted or
//! put in an error. Only the posted note keeps it.
//!
//! Once: the ending's identity (task, state and time, never the reply) is
//! bound to the authority, so one send has one note across restarts and
//! repeated readings. The person's own work goes first; while it keeps the
//! resident busy the note waits, and waiting is not failing. It gives up only
//! 24 hours after the ending, when the conversation no longer holds the owner
//! and the resident, or when the authority's checks fail.

use super::super::{
    managed_cognition,
    runtime_task_delivery::{
        global_runtime_task_delivery_store, verified_conversation_members,
        RuntimeTaskDeliveryApprovalV1, RuntimeTaskDeliveryOperationV1,
        RuntimeTaskDeliveryReceiptV1, RuntimeTaskDeliveryScopeV1, RuntimeTaskDeliveryStateV1,
        RuntimeTaskDeliveryStore, RuntimeTaskSynthesisClaimV1,
    },
};
use super::session_activity::NativeProgressStepV1;
use super::*;
use luca_protocol::{
    canonical_sha256, CanonicalTimestamp, Hex64, ManagedMessagePublishResultV1, OpaqueId,
    RuntimeTaskDeliveryRequestV1, RuntimeTaskDeliveryResultV1, SafeU53, SentMessageEndingStateV1,
    SentMessageEndingV1, SentMessageReplyV1, Sha256Ref, RUNTIME_TASK_DELIVERY_PROTOCOL,
};

/// One window: the lane's own time to write and hand off a note.
const WINDOW_MS: u64 = 180_000;
const LEASE_MS: u64 = WINDOW_MS + 30_000;
/// The lane's draft bound.
const MAX_DRAFT_BYTES: u64 = 16 * 1024;
/// A note not posted within a day of its ending is let go.
const GIVE_UP_MS: i64 = 24 * 60 * 60 * 1000;
/// Between windows while the person's own work keeps the resident busy.
const BUSY_PAUSE: Duration = Duration::from_secs(2);
/// The longest wait between looks at a claim another run left mid-write.
const LEASE_LOOK: Duration = Duration::from_secs(2);
/// Model attempts that ran and failed before the note falls back to the
/// fixed finished words.
const MAX_MODEL_ATTEMPTS: u8 = 2;
/// Before trying again when the relay could not be asked.
const UNREACHABLE_PAUSE: Duration = Duration::from_secs(30);
/// Notes written at once, app-wide: their own, so a long wait never holds
/// back a task's return.
const CAPACITY: usize = 2;
const IDENTITY_DOMAIN: &str = "luca.sent-message-ending.v1";

/// What one window ended with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum WindowEnd {
    /// Nothing more to do now: posted, blocked, given up, or held until the
    /// resident is running again.
    Done,
    /// Try again after this pause.
    Again(Duration),
}

/// How the admission of one request ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Admitted {
    /// The note was published (or already had been).
    Posted,
    /// Never admitted: the person's work kept the resident busy to the
    /// window's deadline, or the window's scope ended first.
    Busy,
    /// A typed refusal: this note can never post.
    Refused,
    /// Started, and its outcome is unknown: the exact outbox decides.
    Ambiguous,
}

/// What an ending reading leads to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Settled {
    /// No authority for this send (confirmed before this version, sent from
    /// the app page itself, or not this send's): nothing, ever.
    NoAuthority,
    /// Not an ending that speaks yet.
    Waiting,
    /// The follow ended without an ending that speaks: the authority closes.
    Closed,
    /// The ending is bound; its note may be written now.
    Write,
    /// The ending was already bound and its note is not writable (posted,
    /// being posted, or let go): nothing more.
    Nothing,
}

fn millis() -> Result<u64, String> {
    u64::try_from(Utc::now().timestamp_millis()).map_err(|_| "Note time is unavailable.".into())
}

fn now() -> Result<CanonicalTimestamp, String> {
    super::super::continuity_jobs::current_canonical_timestamp()
}

fn store(app: &AppHandle) -> Result<Arc<Mutex<RuntimeTaskDeliveryStore>>, String> {
    global_runtime_task_delivery_store(app).map_err(|error| error.to_string())
}

fn opaque(value: &str) -> Result<OpaqueId, String> {
    OpaqueId::parse(value.to_owned()).map_err(|_| "Note identity is invalid.".to_owned())
}

/// The ending that speaks, and when it was written (ms): finished, failed or
/// stopped, for a sent message only.
pub(super) fn speaking(task: &RuntimeTaskProjectionV1) -> Option<(SentMessageEndingStateV1, i64)> {
    if task.operation != RuntimeTaskOperationV1::SendMessage {
        return None;
    }
    let progress = task.native_progress?;
    let state = match progress.step {
        NativeProgressStepV1::Finished => SentMessageEndingStateV1::Finished,
        NativeProgressStepV1::Failed => SentMessageEndingStateV1::Failed,
        NativeProgressStepV1::Interrupted => SentMessageEndingStateV1::Interrupted,
        NativeProgressStepV1::PickedUp
        | NativeProgressStepV1::Working
        | NativeProgressStepV1::NeedsYou
        | NativeProgressStepV1::NotDelivered => return None,
    };
    Some((state, progress.at))
}

/// The follow is over with no ending that speaks: not delivered, or the
/// watch let go (it could never be followed, no news for a day, lost track).
fn follow_over_silently(task: &RuntimeTaskProjectionV1) -> bool {
    speaking(task).is_none()
        && (task.native_watch.is_none()
            || task
                .native_progress
                .is_some_and(|progress| progress.step == NativeProgressStepV1::NotDelivered))
}

/// The digest bound for one ending: its task, state and time, never the reply.
pub(super) fn ending_identity(
    task_id: &OpaqueId,
    state: SentMessageEndingStateV1,
    at: i64,
) -> Result<Sha256Ref, String> {
    let digest = canonical_sha256(&serde_json::json!({
        "domain": IDENTITY_DOMAIN,
        "task_id": task_id,
        "state": state,
        "at": at,
    }))
    .map_err(|_| "Note identity is invalid.".to_owned())?;
    Sha256Ref::parse(format!("sha256:{digest}")).map_err(|_| "Note identity is invalid.".into())
}

/// How long to wait before asking again while the person's work keeps the
/// resident busy, by how long it has waited since the ending: every half
/// second for the first minute, every 5 seconds to 10 minutes, then every
/// 30 seconds.
pub(super) fn busy_pause(waited_ms: i64) -> Duration {
    match waited_ms {
        ..60_000 => Duration::from_millis(500),
        60_000..600_000 => Duration::from_secs(5),
        _ => Duration::from_secs(30),
    }
}

/// The wait before the next window once a window ends busy. Short: the
/// pace inside each window already limits the load, so the note resumes
/// soon after the person's work ends.
pub(super) fn after_busy_window() -> Duration {
    BUSY_PAUSE
}

/// A claim another run left mid-write (the app quit or crashed during it):
/// how long to wait before looking again, until its lease runs out.
pub(super) fn lease_wait(receipt: &RuntimeTaskDeliveryReceiptV1, now_ms: u64) -> Option<Duration> {
    if receipt.state != RuntimeTaskDeliveryStateV1::Synthesizing {
        return None;
    }
    let remaining = receipt
        .synthesis_lease_deadline_unix_ms?
        .checked_sub(now_ms)?;
    (remaining > 0).then(|| Duration::from_millis(remaining).min(LEASE_LOOK))
}

/// Whether a note may be claimed now. Attempts never stop it: after the
/// model attempts run out it posts its fixed words instead.
pub(super) fn note_claimable(receipt: &RuntimeTaskDeliveryReceiptV1, now_ms: u64) -> bool {
    delivery::claimable(receipt, true, now_ms)
}

/// The ending a window posts from: as the check answered it, or, once two
/// model attempts have failed, without the reply, so the note is the fixed
/// finished words and no model is asked again.
pub(super) fn ending_to_post(
    ending: SentMessageEndingV1,
    model_attempts: u8,
) -> SentMessageEndingV1 {
    if model_attempts >= MAX_MODEL_ATTEMPTS && ending.needs_writing() {
        SentMessageEndingV1 {
            reply_untrusted: None,
            ..ending
        }
    } else {
        ending
    }
}

/// A day after the ending, the note is let go.
pub(super) fn gives_up(ended_at: i64, now_ms: i64) -> bool {
    now_ms.saturating_sub(ended_at) >= GIVE_UP_MS
}

/// The authority for the owner's confirmation of `projection`, a send just
/// starting: same owner, relay, community, conversation, resident and task.
pub(super) fn approval_for(
    projection: &RuntimeTaskProjectionV1,
    owner: Hex64,
    binding_ref: Sha256Ref,
    origin: (Sha256Ref, OpaqueId),
    approved_at: CanonicalTimestamp,
) -> Result<RuntimeTaskDeliveryApprovalV1, String> {
    if projection.operation != RuntimeTaskOperationV1::SendMessage
        || projection.control_owner != RuntimeTaskControlOwnerV1::NativeApp
        || owner.as_str() != projection.owner_pubkey
    {
        return Err("Only a confirmed send has an ending note.".into());
    }
    let watch = projection
        .native_watch
        .as_ref()
        .ok_or("A send that cannot be followed has no ending note.")?;
    let input = canonical_sha256(&serde_json::json!({
        "domain": IDENTITY_DOMAIN,
        "task_id": projection.task_id,
        "target_session_ref": projection.target_session_ref,
        "message_sha256": watch.message_sha256,
    }))
    .map_err(|_| "Note authority is invalid.".to_owned())?;
    Ok(RuntimeTaskDeliveryApprovalV1 {
        private_home: false,
        task_id: opaque(&projection.task_id)?,
        owner_pubkey: owner,
        resident_pubkey: Hex64::parse(projection.resident_pubkey.to_ascii_lowercase())
            .map_err(|_| "Note resident identity is invalid.".to_owned())?,
        conversation_id: opaque(&projection.conversation_id)?,
        origin_relay_ref: origin.0,
        origin_community_id: origin.1,
        input_sha256: Sha256Ref::parse(format!("sha256:{input}"))
            .map_err(|_| "Note authority is invalid.".to_owned())?,
        binding_ref,
        runtime_family: projection.runtime_family.clone(),
        operation: RuntimeTaskDeliveryOperationV1::SentMessageEnding,
        target_ref: projection
            .target_session_ref
            .as_deref()
            .map(opaque)
            .transpose()?,
        permission_mode: projection.permission_mode.clone(),
        approved_at,
    })
}

/// Whether `approval` is this send's own note authority.
fn approval_is_for(
    approval: &RuntimeTaskDeliveryApprovalV1,
    task: &RuntimeTaskProjectionV1,
) -> bool {
    approval.operation == RuntimeTaskDeliveryOperationV1::SentMessageEnding
        && task.operation == RuntimeTaskOperationV1::SendMessage
        && approval.task_id.as_str() == task.task_id
        && approval.owner_pubkey.as_str() == task.owner_pubkey
        && approval
            .resident_pubkey
            .as_str()
            .eq_ignore_ascii_case(&task.resident_pubkey)
        && approval.conversation_id.as_str() == task.conversation_id
        && approval.runtime_family == task.runtime_family
        && approval.target_ref.as_ref().map(OpaqueId::as_str) == task.target_session_ref.as_deref()
}

/// The owner's confirmation of this very send starts it: store the one
/// note's authority now, before the message leaves. Called only on the
/// confirmation card's path; a failure here means no note, and nothing else.
pub(super) fn authorize(
    app: &AppHandle,
    projection: &RuntimeTaskProjectionV1,
) -> Result<(), String> {
    let owner = delegation::owner(app)?;
    let resident = Hex64::parse(projection.resident_pubkey.to_ascii_lowercase())
        .map_err(|_| "Note resident identity is invalid.".to_owned())?;
    let binding = managed_cognition::active_binding_ref(&resident)
        .map_err(|_| "The companion is not running; this send has no ending note.".to_owned())?;
    let approval = approval_for(
        projection,
        owner,
        binding,
        delivery::current_origin(app)?,
        now()?,
    )?;
    store(app)?
        .lock()
        .map_err(|_| "Note state is unavailable.".to_owned())?
        .create_authority(approval)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// Read one ending against the store: bind the ending that speaks, close the
/// authority of a follow that ended silently, or do nothing.
pub(super) fn settle(
    store: &mut RuntimeTaskDeliveryStore,
    task: &RuntimeTaskProjectionV1,
    updated_at: CanonicalTimestamp,
) -> Settled {
    let Ok(id) = OpaqueId::parse(task.task_id.clone()) else {
        return Settled::NoAuthority;
    };
    let Some(approval) = store.approval_for_task(&id) else {
        return Settled::NoAuthority;
    };
    if !approval_is_for(&approval, task) {
        return Settled::NoAuthority;
    }
    if let Some((state, at)) = speaking(task) {
        let (Ok(identity), Ok(ended_at)) = (ending_identity(&id, state, at), u64::try_from(at))
        else {
            return Settled::Nothing;
        };
        return match store.bind_sent_message_ending(&id, identity, ended_at, updated_at) {
            Ok(receipt)
                if matches!(
                    receipt.state,
                    RuntimeTaskDeliveryStateV1::PendingSynthesis
                        | RuntimeTaskDeliveryStateV1::Retryable
                        | RuntimeTaskDeliveryStateV1::Synthesizing
                ) =>
            {
                Settled::Write
            }
            _ => Settled::Nothing,
        };
    }
    if follow_over_silently(task) {
        let _ = store.mark_awaiting_result_abandoned(&id, updated_at);
        return Settled::Closed;
    }
    Settled::Waiting
}

/// A sent message's follow changed: if it reached an ending, settle it.
pub(super) fn ended(app: &AppHandle, task: &RuntimeTaskProjectionV1) {
    if task.operation != RuntimeTaskOperationV1::SendMessage {
        return;
    }
    let (Ok(store), Ok(updated_at)) = (store(app), now()) else {
        return;
    };
    let settled = match store.lock() {
        Ok(mut guard) => settle(&mut guard, task, updated_at),
        Err(_) => return,
    };
    if settled == Settled::Write {
        schedule(app.clone(), task.task_id.clone());
    }
}

/// Recovery after a restart or a resident starting: bind an ending read
/// while the app was away, and resume any note not yet posted.
pub(super) fn recover_row(
    app: &AppHandle,
    row: RuntimeTaskDeliveryReceiptV1,
) -> Result<bool, String> {
    match row.state {
        RuntimeTaskDeliveryStateV1::AwaitingResult => {
            load_receipts(app)?;
            let task = memory()
                .lock()
                .map_err(|_| "Task state is unavailable.".to_owned())?
                .projections
                .get(row.task_id.as_str())
                .cloned();
            let Some(task) = task else {
                return Ok(false);
            };
            ended(app, &task);
            Ok(true)
        }
        RuntimeTaskDeliveryStateV1::PendingSynthesis
        | RuntimeTaskDeliveryStateV1::Retryable
        | RuntimeTaskDeliveryStateV1::Synthesizing => {
            schedule(app.clone(), row.task_id.as_str().to_owned());
            Ok(true)
        }
        // Prepared/Submitted belong to the exact outbox; the rest are over.
        _ => Ok(false),
    }
}

/// What the check said, read back: the fields a note is made from.
#[derive(Deserialize)]
struct CheckAnswer {
    state: String,
    #[serde(default)]
    session_label: Option<String>,
    #[serde(default)]
    at: Option<i64>,
    #[serde(default)]
    reply_untrusted: Option<SentMessageReplyV1>,
    notice: String,
}

/// The ending record made from exactly the check's answer: its state, label,
/// time, reply (with truncated and size) and notice, nothing added.
pub(super) fn ending_from_answer(
    answer: &serde_json::Value,
) -> Result<SentMessageEndingV1, String> {
    let answer =
        CheckAnswer::deserialize(answer).map_err(|_| "The check's answer is unreadable.")?;
    let state = match answer.state.as_str() {
        "finished" => SentMessageEndingStateV1::Finished,
        "failed" => SentMessageEndingStateV1::Failed,
        "interrupted" => SentMessageEndingStateV1::Interrupted,
        _ => return Err("The check's answer is not an ending that speaks.".into()),
    };
    let at = answer
        .at
        .and_then(|at| u64::try_from(at).ok())
        .and_then(|at| SafeU53::new(at).ok())
        .ok_or("The check's answer has no ending time.")?;
    Ok(SentMessageEndingV1 {
        state,
        session_label: answer.session_label,
        ended_at_unix_ms: at,
        reply_untrusted: answer.reply_untrusted,
        notice: answer.notice,
    })
}

/// The one request for this note: the check's answer, the send's summary and
/// the ending time. No conversation, memory, persona, tool or model choice.
pub(super) fn request_for(
    claim: &RuntimeTaskSynthesisClaimV1,
    task: &RuntimeTaskProjectionV1,
    ending: SentMessageEndingV1,
    deadline_unix_ms: u64,
) -> Result<RuntimeTaskDeliveryRequestV1, String> {
    let (result_sha256, result_total_bytes) =
        RuntimeTaskDeliveryRequestV1::sent_message_ending_evidence(&ending)
            .map_err(|_| "The note's record is invalid.".to_owned())?;
    let request = RuntimeTaskDeliveryRequestV1 {
        protocol: RUNTIME_TASK_DELIVERY_PROTOCOL.to_owned(),
        delivery_id: claim.delivery_id.clone(),
        task_id: claim.task_id.clone(),
        owner_pubkey: claim.owner_pubkey.clone(),
        resident_pubkey: claim.resident_pubkey.clone(),
        conversation_id: claim.conversation_id.clone(),
        binding_ref: claim.binding_ref.clone(),
        result_sha256,
        runtime_family: task.runtime_family.clone(),
        summary: task.summary.clone(),
        result_excerpt: String::new(),
        result_total_bytes,
        result_is_excerpt: false,
        quote_result: false,
        deadline_unix_ms: SafeU53::new(deadline_unix_ms)
            .map_err(|_| "The note's deadline is invalid.".to_owned())?,
        max_draft_bytes: SafeU53::new(MAX_DRAFT_BYTES)
            .map_err(|_| "The note's bound is invalid.".to_owned())?,
        sent_message_ending: Some(ending),
    };
    request
        .validate()
        .map_err(|_| "The note's request is invalid.".to_owned())?;
    Ok(request)
}

/// How one admission ended, from the lane's own polling result.
pub(super) fn admitted(
    admission: Result<
        Option<Result<RuntimeTaskDeliveryResultV1, managed_cognition::ManagedCognitionError>>,
        String,
    >,
    request: &RuntimeTaskDeliveryRequestV1,
) -> Admitted {
    match admission {
        Ok(None) | Err(_) => Admitted::Busy,
        Ok(Some(Ok(result))) => {
            if result.validate_against(request).is_err() {
                return Admitted::Refused;
            }
            match result.publication {
                ManagedMessagePublishResultV1::Published { .. }
                | ManagedMessagePublishResultV1::Replayed { .. } => Admitted::Posted,
                ManagedMessagePublishResultV1::Unavailable { .. } => Admitted::Ambiguous,
                _ => Admitted::Refused,
            }
        }
        Ok(Some(Err(managed_cognition::ManagedCognitionError::Invalid))) => Admitted::Refused,
        Ok(Some(Err(_))) => Admitted::Ambiguous,
    }
}

fn inflight() -> &'static Mutex<std::collections::HashSet<String>> {
    static ACTIVE: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

fn shutting_down(app: &AppHandle) -> bool {
    app.state::<crate::app_state::AppState>()
        .shutdown_started
        .load(std::sync::atomic::Ordering::Acquire)
}

/// Run one note's windows until it is done. One runner per note; the shared
/// capacity is taken per window, never across a wait.
fn schedule(app: AppHandle, id: String) {
    let Ok(mut active) = inflight().lock() else {
        return;
    };
    if !active.insert(id.clone()) {
        return;
    }
    drop(active);
    tauri::async_runtime::spawn(async move {
        static SLOTS: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();
        let slots =
            Arc::clone(SLOTS.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(CAPACITY))));
        loop {
            if shutting_down(&app) {
                break;
            }
            let Ok(permit) = Arc::clone(&slots).acquire_owned().await else {
                break;
            };
            let work_app = app.clone();
            let work_id = id.clone();
            let end =
                tauri::async_runtime::spawn_blocking(move || run_window(&work_app, &work_id)).await;
            drop(permit);
            match end {
                Ok(Ok(WindowEnd::Again(pause))) => tokio::time::sleep(pause).await,
                Ok(Ok(WindowEnd::Done)) => break,
                Ok(Err(_)) | Err(_) => {
                    luca_log!(info, "luca-runtime-tasks: an ending note could not run now");
                    break;
                }
            }
        }
        if let Ok(mut active) = inflight().lock() {
            active.remove(&id);
        }
    });
}

fn block(app: &AppHandle, id: &OpaqueId) -> Result<WindowEnd, String> {
    let _ = store(app)?
        .lock()
        .map_err(|_| "Note state is unavailable.".to_owned())?
        .mark_preflight_blocked(id, millis()?, now()?);
    Ok(WindowEnd::Done)
}

fn hold(app: &AppHandle, id: &OpaqueId, then: WindowEnd) -> Result<WindowEnd, String> {
    let _ = store(app)?
        .lock()
        .map_err(|_| "Note state is unavailable.".to_owned())?
        .mark_pending_retryable(id, now()?);
    Ok(then)
}

/// One window: check everything, read the check, claim, ask the lane, and
/// settle what came back.
fn run_window(app: &AppHandle, id: &str) -> Result<WindowEnd, String> {
    let task_id = opaque(id)?;
    let shared = store(app)?;
    let (receipt, approval) = {
        let mut guard = shared
            .lock()
            .map_err(|_| "Note state is unavailable.".to_owned())?;
        guard
            .recover_expired_synthesis(&task_id, millis()?, now()?)
            .map_err(|error| error.to_string())?;
        (
            guard.receipt_for_task(&task_id),
            guard.approval_for_task(&task_id),
        )
    };
    let (Some(receipt), Some(approval)) = (receipt, approval) else {
        return Ok(WindowEnd::Done);
    };
    if approval.operation != RuntimeTaskDeliveryOperationV1::SentMessageEnding {
        return Ok(WindowEnd::Done);
    }
    // Left mid-write by a run that quit: wait out its lease, then claim.
    if let Some(pause) = lease_wait(&receipt, millis()?) {
        return Ok(WindowEnd::Again(pause));
    }
    if !note_claimable(&receipt, millis()?) {
        return Ok(WindowEnd::Done);
    }
    // Another owner or community is active: wait for recovery under its own.
    let origin = delivery::current_origin(app)?;
    if delegation::owner(app)? != approval.owner_pubkey
        || origin
            != (
                approval.origin_relay_ref.clone(),
                approval.origin_community_id.clone(),
            )
    {
        return Ok(WindowEnd::Done);
    }
    load_receipts(app)?;
    let task = memory()
        .lock()
        .map_err(|_| "Task state is unavailable.".to_owned())?
        .projections
        .get(id)
        .cloned();
    let Some(task) = task else {
        return Ok(WindowEnd::Done);
    };
    let Some((state, at)) = speaking(&task).filter(|_| approval_is_for(&approval, &task)) else {
        return block(app, &task_id);
    };
    if receipt.result_sha256.as_ref() != Some(&ending_identity(&task_id, state, at)?) {
        return block(app, &task_id);
    }
    if gives_up(at, Utc::now().timestamp_millis()) {
        return block(app, &task_id);
    }
    // A resident that isn't running holds the note until it runs again.
    let (Ok(binding), Ok(epoch)) = (
        managed_cognition::active_binding_ref(&approval.resident_pubkey),
        managed_cognition::active_session_epoch(&approval.resident_pubkey),
    ) else {
        return hold(app, &task_id, WindowEnd::Done);
    };
    match home_holds(
        verified_conversation_members(app, &approval.conversation_id),
        &approval,
    ) {
        Some(true) => {}
        Some(false) => return block(app, &task_id),
        None => return hold(app, &task_id, WindowEnd::Again(UNREACHABLE_PAUSE)),
    }
    let ending = match ending_from_answer(&session_check::answer_now(app, &task, Utc::now())) {
        Ok(ending)
            if ending.state == state
                && i64::try_from(ending.ended_at_unix_ms.get()).ok() == Some(at) =>
        {
            ending_to_post(ending, receipt.synthesis_attempts)
        }
        _ => return block(app, &task_id),
    };
    let asks_model = ending.needs_writing();
    let delivery_id = receipt
        .delivery_id
        .clone()
        .ok_or_else(|| "Note identity is unavailable.".to_owned())?;
    let scope = RuntimeTaskDeliveryScopeV1 {
        owner_pubkey: approval.owner_pubkey.clone(),
        resident_pubkey: approval.resident_pubkey.clone(),
        conversation_id: approval.conversation_id.clone(),
        origin_relay_ref: origin.0,
        origin_community_id: origin.1,
        binding_ref: binding,
        session_epoch: epoch.get(),
    };
    let claim = shared
        .lock()
        .map_err(|_| "Note state is unavailable.".to_owned())?
        .claim_synthesis(&delivery_id, &scope, millis()?, LEASE_MS, now()?)
        .map_err(|error| error.to_string())?;
    let deadline = millis()?.saturating_add(WINDOW_MS);
    let request = match request_for(&claim, &task, ending, deadline) {
        Ok(request) => request,
        Err(_) => {
            let _ = shared
                .lock()
                .map_err(|_| "Note state is unavailable.".to_owned())?
                .block_unstarted_synthesis(&claim, now()?);
            return Ok(WindowEnd::Done);
        }
    };
    let waited = || busy_pause(Utc::now().timestamp_millis().saturating_sub(at));
    let admission = delivery::await_admission_paced(
        || window_remaining(app, &claim, deadline),
        || managed_cognition::request_runtime_task(&request, epoch),
        thread::sleep,
        waited,
    );
    match admitted(admission, &request) {
        Admitted::Posted => Ok(WindowEnd::Done),
        Admitted::Busy => {
            let _ = shared
                .lock()
                .map_err(|_| "Note state is unavailable.".to_owned())?
                .release_busy_synthesis(&claim, now()?);
            Ok(WindowEnd::Again(after_busy_window()))
        }
        // A model attempt that ran and was refused counts; once two have,
        // the fixed words are posted instead.
        Admitted::Refused if asks_model => {
            let _ = shared
                .lock()
                .map_err(|_| "Note state is unavailable.".to_owned())?
                .release_synthesis_retryable(&claim.delivery_id, claim.session_epoch, now()?);
            Ok(WindowEnd::Again(BUSY_PAUSE))
        }
        Admitted::Refused => {
            let _ = shared
                .lock()
                .map_err(|_| "Note state is unavailable.".to_owned())?
                .mark_synthesis_blocked(&claim.delivery_id, claim.session_epoch, now()?);
            Ok(WindowEnd::Done)
        }
        Admitted::Ambiguous => settle_ambiguous(app, &shared, &task_id, &claim, asks_model),
    }
}

/// Whether the confirmed conversation still holds the owner and the resident:
/// `None` when the relay could not say (asked again later), `Some(false)` when
/// it no longer does (no note, ever).
pub(super) fn home_holds(
    members: Result<std::collections::BTreeSet<Hex64>, String>,
    approval: &RuntimeTaskDeliveryApprovalV1,
) -> Option<bool> {
    let members = members.ok()?;
    Some(members.contains(&approval.owner_pubkey) && members.contains(&approval.resident_pubkey))
}

/// The lane's own poll check, without asking the relay each time: the
/// membership was proven for this window and the publisher proves it again.
fn window_remaining(
    app: &AppHandle,
    claim: &RuntimeTaskSynthesisClaimV1,
    deadline_unix_ms: u64,
) -> Result<Option<u64>, String> {
    if !delivery::admission_scope_is_current(app, claim)? {
        return Ok(None);
    }
    let shared = store(app)?;
    let guard = shared
        .lock()
        .map_err(|_| "Note state is unavailable.".to_owned())?;
    let remaining = deadline_unix_ms.saturating_sub(millis()?);
    Ok((remaining > 0 && guard.has_synthesis_claim(claim)).then_some(remaining))
}

/// A started request with no clear answer: exact outbox bytes win. Wait
/// through the lease; only an untouched claim becomes retryable. It counts
/// as a model attempt only when the model was asked (`asked_model`).
fn settle_ambiguous(
    app: &AppHandle,
    shared: &Arc<Mutex<RuntimeTaskDeliveryStore>>,
    task_id: &OpaqueId,
    claim: &RuntimeTaskSynthesisClaimV1,
    asked_model: bool,
) -> Result<WindowEnd, String> {
    loop {
        let state = shared
            .lock()
            .map_err(|_| "Note state is unavailable.".to_owned())?
            .receipt_for_task(task_id)
            .map(|receipt| receipt.state);
        if state != Some(RuntimeTaskDeliveryStateV1::Synthesizing) || shutting_down(app) {
            return Ok(WindowEnd::Done);
        }
        let remaining = claim.lease_deadline_unix_ms.saturating_sub(millis()?);
        if remaining == 0 {
            break;
        }
        thread::sleep(Duration::from_millis(remaining.min(2_000)));
    }
    let mut guard = shared
        .lock()
        .map_err(|_| "Note state is unavailable.".to_owned())?;
    let _ = if asked_model {
        guard.release_synthesis_retryable(&claim.delivery_id, claim.session_epoch, now()?)
    } else {
        guard.release_uncounted_synthesis(claim, now()?)
    };
    Ok(WindowEnd::Again(BUSY_PAUSE))
}

#[cfg(test)]
#[path = "ending_tests.rs"]
mod tests;
