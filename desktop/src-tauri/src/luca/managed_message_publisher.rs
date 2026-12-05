//! Concrete resident-authorized publication and restart reconciliation.
//!
//! The final kind-9 event is already signed and frozen by the desktop broker.
//! This module submits the retained canonical JSON bytes directly; only the
//! per-request NIP-98 authorization event is freshly signed.

use crate::data_dir::BuzzPathExt;
use std::{
    collections::BTreeSet,
    io::Read,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use luca_protocol::{
    ArtifactReceiptStateV1, ExchangeTurnTag, Hex64, ManagedFinalAttachmentV1,
    ManagedMessagePublishRequestV1, OpaqueId, SafeU53, Sha256Ref, MAX_FINAL_ATTACHMENTS,
    MAX_FINAL_DRAFT_BYTES,
};
use nostr::{Event, JsonUtil, Keys, Kind};
use reqwest::Method;
use tauri::{AppHandle, Emitter, Manager};

use super::{
    exchange::{classify_exchange_refusal, ExchangeDenial, ExchangeNote, ExchangeRefusal},
    exchange_plan::{ExchangePlan, ExchangeResolver},
    exchange_relay::{AppExchangeRelay, ExchangeRelay},
    exchange_store::{global_exchange_store, ExchangeStore},
    managed_dispatch_store::{
        DispatchAuthorizationError, ManagedDispatchReconciliation, ManagedDispatchStore,
    },
    managed_message_outbox::{
        ManagedMessageOutbox, ManagedMessagePublicationAuthority, ManagedOutboxReconcileEntry,
        ManagedOutboxState, ManagedPublicationAuthorityError,
    },
    runtime_task_delivery::{
        community_id_for_relay_ref, global_runtime_task_delivery_store, origin_relay_ref,
        RuntimeTaskDeliveryError, RuntimeTaskDeliveryReconciliationV1, RuntimeTaskDeliveryScopeV1,
        RuntimeTaskDeliveryStateV1, RuntimeTaskDeliveryStore,
    },
};

const RELAY_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const RECONCILE_REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_RELAY_RESPONSE_BYTES: u64 = 64 * 1024;

fn publication_failure_category(error: ManagedPublicationAuthorityError) -> &'static str {
    match error {
        ManagedPublicationAuthorityError::Unavailable => "unavailable",
        ManagedPublicationAuthorityError::Denied => "denied",
        ManagedPublicationAuthorityError::Cancelled => "cancelled",
        ManagedPublicationAuthorityError::Invalid => "invalid",
        ManagedPublicationAuthorityError::ExchangeDenied(_) => "exchange_denied",
        ManagedPublicationAuthorityError::ExchangeTurnTaken => "exchange_turn_taken",
    }
}

// Correlate only a validated public event ID, integer epoch and fixed labels.
// Never format the request, signed draft, outbox, transport error or refusal text.
fn publication_failure(
    request: &ManagedMessagePublishRequestV1,
    stage: &'static str,
    error: ManagedPublicationAuthorityError,
) -> ManagedPublicationAuthorityError {
    let dispatch = Hex64::parse(request.dispatch_receipt_id.as_str().to_owned()).ok();
    luca_log!(
        warn,
        "luca-publication: dispatch={} epoch={} stage={} category={}",
        dispatch.as_ref().map_or("invalid", Hex64::as_str),
        request.cancellation_epoch.get(),
        stage,
        publication_failure_category(error)
    );
    error
}

/// Exact dispatch receipts retained in the decrypted publication outbox.
///
/// Startup recovery passes this snapshot to the runtime-task authority only
/// after the previous broker has been invalidated. Keeping every receipt (not
/// just runtime-task-shaped IDs) makes the absence proof conservatively broad.
pub(crate) fn retained_outbox_dispatch_receipt_ids(
    outbox: &ManagedMessageOutbox,
) -> BTreeSet<OpaqueId> {
    outbox
        .reconciliation_entries()
        .into_iter()
        .map(|entry| entry.request.dispatch_receipt_id)
        .collect()
}

#[derive(Debug)]
enum ManagedRelaySubmitOutcome {
    Response(crate::relay::SubmitEventResponse),
    TerminalRejected {
        /// The relay's own words, when it gave any. The exchange gates answer
        /// with `restricted: exchange …`, and that sentence is the difference
        /// between "re-sign on the next turn" and "this reply is held".
        reason: Option<String>,
    },
    Retryable,
}
/// The owner-key authority this publisher uses to mint, count, and explain.
struct ExchangeAuthority {
    relay: Box<dyn ExchangeRelay>,
    store: Arc<Mutex<ExchangeStore>>,
}

#[derive(Debug)]
enum ManagedRelayProbeOutcome {
    Present(crate::relay::SubmitEventResponse),
    Absent,
    TerminalRejected,
    Retryable,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TaskPublicationScope {
    Live,
    FrozenSubmit,
    ObserveSubmitted,
}

enum SerializedSubmission {
    Accepted,
    Published,
    Cancelled,
    Rejected,
    Retryable,
    Invalid,
    /// The turn collided. The dispatch keeps its authority so the same draft can
    /// be re-signed on a free turn.
    ExchangeTurnTaken,
    /// The exchange refused the reply outright. Terminal, and explained — the
    /// denial travels so the room's sentence matches the resident's code.
    ExchangeHeld(ExchangeDenial),
}

trait ManagedRelayTransport: Send {
    /// Read-only reconciliation. Never give this path a signed draft to send.
    fn observe_id(&mut self, event_id: &Hex64, timeout: Duration) -> ManagedRelayProbeOutcome;

    fn submit_exact(
        &mut self,
        signed_event_json: &str,
        timeout: Duration,
    ) -> ManagedRelaySubmitOutcome;

    fn probe_exact(
        &mut self,
        signed_event_json: &str,
        expected_event_id: &str,
        timeout: Duration,
    ) -> ManagedRelayProbeOutcome;
}

struct HttpManagedRelayTransport {
    client: reqwest::blocking::Client,
    resident_keys: Keys,
    relay_http_base: String,
    auth_tag: Option<String>,
}

impl HttpManagedRelayTransport {
    fn new(resident_keys: Keys, relay_url: &str, auth_tag: Option<String>) -> Result<Self, String> {
        let client = reqwest::blocking::Client::builder()
            .build()
            .map_err(|error| format!("build managed publication client: {error}"))?;
        Ok(Self {
            client,
            resident_keys,
            relay_http_base: crate::relay::relay_http_base_url(relay_url)
                .trim_end_matches('/')
                .to_owned(),
            auth_tag,
        })
    }

    fn post_exact(
        &self,
        path: &str,
        body: Vec<u8>,
        timeout: Duration,
    ) -> Result<reqwest::blocking::Response, String> {
        let url = format!("{}{path}", self.relay_http_base);
        let auth = crate::relay::build_nip98_auth_header_for_keys(
            &self.resident_keys,
            &Method::POST,
            &url,
            &body,
        )?;
        let mut request = self
            .client
            .post(url)
            .timeout(timeout)
            .header("Authorization", auth)
            .header("Content-Type", "application/json");
        if let Some(auth_tag) = &self.auth_tag {
            request = request.header("x-auth-tag", auth_tag);
        }
        request
            .body(body)
            .send()
            .map_err(|error| format!("managed relay request failed: {error}"))
    }

    fn parse_bounded_json<T: serde::de::DeserializeOwned>(
        mut response: reqwest::blocking::Response,
    ) -> Result<T, String> {
        let mut bytes = Vec::new();
        response
            .by_ref()
            .take(MAX_RELAY_RESPONSE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "managed relay response could not be read".to_owned())?;
        if bytes.len() as u64 > MAX_RELAY_RESPONSE_BYTES {
            return Err("managed relay response exceeded the size limit".to_owned());
        }
        serde_json::from_slice(&bytes)
            .map_err(|_| "managed relay response was invalid JSON".to_owned())
    }

    /// The relay's structured refusal string, when it gave one.
    ///
    /// Only the `error`/`message` field of a well-formed JSON body is read; a
    /// non-JSON body is discarded rather than logged, so a refusal can never
    /// carry event-controlled content into the desktop's own reasoning.
    fn read_refusal_reason(response: reqwest::blocking::Response) -> Option<String> {
        let body: serde_json::Value = Self::parse_bounded_json(response).ok()?;
        body.get("error")
            .or_else(|| body.get("message"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
    }
}

impl ManagedRelayTransport for HttpManagedRelayTransport {
    fn observe_id(&mut self, event_id: &Hex64, timeout: Duration) -> ManagedRelayProbeOutcome {
        let Ok(body) = serde_json::to_vec(&serde_json::json!([{"ids":[event_id],"limit":1}]))
        else {
            return ManagedRelayProbeOutcome::Retryable;
        };
        let Ok(response) = self.post_exact("/query", body, timeout) else {
            return ManagedRelayProbeOutcome::Retryable;
        };
        if !response.status().is_success() {
            return ManagedRelayProbeOutcome::Retryable;
        }
        match Self::parse_bounded_json::<Vec<Event>>(response).as_deref() {
            Ok([]) => ManagedRelayProbeOutcome::Absent,
            Ok([event])
                if event.id.to_hex() == event_id.as_str()
                    && event.pubkey == self.resident_keys.public_key()
                    && event.kind.as_u16() == 9
                    && event.verify().is_ok() =>
            {
                ManagedRelayProbeOutcome::Present(crate::relay::SubmitEventResponse {
                    event_id: event_id.as_str().to_owned(),
                    accepted: true,
                    message: "observed:".into(),
                })
            }
            _ => ManagedRelayProbeOutcome::Retryable,
        }
    }

    fn submit_exact(
        &mut self,
        signed_event_json: &str,
        timeout: Duration,
    ) -> ManagedRelaySubmitOutcome {
        let response =
            match self.post_exact("/events", signed_event_json.as_bytes().to_vec(), timeout) {
                Ok(response) => response,
                Err(_) => return ManagedRelaySubmitOutcome::Retryable,
            };
        if !response.status().is_success() {
            // Only an invalid-event 400 is terminal. Authentication, routing,
            // conflict, throttling, timeout and server failures can recover or
            // may conceal prior acceptance, so they retain Submitted.
            return if response.status() == reqwest::StatusCode::BAD_REQUEST {
                ManagedRelaySubmitOutcome::TerminalRejected {
                    reason: Self::read_refusal_reason(response),
                }
            } else {
                ManagedRelaySubmitOutcome::Retryable
            };
        }
        match Self::parse_bounded_json(response) {
            Ok(response) => ManagedRelaySubmitOutcome::Response(response),
            Err(_) => ManagedRelaySubmitOutcome::Retryable,
        }
    }

    fn probe_exact(
        &mut self,
        signed_event_json: &str,
        expected_event_id: &str,
        timeout: Duration,
    ) -> ManagedRelayProbeOutcome {
        let response = match self.post_exact(
            "/events?mode=probe",
            signed_event_json.as_bytes().to_vec(),
            timeout,
        ) {
            Ok(response) => response,
            Err(_) => return ManagedRelayProbeOutcome::Retryable,
        };
        if !response.status().is_success() {
            return if response.status() == reqwest::StatusCode::BAD_REQUEST {
                ManagedRelayProbeOutcome::TerminalRejected
            } else {
                ManagedRelayProbeOutcome::Retryable
            };
        }
        let response: crate::relay::SubmitEventResponse = match Self::parse_bounded_json(response) {
            Ok(response) => response,
            Err(_) => return ManagedRelayProbeOutcome::Retryable,
        };
        if response.event_id != expected_event_id {
            return ManagedRelayProbeOutcome::Retryable;
        }
        if response.accepted && response.message == "duplicate:" {
            ManagedRelayProbeOutcome::Present(response)
        } else if !response.accepted && response.message == "absent:" {
            ManagedRelayProbeOutcome::Absent
        } else {
            ManagedRelayProbeOutcome::Retryable
        }
    }
}

/// Puts one image where a chat message can reach it.
///
/// The only implementation is the relay's own media store, reached with the
/// same Blossom upload the owner's attachments use.
trait ReplyImageUploader: Send {
    fn upload(
        &self,
        bytes: Vec<u8>,
        media_type: &str,
    ) -> Result<crate::commands::media::BlobDescriptor, String>;
}

struct HttpReplyImageUploader {
    client: reqwest::blocking::Client,
    /// The relay's HTTP base. Also the only origin a returned blob URL may have.
    base_url: String,
    auth_tag: Option<String>,
    keys: Keys,
}

impl HttpReplyImageUploader {
    fn new(keys: Keys, relay_url: &str, auth_tag: Option<String>) -> Result<Self, String> {
        Ok(Self {
            client: reqwest::blocking::Client::builder()
                .build()
                .map_err(|error| format!("build managed media client: {error}"))?,
            base_url: crate::relay::relay_http_base_url(relay_url)
                .trim_end_matches('/')
                .to_owned(),
            auth_tag,
            keys,
        })
    }

    /// A blob URL is usable only if the relay answered on its own origin, over
    /// https — or over plain http when the relay is the one running inside the
    /// app on the loopback interface. Anything else is a redirect we will not
    /// put in a signed event.
    fn on_relay_origin(&self, url: &str) -> bool {
        on_relay_origin(&self.base_url, url)
    }
}

fn on_relay_origin(base_url: &str, url: &str) -> bool {
    let Ok(base) = url::Url::parse(base_url) else {
        return false;
    };
    let Ok(candidate) = url::Url::parse(url) else {
        return false;
    };
    let base_is_loopback = base.host().is_some_and(|host| match host {
        url::Host::Domain(domain) => domain.eq_ignore_ascii_case("localhost"),
        url::Host::Ipv4(ip) => ip.is_loopback(),
        url::Host::Ipv6(ip) => ip.is_loopback(),
    });
    let scheme_ok = match candidate.scheme() {
        "https" => true,
        "http" => base.scheme() == "http" && base_is_loopback,
        _ => false,
    };
    scheme_ok
        && candidate.host_str().is_some()
        && candidate.host_str() == base.host_str()
        && candidate.port_or_known_default() == base.port_or_known_default()
}

impl ReplyImageUploader for HttpReplyImageUploader {
    fn upload(
        &self,
        bytes: Vec<u8>,
        media_type: &str,
    ) -> Result<crate::commands::media::BlobDescriptor, String> {
        let descriptor = crate::commands::media::upload_blob_blocking(
            &self.client,
            &self.base_url,
            self.auth_tag.as_deref(),
            &self.keys,
            bytes,
            media_type,
        )?;
        if !self.on_relay_origin(&descriptor.url) {
            return Err("managed media upload returned an off-origin URL".to_owned());
        }
        Ok(descriptor)
    }
}

/// Desktop publication authority for one resident identity and relay.
pub(crate) struct ManagedMessagePublisher {
    resident_pubkey: String,
    dispatch_store: Arc<Mutex<ManagedDispatchStore>>,
    transport: Box<dyn ManagedRelayTransport>,
    handoff_scheduler: Option<HandoffScheduler>,
    artifact_app_data_dir: Option<PathBuf>,
    presentation_scope: Option<super::activity_trace::Scope>,
    exchange: Option<ExchangeAuthority>,
    reply_image_uploader: Option<Box<dyn ReplyImageUploader>>,
    runtime_task_delivery: Option<RuntimeTaskDeliveryAuthority>,
}

#[derive(Clone)]
struct RuntimeTaskDeliveryAuthority {
    app: AppHandle,
    store: Arc<Mutex<RuntimeTaskDeliveryStore>>,
    publisher_relay_ref: Sha256Ref,
    publisher_community_id: OpaqueId,
    binding_ref: Sha256Ref,
    active_session_epoch: u64,
}

/// Turn one relay blob descriptor into a signed-event attachment.
///
/// Anything the descriptor cannot prove is dropped rather than guessed: a
/// non-image media type, a zero size, an unparseable hash, or an optional field
/// the tag builder could not carry safely all fail the whole attachment.
fn attachment_from_descriptor(
    descriptor: &crate::commands::media::BlobDescriptor,
    filename: &str,
) -> Option<ManagedFinalAttachmentV1> {
    if !descriptor.mime_type.starts_with("image/") {
        return None;
    }
    let mut attachment = ManagedFinalAttachmentV1 {
        url: descriptor.url.clone(),
        sha256: Hex64::parse(descriptor.sha256.clone()).ok()?,
        mime_type: descriptor.mime_type.clone(),
        size: SafeU53::new(descriptor.size).ok()?,
        dim: None,
        blurhash: None,
        thumb: None,
        filename: None,
    };
    // The required fields decide whether there is a picture at all.
    attachment.validate().ok()?;
    // Each optional field is then tried on its own. One the tag builder cannot
    // carry safely is dropped rather than costing the whole attachment.
    if let Some(dim) = descriptor.dim.clone() {
        let candidate = ManagedFinalAttachmentV1 {
            dim: Some(dim),
            ..attachment.clone()
        };
        if candidate.validate().is_ok() {
            attachment = candidate;
        }
    }
    if let Some(blurhash) = descriptor.blurhash.clone() {
        let candidate = ManagedFinalAttachmentV1 {
            blurhash: Some(blurhash),
            ..attachment.clone()
        };
        if candidate.validate().is_ok() {
            attachment = candidate;
        }
    }
    if let Some(thumb) = descriptor.thumb.clone() {
        let candidate = ManagedFinalAttachmentV1 {
            thumb: Some(thumb),
            ..attachment.clone()
        };
        if candidate.validate().is_ok() {
            attachment = candidate;
        }
    }
    let named = ManagedFinalAttachmentV1 {
        filename: Some(filename.to_owned()),
        ..attachment.clone()
    };
    if named.validate().is_ok() {
        attachment = named;
    }
    Some(attachment)
}

#[derive(Clone)]
struct HandoffScheduler {
    app: AppHandle,
    binding_ref: Sha256Ref,
}

impl ManagedMessagePublisher {
    fn admit_awareness_reply(
        &self,
        request: &ManagedMessagePublishRequestV1,
        now_unix_secs: u64,
    ) -> Result<(), ManagedPublicationAuthorityError> {
        use super::managed_dispatch_store::ManagedTurnAwarenessLookupV1;
        let Some(scheduler) = &self.handoff_scheduler else {
            return Ok(());
        };
        let dispatch = luca_protocol::Hex64::parse(request.dispatch_receipt_id.as_str().to_owned())
            .map_err(|_| {
                publication_failure(
                    request,
                    "awareness_dispatch_id",
                    ManagedPublicationAuthorityError::Invalid,
                )
            })?;
        let (lookup, reply_lease) = {
            let store = self.dispatch_store.lock().map_err(|_| {
                publication_failure(
                    request,
                    "awareness_store_lock",
                    ManagedPublicationAuthorityError::Unavailable,
                )
            })?;
            let lookup = store.turn_awareness_context(
                &request.owner_pubkey,
                &request.resident_pubkey,
                &request.conversation_id,
                &dispatch,
            );
            if lookup == ManagedTurnAwarenessLookupV1::Unknown
                && !store.conversation_has_awareness_history(
                    &request.owner_pubkey,
                    &request.resident_pubkey,
                    &request.conversation_id,
                )
            {
                return Ok(());
            }
            let reply_lease =
                match &lookup {
                    ManagedTurnAwarenessLookupV1::Bound(receipt) => Some(
                        store
                            .awareness_reply_lease(receipt, now_unix_secs)
                            .map_err(|error| {
                                luca_log!(warn,
                                "luca-awareness-reply: dispatch={} stage=lease_lookup error={:?}",
                                dispatch.as_str(), error);
                                publication_failure(
                                    request,
                                    "awareness_lease",
                                    ManagedPublicationAuthorityError::Denied,
                                )
                            })?,
                    ),
                    _ => None,
                };
            (lookup, reply_lease)
        };
        match lookup {
            ManagedTurnAwarenessLookupV1::Untainted => Ok(()),
            ManagedTurnAwarenessLookupV1::Unknown => Err(publication_failure(
                request,
                "awareness_receipt_unknown",
                ManagedPublicationAuthorityError::Denied,
            )),
            ManagedTurnAwarenessLookupV1::Bound(receipt) => {
                let guests = self.awareness_exchange_guests(request, now_unix_secs)?;
                let reply_lease = reply_lease.ok_or_else(|| {
                    publication_failure(
                        request,
                        "awareness_lease_missing",
                        ManagedPublicationAuthorityError::Denied,
                    )
                })?;
                // The lease's row window, read fresh for this admission: lock
                // the dispatch store, read, let go, and only then admit, so
                // the two stores are never held together (WP-82).
                let row = {
                    let store = self.dispatch_store.lock().map_err(|_| {
                        publication_failure(
                            request,
                            "awareness_store_lock",
                            ManagedPublicationAuthorityError::Unavailable,
                        )
                    })?;
                    let now = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map_or(now_unix_secs, |since| since.as_secs());
                    store.lease_row_window(&reply_lease, now)
                };
                super::companion_awareness::conversation::admit_reply(
                    &scheduler.app.state::<crate::app_state::AppState>(),
                    &receipt,
                    &scheduler.binding_ref,
                    &reply_lease,
                    &guests,
                    row,
                )
                .map_err(|error| {
                    publication_failure(request, "awareness_admission", match error {
                    super::companion_awareness::conversation::ReplyAdmissionError::Denied => {
                        ManagedPublicationAuthorityError::Denied
                    }
                    super::companion_awareness::conversation::ReplyAdmissionError::Unavailable => {
                        ManagedPublicationAuthorityError::Unavailable
                    }
                })
                })
            }
        }
    }
    /// Stage a dispatch row for a turn this desktop never staged itself,
    /// deriving it from the turn's own signed trigger event on the relay.
    fn ensure_wake_dispatch(
        &self,
        exchange: &ExchangeAuthority,
        request: &ManagedMessagePublishRequestV1,
        now_unix_secs: u64,
    ) {
        let Ok(mut store) = self.dispatch_store.lock() else {
            return;
        };
        let key = (
            request.dispatch_receipt_id.as_str().to_owned(),
            request.resident_pubkey.as_str().to_owned(),
        );
        if store.has_dispatch(&key) {
            return;
        }
        let Ok(trigger_id) =
            luca_protocol::Hex64::parse(request.dispatch_receipt_id.as_str().to_owned())
        else {
            return; // not an event-shaped receipt — nothing to derive from
        };
        let trigger = match exchange.relay.fetch_trigger(&trigger_id) {
            Ok(Some(event)) => event,
            Ok(None) => {
                luca_log!(info,
                    "luca-exchange: wake trigger {} is not on the relay — leaving the turn unstaged",
                    trigger_id.as_str()
                );
                return;
            }
            Err(error) => {
                luca_log!(warn, "luca-exchange: wake trigger fetch failed — {error}");
                return;
            }
        };
        let owner = match exchange.relay.owner() {
            Ok(owner) => owner,
            Err(error) => {
                luca_log!(warn, "luca-exchange: owner lookup failed — {error}");
                return;
            }
        };
        if let Err(error) = store.stage_wake_from_trigger(
            &trigger,
            request.resident_pubkey.as_str(),
            owner.as_str(),
            now_unix_secs,
        ) {
            luca_log!(
                warn,
                "luca-exchange: could not stage a wake dispatch for {} — {error}",
                request.resident_pubkey.as_str()
            );
        }
    }

    /// Build the production exact-byte publisher.
    pub(crate) fn new(
        resident_keys: Keys,
        relay_url: &str,
        auth_tag: Option<String>,
        dispatch_store: Arc<Mutex<ManagedDispatchStore>>,
        app: AppHandle,
        binding_ref: Sha256Ref,
        active_session_epoch: u64,
    ) -> Result<Self, String> {
        if active_session_epoch == 0 {
            return Err("runtime-task delivery session epoch must be nonzero".to_owned());
        }
        let resident_pubkey = resident_keys.public_key().to_hex();
        // The resident signs its own uploads, exactly as it signs its own
        // events: the relay's media door admits the same Nostr keys its WS door
        // admits (`crates/buzz-relay/src/api/media.rs`, step 5).
        let reply_image_uploader =
            HttpReplyImageUploader::new(resident_keys.clone(), relay_url, auth_tag.clone())
                .map(|uploader| Box::new(uploader) as Box<dyn ReplyImageUploader>)
                .ok();
        let transport = HttpManagedRelayTransport::new(resident_keys, relay_url, auth_tag)?;
        let exchange = ExchangeAuthority {
            relay: Box::new(AppExchangeRelay::new(app.clone())),
            store: global_exchange_store(&app)?,
        };
        let artifact_app_data_dir = app.buzz_path().app_data_dir().ok();
        let presentation_scope = super::activity_trace::host_scope(&app).ok();
        let publisher_relay_ref = origin_relay_ref(&app, relay_url)
            .map_err(|_| "derive runtime-task delivery relay scope".to_owned())?;
        let publisher_community_id = community_id_for_relay_ref(&publisher_relay_ref)
            .map_err(|_| "derive runtime-task delivery community scope".to_owned())?;
        let runtime_task_delivery = Some(RuntimeTaskDeliveryAuthority {
            app: app.clone(),
            store: global_runtime_task_delivery_store(&app)
                .map_err(|_| "load runtime-task delivery authority".to_owned())?,
            publisher_relay_ref,
            publisher_community_id,
            binding_ref: binding_ref.clone(),
            active_session_epoch,
        });
        Ok(Self {
            resident_pubkey,
            dispatch_store,
            transport: Box::new(transport),
            handoff_scheduler: Some(HandoffScheduler { app, binding_ref }),
            artifact_app_data_dir,
            presentation_scope,
            exchange: Some(exchange),
            reply_image_uploader,
            runtime_task_delivery,
        })
    }

    #[cfg(test)]
    fn with_transport(
        resident_pubkey: String,
        dispatch_store: Arc<Mutex<ManagedDispatchStore>>,
        transport: Box<dyn ManagedRelayTransport>,
    ) -> Self {
        Self {
            resident_pubkey,
            dispatch_store,
            transport,
            handoff_scheduler: None,
            artifact_app_data_dir: None,
            presentation_scope: None,
            exchange: None,
            reply_image_uploader: None,
            runtime_task_delivery: None,
        }
    }

    #[cfg(test)]
    fn with_reply_image_uploader(mut self, uploader: Box<dyn ReplyImageUploader>) -> Self {
        self.reply_image_uploader = Some(uploader);
        self
    }

    #[cfg(test)]
    fn with_artifact_app_data_dir(mut self, app_data_dir: PathBuf) -> Self {
        self.artifact_app_data_dir = Some(app_data_dir);
        self
    }

    /// Bind an offline exchange authority so the mint/continue/refuse paths can
    /// be exercised without a relay.
    #[cfg(test)]
    fn with_exchange(
        mut self,
        relay: Box<dyn ExchangeRelay>,
        store: Arc<Mutex<ExchangeStore>>,
    ) -> Self {
        self.exchange = Some(ExchangeAuthority { relay, store });
        self
    }

    fn map_dispatch_error(error: DispatchAuthorizationError) -> ManagedPublicationAuthorityError {
        match error {
            DispatchAuthorizationError::Cancelled => ManagedPublicationAuthorityError::Cancelled,
            DispatchAuthorizationError::Persistence => {
                ManagedPublicationAuthorityError::Unavailable
            }
            DispatchAuthorizationError::Unknown
            | DispatchAuthorizationError::Ambiguous
            | DispatchAuthorizationError::Expired
            | DispatchAuthorizationError::Terminal
            | DispatchAuthorizationError::WrongOwner
            | DispatchAuthorizationError::WrongResident
            | DispatchAuthorizationError::WrongConversation
            | DispatchAuthorizationError::WrongThread
            | DispatchAuthorizationError::WrongRecipients
            | DispatchAuthorizationError::WrongSurface
            | DispatchAuthorizationError::WrongSession => ManagedPublicationAuthorityError::Denied,
        }
    }

    fn map_runtime_task_delivery_error(
        error: RuntimeTaskDeliveryError,
    ) -> ManagedPublicationAuthorityError {
        match error {
            RuntimeTaskDeliveryError::Unavailable | RuntimeTaskDeliveryError::Persistence => {
                ManagedPublicationAuthorityError::Unavailable
            }
            RuntimeTaskDeliveryError::Cancelled => ManagedPublicationAuthorityError::Cancelled,
            RuntimeTaskDeliveryError::Invalid => ManagedPublicationAuthorityError::Invalid,
            RuntimeTaskDeliveryError::Denied | RuntimeTaskDeliveryError::Terminal => {
                ManagedPublicationAuthorityError::Denied
            }
        }
    }

    fn is_runtime_task_delivery(
        &self,
        request: &ManagedMessagePublishRequestV1,
    ) -> Result<bool, ManagedPublicationAuthorityError> {
        let Some(authority) = &self.runtime_task_delivery else {
            return Ok(false);
        };
        authority
            .store
            .lock()
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)
            .map(|store| store.has_authority(&request.dispatch_receipt_id))
    }

    /// Reconstruct the current scope from desktop-owned state. Neither the
    /// cognition runner nor a model can select a relay, community, owner,
    /// resident, conversation, binding, or session here.
    fn runtime_task_delivery_scope(
        &self,
        request: &ManagedMessagePublishRequestV1,
    ) -> Result<Option<RuntimeTaskDeliveryScopeV1>, ManagedPublicationAuthorityError> {
        self.runtime_task_delivery_scope_for(request, TaskPublicationScope::Live)
    }

    fn runtime_task_delivery_scope_for(
        &self,
        request: &ManagedMessagePublishRequestV1,
        mode: TaskPublicationScope,
    ) -> Result<Option<RuntimeTaskDeliveryScopeV1>, ManagedPublicationAuthorityError> {
        if !self.is_runtime_task_delivery(request)? {
            return Ok(None);
        }
        let authority = self
            .runtime_task_delivery
            .as_ref()
            .ok_or(ManagedPublicationAuthorityError::Unavailable)?;
        let state = authority.app.state::<crate::app_state::AppState>();
        let owner = Hex64::parse(
            state
                .signing_keys()
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
                .public_key()
                .to_hex(),
        )
        .map_err(|_| ManagedPublicationAuthorityError::Denied)?;
        let current_relay_url = crate::relay::relay_ws_url_with_override(&state);
        let current_relay_ref = origin_relay_ref(&authority.app, &current_relay_url)
            .map_err(Self::map_runtime_task_delivery_error)?;
        let current_community_id = community_id_for_relay_ref(&current_relay_ref)
            .map_err(Self::map_runtime_task_delivery_error)?;
        if current_relay_ref != authority.publisher_relay_ref
            || current_community_id != authority.publisher_community_id
        {
            return Err(ManagedPublicationAuthorityError::Denied);
        }
        let delivery_state = authority
            .store
            .lock()
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
            .delivery_state(&request.dispatch_receipt_id)
            .ok_or(ManagedPublicationAuthorityError::Denied)?;
        // The first synthesis/publication must belong to this live resident
        // host. Once exact bytes are Prepared/Submitted, a restarted host may
        // only reconcile those bytes; it may not synthesize or re-sign them.
        if mode == TaskPublicationScope::Live
            && (authority.active_session_epoch != request.cancellation_epoch.get()
                || !self
                    .dispatch_store
                    .lock()
                    .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
                    .is_active_session(
                        request.resident_pubkey.as_str(),
                        request.cancellation_epoch.get(),
                    ))
        {
            return Err(ManagedPublicationAuthorityError::Denied);
        }
        if mode != TaskPublicationScope::Live
            && !matches!(
                delivery_state,
                RuntimeTaskDeliveryStateV1::Prepared
                    | RuntimeTaskDeliveryStateV1::Submitted
                    | RuntimeTaskDeliveryStateV1::Published
                    | RuntimeTaskDeliveryStateV1::Rejected
                    | RuntimeTaskDeliveryStateV1::Cancelled
            )
        {
            return Err(ManagedPublicationAuthorityError::Denied);
        }
        let approval = authority
            .store
            .lock()
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
            .approval_for_delivery(&request.dispatch_receipt_id)
            .ok_or(ManagedPublicationAuthorityError::Denied)?;
        // A prior submission may have been accepted before Stop or Forget.
        // Observing its ID cannot publish; the store still checks the frozen
        // request digest, event ID, owner, resident, binding and origin.
        if mode != TaskPublicationScope::ObserveSubmitted || !approval.private_home {
            super::runtime_task_delivery::verify_return_home(&authority.app, &approval)
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        }
        Ok(Some(RuntimeTaskDeliveryScopeV1 {
            owner_pubkey: owner,
            resident_pubkey: request.resident_pubkey.clone(),
            conversation_id: request.conversation_id.clone(),
            origin_relay_ref: current_relay_ref,
            origin_community_id: current_community_id,
            binding_ref: authority.binding_ref.clone(),
            session_epoch: request.cancellation_epoch.get(),
        }))
    }

    fn runtime_task_delivery_timestamp(
    ) -> Result<luca_protocol::CanonicalTimestamp, ManagedPublicationAuthorityError> {
        luca_protocol::CanonicalTimestamp::parse(
            chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string(),
        )
        .map_err(|_| ManagedPublicationAuthorityError::Unavailable)
    }

    fn refresh_runtime_task_delivery_projection(&self, request: &ManagedMessagePublishRequestV1) {
        let Some(authority) = &self.runtime_task_delivery else {
            return;
        };
        let task_id = authority
            .store
            .lock()
            .ok()
            .and_then(|store| store.task_id_for_delivery(&request.dispatch_receipt_id));
        let Some(task_id) = task_id else {
            return;
        };
        // Observation only, and always outside the authority-store lock.
        super::runtime_tasks::refresh_runtime_task_delivery(&authority.app, task_id.as_str());
    }

    fn parse_exact_event(
        request: &ManagedMessagePublishRequestV1,
        signed_event_json: &str,
    ) -> Result<Event, ManagedPublicationAuthorityError> {
        let event = Event::from_json(signed_event_json)
            .map_err(|_| ManagedPublicationAuthorityError::Invalid)?;
        if event.pubkey.to_hex() != request.resident_pubkey.as_str()
            || event.kind != Kind::Custom(9)
            || !event.verify_id()
            || !event.verify_signature()
        {
            return Err(ManagedPublicationAuthorityError::Invalid);
        }
        Ok(event)
    }

    fn mark_accepted(
        &mut self,
        entry: &ManagedOutboxReconcileEntry,
        outbox: &mut ManagedMessageOutbox,
    ) -> Result<(), ManagedPublicationAuthorityError> {
        let presentation_epoch = {
            let mut store = self
                .dispatch_store
                .lock()
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
            store
                .mark_published(
                    entry.request.dispatch_receipt_id.as_str(),
                    entry.request.resident_pubkey.as_str(),
                    entry.event_id.as_str(),
                )
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
            store
                .presentation_outcome(
                    entry.request.owner_pubkey.as_str(),
                    entry.request.resident_pubkey.as_str(),
                    entry.request.conversation_id.as_str(),
                    entry.request.dispatch_receipt_id.as_str(),
                )
                .and_then(|(_, _, epoch)| epoch)
        };
        // Both ordinary acceptance and restart reconciliation converge here.
        // The authority lock is gone before local presentation bookkeeping.
        if let (Some(scope), Some(scheduler), Some(epoch)) = (
            self.presentation_scope.as_ref(),
            self.handoff_scheduler.as_ref(),
            presentation_epoch,
        ) {
            super::activity_trace::publication_accepted(
                &scheduler.app,
                scope,
                &entry.request,
                epoch,
                entry.event_id.as_str(),
            );
        }
        outbox
            .mark_accepted(
                &entry.idempotency_key,
                OpaqueId::parse(entry.event_id.as_str().to_owned())
                    .map_err(|_| ManagedPublicationAuthorityError::Invalid)?,
            )
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        if !self.settle_owner_return(entry) {
            // The reply already succeeded. Retain both finalization bits as
            // pending so recovery retries cleanup, never the model or submit.
            return Ok(());
        }
        if self.artifact_app_data_dir.is_some() {
            outbox
                .mark_artifact_receipts_pending(&entry.idempotency_key)
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        }
        {
            let mut store = self
                .dispatch_store
                .lock()
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
            store
                .finalize_published_outbox(
                    entry.request.dispatch_receipt_id.as_str(),
                    entry.request.resident_pubkey.as_str(),
                    entry.event_id.as_str(),
                )
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        }
        outbox
            .mark_authority_finalized(&entry.idempotency_key)
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        // Continuity begins only after every publication authority has reached
        // its durable terminal state. Scheduling must never change the
        // already-accepted chat result, but an unsuccessful handoff transfer
        // leaves this encrypted outbox row recoverable until a later broker
        // slice records the idempotent job.
        if let Err(error) = self.record_handoff_job(entry, outbox) {
            luca_log!(
                warn,
                "luca-continuity: handoff job scheduling unavailable: {error:?}"
            );
        }
        if self
            .settle_artifact_receipts(
                &entry.request,
                Some(entry.event_id.as_str()),
                ArtifactReceiptStateV1::Linked,
            )
            .is_ok()
        {
            // Publication remains successful when the owner-local artifact
            // store is transiently unavailable. The false durable bit keeps
            // this encrypted row eligible for a later startup retry.
            let _ = outbox.mark_artifact_receipts_settled(&entry.idempotency_key);
        }
        Ok(())
    }

    fn settle_owner_return(&self, entry: &ManagedOutboxReconcileEntry) -> bool {
        if self
            .dispatch_store
            .lock()
            .ok()
            .and_then(|store| {
                store.inbox_task_binding(
                    entry.request.dispatch_receipt_id.as_str(),
                    entry.request.resident_pubkey.as_str(),
                )
            })
            .is_some()
        {
            return true;
        }
        if entry.request.exchange.is_none()
            || entry.request.resolved_p_tags != [entry.request.owner_pubkey.clone()]
        {
            return true;
        }
        let Some(exchange) = &self.exchange else {
            return true;
        };
        let now = match SystemTime::now().duration_since(UNIX_EPOCH) {
            Ok(now) => now.as_secs(),
            Err(_) => return false,
        };
        match ExchangeResolver::new(
            exchange.relay.as_ref(),
            &exchange.store,
            &self.dispatch_store,
        )
        .settle_published_owner_return(&entry.request, now)
        {
            Ok(()) => true,
            Err(_) => {
                luca_log!(
                    info,
                    "luca-exchange: accepted owner return has pending close/visit settlement"
                );
                false
            }
        }
    }

    /// Artifact bookkeeping is deliberately downstream of publication. A
    /// missing or damaged Library must never turn an accepted resident final
    /// into a failed conversation turn.
    fn settle_artifact_receipts(
        &self,
        request: &ManagedMessagePublishRequestV1,
        final_message_id: Option<&str>,
        state: ArtifactReceiptStateV1,
    ) -> Result<(), ()> {
        let Some(app_data_dir) = &self.artifact_app_data_dir else {
            return Ok(());
        };
        let result = (|| {
            let mut store = super::artifacts::ArtifactStore::open(app_data_dir).map_err(|_| ())?;
            match state {
                ArtifactReceiptStateV1::Linked => {
                    let message_id =
                        Hex64::parse(final_message_id.ok_or(())?.to_owned()).map_err(|_| ())?;
                    store
                        .link_turn_receipts(
                            &request.owner_pubkey,
                            &request.conversation_id,
                            &request.turn_id,
                            &message_id,
                        )
                        .map_err(|_| ())
                }
                ArtifactReceiptStateV1::Interrupted | ArtifactReceiptStateV1::Orphaned => store
                    .mark_turn_receipts(
                        &request.owner_pubkey,
                        &request.conversation_id,
                        &request.turn_id,
                        state,
                    )
                    .map_err(|_| ()),
                ArtifactReceiptStateV1::Provisional => Err(()),
            }
        })();
        match result {
            Ok(changed) if changed > 0 => {
                if let Some(scheduler) = &self.handoff_scheduler {
                    let _ = scheduler.app.emit(
                        "luca://artifacts-changed",
                        serde_json::json!({ "reason": "receipt-settled" }),
                    );
                }
                Ok(())
            }
            Ok(_) => Ok(()),
            Err(()) => {
                luca_log!(info, "luca-artifacts: receipt settlement unavailable");
                Err(())
            }
        }
    }

    fn record_handoff_job(
        &self,
        entry: &ManagedOutboxReconcileEntry,
        outbox: &mut ManagedMessageOutbox,
    ) -> Result<(), ManagedPublicationAuthorityError> {
        if let Some(scheduler) = &self.handoff_scheduler {
            super::continuity_jobs::enqueue_finalized(
                &scheduler.app,
                &entry.request,
                &entry.event_id,
                &scheduler.binding_ref,
            )
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        }
        // Tests and legacy publishers have no continuity scheduler. Marking the
        // transfer complete preserves their pre-V1B terminal semantics.
        outbox
            .mark_handoff_recorded(&entry.idempotency_key)
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)
    }

    fn reject(
        &mut self,
        entry: &ManagedOutboxReconcileEntry,
        outbox: &mut ManagedMessageOutbox,
    ) -> Result<(), ManagedPublicationAuthorityError> {
        {
            let mut store = self
                .dispatch_store
                .lock()
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
            store
                .mark_rejected(&[(
                    entry.request.dispatch_receipt_id.as_str().to_owned(),
                    entry.request.resident_pubkey.as_str().to_owned(),
                )])
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        }
        outbox
            .reject_during_reconciliation(&entry.idempotency_key)
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        self.finalize_terminal(
            entry,
            outbox,
            super::managed_dispatch_store::ManagedDispatchState::Rejected,
        )?;
        Ok(())
    }

    fn cancel(
        &mut self,
        entry: &ManagedOutboxReconcileEntry,
        outbox: &mut ManagedMessageOutbox,
    ) -> Result<(), ManagedPublicationAuthorityError> {
        outbox
            .cancel_during_reconciliation(&entry.idempotency_key)
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        self.finalize_terminal(
            entry,
            outbox,
            super::managed_dispatch_store::ManagedDispatchState::Cancelled,
        )
    }

    fn finalize_terminal(
        &mut self,
        entry: &ManagedOutboxReconcileEntry,
        outbox: &mut ManagedMessageOutbox,
        state: super::managed_dispatch_store::ManagedDispatchState,
    ) -> Result<(), ManagedPublicationAuthorityError> {
        {
            let mut store = self
                .dispatch_store
                .lock()
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
            store
                .recover_terminal_outbox_finalization(
                    entry.request.dispatch_receipt_id.as_str(),
                    entry.request.resident_pubkey.as_str(),
                    entry.event_id.as_str(),
                    state,
                )
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        }
        outbox
            .mark_authority_finalized(&entry.idempotency_key)
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        let receipt_state =
            if state == super::managed_dispatch_store::ManagedDispatchState::Cancelled {
                ArtifactReceiptStateV1::Interrupted
            } else {
                ArtifactReceiptStateV1::Orphaned
            };
        let _ = self.settle_artifact_receipts(&entry.request, None, receipt_state);
        Ok(())
    }

    fn submit_entry_serialized(
        &mut self,
        entry: &ManagedOutboxReconcileEntry,
        outbox: &mut ManagedMessageOutbox,
        installation_session_id: &OpaqueId,
        now_unix_secs: u64,
        timeout: Duration,
    ) -> Result<(), ManagedPublicationAuthorityError> {
        self.persist_inbox_action_provenance(entry)?;
        if let Err(error) = self.prepare_exchange_delivery(entry, now_unix_secs) {
            if error
                == ManagedPublicationAuthorityError::ExchangeDenied(
                    "exchange_recipient_unavailable",
                )
            {
                let decision =
                    self.settle_probe_terminal_rejection(entry, outbox, now_unix_secs)?;
                if decision == ManagedDispatchReconciliation::Rejected {
                    if let Some(exchange) = &self.exchange {
                        let note = super::exchange::ExchangeNote {
                            exchange_id: entry.request.exchange.as_ref().map(|tag| tag.exchange_id.clone()),
                            resident: entry.request.resident_pubkey.clone(),
                            text: "This exchange could not start because a recipient's configured runtime needs attention. Check that agent's runtime setup, then ask again. No message was sent and permissions are unchanged.".into(),
                        };
                        super::exchange::publish_note(
                            exchange.relay.as_ref(),
                            &entry.request.conversation_id,
                            &note,
                        );
                    }
                }
            }
            return Err(error);
        }
        if entry.state == ManagedOutboxState::Prepared {
            outbox
                .mark_submitted(&entry.idempotency_key, installation_session_id, false)
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        }
        // Admission is short and source/identity fenced, never held across the
        // network wait. Already-accepted effects remain accepted on replay.
        let awareness_admission = self.admit_awareness_reply(&entry.request, now_unix_secs);
        let inbox_admission = self.admit_inbox_task_reply(&entry.request, now_unix_secs);
        let owner_status_admission = self.admit_inbox_owner_status(&entry.request, now_unix_secs);
        let child_admission = self.admit_inbox_child_action(&entry.request, now_unix_secs);
        let admission_time = std::time::Instant::now();
        let submission = {
            // This lock is deliberately held across the ordinary ingesting
            // request. A cancellation either persists before this recheck and
            // suppresses the request, or waits until relay acceptance/rejection
            // has been durably recorded in dispatch authority.
            let mut store = self
                .dispatch_store
                .lock()
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
            match store
                .authorize_reconciliation(&entry.request, entry.event_id.as_str(), now_unix_secs)
                .map_err(Self::map_dispatch_error)?
            {
                ManagedDispatchReconciliation::Published => SerializedSubmission::Published,
                ManagedDispatchReconciliation::Cancelled => SerializedSubmission::Cancelled,
                ManagedDispatchReconciliation::Rejected => SerializedSubmission::Rejected,
                ManagedDispatchReconciliation::Ready => {
                    if matches!(
                        awareness_admission,
                        Err(ManagedPublicationAuthorityError::Unavailable)
                    ) {
                        SerializedSubmission::Retryable
                    } else if awareness_admission.is_err()
                        || inbox_admission.is_err()
                        || child_admission.is_err()
                        || owner_status_admission.is_err()
                    {
                        SerializedSubmission::Rejected
                    } else if admission_time.elapsed() > Duration::from_millis(250) {
                        SerializedSubmission::Retryable
                    } else {
                        match self
                            .transport
                            .submit_exact(&entry.signed_event_json, timeout)
                        {
                            ManagedRelaySubmitOutcome::Response(response) => {
                                if response.event_id != entry.event_id.as_str() {
                                    SerializedSubmission::Invalid
                                } else if response.accepted {
                                    store
                                        .mark_published(
                                            entry.request.dispatch_receipt_id.as_str(),
                                            entry.request.resident_pubkey.as_str(),
                                            entry.event_id.as_str(),
                                        )
                                        .map_err(|_| {
                                            ManagedPublicationAuthorityError::Unavailable
                                        })?;
                                    SerializedSubmission::Accepted
                                } else {
                                    Self::settle_relay_refusal(
                                        &mut store,
                                        entry,
                                        &response.message,
                                    )?
                                }
                            }
                            ManagedRelaySubmitOutcome::TerminalRejected { reason } => {
                                Self::settle_relay_refusal(
                                    &mut store,
                                    entry,
                                    reason.as_deref().unwrap_or_default(),
                                )?
                            }
                            ManagedRelaySubmitOutcome::Retryable => SerializedSubmission::Retryable,
                        }
                    }
                }
            }
        };
        match submission {
            SerializedSubmission::Accepted | SerializedSubmission::Published => {
                self.mark_accepted(entry, outbox)
            }
            SerializedSubmission::Cancelled => {
                self.cancel(entry, outbox)?;
                Err(ManagedPublicationAuthorityError::Cancelled)
            }
            SerializedSubmission::Rejected => {
                self.reject(entry, outbox)?;
                Err(ManagedPublicationAuthorityError::Denied)
            }
            SerializedSubmission::ExchangeHeld(denial) => {
                self.reject(entry, outbox)?;
                self.tell_the_room_the_reply_was_held(&entry.request, denial);
                Err(ManagedPublicationAuthorityError::ExchangeDenied(
                    denial.code(),
                ))
            }
            // Deliberately not terminal, and deliberately not marked rejected:
            // the dispatch keeps its authority so the broker can re-sign the
            // identical draft on the next free turn.
            SerializedSubmission::ExchangeTurnTaken => {
                Err(ManagedPublicationAuthorityError::ExchangeTurnTaken)
            }
            SerializedSubmission::Retryable => Err(ManagedPublicationAuthorityError::Unavailable),
            SerializedSubmission::Invalid => Err(ManagedPublicationAuthorityError::Invalid),
        }
    }

    fn settle_probe_terminal_rejection_with<F>(
        &mut self,
        entry: &ManagedOutboxReconcileEntry,
        outbox: &mut ManagedMessageOutbox,
        now_unix_secs: u64,
        after_dispatch_decision: F,
    ) -> Result<ManagedDispatchReconciliation, ManagedPublicationAuthorityError>
    where
        F: FnOnce(),
    {
        let mut store = self
            .dispatch_store
            .lock()
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        let decision = store
            .resolve_reconciled_rejection(&entry.request, entry.event_id.as_str(), now_unix_secs)
            .map_err(Self::map_dispatch_error)?;
        after_dispatch_decision();
        let terminal_state = match decision {
            ManagedDispatchReconciliation::Cancelled => {
                outbox
                    .cancel_during_reconciliation(&entry.idempotency_key)
                    .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
                super::managed_dispatch_store::ManagedDispatchState::Cancelled
            }
            ManagedDispatchReconciliation::Rejected => {
                outbox
                    .reject_during_reconciliation(&entry.idempotency_key)
                    .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
                super::managed_dispatch_store::ManagedDispatchState::Rejected
            }
            ManagedDispatchReconciliation::Published => return Ok(decision),
            ManagedDispatchReconciliation::Ready => {
                return Err(ManagedPublicationAuthorityError::Unavailable)
            }
        };
        store
            .recover_terminal_outbox_finalization(
                entry.request.dispatch_receipt_id.as_str(),
                entry.request.resident_pubkey.as_str(),
                entry.event_id.as_str(),
                terminal_state,
            )
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        outbox
            .mark_authority_finalized(&entry.idempotency_key)
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        let receipt_state =
            if terminal_state == super::managed_dispatch_store::ManagedDispatchState::Cancelled {
                ArtifactReceiptStateV1::Interrupted
            } else {
                ArtifactReceiptStateV1::Orphaned
            };
        drop(store);
        let _ = self.settle_artifact_receipts(&entry.request, None, receipt_state);
        Ok(decision)
    }

    fn settle_probe_terminal_rejection(
        &mut self,
        entry: &ManagedOutboxReconcileEntry,
        outbox: &mut ManagedMessageOutbox,
        now_unix_secs: u64,
    ) -> Result<ManagedDispatchReconciliation, ManagedPublicationAuthorityError> {
        self.settle_probe_terminal_rejection_with(entry, outbox, now_unix_secs, || {})
    }

    fn reconcile_entry(
        &mut self,
        entry: ManagedOutboxReconcileEntry,
        outbox: &mut ManagedMessageOutbox,
        installation_session_id: &OpaqueId,
        now_unix_secs: u64,
    ) -> Result<(), ManagedPublicationAuthorityError> {
        if self.is_runtime_task_delivery(&entry.request)? {
            return self.reconcile_runtime_task_entry(entry, outbox, installation_session_id);
        }
        if entry.state == ManagedOutboxState::Accepted {
            if !self.settle_owner_return(&entry) {
                return Ok(());
            }
            if self.artifact_app_data_dir.is_some() {
                outbox
                    .mark_artifact_receipts_pending(&entry.idempotency_key)
                    .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
            }
            {
                let mut store = self
                    .dispatch_store
                    .lock()
                    .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
                store
                    .recover_published_outbox_finalization(
                        entry.request.dispatch_receipt_id.as_str(),
                        entry.request.resident_pubkey.as_str(),
                        entry.event_id.as_str(),
                    )
                    .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
            }
            outbox
                .mark_authority_finalized(&entry.idempotency_key)
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
            // The relay acceptance may have become durable immediately before
            // a crash. Receipt settlement is idempotent and remains fail-soft,
            // so recovery links the artifact to the already-accepted final
            // without changing conversation publication truth.
            self.settle_artifact_receipts(
                &entry.request,
                Some(entry.event_id.as_str()),
                ArtifactReceiptStateV1::Linked,
            )
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
            outbox
                .mark_artifact_receipts_settled(&entry.idempotency_key)
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
            self.record_handoff_job(&entry, outbox)?;
            return Ok(());
        }
        if matches!(
            entry.state,
            ManagedOutboxState::Cancelled | ManagedOutboxState::Rejected
        ) {
            let state = if entry.state == ManagedOutboxState::Cancelled {
                super::managed_dispatch_store::ManagedDispatchState::Cancelled
            } else {
                super::managed_dispatch_store::ManagedDispatchState::Rejected
            };
            return self.finalize_terminal(&entry, outbox, state);
        }
        let decision = {
            let mut store = self
                .dispatch_store
                .lock()
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
            store
                .bind_reconciled_submission(
                    &entry.request,
                    entry.event_id.as_str(),
                    now_unix_secs,
                    entry.state == ManagedOutboxState::Submitted,
                )
                .map_err(Self::map_dispatch_error)?
        };
        match decision {
            ManagedDispatchReconciliation::Published => {
                if entry.state == ManagedOutboxState::Prepared {
                    outbox
                        .mark_submitted(&entry.idempotency_key, installation_session_id, false)
                        .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
                }
                return self.mark_accepted(&entry, outbox);
            }
            ManagedDispatchReconciliation::Rejected => {
                outbox
                    .reject_during_reconciliation(&entry.idempotency_key)
                    .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
                return self.finalize_terminal(
                    &entry,
                    outbox,
                    super::managed_dispatch_store::ManagedDispatchState::Rejected,
                );
            }
            ManagedDispatchReconciliation::Ready | ManagedDispatchReconciliation::Cancelled => {}
        }

        if entry.state == ManagedOutboxState::Prepared {
            if decision == ManagedDispatchReconciliation::Cancelled {
                return self.cancel(&entry, outbox);
            }
            outbox
                .mark_submitted(&entry.idempotency_key, installation_session_id, false)
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        }

        match self.transport.probe_exact(
            &entry.signed_event_json,
            entry.event_id.as_str(),
            RECONCILE_REQUEST_TIMEOUT,
        ) {
            ManagedRelayProbeOutcome::Present(response) => {
                debug_assert_eq!(response.event_id, entry.event_id.as_str());
                self.mark_accepted(&entry, outbox)
            }
            ManagedRelayProbeOutcome::Absent => {
                if decision == ManagedDispatchReconciliation::Cancelled {
                    return self.cancel(&entry, outbox);
                }
                self.submit_entry_serialized(
                    &entry,
                    outbox,
                    installation_session_id,
                    now_unix_secs,
                    RECONCILE_REQUEST_TIMEOUT,
                )
            }
            ManagedRelayProbeOutcome::TerminalRejected => {
                match self.settle_probe_terminal_rejection(&entry, outbox, now_unix_secs)? {
                    ManagedDispatchReconciliation::Cancelled => Ok(()),
                    ManagedDispatchReconciliation::Rejected => {
                        Err(ManagedPublicationAuthorityError::Denied)
                    }
                    ManagedDispatchReconciliation::Published => self.mark_accepted(&entry, outbox),
                    ManagedDispatchReconciliation::Ready => {
                        Err(ManagedPublicationAuthorityError::Unavailable)
                    }
                }
            }
            ManagedRelayProbeOutcome::Retryable => {
                Err(ManagedPublicationAuthorityError::Unavailable)
            }
        }
    }

    fn mark_runtime_task_accepted(
        &mut self,
        entry: &ManagedOutboxReconcileEntry,
        outbox: &mut ManagedMessageOutbox,
    ) -> Result<(), ManagedPublicationAuthorityError> {
        let authority = self
            .runtime_task_delivery
            .as_ref()
            .ok_or(ManagedPublicationAuthorityError::Unavailable)?;
        let now = Self::runtime_task_delivery_timestamp()?;
        {
            let mut store = authority
                .store
                .lock()
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
            store
                .mark_published(&entry.request.dispatch_receipt_id, &entry.event_id, now)
                .map_err(Self::map_runtime_task_delivery_error)?;
        }
        super::companion_initiative::returns::record_published(
            &authority.app,
            &entry.request.dispatch_receipt_id,
        )
        .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        self.refresh_runtime_task_delivery_projection(&entry.request);
        outbox
            .mark_accepted(
                &entry.idempotency_key,
                OpaqueId::parse(entry.event_id.as_str().to_owned())
                    .map_err(|_| ManagedPublicationAuthorityError::Invalid)?,
            )
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        authority
            .store
            .lock()
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
            .finalize_published_outbox(&entry.request.dispatch_receipt_id, &entry.event_id)
            .map_err(Self::map_runtime_task_delivery_error)?;
        outbox
            .mark_authority_finalized(&entry.idempotency_key)
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        // This branch intentionally has no continuity handoff job: D4 returns
        // the task's bounded synthesis, not a second autonomous cognition turn.
        outbox
            .mark_handoff_recorded(&entry.idempotency_key)
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)
    }

    fn reject_runtime_task_entry(
        &mut self,
        entry: &ManagedOutboxReconcileEntry,
        outbox: &mut ManagedMessageOutbox,
    ) -> Result<(), ManagedPublicationAuthorityError> {
        let authority = self
            .runtime_task_delivery
            .as_ref()
            .ok_or(ManagedPublicationAuthorityError::Unavailable)?;
        authority
            .store
            .lock()
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
            .mark_rejected(
                &entry.request.dispatch_receipt_id,
                &entry.event_id,
                Self::runtime_task_delivery_timestamp()?,
            )
            .map_err(Self::map_runtime_task_delivery_error)?;
        self.refresh_runtime_task_delivery_projection(&entry.request);
        outbox
            .reject_during_reconciliation(&entry.idempotency_key)
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        authority
            .store
            .lock()
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
            .recover_terminal_outbox_finalization(
                &entry.request.dispatch_receipt_id,
                &entry.event_id,
                RuntimeTaskDeliveryStateV1::Rejected,
            )
            .map_err(Self::map_runtime_task_delivery_error)?;
        outbox
            .mark_authority_finalized(&entry.idempotency_key)
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)
    }

    fn submit_runtime_task_entry(
        &mut self,
        entry: &ManagedOutboxReconcileEntry,
        outbox: &mut ManagedMessageOutbox,
        installation_session_id: &OpaqueId,
        timeout: Duration,
        frozen_reconciliation: bool,
    ) -> Result<(), ManagedPublicationAuthorityError> {
        let scope = self
            .runtime_task_delivery_scope_for(
                &entry.request,
                if frozen_reconciliation {
                    TaskPublicationScope::FrozenSubmit
                } else {
                    TaskPublicationScope::Live
                },
            )?
            .ok_or(ManagedPublicationAuthorityError::Denied)?;
        if entry.state == ManagedOutboxState::Prepared {
            outbox
                .mark_submitted(&entry.idempotency_key, installation_session_id, false)
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        }
        let decision = {
            let authority = self
                .runtime_task_delivery
                .as_ref()
                .ok_or(ManagedPublicationAuthorityError::Unavailable)?;
            authority
                .store
                .lock()
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
                .authorize_reconciliation(
                    &entry.request,
                    &entry.event_id,
                    true,
                    &scope,
                    Self::runtime_task_delivery_timestamp()?,
                )
                .map_err(Self::map_runtime_task_delivery_error)?
        };
        self.refresh_runtime_task_delivery_projection(&entry.request);
        match decision {
            RuntimeTaskDeliveryReconciliationV1::Published => {
                return self.mark_runtime_task_accepted(entry, outbox)
            }
            RuntimeTaskDeliveryReconciliationV1::Cancelled => {
                return Err(ManagedPublicationAuthorityError::Cancelled)
            }
            RuntimeTaskDeliveryReconciliationV1::Rejected => {
                self.reject_runtime_task_entry(entry, outbox)?;
                return Err(ManagedPublicationAuthorityError::Denied);
            }
            RuntimeTaskDeliveryReconciliationV1::Ready => {}
        }
        let app = self
            .runtime_task_delivery
            .as_ref()
            .ok_or(ManagedPublicationAuthorityError::Unavailable)?
            .app
            .clone();
        let authority = self
            .runtime_task_delivery
            .as_ref()
            .ok_or(ManagedPublicationAuthorityError::Unavailable)?;
        let approval = authority
            .store
            .lock()
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
            .approval_for_delivery(&entry.request.dispatch_receipt_id)
            .ok_or(ManagedPublicationAuthorityError::Denied)?;
        let fenced = approval.private_home
            || approval.operation
                == super::runtime_task_delivery::RuntimeTaskDeliveryOperationV1::InitiativeReturn;
        // Fenced submissions have a one-second transport deadline. Process
        // the response after releasing locks; ambiguity keeps the exact outbox.
        let outcome = super::companion_initiative::returns::with_publication(
            &app,
            &entry.request.dispatch_receipt_id,
            || {
                // Serialize the final Stop recheck with the external effect.
                // Stop either persists first or truthfully observes a possibly
                // submitted event. No task-memory lock crosses this I/O.
                let mut submit = || -> Result<_, String> {
                    // Never wait for a contended delivery mutex under admission.
                    let Ok(guard) = authority.store.try_lock() else {
                        return Ok(ManagedRelaySubmitOutcome::Retryable);
                    };
                    if guard.publication_stopped(&entry.request.dispatch_receipt_id) {
                        return Err("The owner stopped this task return.".to_owned());
                    }
                    Ok(self.transport.submit_exact(
                        &entry.signed_event_json,
                        if fenced {
                            timeout.min(Duration::from_secs(1))
                        } else {
                            timeout
                        },
                    ))
                };
                if approval.private_home {
                    super::runtime_tasks::with_private_publication(&app, &approval, submit)?
                } else {
                    submit()
                }
            },
        )
        .map_err(|_| ManagedPublicationAuthorityError::Denied)?;
        match outcome {
            ManagedRelaySubmitOutcome::Response(response)
                if response.event_id == entry.event_id.as_str() && response.accepted =>
            {
                self.mark_runtime_task_accepted(entry, outbox)
            }
            ManagedRelaySubmitOutcome::TerminalRejected { .. }
            | ManagedRelaySubmitOutcome::Response(_) => {
                self.reject_runtime_task_entry(entry, outbox)?;
                Err(ManagedPublicationAuthorityError::Denied)
            }
            ManagedRelaySubmitOutcome::Retryable => {
                Err(ManagedPublicationAuthorityError::Unavailable)
            }
        }
    }

    fn reconcile_runtime_task_entry(
        &mut self,
        entry: ManagedOutboxReconcileEntry,
        outbox: &mut ManagedMessageOutbox,
        installation_session_id: &OpaqueId,
    ) -> Result<(), ManagedPublicationAuthorityError> {
        if entry.state == ManagedOutboxState::Accepted {
            return self.mark_runtime_task_accepted(&entry, outbox);
        }
        if entry.state == ManagedOutboxState::Rejected {
            return self.reject_runtime_task_entry(&entry, outbox);
        }
        let scope = self
            .runtime_task_delivery_scope_for(
                &entry.request,
                if entry.state == ManagedOutboxState::Submitted {
                    TaskPublicationScope::ObserveSubmitted
                } else {
                    TaskPublicationScope::FrozenSubmit
                },
            )?
            .ok_or(ManagedPublicationAuthorityError::Denied)?;
        let decision = self
            .runtime_task_delivery
            .as_ref()
            .ok_or(ManagedPublicationAuthorityError::Unavailable)?
            .store
            .lock()
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
            .authorize_reconciliation(
                &entry.request,
                &entry.event_id,
                entry.state == ManagedOutboxState::Submitted,
                &scope,
                Self::runtime_task_delivery_timestamp()?,
            )
            .map_err(Self::map_runtime_task_delivery_error)?;
        self.refresh_runtime_task_delivery_projection(&entry.request);
        match decision {
            RuntimeTaskDeliveryReconciliationV1::Published => {
                return self.mark_runtime_task_accepted(&entry, outbox)
            }
            RuntimeTaskDeliveryReconciliationV1::Rejected => {
                self.reject_runtime_task_entry(&entry, outbox)?;
                return Err(ManagedPublicationAuthorityError::Denied);
            }
            RuntimeTaskDeliveryReconciliationV1::Cancelled
                if entry.state != ManagedOutboxState::Submitted =>
            {
                return Err(ManagedPublicationAuthorityError::Cancelled)
            }
            RuntimeTaskDeliveryReconciliationV1::Cancelled => {}
            RuntimeTaskDeliveryReconciliationV1::Ready => {}
        }
        if entry.state == ManagedOutboxState::Prepared {
            outbox
                .mark_submitted(&entry.idempotency_key, installation_session_id, false)
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
        }
        let app = self
            .runtime_task_delivery
            .as_ref()
            .ok_or(ManagedPublicationAuthorityError::Unavailable)?
            .app
            .clone();
        let initiative=self.runtime_task_delivery.as_ref().ok_or(ManagedPublicationAuthorityError::Unavailable)?.store.lock()
            .map_err(|_|ManagedPublicationAuthorityError::Unavailable)?.approval_for_delivery(&entry.request.dispatch_receipt_id)
            .is_some_and(|approval|approval.operation==super::runtime_task_delivery::RuntimeTaskDeliveryOperationV1::InitiativeReturn);
        // Even while an answer is stopped or its grant is gone, observe only
        // the exact signed event ID. Absence never authorizes a submission.
        let probe = super::companion_initiative::returns::with_publication(
            &app,
            &entry.request.dispatch_receipt_id,
            || {
                Ok(self.transport.observe_id(
                    &entry.event_id,
                    if initiative {
                        Duration::from_secs(1)
                    } else {
                        RECONCILE_REQUEST_TIMEOUT
                    },
                ))
            },
        )
        .map_err(|_| ManagedPublicationAuthorityError::Denied)?;
        match probe {
            ManagedRelayProbeOutcome::Present(response)
                if response.event_id == entry.event_id.as_str() && response.accepted =>
            {
                self.mark_runtime_task_accepted(&entry, outbox)
            }
            ManagedRelayProbeOutcome::Absent
                if decision == RuntimeTaskDeliveryReconciliationV1::Cancelled =>
            {
                Err(ManagedPublicationAuthorityError::Cancelled)
            }
            ManagedRelayProbeOutcome::Absent => self.submit_runtime_task_entry(
                &entry,
                outbox,
                installation_session_id,
                RECONCILE_REQUEST_TIMEOUT,
                true,
            ),
            ManagedRelayProbeOutcome::TerminalRejected => {
                self.reject_runtime_task_entry(&entry, outbox)?;
                Err(ManagedPublicationAuthorityError::Denied)
            }
            ManagedRelayProbeOutcome::Present(_) => Err(ManagedPublicationAuthorityError::Invalid),
            ManagedRelayProbeOutcome::Retryable => {
                Err(ManagedPublicationAuthorityError::Unavailable)
            }
        }
    }
}

impl ManagedMessagePublicationAuthority for ManagedMessagePublisher {
    /// Put this turn's pictures in this turn's reply.
    ///
    /// Everything here is best-effort by design: a resident that made an image
    /// and also said something must never lose the sentence because the blob
    /// could not be uploaded. Every failure drops that one attachment, logs,
    /// and leaves the rest of the final exactly as the resident wrote it.
    ///
    /// The returned request is the *effective* one — it must be resolved before
    /// the outbox freezes anything, because the outbox compares whole requests
    /// and a final that gained tags afterwards would read as a collision.
    fn attach_reply_images(
        &self,
        request: &ManagedMessagePublishRequestV1,
    ) -> ManagedMessagePublishRequestV1 {
        // A runtime-task return is text-only by construction. Artifact
        // receipts from another turn must never be attached to its one result.
        if self.is_runtime_task_delivery(request).unwrap_or(false) {
            return request.clone();
        }
        if !request.attachments.is_empty() {
            // Already resolved (a re-freeze onto a different exchange turn).
            return request.clone();
        }
        let (Some(app_data_dir), Some(uploader)) = (
            self.artifact_app_data_dir.as_ref(),
            self.reply_image_uploader.as_ref(),
        ) else {
            return request.clone();
        };
        let found = match super::artifacts::ArtifactStore::open(app_data_dir).and_then(|store| {
            store.turn_reply_images(
                &request.owner_pubkey,
                &request.conversation_id,
                &request.turn_id,
                MAX_FINAL_ATTACHMENTS,
            )
        }) {
            Ok(found) => found,
            Err(error) => {
                luca_log!(
                    info,
                    "luca-artifacts: reply images unavailable for this turn — {error}"
                );
                return request.clone();
            }
        };
        if found.images.is_empty() {
            return request.clone();
        }
        if found.total > found.images.len() {
            luca_log!(
                warn,
                "luca-artifacts: {} images asked to ride one reply; keeping the first {}",
                found.total,
                found.images.len()
            );
        }

        let mut attachments = Vec::new();
        let mut final_draft = request.final_draft.clone();
        for image in found.images {
            let media_type = image.media_type.clone();
            let descriptor = match uploader.upload(image.bytes, &media_type) {
                Ok(descriptor) => descriptor,
                Err(error) => {
                    luca_log!(
                        warn,
                        "luca-artifacts: an image could not be attached to this reply — {error}"
                    );
                    continue;
                }
            };
            let Some(attachment) = attachment_from_descriptor(&descriptor, &image.filename) else {
                luca_log!(
                    warn,
                    "luca-artifacts: the relay returned an unusable descriptor for an attachment"
                );
                continue;
            };
            let line = super::managed_message_event::attachment_body_line(&attachment);
            if final_draft.len().saturating_add(line.len()) > MAX_FINAL_DRAFT_BYTES {
                luca_log!(
                    warn,
                    "luca-artifacts: the final has no room left for another image line"
                );
                break;
            }
            final_draft.push_str(&line);
            attachments.push(attachment);
        }
        if attachments.is_empty() {
            return request.clone();
        }

        let mut effective = request.clone();
        effective.final_draft = final_draft;
        effective.attachments = attachments;
        if effective.validate().is_err() {
            luca_log!(
                warn,
                "luca-artifacts: resolved attachments did not validate; publishing the text alone"
            );
            return request.clone();
        }
        effective
    }

    fn resolve_exchange(
        &mut self,
        request: &ManagedMessagePublishRequestV1,
        now_unix_secs: u64,
    ) -> Result<ExchangePlan, ManagedPublicationAuthorityError> {
        if request.resident_pubkey.as_str() != self.resident_pubkey {
            return Err(ManagedPublicationAuthorityError::Denied);
        }
        if let Some(authority) = &self.exchange {
            if let Some(plan) = ExchangeResolver::new(
                authority.relay.as_ref(),
                &authority.store,
                &self.dispatch_store,
            )
            .inbox_owner_status_plan(request, now_unix_secs)
            .map_err(|denial| ManagedPublicationAuthorityError::ExchangeDenied(denial.code()))?
            {
                return Ok(plan);
            }
        }
        if self.admit_inbox_task_reply(request, now_unix_secs)? {
            return self.inbox_task_exchange_plan(request, now_unix_secs);
        }
        if let Some(scope) = self.runtime_task_delivery_scope(request)? {
            let authority = self
                .runtime_task_delivery
                .as_ref()
                .ok_or(ManagedPublicationAuthorityError::Unavailable)?;
            authority
                .store
                .lock()
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
                .authorize_publication(request, &scope)
                .map_err(Self::map_runtime_task_delivery_error)?;
            return Ok(ExchangePlan::unchanged());
        }
        let Some(exchange) = &self.exchange else {
            return self.resolve_without_exchange_authority(request);
        };
        // A turn woken by another resident's message (or by an owner message
        // published from another device) reaches this desktop with no staged
        // dispatch. Stage it from the trigger event itself — the signed event
        // is the authority, the row is bookkeeping. Failure here is not a
        // refusal: the resolver below still decides, visibly.
        // TODO(ship): permissive-staging default chosen for build velocity
        // (2026-08); review the security posture before shipping and confirm
        // we are happy with how turns acquire dispatch rows.
        self.ensure_wake_dispatch(exchange, request, now_unix_secs);
        let decided = ExchangeResolver::new(
            exchange.relay.as_ref(),
            &exchange.store,
            &self.dispatch_store,
        )
        .resolve(request, now_unix_secs);
        match decided {
            Ok(plan) => Ok(plan),
            Err(denial) => {
                luca_log!(
                    info,
                    "luca-exchange: {} — {denial}",
                    request.resident_pubkey.as_str()
                );
                // The common held path is this one, not the relay's. A reply
                // this desktop refuses before it is ever signed still owes the
                // room the same sentence a relay-refused reply gets.
                self.tell_the_room_the_reply_was_held(request, denial);
                Err(ManagedPublicationAuthorityError::ExchangeDenied(
                    denial.code(),
                ))
            }
        }
    }

    fn retune_exchange_turn(
        &mut self,
        request: &ManagedMessagePublishRequestV1,
        refused_event_id: &str,
        outbox: &mut ManagedMessageOutbox,
        now_unix_secs: u64,
    ) -> Result<ExchangeTurnTag, ManagedPublicationAuthorityError> {
        let Some(exchange) = &self.exchange else {
            return Err(ManagedPublicationAuthorityError::ExchangeDenied(
                ExchangeDenial::Unavailable.code(),
            ));
        };
        let retuned = ExchangeResolver::new(
            exchange.relay.as_ref(),
            &exchange.store,
            &self.dispatch_store,
        )
        .retune_turn(request, now_unix_secs);
        let tag = match retuned {
            // A turn that cannot move is a bucket with nothing left in it, and
            // resubmitting the same bytes would only lose the same race again.
            Ok(tag) if request.exchange.as_ref() == Some(&tag) => {
                return Err(self.hold_after_failed_retune(
                    request,
                    refused_event_id,
                    outbox,
                    ExchangeDenial::Exhausted,
                ))
            }
            Ok(tag) => tag,
            Err(denial) => {
                luca_log!(
                    info,
                    "luca-exchange: {} — {denial}",
                    request.resident_pubkey.as_str()
                );
                return Err(self.hold_after_failed_retune(
                    request,
                    refused_event_id,
                    outbox,
                    denial,
                ));
            }
        };
        self.dispatch_store
            .lock()
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
            .release_exchange_submission(
                request.dispatch_receipt_id.as_str(),
                request.resident_pubkey.as_str(),
                request.cancellation_epoch.get(),
                refused_event_id,
            )
            .map_err(Self::map_dispatch_error)?;
        Ok(tag)
    }

    fn authorize_request(
        &mut self,
        request: &ManagedMessagePublishRequestV1,
        now_unix_secs: u64,
    ) -> Result<(), ManagedPublicationAuthorityError> {
        self.admit_inbox_child_action(request, now_unix_secs)?;
        if request.resident_pubkey.as_str() != self.resident_pubkey {
            return Err(ManagedPublicationAuthorityError::Denied);
        }
        if let Some(scope) = self.runtime_task_delivery_scope(request)? {
            let authority = self
                .runtime_task_delivery
                .as_ref()
                .ok_or(ManagedPublicationAuthorityError::Unavailable)?;
            super::companion_initiative::returns::admit_publication(
                &authority.app,
                &request.dispatch_receipt_id,
            )
            .map_err(|_| ManagedPublicationAuthorityError::Denied)?;
            let reserved = authority
                .store
                .lock()
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
                .reserve_publication(request, &scope, Self::runtime_task_delivery_timestamp()?)
                .map_err(Self::map_runtime_task_delivery_error);
            if reserved.is_ok() {
                self.refresh_runtime_task_delivery_projection(request);
            }
            return reserved;
        }
        self.admit_awareness_reply(request, now_unix_secs)?;
        self.dispatch_store
            .lock()
            .map_err(|_| {
                publication_failure(
                    request,
                    "dispatch_store_lock",
                    ManagedPublicationAuthorityError::Unavailable,
                )
            })?
            .authorize_publication(request, now_unix_secs)
            .map(|_| ())
            .map_err(|error| {
                luca_log!(
                    warn,
                    "luca-publication: stage=dispatch_authorization error={:?}",
                    error
                );
                publication_failure(
                    request,
                    "dispatch_authorization",
                    Self::map_dispatch_error(error),
                )
            })
    }

    fn publish_prepared(
        &mut self,
        request: &ManagedMessagePublishRequestV1,
        outbox: &mut ManagedMessageOutbox,
        installation_session_id: &OpaqueId,
    ) -> Result<(), ManagedPublicationAuthorityError> {
        let signed_event_json = outbox
            .event_for_submission(&request.idempotency_key)
            .map_err(|_| {
                publication_failure(
                    request,
                    "prepared_outbox",
                    ManagedPublicationAuthorityError::Invalid,
                )
            })?
            .to_owned();
        let event = Self::parse_exact_event(request, &signed_event_json)
            .map_err(|error| publication_failure(request, "prepared_event", error))?;
        let entry = ManagedOutboxReconcileEntry {
            idempotency_key: request.idempotency_key.clone(),
            event_id: luca_protocol::Hex64::parse(event.id.to_hex())
                .map_err(|_| ManagedPublicationAuthorityError::Invalid)?,
            signed_event_json,
            state: ManagedOutboxState::Prepared,
            request: request.clone(),
            created_order: 0,
        };
        if let Some(scope) = self.runtime_task_delivery_scope(request)? {
            let authority = self
                .runtime_task_delivery
                .as_ref()
                .ok_or(ManagedPublicationAuthorityError::Unavailable)?;
            authority
                .store
                .lock()
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
                .begin_submission(
                    request,
                    &entry.event_id,
                    &scope,
                    Self::runtime_task_delivery_timestamp()?,
                )
                .map_err(Self::map_runtime_task_delivery_error)?;
            self.refresh_runtime_task_delivery_projection(request);
            return self.submit_runtime_task_entry(
                &entry,
                outbox,
                installation_session_id,
                RELAY_REQUEST_TIMEOUT,
                false,
            );
        }
        {
            let mut store = self
                .dispatch_store
                .lock()
                .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?;
            store
                .recheck_before_submit(
                    request.dispatch_receipt_id.as_str(),
                    request.resident_pubkey.as_str(),
                    request.cancellation_epoch.get(),
                )
                .map_err(|error| {
                    publication_failure(
                        request,
                        "dispatch_pre_submit_recheck",
                        Self::map_dispatch_error(error),
                    )
                })?;
            store
                .begin_submission(
                    request.dispatch_receipt_id.as_str(),
                    request.resident_pubkey.as_str(),
                    request.cancellation_epoch.get(),
                    entry.event_id.as_str(),
                )
                .map_err(|error| {
                    publication_failure(
                        request,
                        "dispatch_begin_submission",
                        Self::map_dispatch_error(error),
                    )
                })?;
        }
        let now_unix_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
            .as_secs();
        self.submit_entry_serialized(
            &entry,
            outbox,
            installation_session_id,
            now_unix_secs,
            RELAY_REQUEST_TIMEOUT,
        )
        .map_err(|error| publication_failure(request, "prepared_submission", error))
    }

    fn reconcile_on_start(
        &mut self,
        outbox: &mut ManagedMessageOutbox,
        installation_session_id: &OpaqueId,
    ) -> Result<(), ManagedPublicationAuthorityError> {
        let now_unix_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| ManagedPublicationAuthorityError::Unavailable)?
            .as_secs();
        let mut deferred = None;
        // One row per invocation hard-bounds each idle reconciliation slice.
        // With the two-second relay timeout this cannot begin a second row
        // just before a soft wall-clock budget expires.
        for entry in outbox.reconciliation_entries().into_iter().take(1) {
            let created_order = entry.created_order;
            if let Err(error) =
                self.reconcile_entry(entry, outbox, installation_session_id, now_unix_secs)
            {
                deferred = Some(error);
            }
            if outbox.advance_reconcile_cursor(created_order).is_err() {
                deferred = Some(ManagedPublicationAuthorityError::Unavailable);
            }
        }
        if let Some(error) = deferred {
            return Err(error);
        }
        Ok(())
    }
}

#[path = "managed_message_publisher_exchange.rs"]
mod managed_message_publisher_exchange;

#[cfg(test)]
#[path = "managed_message_publisher_tests.rs"]
mod managed_message_publisher_tests;
