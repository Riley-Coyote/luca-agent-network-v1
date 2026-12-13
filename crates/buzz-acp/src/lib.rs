#![deny(unsafe_code)]

mod acp;
mod app_watch;
mod artifact_mcp;
mod artifact_turn_gate;
mod assay_runner;
mod browser_isolation;
mod communications_mcp;
mod config;
pub mod continuity_provider;
pub(crate) mod continuity_runtime_policy;
mod engram_fetch;
pub mod exchange_cache;
mod filter;
mod local_cognition;
pub mod luca_final_publisher;
mod managed_mcp_provider;
mod managed_presentation;
mod mnemos_link;
mod observer;
mod person_wait;
mod pool;
mod public_work_plan;
mod queue;
mod relay;
mod repository_mcp;
mod runtime_session_map;
mod runtime_session_purpose;
mod runtime_task_runner;
mod scoped_codex_initiative;
mod setup_mode;
mod task_replay;
mod usage;

pub use usage::TurnUsage;

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use acp::{AcpClient, AcpError, EnvVar, McpServer};
use anyhow::Result;
use buzz_core::kind::{
    KIND_MEMBER_ADDED_NOTIFICATION, KIND_MEMBER_REMOVED_NOTIFICATION, KIND_STREAM_MESSAGE,
    KIND_STREAM_REMINDER, KIND_WORKFLOW_APPROVAL_REQUESTED,
};
use buzz_core::observer::{
    decrypt_observer_payload, encrypt_observer_payload, OBSERVER_FRAME_TELEMETRY,
    OBSERVER_MAX_PLAINTEXT_LEN,
};
use clap::Parser;
use config::{
    AssayRunArgs, AuthAgentArgs, AuthMethodsArgs, AuthenticateArgs, Config, DedupMode, ModelsArgs,
    MultipleEventHandling, RespondTo, RuntimeMessageHookArgs, RuntimeTaskArgs, SubscribeMode,
};
use filter::SubscriptionRule;
use futures_util::FutureExt;
use nostr::{PublicKey, ToBech32};
use pool::{
    AgentPool, ControlSignal, IdleSwitchResult, OwnedAgent, PermissionModeSetOutcome,
    PromptContext, PromptOutcome, PromptResult, PromptSource, SessionState, TimeoutKind,
};
use queue::{CancelReason, EventQueue, FlushBatch, QueuedEvent, ThreadTags};
use relay::{HarnessRelay, RelayEventPublisher};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, watch};
use tracing_subscriber::EnvFilter;
use uuid::Uuid;

mod exchange_wake;

/// Check if argv[1] matches a subcommand name, before any clap parsing.
///
/// This avoids clap rejecting harness flags (like `--private-key`) that aren't
/// declared on the subcommand's `Parser`. The `models` path has its own
/// dedicated parser; the default path uses the existing `CliArgs`.
///
/// **Constraint**: subcommand must be argv[1] — flags before the subcommand
/// name (e.g., `buzz-acp --verbose models`) are not supported.
fn is_subcommand(name: &str) -> bool {
    std::env::args().nth(1).map(|a| a == name).unwrap_or(false)
}

/// Timeout for lightweight helper subcommands (spawn + initialize + model/method probes).
const MODELS_TIMEOUT: Duration = Duration::from_secs(10);

/// Timeout for `buzz-acp authenticate`. Browser-based vendor auth can require
/// human interaction, so it must not share the short probe timeout.
const AUTHENTICATE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// Publish a kind:20001 presence update event via the WebSocket connection.
///
/// Ephemeral kinds (20000-29999) are rejected by the HTTP bridge, so presence
/// updates must be routed through the WS path.
///
/// Content is a bare status string (`"online"`, `"away"`, `"offline"`) matching
/// the desktop client's format. The relay stores this in Redis and synthesizes
/// it back on presence queries.
async fn publish_presence(
    publisher: &relay::RelayEventPublisher,
    keys: &nostr::Keys,
    status: &str,
) -> Result<(), relay::RelayError> {
    use buzz_core::kind::KIND_PRESENCE_UPDATE;
    use nostr::{EventBuilder, Kind};

    let event = EventBuilder::new(Kind::Custom(KIND_PRESENCE_UPDATE as u16), status)
        .tags([])
        .sign_with_keys(keys)
        .map_err(|e| relay::RelayError::Http(format!("presence sign error: {e}")))?;
    publisher.publish_event(event).await?;
    Ok(())
}

/// Resolve the agent's owner pubkey at startup.
///
/// Priority:
/// 1. `BUZZ_AUTH_TAG` env var — NIP-OA attestation signed by the owner.
///    Verified against the agent's own pubkey to extract the owner pubkey.
/// 2. `--agent-owner` CLI flag / `BUZZ_ACP_AGENT_OWNER` env var.
fn resolve_agent_owner(config: &Config) -> Option<String> {
    // Try BUZZ_AUTH_TAG first (NIP-OA attestation).
    if let Ok(auth_tag) = std::env::var("BUZZ_AUTH_TAG") {
        if !auth_tag.is_empty() {
            let agent_pk = config.identity.public_key();
            match buzz_sdk::nip_oa::verify_auth_tag(&auth_tag, &agent_pk) {
                Ok(owner_pk) => {
                    let owner_hex = owner_pk.to_hex().to_ascii_lowercase();
                    tracing::info!("owner resolved from BUZZ_AUTH_TAG: {owner_hex}");
                    return Some(owner_hex);
                }
                Err(e) => {
                    tracing::warn!("BUZZ_AUTH_TAG verification failed: {e} — falling back");
                }
            }
        }
    }

    // Fall back to --agent-owner config.
    config.agent_owner.clone()
}

fn managed_final_owner(configured_owner: Option<&str>) -> Result<luca_protocol::Hex64> {
    let owner = configured_owner.ok_or_else(|| {
        anyhow::anyhow!("managed final publication requires configured owner identity")
    })?;
    luca_protocol::Hex64::parse(owner.to_ascii_lowercase())
        .map_err(|error| anyhow::anyhow!("invalid managed final owner identity: {error}"))
}

#[cfg(test)]
mod luca_f09_managed_context_tests {
    use super::*;

    #[test]
    fn configured_owner_enables_managed_final_context_without_owner_attestation() {
        let owner = "ab".repeat(32);
        let parsed = managed_final_owner(Some(&owner)).expect("configured managed owner");
        assert_eq!(parsed.as_str(), owner);
    }
}

/// Cache for the agent's owner pubkey.
///
/// Owner is now provided via `--agent-owner` config flag (no REST lookup).
/// Cache for the agent's owner pubkey + sibling lookups.
///
/// Siblings are other agents whose NIP-OA auth tag proves the same owner.
/// Lookup results are cached for the process lifetime (attestations are immutable).
struct OwnerCache {
    pubkey: Option<String>,
    /// author_hex → is_sibling (true = same owner, false = not)
    siblings: std::sync::Mutex<HashMap<String, bool>>,
}

impl OwnerCache {
    fn new(initial: Option<String>) -> Self {
        Self {
            pubkey: initial,
            siblings: std::sync::Mutex::new(HashMap::new()),
        }
    }

    /// Return the cached owner pubkey.
    fn get(&self) -> Option<&str> {
        self.pubkey.as_deref()
    }

    /// Check if author is a known sibling (cached result).
    fn is_known_sibling(&self, author: &str) -> Option<bool> {
        self.siblings.lock().ok()?.get(author).copied()
    }

    /// Cache a sibling lookup result.
    fn cache_sibling(&self, author: String, is_sibling: bool) {
        if let Ok(mut map) = self.siblings.lock() {
            // Cap at 256 entries to prevent unbounded growth.
            if map.len() >= 256 {
                map.clear();
            }
            map.insert(author, is_sibling);
        }
    }
}

/// Check if `author` is the owner OR a sibling (same owner via NIP-OA).
///
/// For unknown authors, queries their kind:0 profile to extract the NIP-OA
/// auth tag and verify the owner matches. Result is cached.
async fn is_owner_or_sibling(
    author: &str,
    owner_cache: &OwnerCache,
    rest_client: &relay::RestClient,
) -> bool {
    let my_owner = match owner_cache.get() {
        Some(o) => o,
        None => return false, // no owner configured — fail closed
    };

    // Direct owner check.
    if author == my_owner {
        return true;
    }

    // Check sibling cache.
    if let Some(cached) = owner_cache.is_known_sibling(author) {
        return cached;
    }

    // Query the author's kind:0 profile to check for NIP-OA auth tag.
    let is_sibling = check_sibling_via_profile(author, my_owner, rest_client).await;
    owner_cache.cache_sibling(author.to_string(), is_sibling);
    is_sibling
}

/// How the inbound author gate classified an event's author.
///
/// The distinction matters past admission: a **sibling** is another resident of
/// the same house, and speech between residents is budgeted — it must arrive
/// inside an exchange, and it never interrupts an in-flight turn. An external
/// human admitted by `Allowlist`/`Anyone` keeps upstream Buzz's behaviour.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthorAdmission {
    /// The configured owner of this resident.
    Owner,
    /// Another resident attested to the same owner (NIP-OA).
    Sibling,
    /// An external pubkey on the explicit allowlist.
    Allowlisted,
    /// Any author, because the gate is open (`RespondTo::Anyone`).
    Anyone,
    /// Not admitted — the event never reaches a rule, a queue, or the agent.
    Denied,
}

/// Inbound author gate decision: does this author's event fire a turn, and as
/// whom?
///
/// Coarse security policy applied before subscription rules. Both `OwnerOnly`
/// and `Allowlist` accept the owner and same-owner siblings; `Allowlist`
/// additionally accepts the explicit external pubkey list.
///
/// Order is owner → sibling → allowlist on purpose: a sibling that also appears
/// on the allowlist must still classify as `Sibling`, or it would slip past the
/// exchange gate. Under `Anyone` the sibling test is cache-only — that mode is
/// an explicit decision to drop the gate, and paying a profile lookup per
/// unknown author would be a new per-event cost for upstream Buzz.
async fn classify_author(
    respond_to: &RespondTo,
    allowlist: &HashSet<String>,
    author: &str,
    owner_cache: &OwnerCache,
    rest_client: &relay::RestClient,
) -> AuthorAdmission {
    if matches!(respond_to, RespondTo::Nobody) {
        return AuthorAdmission::Denied;
    }
    if owner_cache.get() == Some(author) {
        return AuthorAdmission::Owner;
    }
    match respond_to {
        RespondTo::Nobody => AuthorAdmission::Denied,
        RespondTo::Anyone => match owner_cache.is_known_sibling(author) {
            Some(true) => AuthorAdmission::Sibling,
            _ => AuthorAdmission::Anyone,
        },
        RespondTo::OwnerOnly => {
            if is_owner_or_sibling(author, owner_cache, rest_client).await {
                AuthorAdmission::Sibling
            } else {
                AuthorAdmission::Denied
            }
        }
        RespondTo::Allowlist => {
            if is_owner_or_sibling(author, owner_cache, rest_client).await {
                AuthorAdmission::Sibling
            } else if allowlist.contains(author) {
                AuthorAdmission::Allowlisted
            } else {
                AuthorAdmission::Denied
            }
        }
    }
}

/// Whose speech is budgeted.
///
/// Only another resident of the same house must arrive inside an exchange. The
/// owner never carries a turn tag and never spends one; an external author
/// admitted by `Allowlist`/`Anyone` is not in an exchange at all.
fn requires_exchange(admission: AuthorAdmission) -> bool {
    admission == AuthorAdmission::Sibling
}

fn classify_task_return(
    managed_identity: bool,
    respond_to: &RespondTo,
    cache: &exchange_cache::ExchangeCache,
    event: &nostr::Event,
    channel: Uuid,
    now: Option<u64>,
) -> Option<AuthorAdmission> {
    (managed_identity
        && !matches!(respond_to, RespondTo::Nobody)
        && cache.authorizes_task_return(event, channel, now))
        .then_some(AuthorAdmission::Sibling)
}

/// Current wall clock in unix seconds — the `now` an exchange's deadline and
/// turn budget are judged against.
///
/// `None` when the clock reads before the unix epoch. A defaulted zero would
/// make every deadline comparison pass, so the gate refuses instead: an
/// unreadable clock is a reason to say no, never a reason to say yes.
fn unix_now_secs() -> Option<u64> {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|since_epoch| since_epoch.as_secs())
}

/// Query an author's kind:0 profile and check if their NIP-OA auth tag
/// proves the same owner as us.
async fn check_sibling_via_profile(
    author: &str,
    expected_owner: &str,
    rest_client: &relay::RestClient,
) -> bool {
    let filter = nostr::Filter::new()
        .kind(nostr::Kind::Metadata)
        .author(match nostr::PublicKey::from_hex(author) {
            Ok(pk) => pk,
            Err(_) => return false,
        })
        .limit(1);

    let resp = match tokio::time::timeout(Duration::from_millis(2000), rest_client.query(&[filter]))
        .await
    {
        Ok(Ok(v)) => v,
        _ => return false, // timeout or error — fail closed
    };

    // Look for an "auth" tag in the profile event.
    let events = match resp.as_array() {
        Some(arr) => arr,
        None => return false,
    };
    let event = match events.first() {
        Some(e) => e,
        None => return false,
    };
    let tags = match event.get("tags").and_then(|t| t.as_array()) {
        Some(t) => t,
        None => return false,
    };

    // Find ["auth", owner_pk, conditions, sig] and verify the Schnorr signature.
    // Don't trust the relay — verify ourselves.
    let agent_pk = match nostr::PublicKey::from_hex(author) {
        Ok(pk) => pk,
        Err(_) => return false,
    };

    for tag in tags {
        let parts = match tag.as_array() {
            Some(p) if p.len() >= 4 => p,
            _ => continue,
        };
        if parts[0].as_str() != Some("auth") {
            continue;
        }
        let tag_owner = match parts[1].as_str() {
            Some(o) => o,
            None => continue,
        };
        // Only verify if the owner field matches ours.
        if !tag_owner.eq_ignore_ascii_case(expected_owner) {
            continue;
        }
        // Cryptographically verify the NIP-OA attestation signature.
        let tag_json = serde_json::to_string(tag).unwrap_or_default();
        match buzz_sdk::nip_oa::verify_auth_tag(&tag_json, &agent_pk) {
            Ok(_) => {
                tracing::debug!(author, expected_owner, "sibling verified via NIP-OA");
                return true;
            }
            Err(e) => {
                tracing::debug!(author, "NIP-OA auth tag verification failed: {e}");
            }
        }
    }

    false
}

const OBSERVER_PUBLISH_INTERVAL: Duration = Duration::from_millis(167);
const OBSERVER_PUBLISH_LIMIT_PER_MINUTE: usize = 90;

struct ObserverPublishPacer {
    next_publish: tokio::time::Instant,
    published: VecDeque<tokio::time::Instant>,
}

impl ObserverPublishPacer {
    fn new() -> Self {
        Self {
            // No initial burst: even the first snapshot frame waits for its slot.
            next_publish: tokio::time::Instant::now() + OBSERVER_PUBLISH_INTERVAL,
            published: VecDeque::with_capacity(OBSERVER_PUBLISH_LIMIT_PER_MINUTE),
        }
    }

    async fn wait(&mut self) {
        loop {
            let now = tokio::time::Instant::now();
            while self
                .published
                .front()
                .is_some_and(|sent| now.duration_since(*sent) >= Duration::from_secs(60))
            {
                self.published.pop_front();
            }

            let minute_slot = self.published.front().and_then(|sent| {
                (self.published.len() >= OBSERVER_PUBLISH_LIMIT_PER_MINUTE)
                    .then_some(*sent + Duration::from_secs(60))
            });
            let publish_at =
                minute_slot.map_or(self.next_publish, |slot| slot.max(self.next_publish));
            if publish_at > now {
                tokio::time::sleep_until(publish_at).await;
                continue;
            }

            let published_at = tokio::time::Instant::now();
            self.published.push_back(published_at);
            self.next_publish = published_at + OBSERVER_PUBLISH_INTERVAL;
            return;
        }
    }
}

fn spawn_relay_observer_publisher(
    observer: observer::ObserverHandle,
    publisher: RelayEventPublisher,
    keys: nostr::Keys,
    agent_pubkey_hex: String,
    owner_pubkey_hex: String,
    owner_pubkey: PublicKey,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        // Subscribe BEFORE snapshotting so an event emitted between the two
        // calls is never lost: it lands in the snapshot, the live receiver, or
        // both. The overlap is deduped in the run loop via the snapshot's
        // high-water `seq` (monotonic, assigned at emit).
        let rx = observer.subscribe();
        let snapshot = observer.snapshot();
        run_relay_observer_publisher(
            snapshot,
            rx,
            publisher,
            keys,
            agent_pubkey_hex,
            owner_pubkey_hex,
            owner_pubkey,
        )
        .await;
    })
}

async fn run_relay_observer_publisher(
    snapshot: Vec<observer::ObserverEvent>,
    mut rx: tokio::sync::broadcast::Receiver<observer::ObserverEvent>,
    publisher: RelayEventPublisher,
    keys: nostr::Keys,
    agent_pubkey_hex: String,
    owner_pubkey_hex: String,
    owner_pubkey: PublicKey,
) {
    let mut coalescer = ObserverChunkCoalescer::default();
    let mut pacer = ObserverPublishPacer::new();
    let max_snapshot_seq = snapshot.iter().map(|event| event.seq).max().unwrap_or(0);
    for event in snapshot {
        for event in coalescer.ingest(event) {
            publish_relay_observer_event(
                &publisher,
                &keys,
                &agent_pubkey_hex,
                &owner_pubkey_hex,
                &owner_pubkey,
                &mut pacer,
                event,
            )
            .await;
        }
    }

    let mut flush_interval = tokio::time::interval(std::time::Duration::from_millis(500));
    flush_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            result = rx.recv() => {
                match result {
                    Ok(event) => {
                        // Skip live events already delivered via the snapshot
                        // (the subscribe-before-snapshot overlap).
                        if event.seq <= max_snapshot_seq {
                            continue;
                        }
                        for event in coalescer.ingest(event) {
                            publish_relay_observer_event(
                                &publisher, &keys, &agent_pubkey_hex,
                                &owner_pubkey_hex, &owner_pubkey, &mut pacer, event,
                            ).await;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(count)) => {
                        for event in coalescer.flush() {
                            publish_relay_observer_event(
                                &publisher, &keys, &agent_pubkey_hex,
                                &owner_pubkey_hex, &owner_pubkey, &mut pacer, event,
                            ).await;
                        }
                        tracing::warn!(dropped = count, "relay observer publisher lagged");
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        for event in coalescer.flush() {
                            publish_relay_observer_event(
                                &publisher, &keys, &agent_pubkey_hex,
                                &owner_pubkey_hex, &owner_pubkey, &mut pacer, event,
                            ).await;
                        }
                        break;
                    }
                }
            }
            _ = flush_interval.tick() => {
                // Periodic flush ensures live streaming even during continuous chunk delivery.
                for event in coalescer.flush() {
                    publish_relay_observer_event(
                        &publisher, &keys, &agent_pubkey_hex,
                        &owner_pubkey_hex, &owner_pubkey, &mut pacer, event,
                    ).await;
                }
            }
        }
    }
}

#[derive(Default)]
struct ObserverChunkCoalescer {
    pending: Vec<PendingObserverChunk>,
}

struct PendingObserverChunk {
    key: ObserverChunkKey,
    event: observer::ObserverEvent,
    text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ObserverChunkKey {
    update_type: String,
    message_id: Option<String>,
    channel_id: Option<String>,
    session_id: Option<String>,
    turn_id: Option<String>,
    agent_index: Option<usize>,
}

/// Flush coalesced chunks before they exceed the NIP-44 plaintext limit (65,535 bytes).
/// Leave headroom for the JSON envelope wrapping the text. This is a SOFT pre-flush
/// of raw text below the hard cap; `fit_observer_event_to_budget` (the final ceiling,
/// keyed to `OBSERVER_MAX_PLAINTEXT_LEN` in buzz-core/observer.rs:25) is what actually
/// guarantees the serialized frame fits. Edit one of these two and review the other.
const OBSERVER_CHUNK_MAX_TEXT_BYTES: usize = 60_000;

impl ObserverChunkCoalescer {
    fn ingest(&mut self, event: observer::ObserverEvent) -> Vec<observer::ObserverEvent> {
        let Some((key, text)) = observer_chunk_key_and_text(&event) else {
            let mut events = self.flush();
            events.push(event);
            return events;
        };

        if let Some(pending) = self.pending.iter_mut().find(|pending| pending.key == key) {
            // Flush before appending if this would exceed the plaintext size limit.
            if pending.text.len() + text.len() >= OBSERVER_CHUNK_MAX_TEXT_BYTES {
                let events = self.flush();
                // Start a new pending entry with the current chunk.
                self.pending.push(PendingObserverChunk { key, event, text });
                return events;
            }
            pending.text.push_str(&text);
            pending.event.seq = event.seq;
            pending.event.timestamp = event.timestamp;
            return Vec::new();
        }

        self.pending.push(PendingObserverChunk { key, event, text });
        Vec::new()
    }

    fn flush(&mut self) -> Vec<observer::ObserverEvent> {
        self.pending
            .drain(..)
            .map(|mut pending| {
                set_observer_chunk_text(&mut pending.event.payload, pending.text);
                pending.event
            })
            .collect()
    }
}

fn observer_chunk_key_and_text(
    event: &observer::ObserverEvent,
) -> Option<(ObserverChunkKey, String)> {
    let update = event.payload.get("params")?.get("update")?;
    let update_type = update.get("sessionUpdate")?.as_str()?;
    if !matches!(
        update_type,
        "agent_message_chunk" | "user_message_chunk" | "agent_thought_chunk"
    ) {
        return None;
    }

    let text = update.get("content")?.get("text")?.as_str()?.to_string();
    let message_id = update
        .get("messageId")
        .and_then(|value| value.as_str())
        .map(ToOwned::to_owned);

    Some((
        ObserverChunkKey {
            update_type: update_type.to_string(),
            message_id,
            channel_id: event.channel_id.clone(),
            session_id: event.session_id.clone(),
            turn_id: event.turn_id.clone(),
            agent_index: event.agent_index,
        },
        text,
    ))
}

fn set_observer_chunk_text(payload: &mut serde_json::Value, text: String) {
    let Some(content) = payload
        .get_mut("params")
        .and_then(|params| params.get_mut("update"))
        .and_then(|update| update.get_mut("content"))
    else {
        return;
    };

    if let Some(content_object) = content.as_object_mut() {
        content_object.insert("text".to_string(), serde_json::Value::String(text));
    }
}

/// Bytes of head and tail to retain from an elided string leaf — the value
/// shown to the renderer at each end. The ONLY tuning knob here: large enough
/// that a clipped diff/tool-result still shows real content, small enough that
/// eliding actually shrinks the frame.
const OBSERVER_LEAF_RETAIN_BYTES: usize = 3_000;

/// Trim an oversized observer telemetry frame so its SERIALIZED form fits under
/// `OBSERVER_MAX_PLAINTEXT_LEN`, instead of dropping the whole frame (silent
/// telemetry loss). The common case — a frame already under budget — is left
/// byte-identical.
///
/// The cap is measured in SERIALIZED bytes (JSON escaping makes serialized
/// length differ from raw), so the stop condition is always a full reserialize
/// of the whole frame: that counts the envelope, the variable `Option<String>`
/// IDs, and any elision markers exactly. No separate margin constant is needed.
///
/// Termination is provable: each iteration elides the largest string leaf that
/// would STRICTLY shrink the serialized frame, then reserializes. Shrinkability
/// is re-evaluated against each leaf's CURRENT value, so a leaf already at its
/// retained floor can never be re-elided — the loop strictly decreases the
/// serialized length each pass and is bounded by the leaf count. When no leaf
/// can shrink the frame and it still overflows, the payload is replaced with a
/// tiny stub, which trivially fits. Monotone decrease, bounded below by the stub.
///
/// **Signature choice (`&mut`, double-serialize accepted):** on the common
/// under-budget path this serializes the frame once to decide it fits, then
/// `encrypt_observer_payload` serializes it again — one extra `to_string` of an
/// already-small frame. Reusing that string would mean changing buzz-core's
/// `encrypt_observer_payload` signature or adding a parallel encrypt path; both
/// are out of this change's scope (buzz-core stays untouched). The clean `&mut`
/// signature with one cheap redundant serialize is the deliberate tradeoff.
fn fit_observer_event_to_budget(event: &mut observer::ObserverEvent) {
    if serialized_len(event) <= OBSERVER_MAX_PLAINTEXT_LEN {
        return;
    }

    // Raw size of the payload we are about to trim, captured before mutation so
    // the stub's `originalBytes` reports source bytes discarded, not serialized
    // overflow — consistent with the per-leaf marker's raw byte count.
    let original_payload_bytes = serde_json::to_string(&event.payload)
        .map(|s| s.len())
        .unwrap_or(0);

    // Elide the largest shrinkable leaf, reserialize, repeat. Each successful
    // elision strictly shrinks the serialized frame, and a floored leaf can
    // never be re-elided, so the loop is bounded by the leaf count.
    while let Some(leaf) = largest_shrinkable_leaf(&mut event.payload) {
        elide_leaf(leaf);
        if serialized_len(event) <= OBSERVER_MAX_PLAINTEXT_LEN {
            return;
        }
    }

    // No leaf can shrink the frame further and it still overflows: replace the
    // whole payload with a stub that is trivially under-cap.
    event.payload = serde_json::json!({
        "elided": format!("{} payload too large", event.kind),
        "originalBytes": original_payload_bytes,
    });
}

fn serialized_len(event: &observer::ObserverEvent) -> usize {
    serde_json::to_string(event).map(|s| s.len()).unwrap_or(0)
}

/// Find the longest string leaf that would STRICTLY shrink if elided, returning
/// a mutable handle to it. A leaf shrinks only if `head + marker + tail` is
/// shorter than its current value (the marker-pushback guard); a leaf already at
/// its retained floor fails this test and is skipped, which is what bounds the
/// loop. Returns `None` when no leaf can shrink.
fn largest_shrinkable_leaf(value: &mut serde_json::Value) -> Option<&mut serde_json::Value> {
    // First pass: find the byte length of the best candidate without holding a
    // borrow, then re-descend to return the matching mutable reference. Two
    // immutable-style passes keep the borrow checker happy without unsafe.
    let best_len = max_shrinkable_len(value)?;
    find_leaf_with_len(value, best_len)
}

/// Largest current length among string leaves that can strictly shrink.
fn max_shrinkable_len(value: &serde_json::Value) -> Option<usize> {
    match value {
        serde_json::Value::String(s) if leaf_shrinks(s) => Some(s.len()),
        serde_json::Value::String(_) => None,
        serde_json::Value::Array(items) => items.iter().filter_map(max_shrinkable_len).max(),
        serde_json::Value::Object(map) => map.values().filter_map(max_shrinkable_len).max(),
        _ => None,
    }
}

/// Return the first string leaf whose current length equals `target` and that
/// can strictly shrink. Used after `max_shrinkable_len` to re-acquire a mutable
/// borrow of the chosen leaf.
fn find_leaf_with_len(
    value: &mut serde_json::Value,
    target: usize,
) -> Option<&mut serde_json::Value> {
    match value {
        serde_json::Value::String(s) if s.len() == target && leaf_shrinks(s) => Some(value),
        serde_json::Value::Array(items) => items
            .iter_mut()
            .find_map(|item| find_leaf_with_len(item, target)),
        serde_json::Value::Object(map) => map
            .values_mut()
            .find_map(|item| find_leaf_with_len(item, target)),
        _ => None,
    }
}

/// True when eliding `s` to head + marker + tail yields a strictly shorter raw
/// string. The marker width grows with `N` (bytes removed), so a leaf only
/// marginally larger than the retained ends must NOT be touched.
fn leaf_shrinks(s: &str) -> bool {
    let (head_end, tail_start) = elision_boundaries(s);
    tail_start > head_end && {
        let removed = tail_start - head_end;
        let marker = elision_marker(removed);
        head_end + marker.len() + (s.len() - tail_start) < s.len()
    }
}

/// Replace the middle of a string leaf with `…[elided N bytes]…`, keeping a head
/// and tail slice on UTF-8 char boundaries. `N` is RAW bytes removed.
fn elide_leaf(leaf: &mut serde_json::Value) {
    let serde_json::Value::String(s) = leaf else {
        return;
    };
    let (head_end, tail_start) = elision_boundaries(s);
    let removed = tail_start - head_end;
    let mut elided = String::with_capacity(head_end + 32 + (s.len() - tail_start));
    elided.push_str(&s[..head_end]);
    elided.push_str(&elision_marker(removed));
    elided.push_str(&s[tail_start..]);
    *s = elided;
}

fn elision_marker(removed_bytes: usize) -> String {
    format!("…[elided {removed_bytes} bytes]…")
}

/// Byte offsets bounding the elided middle, snapped to char boundaries so we
/// never split a multi-byte char. Returns `(head_end, tail_start)` with
/// `head_end <= tail_start`.
fn elision_boundaries(s: &str) -> (usize, usize) {
    let head_end = floor_char_boundary(s, OBSERVER_LEAF_RETAIN_BYTES.min(s.len()));
    let tail_start = ceil_char_boundary(s, s.len().saturating_sub(OBSERVER_LEAF_RETAIN_BYTES));
    (head_end, tail_start.max(head_end))
}

fn floor_char_boundary(s: &str, mut i: usize) -> usize {
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn ceil_char_boundary(s: &str, mut i: usize) -> usize {
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

async fn publish_relay_observer_event(
    publisher: &RelayEventPublisher,
    keys: &nostr::Keys,
    agent_pubkey_hex: &str,
    owner_pubkey_hex: &str,
    owner_pubkey: &PublicKey,
    pacer: &mut ObserverPublishPacer,
    mut event: observer::ObserverEvent,
) {
    pacer.wait().await;
    // Trim oversized frames to fit the plaintext cap rather than letting
    // encrypt_observer_payload reject and drop them whole (silent telemetry loss).
    fit_observer_event_to_budget(&mut event);
    let encrypted = match encrypt_observer_payload(keys, owner_pubkey, &event) {
        Ok(encrypted) => encrypted,
        Err(error) => {
            tracing::warn!("failed to encrypt relay observer event: {error}");
            return;
        }
    };
    let builder = match buzz_sdk::build_agent_observer_frame(
        owner_pubkey_hex,
        agent_pubkey_hex,
        OBSERVER_FRAME_TELEMETRY,
        &encrypted,
    ) {
        Ok(builder) => builder,
        Err(error) => {
            tracing::warn!("failed to build relay observer event: {error}");
            return;
        }
    };
    let signed = match builder.sign_with_keys(keys) {
        Ok(event) => event,
        Err(error) => {
            tracing::warn!("failed to sign relay observer event: {error}");
            return;
        }
    };
    if let Err(error) = publisher.publish_event(signed).await {
        tracing::warn!("relay observer event dropped: {error}");
    }
}

/// Maximum age (seconds) for an observer control frame to be considered fresh.
const OBSERVER_CONTROL_FRESHNESS_SECS: i64 = 300;

fn handle_relay_observer_control_event(
    keys: &nostr::Keys,
    event: nostr::Event,
    pool: &mut AgentPool,
    observer: Option<&observer::ObserverHandle>,
    owner_pubkey_hex: &str,
) {
    // Defense-in-depth: verify signature even though the relay already checked.
    if let Err(e) = buzz_core::verify_event(&event) {
        tracing::warn!(error = %e, "observer control frame failed signature verification");
        return;
    }

    // Defense-in-depth: verify the sender is the resolved owner.
    if event.pubkey.to_hex() != owner_pubkey_hex {
        tracing::warn!(
            sender = %event.pubkey,
            expected = %owner_pubkey_hex,
            "observer control frame from non-owner — dropping"
        );
        return;
    }

    // Freshness: reject stale/replayed frames outside ±5 minute window.
    let now = chrono::Utc::now().timestamp();
    let event_ts = event.created_at.as_secs() as i64;
    if (event_ts - now).unsigned_abs() > OBSERVER_CONTROL_FRESHNESS_SECS as u64 {
        tracing::warn!(
            event_ts,
            now,
            "observer control frame outside freshness window — dropping"
        );
        return;
    }

    let payload = match decrypt_observer_payload::<serde_json::Value>(keys, &event) {
        Ok(payload) => payload,
        Err(error) => {
            tracing::warn!("failed to decrypt observer control frame: {error}");
            return;
        }
    };

    let command_type = payload.get("type").and_then(|value| value.as_str());
    match command_type {
        Some("cancel_turn") => {
            handle_cancel_turn_control(&payload, pool, observer);
        }
        Some("switch_model") => {
            handle_switch_model_control(&payload, pool, observer);
        }
        Some("set_permission_mode") => {
            handle_set_permission_mode_control(&payload, pool, observer);
        }
        _ => {
            tracing::debug!(payload = %payload, "ignoring unknown observer control frame");
        }
    }
}

/// Handle a `set_permission_mode` control frame (beta.13 P1): a live switch
/// of the owner's access level for this whole resident, applied without a
/// restart.
///
/// Unlike `switch_model` this never touches an in-flight turn's oneshot —
/// there is no cancel/requeue dance, because a permission mode is a plain
/// `session/set_config_option` call that does not require a fresh session.
/// `AgentPool::set_permission_mode` records the override for the whole pool
/// and stamps it onto every currently-idle worker directly; a worker that is
/// mid-turn right now picks it up the moment it returns to the pool (see
/// `AgentPool::return_agent`). Either way this call itself never blocks on
/// the network — it only sets in-memory state that the next turn consults.
fn handle_set_permission_mode_control(
    payload: &serde_json::Value,
    pool: &mut AgentPool,
    observer: Option<&observer::ObserverHandle>,
) {
    let Some(mode_wire) = payload.get("mode").and_then(|value| value.as_str()) else {
        tracing::warn!("observer set_permission_mode control frame missing mode");
        return;
    };
    let Some(mode) = config::PermissionMode::from_control_wire(mode_wire) else {
        tracing::warn!(
            mode_wire,
            "observer set_permission_mode control frame had an unrecognized mode"
        );
        return;
    };
    let outcome = pool.set_permission_mode(mode);
    let status = match outcome {
        PermissionModeSetOutcome::Live => "applied",
        PermissionModeSetOutcome::QueuedForNextTurn => "queued_for_next_turn",
    };
    if let Some(observer) = observer {
        observer.emit(
            "control_result",
            None,
            &observer::ObserverContext {
                channel_id: None,
                session_id: None,
                turn_id: None,
                started_at: None,
            },
            serde_json::json!({
                "type": "set_permission_mode",
                "status": status,
                "mode": mode_wire,
            }),
        );
    }
}

/// Handle a `cancel_turn` control frame: signal the in-flight task to cancel.
fn handle_cancel_turn_control(
    payload: &serde_json::Value,
    pool: &mut AgentPool,
    observer: Option<&observer::ObserverHandle>,
) {
    let Some(channel_id) = payload
        .get("channelId")
        .and_then(|value| value.as_str())
        .and_then(|value| value.parse::<Uuid>().ok())
    else {
        tracing::warn!("observer cancel_turn control frame missing valid channelId");
        return;
    };

    let fired = signal_in_flight_task(pool, channel_id, ControlSignal::Cancel);
    let status = if fired { "sent" } else { "no_active_turn" };
    if let Some(observer) = observer {
        observer.emit(
            "control_result",
            None,
            &observer::ObserverContext {
                channel_id: Some(channel_id.to_string()),
                session_id: None,
                turn_id: None,
                started_at: None,
            },
            serde_json::json!({
                "type": "cancel_turn",
                "status": status,
            }),
        );
    }
}

/// Handle a `switch_model` control frame (Phase 3a, Option ii).
///
/// Busy path: deliver `SwitchModel` over the in-flight task's oneshot — the
/// task cancels the turn, sets `desired_model`, and requeues the batch so it
/// re-runs on a fresh session under the new model. A catalog miss surfaces
/// post-cancel via `create_session_and_apply_model` (the turn restarts on the
/// unchanged model + an `unsupported_model` result).
///
/// Idle path: validate against the cached catalog *before* invalidating
/// (pre-cancel guard), then set `desired_model` + invalidate. The override
/// takes visible effect on the agent's next turn.
fn handle_switch_model_control(
    payload: &serde_json::Value,
    pool: &mut AgentPool,
    observer: Option<&observer::ObserverHandle>,
) {
    let Some(channel_id) = payload
        .get("channelId")
        .and_then(|value| value.as_str())
        .and_then(|value| value.parse::<Uuid>().ok())
    else {
        tracing::warn!("observer switch_model control frame missing valid channelId");
        return;
    };
    let Some(model_id) = payload.get("modelId").and_then(|value| value.as_str()) else {
        tracing::warn!("observer switch_model control frame missing modelId");
        return;
    };

    // A turn is in flight for this channel iff a task_map entry exists. The
    // agent is moved out of the pool during a turn, so the control oneshot is
    // the only reachable lever; an idle channel has no such entry.
    let turn_in_flight = pool
        .task_map()
        .values()
        .any(|m| m.channel_id == Some(channel_id));

    let status = if turn_in_flight {
        // Busy path: deliver over the oneshot. `false` means the oneshot was
        // already consumed this turn (a prior cancel/interrupt) — the turn is
        // already ending, so the switch cannot land on it.
        if signal_in_flight_task(
            pool,
            channel_id,
            ControlSignal::SwitchModel(model_id.to_string()),
        ) {
            "sent"
        } else {
            "turn_ending"
        }
    } else {
        // Idle path: validate against the cached catalog before invalidating.
        match pool.switch_idle_agent_model(channel_id, model_id) {
            IdleSwitchResult::Switched => "switched",
            IdleSwitchResult::UnsupportedModel => "unsupported_model",
            IdleSwitchResult::NoIdleAgent => "no_active_turn",
        }
    };

    if let Some(observer) = observer {
        observer.emit(
            "control_result",
            None,
            &observer::ObserverContext {
                channel_id: Some(channel_id.to_string()),
                session_id: None,
                turn_id: None,
                started_at: None,
            },
            serde_json::json!({
                "type": "switch_model",
                "status": status,
                "modelId": model_id,
            }),
        );
    }
}

/// Maximum crashes in a 60-second window before a slot's circuit opens.
const CIRCUIT_BREAKER_THRESHOLD: usize = 3;
/// Window for circuit-breaker crash counting.
const CIRCUIT_BREAKER_WINDOW: Duration = Duration::from_secs(60);
/// Cooldown before a tripped circuit breaker allows a probe respawn.
const CIRCUIT_BREAKER_COOLDOWN: Duration = Duration::from_secs(300); // 5 minutes
/// Base backoff delay for respawn (doubles per recent crash, capped at 30s).
const RESPAWN_BASE_DELAY: Duration = Duration::from_secs(1);
/// Maximum respawn backoff delay.
const RESPAWN_MAX_DELAY: Duration = Duration::from_secs(30);

/// Per-slot circuit breaker state.
///
/// `crash_times` holds timestamps of recent crashes within `CIRCUIT_BREAKER_WINDOW`.
/// `open_until` is set when the threshold is hit; the circuit stays open until that
/// instant, then allows one probe respawn (half-open). If the probe crashes, the
/// circuit re-opens for another `CIRCUIT_BREAKER_COOLDOWN` period.
///
/// All state transitions go through methods on this struct — callers never
/// manipulate `crash_times` or `open_until` directly.
struct SlotCircuit {
    crash_times: Vec<std::time::Instant>,
    open_until: Option<std::time::Instant>,
    /// True while a background respawn/refill task is in flight for this slot.
    /// Prevents duplicate spawns from maintenance ticks that fire before the
    /// previous spawn_and_init completes.
    respawn_in_flight: bool,
}

/// Result of [`SlotCircuit::record_crash`].
enum CrashVerdict {
    /// Respawn is allowed after sleeping for this duration (jittered backoff).
    Respawn(Duration),
    /// Circuit is open — do not respawn.
    CircuitOpen,
    /// Circuit was open but cooldown has elapsed — one probe respawn is allowed
    /// (no backoff sleep). If the probe crashes, the next `record_crash` will
    /// immediately re-open the circuit.
    HalfOpenProbe,
}

impl SlotCircuit {
    /// Record a crash and decide whether to respawn.
    ///
    /// This is the **single canonical path** for all crash → respawn decisions.
    /// Called by `respawn_agent_into`, `recover_panicked_agent`, and slot refill.
    fn record_crash(&mut self) -> CrashVerdict {
        let now = std::time::Instant::now();

        // Half-open: cooldown elapsed → allow one probe.
        if let Some(open_until) = self.open_until {
            if now >= open_until {
                // Pre-seed crash_times to threshold-1 so that if the probe
                // itself crashes on the *next* call, the threshold is hit
                // immediately and the circuit re-opens. This implements a
                // "prove stability for one full window" policy.
                self.crash_times.clear();
                for _ in 0..(CIRCUIT_BREAKER_THRESHOLD - 1) {
                    self.crash_times.push(now);
                }
                self.open_until = None;
                return CrashVerdict::HalfOpenProbe;
            } else {
                return CrashVerdict::CircuitOpen;
            }
        }

        // Record this crash and prune old entries.
        self.crash_times.push(now);
        self.crash_times
            .retain(|&t| now.duration_since(t) < CIRCUIT_BREAKER_WINDOW);

        let recent = self.crash_times.len();

        if recent >= CIRCUIT_BREAKER_THRESHOLD {
            self.open_until = Some(now + CIRCUIT_BREAKER_COOLDOWN);
            return CrashVerdict::CircuitOpen;
        }

        // Exponential backoff: 1s * 2^(recent-1), capped at 30s, with ±20% jitter.
        let base = RESPAWN_BASE_DELAY.saturating_mul(1u32 << (recent - 1).min(5));
        let capped = base.min(RESPAWN_MAX_DELAY);
        let jitter = (std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .subsec_nanos() as f64)
            / 1_000_000_000.0; // 0.0..1.0
        let factor = 0.8 + jitter * 0.4; // 0.8..1.2
        CrashVerdict::Respawn(capped.mul_f64(factor))
    }

    /// Mark a spawn failure — opens the circuit so the slot isn't retried
    /// on every heartbeat tick. Uses fresh `Instant::now()` so spawn latency
    /// doesn't shorten the effective cooldown.
    fn mark_spawn_failed(&mut self) {
        self.open_until = Some(std::time::Instant::now() + CIRCUIT_BREAKER_COOLDOWN);
    }

    /// Check if an empty slot can be refilled. Unlike `record_crash`, this
    /// does NOT record a new crash — it only checks whether the circuit
    /// allows a respawn attempt.
    ///
    /// Returns `true` if respawn is allowed. For half-open probes, pre-seeds
    /// crash_times so the next crash re-opens immediately. For normal refills
    /// (no circuit was ever opened), crash history is preserved so the breaker
    /// can still trip if the refilled agent crashes quickly.
    fn can_refill(&mut self) -> bool {
        let now = std::time::Instant::now();
        match self.open_until {
            Some(open_until) => {
                if now >= open_until {
                    // Half-open probe: pre-seed crash_times.
                    self.crash_times.clear();
                    for _ in 0..(CIRCUIT_BREAKER_THRESHOLD - 1) {
                        self.crash_times.push(now);
                    }
                    self.open_until = None;
                    true
                } else {
                    false // cooldown not elapsed
                }
            }
            None => true, // no circuit open — normal refill, preserve crash history
        }
    }
}

/// True if any slot has a respawn task in flight. Used to prevent premature
/// "all agents dead" exits — a respawning agent may succeed in seconds.
fn any_respawn_in_flight(crash_history: &[SlotCircuit]) -> bool {
    crash_history.iter().any(|s| s.respawn_in_flight)
}

/// Result of a background respawn task.
struct RespawnResult {
    index: usize,
    /// Tuple: client, protocol version, agent name, additional-root support.
    result: Result<(AcpClient, u32, String, bool)>,
}

/// Apply one completed background respawn to its stable pool slot.
///
/// Returns `true` when the replacement is ready, so the caller can immediately
/// dispatch work that was waiting while the slot was empty. Both the startup
/// drain and the selected wake path use this function to keep circuit
/// bookkeeping identical.
fn collect_respawn_result(
    rr: RespawnResult,
    pool: &mut AgentPool,
    crash_history: &mut [SlotCircuit],
    configured_model: Option<&str>,
) -> bool {
    crash_history[rr.index].respawn_in_flight = false;
    match rr.result {
        Ok((acp, protocol_version, agent_name, additional_directories_supported)) => {
            let agent = OwnedAgent {
                index: rr.index,
                acp,
                state: SessionState::default(),
                model_capabilities: None,
                desired_model: configured_model.map(str::to_owned),
                desired_permission_mode: None,
                model_overridden: false,
                agent_name,
                goose_system_prompt_supported: None,
                protocol_version,
                additional_directories_supported,
            };
            pool.return_agent(agent);
            tracing::info!(agent = rr.index, "respawn complete");
            true
        }
        Err(error) => {
            crash_history[rr.index].mark_spawn_failed();
            tracing::warn!(
                agent = rr.index,
                "respawn failed: {error} — circuit re-opened"
            );
            false
        }
    }
}

/// Events that can mutate or replenish the agent pool.
enum PoolEvent {
    Result(Box<PromptResult>),
    Panic(tokio::task::JoinError),
    Respawn(Box<RespawnResult>),
    SteerAck(SteerAckEvent),
    Cognition(Box<local_cognition::CognitionEnvelope>),
}

/// Wait for work completed by a checked-out slot or its background replacement.
///
/// Keeping the respawn receiver in this production selector is the liveness
/// boundary: a replacement must wake a loop whose relay and periodic inputs are
/// otherwise quiet. Pattern-matching `Some` also disables a closed respawn
/// receiver without creating a ready-loop spin.
async fn next_pool_completion(
    result_rx: &mut mpsc::UnboundedReceiver<PromptResult>,
    join_set: &mut tokio::task::JoinSet<()>,
    respawn_rx: &mut mpsc::Receiver<RespawnResult>,
) -> Option<PoolEvent> {
    tokio::select! {
        biased;
        result = result_rx.recv() => result.map(|result| PoolEvent::Result(Box::new(result))),
        // Guard: join_next() returns None immediately when JoinSet is empty.
        Some(Err(error)) = join_set.join_next(), if !join_set.is_empty() => {
            Some(PoolEvent::Panic(error))
        }
        Some(rr) = respawn_rx.recv() => Some(PoolEvent::Respawn(Box::new(rr))),
    }
}

/// Outcome of a non-cancelling steer attempt, forwarded from a per-attempt
/// watcher task (which awaits the `SteerRequest.ack_tx` oneshot) back to
/// the main loop's `select!`. The main loop drives queue side-effects from
/// this — it cannot await the oneshot itself without blocking the relay
/// stream.
///
/// Carries enough identity to operate on the right withheld event in
/// `EventQueue::withheld_native_steer`: `channel_id` is the routing key,
/// `event_id` is the hex id of the single event the steer carried.
struct SteerAckEvent {
    channel_id: Uuid,
    event_id: String,
    /// `Ok` if the read loop sent any of the locked `SteerAck` variants.
    /// `Err` if the oneshot was dropped without a send — should not happen
    /// under the current read-loop drains, but if it ever does the main
    /// loop treats it as `PromptCompletedNeutral` (release withheld, no
    /// fallback signal) to avoid leaking the withheld event.
    ack: std::result::Result<pool::SteerAck, tokio::sync::oneshot::error::RecvError>,
}

/// RAII guard that ensures a `RespawnResult` is sent even if the task panics.
/// Without this, a panicked respawn task would leave `respawn_in_flight = true`
/// permanently, silently losing the slot forever.
struct RespawnGuard {
    index: usize,
    tx: mpsc::Sender<RespawnResult>,
    sent: bool,
}

impl RespawnGuard {
    fn new(index: usize, tx: mpsc::Sender<RespawnResult>) -> Self {
        Self {
            index,
            tx,
            sent: false,
        }
    }

    /// Send the result and disarm the guard. Uses `try_send` (sync) so there
    /// is no await boundary between marking `sent` and actually enqueueing —
    /// cancellation cannot slip between the two.
    fn send(mut self, result: Result<(AcpClient, u32, String, bool)>) {
        // Invariant: try_send succeeds because the channel capacity equals the
        // slot count, and respawn_in_flight guarantees at most one outstanding
        // result per slot. If this ever fails, the channel sizing or the
        // respawn_in_flight guard has drifted — that's a bug, not a transient.
        match self.tx.try_send(RespawnResult {
            index: self.index,
            result,
        }) {
            Ok(()) => self.sent = true,
            Err(e) => {
                tracing::error!(
                    agent = self.index,
                    "respawn result channel full or closed: {e}"
                );
                // Drop will fire and send a failure result as fallback.
            }
        }
    }
}

impl Drop for RespawnGuard {
    fn drop(&mut self) {
        if !self.sent {
            tracing::error!(
                agent = self.index,
                "respawn task exited without sending result — sending failure"
            );
            // Best-effort: try_send in Drop (can't await).
            let _ = self.tx.try_send(RespawnResult {
                index: self.index,
                result: Err(anyhow::anyhow!("respawn task panicked or was cancelled")),
            });
        }
    }
}

//
// Sync env-var propagation must run before the tokio runtime starts so that
// any child processes inherit the correct environment. This must happen in the
// sync entry point — `std::env::set_var` is only safe before tokio spawns
// worker threads (Rust 2024 edition safety requirement).

pub fn run() -> Result<()> {
    config::propagate_legacy_env_vars();
    tokio_main()
}

#[tokio::main]
async fn tokio_main() -> Result<()> {
    if is_subcommand("runtime-message-hook") {
        let filtered: Vec<String> = std::env::args()
            .enumerate()
            .filter(|(i, _)| *i != 1)
            .map(|(_, a)| a)
            .collect();
        let args = RuntimeMessageHookArgs::parse_from(&filtered);
        return runtime_task_runner::claude_peer::run_hook(args).await;
    }
    // Install the ring crypto provider for rustls (required for wss:// connections).
    rustls::crypto::ring::default_provider()
        .install_default()
        .expect("failed to install rustls crypto provider");
    if is_subcommand("models") {
        // Strip the subcommand token so clap doesn't reject it as a positional.
        // Keeps argv[0] (binary name) and passes everything after the subcommand.
        let filtered: Vec<String> = std::env::args()
            .enumerate()
            .filter(|(i, _)| *i != 1)
            .map(|(_, a)| a)
            .collect();
        let args = ModelsArgs::parse_from(&filtered);
        return run_models(args).await;
    }

    if is_subcommand("auth-methods") {
        let filtered: Vec<String> = std::env::args()
            .enumerate()
            .filter(|(i, _)| *i != 1)
            .map(|(_, a)| a)
            .collect();
        let args = AuthMethodsArgs::parse_from(&filtered);
        return run_auth_methods(args).await;
    }

    if is_subcommand("authenticate") {
        let filtered: Vec<String> = std::env::args()
            .enumerate()
            .filter(|(i, _)| *i != 1)
            .map(|(_, a)| a)
            .collect();
        let args = AuthenticateArgs::parse_from(&filtered);
        return run_authenticate(args).await;
    }

    if is_subcommand("assay-run") {
        let filtered: Vec<String> = std::env::args()
            .enumerate()
            .filter(|(i, _)| *i != 1)
            .map(|(_, a)| a)
            .collect();
        let args = AssayRunArgs::parse_from(&filtered);
        return assay_runner::run(args).await;
    }

    if is_subcommand("runtime-task") {
        let filtered: Vec<String> = std::env::args()
            .enumerate()
            .filter(|(i, _)| *i != 1)
            .map(|(_, a)| a)
            .collect();
        let args = RuntimeTaskArgs::parse_from(&filtered);
        return runtime_task_runner::run(args).await;
    }

    // This crate at info, plus warnings from the `luca::*` targets: that is
    // where a reply that could not be posted says why.
    const LOG_FILTER: &str = "buzz_acp=info,luca=warn";
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(LOG_FILTER)),
        )
        .compact()
        .init();

    let mut config = Config::from_cli().map_err(|e| anyhow::anyhow!("configuration error: {e}"))?;
    // Decided now, before setup mode or any agent: whether this runner
    // watches the app that started it (see app_watch).
    let app_watch = app_watch::AppWatch::at_start();

    // ── Setup-mode early branch ───────────────────────────────────────────────
    //
    // When the desktop determines an agent is not ready (missing credentials,
    // model, or provider), it spawns buzz-acp with BUZZ_ACP_SETUP_PAYLOAD set.
    // We enter the minimal setup-listener path and never start the agent pool.
    if let Some(payload) = setup_mode::SetupPayload::from_env()
        .map_err(|e| anyhow::anyhow!("setup payload error: {e}"))?
    {
        tracing::info!("buzz-acp: setup payload present, entering setup-listener mode");
        return setup_mode::run_setup_listener(config, payload, &app_watch).await;
    }

    tracing::info!("buzz-acp starting: {}", config.summary());

    // Read the resident's inherited tools before any agent process exists. A
    // resident linked to a Mnemos mind remembers there alone: Claude Code's own
    // per-folder memory would be a second store beside it.
    let (mcp_servers, mnemos_link) = build_managed_tools(&config);
    if mnemos_link.is_some() {
        config
            .persona_env_vars
            .push(("CLAUDE_CODE_DISABLE_AUTO_MEMORY".into(), "1".into()));
    }

    // Capture the replay boundary before the runtime is spawned or initialized.
    // Native runtimes can take several seconds to become ACP-ready; messages
    // sent during that window must be included in the first relay subscription.
    let startup_watermark: u64 = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let exchange_wake = config
        .identity
        .is_managed()
        .then(|| {
            std::env::var("LUCA_EXCHANGE_WAKE")
                .ok()
                .and_then(|value| exchange_wake::ExchangeWake::parse(&value, startup_watermark))
        })
        .flatten();
    let subscription_watermark = exchange_wake
        .as_ref()
        .map_or(startup_watermark, |wake| wake.since);

    let managed_presentation = managed_presentation::ManagedPresentationPublisher::from_env()?;
    let observer = (config.relay_observer || managed_presentation.is_some())
        .then(observer::ObserverHandle::in_process);
    let _managed_presentation_task = match (managed_presentation, observer.clone()) {
        (Some(publisher), Some(observer)) => Some(publisher.spawn(observer)),
        _ => None,
    };
    if let Some(handle) = &observer {
        handle.emit(
            "harness_started",
            None,
            &observer::ObserverContext::default(),
            serde_json::json!({
                "relayUrl": config.relay_url,
                "agentCommand": config.agent_command,
                "agentArgs": config.agent_args,
                "parallelism": config.agents,
                "relayObserver": config.relay_observer,
            }),
        );
    }

    // One agent failing to start must not kill the whole pool. We attempt each
    // spawn under a 60-second timeout; failures are logged and skipped. If ALL
    // agents fail we return an error. A partial pool is valid — the harness
    // continues with reduced capacity and logs a warning.
    let mut agent_slots: Vec<Option<OwnedAgent>> = Vec::with_capacity(config.agents as usize);
    for i in 0..config.agents as usize {
        // Spawn OUTSIDE the timeout so we always own the child for cleanup.
        // This matches the run_models pattern and prevents zombie leaks on
        // init timeout (the cancelled future would drop the AcpClient via
        // Drop which is best-effort only).
        let spawn_result = if config.identity.is_managed() {
            AcpClient::spawn_managed(
                &config.agent_command,
                &config.agent_args,
                &config.persona_env_vars,
                config.has_generated_codex_config,
            )
            .await
        } else {
            AcpClient::spawn(
                &config.agent_command,
                &config.agent_args,
                &config.persona_env_vars,
                config.has_generated_codex_config,
            )
            .await
        };
        match spawn_result {
            Ok(mut acp) => {
                acp.set_observer(observer.clone(), i);
                let initialize = tokio::time::timeout(Duration::from_secs(60), acp.initialize());
                let initialized = tokio::select! {
                    initialized = initialize => initialized,
                    () = app_watch.gone() => {
                        acp.shutdown().await;
                        return leave_during_startup(&mut agent_slots).await;
                    }
                };
                match initialized {
                    Ok(Ok(init_result)) => {
                        tracing::info!(agent = i, "agent initialized: {init_result}");
                        let protocol_version =
                            init_result["protocolVersion"].as_u64().unwrap_or(1) as u32;
                        tracing::info!(
                            agent = i,
                            name = init_result
                                .get("agentInfo")
                                .or_else(|| init_result.get("serverInfo"))
                                .and_then(|info| info.get("name"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("unknown"),
                            "agent initialized — non-cancelling steer enabled (try-and-tolerate)"
                        );
                        acp.observe(
                            "agent_initialized",
                            serde_json::json!({
                                "agentIndex": i,
                                "initializeResult": init_result,
                            }),
                        );
                        let agent_name = normalized_agent_name(&init_result);
                        let additional_directories_supported =
                            supports_additional_directories(&init_result);
                        agent_slots.push(Some(OwnedAgent {
                            index: i,
                            acp,
                            state: SessionState::default(),
                            model_capabilities: None,
                            desired_model: config.model.clone(),
                            desired_permission_mode: None,
                            model_overridden: false,
                            agent_name,
                            goose_system_prompt_supported: None,
                            protocol_version,
                            additional_directories_supported,
                        }));
                    }
                    Ok(Err(e)) => {
                        tracing::error!(agent = i, "agent initialize failed: {e}");
                        acp.shutdown().await;
                        agent_slots.push(None);
                    }
                    Err(_) => {
                        tracing::error!(agent = i, "agent timed out during init (60s)");
                        acp.shutdown().await;
                        agent_slots.push(None);
                    }
                }
            }
            Err(e) => {
                tracing::error!(agent = i, "agent failed to spawn: {e}");
                agent_slots.push(None);
            }
        }
    }
    let live_count = agent_slots.iter().filter(|s| s.is_some()).count();
    if live_count == 0 {
        return Err(anyhow::anyhow!(
            "all {} agents failed to start — cannot continue",
            config.agents
        ));
    }
    if live_count < config.agents as usize {
        tracing::warn!(
            "started {}/{} agents — continuing with reduced pool",
            live_count,
            config.agents
        );
    }
    tracing::info!("agent_pool_ready agents={}", live_count);
    let mut pool = AgentPool::from_slots(agent_slots);

    let pubkey_hex = config.identity.public_key().to_hex();

    // Parse BUZZ_AUTH_TAG into a nostr::Tag for NIP-OA relay membership delegation.
    let relay_auth_tag: Option<nostr::Tag> = if config.identity.is_managed() {
        None
    } else {
        std::env::var("BUZZ_AUTH_TAG")
            .ok()
            .filter(|s| !s.is_empty())
            .and_then(|s| buzz_sdk::nip_oa::parse_auth_tag(&s).ok())
    };

    let connect = async {
        match &config.identity {
            config::IdentityConfig::Legacy(keys) => {
                HarnessRelay::connect(&config.relay_url, keys, &pubkey_hex, relay_auth_tag).await
            }
            config::IdentityConfig::Managed {
                resident_pubkey,
                broker,
                owner_attestation,
                ..
            } => {
                HarnessRelay::connect_managed(
                    &config.relay_url,
                    resident_pubkey.clone(),
                    Arc::clone(broker),
                    owner_attestation.clone(),
                )
                .await
            }
        }
    };
    let mut relay = tokio::select! {
        relay = connect => relay,
        () = app_watch.gone() => return leave_during_startup(pool.agents_mut()).await,
    }
    .map_err(|e| anyhow::anyhow!("relay connect error: {e}"))?;

    // Tell the relay background task the watermark so it can use
    // `since = watermark - 5s` on the first REQ instead of `since=now`.
    // Best-effort: a failure here is non-fatal (we just lose the startup window
    // protection, which is the same as the pre-fix behaviour).
    if let Err(e) = relay.set_startup_watermark(subscription_watermark).await {
        tracing::warn!("failed to set startup watermark: {e}");
    }

    tracing::info!("connected to relay at {}", config.relay_url);

    relay
        .subscribe_membership_notifications()
        .await
        .map_err(|e| anyhow::anyhow!("membership notification subscribe error: {e}"))?;
    tracing::info!("subscribed to membership notifications");

    let presence_publisher = relay.event_publisher();
    let presence_keys = config.identity.legacy_keys().cloned();

    // Priority: BUZZ_AUTH_TAG (NIP-OA attestation) → --agent-owner flag.
    let startup_owner: Option<String> = resolve_agent_owner(&config);
    if let Some(ref owner) = startup_owner {
        tracing::info!("agent owner: {owner}");
    } else {
        tracing::info!("no agent owner configured");
    }
    // Warn if owner-dependent mode but no owner resolved yet.
    if startup_owner.is_none() {
        match &config.respond_to {
            RespondTo::OwnerOnly => {
                tracing::warn!(
                    "respond-to=owner-only but no owner is set — all events will be \
                     dropped. Set BUZZ_AUTH_TAG or --agent-owner, or use --respond-to=anyone."
                );
            }
            RespondTo::Allowlist => {
                tracing::warn!(
                    "respond-to=allowlist but no owner is set — allowlisted pubkeys \
                     will still be accepted, but owner-based matching is unavailable \
                     until owner is resolved."
                );
            }
            _ => {} // anyone/nobody don't depend on owner
        }
    }
    let owner_cache = OwnerCache::new(startup_owner.clone());

    // What this resident knows about the exchanges it belongs to. Without a
    // parseable self/owner identity every sibling turn refuses — the gate has
    // nothing to check a turn against, so it grants nothing.
    let exchange_cache = {
        let self_pubkey = luca_protocol::Hex64::parse(pubkey_hex.to_ascii_lowercase());
        let owner = startup_owner
            .as_deref()
            .map(|owner| luca_protocol::Hex64::parse(owner.to_ascii_lowercase()));
        // Bound to the relay's live-leg flag: while the kind-30178 REQ is
        // registered the relay pushes every head replacement, so a stored head
        // needs no refresh. The moment that leg goes down, heads age out again.
        let live_leg = relay.exchange_live_leg();
        match (self_pubkey, owner) {
            (Ok(self_pubkey), Some(Ok(owner))) => {
                exchange_cache::ExchangeCache::new(self_pubkey, Some(owner)).with_live_leg(live_leg)
            }
            (Ok(self_pubkey), None) => {
                tracing::debug!(
                    "no owner resolved — resident-to-resident speech has no exchange to \
                     belong to and will be refused"
                );
                exchange_cache::ExchangeCache::new(self_pubkey, None).with_live_leg(live_leg)
            }
            (Ok(self_pubkey), Some(Err(error))) => {
                tracing::warn!(
                    "owner pubkey is not valid hex ({error}) — every sibling turn will be refused"
                );
                exchange_cache::ExchangeCache::new(self_pubkey, None).with_live_leg(live_leg)
            }
            (Err(error), _) => {
                return Err(anyhow::anyhow!(
                    "agent pubkey is not valid hex: {error} — the exchange gate cannot be built"
                ));
            }
        }
    };

    // Live exchange heads. The gate is correct without this leg — it re-reads
    // the head over REST before admitting a turn — so a failure here is logged
    // and the harness keeps running: it costs latency, never permission. What
    // it buys is that a "Stop here" lands before the next turn rather than
    // after a wake.
    let mut relay_exchange_rx = None;
    match relay.subscribe_exchanges().await {
        Ok(()) => {
            relay_exchange_rx = relay.take_exchange_rx();
            tracing::info!("subscribed to exchange heads");
        }
        Err(error) => {
            tracing::warn!(
                "exchange head subscribe failed: {error} — the gate will read heads on demand"
            );
        }
    }

    let mut relay_observer_control_rx = None;
    let mut relay_observer_publisher_task = None;
    let mut relay_observer_publisher = None;
    if config.relay_observer {
        if let (Some(observer), Some(owner_pubkey_hex)) =
            (observer.clone(), owner_cache.pubkey.clone())
        {
            match PublicKey::from_hex(&owner_pubkey_hex) {
                Ok(owner_pubkey) => {
                    if let Some(keys) = config.identity.legacy_keys() {
                        relay_observer_publisher = Some((
                            observer,
                            relay.event_publisher(),
                            keys.clone(),
                            pubkey_hex.clone(),
                            owner_pubkey_hex,
                            owner_pubkey,
                        ));
                    }
                    relay
                        .subscribe_observer_controls()
                        .await
                        .map_err(|e| anyhow::anyhow!("observer control subscribe error: {e}"))?;
                    relay_observer_control_rx = relay.take_observer_control_rx();
                    tracing::info!("relay observer enabled");
                }
                Err(error) => {
                    tracing::warn!("relay observer disabled: invalid owner pubkey: {error}");
                }
            }
        } else {
            tracing::warn!(
                "relay observer requested but no agent owner was resolved at startup; \
                 observer frames will not be published"
            );
        }
    }

    let channel_info_map = relay
        .discover_channels()
        .await
        .map_err(|e| anyhow::anyhow!("channel discovery error: {e}"))?;

    tracing::info!("discovered {} channel(s)", channel_info_map.len());
    let channel_ids: Vec<Uuid> = channel_info_map.keys().copied().collect();

    let rules: Vec<SubscriptionRule> = match config.subscribe_mode {
        SubscribeMode::Mentions => {
            vec![SubscriptionRule {
                name: "mentions".into(),
                channels: filter::ChannelScope::All("all".into()),
                kinds: config.kinds_override.clone().unwrap_or_else(|| {
                    vec![
                        KIND_STREAM_MESSAGE,
                        KIND_WORKFLOW_APPROVAL_REQUESTED,
                        KIND_STREAM_REMINDER,
                    ]
                }),
                require_mention: !config.no_mention_filter,
                filter: None,
                compiled_filter: None,
                consecutive_timeouts: std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0)),
                prompt_tag: Some("@mention".into()),
            }]
        }
        SubscribeMode::All => {
            vec![SubscriptionRule {
                name: "all".into(),
                channels: filter::ChannelScope::All("all".into()),
                kinds: config.kinds_override.clone().unwrap_or_default(),
                require_mention: false,
                filter: None,
                compiled_filter: None,
                consecutive_timeouts: std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0)),
                prompt_tag: Some("all".into()),
            }]
        }
        SubscribeMode::Config => {
            // load_rules() already warns if the config file has zero rules.
            config::load_rules(&config.config_path)?
        }
    };

    let channel_filters = config::resolve_channel_filters(&config, &channel_ids, &rules);
    if channel_filters.is_empty() {
        tracing::warn!("no channel subscriptions resolved — agent will sit idle");
    }
    let mut subscribed_channel_ids = HashSet::with_capacity(channel_filters.len());
    for (channel_id, filter) in &channel_filters {
        if let Err(e) = relay.subscribe_channel(*channel_id, filter.clone()).await {
            tracing::warn!("failed to subscribe to channel {channel_id}: {e}");
        } else {
            subscribed_channel_ids.insert(*channel_id);
            tracing::info!("subscribed to channel {channel_id}");
        }
    }

    if let Some((observer, publisher, keys, agent_pubkey, owner_pubkey, owner)) =
        relay_observer_publisher.take()
    {
        relay_observer_publisher_task = Some(spawn_relay_observer_publisher(
            observer,
            publisher,
            keys,
            agent_pubkey,
            owner_pubkey,
            owner,
        ));
    }

    // Online means the harness can receive work, not merely that its socket is
    // connected. Publishing after channel subscriptions gives desktop callers
    // a durable readiness boundary before they send a startup mention.
    if config.presence_enabled {
        let Some(presence_keys) = presence_keys.as_ref() else {
            return Err(anyhow::anyhow!(
                "managed identity cannot enable untyped presence publication"
            ));
        };
        match publish_presence(&presence_publisher, presence_keys, "online").await {
            Ok(_) => tracing::info!("presence set to online"),
            Err(e) => tracing::warn!("failed to set initial presence: {e}"),
        }
    }

    let dedup_mode = config.dedup_mode;
    let mut queue =
        EventQueue::new(dedup_mode).with_in_flight_deadline(config.max_turn_duration_secs);

    let managed_final_publisher = match &config.identity {
        config::IdentityConfig::Managed {
            resident_pubkey,
            broker,
            session_epoch,
            ..
        } => {
            let owner_pubkey = managed_final_owner(startup_owner.as_deref())?;
            Some(luca_final_publisher::ManagedFinalPublisherContext {
                broker: Arc::clone(broker),
                owner_pubkey,
                resident_pubkey: resident_pubkey.clone(),
                session_epoch: *session_epoch,
            })
        }
        config::IdentityConfig::Legacy(_) => None,
    };

    let base_prompt_content = config.base_prompt_content.take();
    // One turn-authority gate for this resident process, started once here —
    // inside the tokio runtime `run()` executes under — and shared by every
    // channel session's sidecar it registers for the life of the process.
    let artifact_turn_gate = match config.artifact_mcp.as_ref() {
        Some(artifact_mcp) => Some(
            artifact_turn_gate::ArtifactTurnGate::start(&artifact_mcp.broker_socket_root())
                .map_err(|error| anyhow::anyhow!(error))?,
        ),
        None => None,
    };
    let ctx = Arc::new(PromptContext {
        mcp_servers,
        mnemos_link,
        direct_buzz_mcp: build_direct_buzz_mcp_server(&config),
        repository_mcp: config.repository_mcp.clone(),
        communications_mcp: config.communications_mcp.clone(),
        artifact_mcp: config.artifact_mcp.clone(),
        artifact_turn_gate,
        initial_message: config.initial_message.clone(),
        idle_timeout: Duration::from_secs(config.idle_timeout_secs),
        max_turn_duration: Duration::from_secs(config.max_turn_duration_secs),
        turn_liveness_interval: Duration::from_secs(config.turn_liveness_secs),
        dedup_mode: config.dedup_mode,
        system_prompt: config.system_prompt.clone(),
        team_instructions: config.team_instructions.clone(),
        base_prompt: if config.no_base_prompt {
            None
        } else if let Some(content) = base_prompt_content {
            Some(Box::leak(content.into_boxed_str()))
        } else {
            Some(if config.identity.is_managed() {
                include_str!("luca_managed_prompt.md")
            } else {
                include_str!("base_prompt.md")
            })
        },
        heartbeat_prompt: config.heartbeat_prompt.clone(),
        cwd: std::env::current_dir()
            .unwrap_or_else(|_| std::path::PathBuf::from("/"))
            .to_string_lossy()
            .to_string(),
        rest_client: relay.rest_client(),
        channel_info: channel_info_map,
        context_message_limit: config.context_message_limit,
        max_turns_per_session: config.max_turns_per_session,
        permission_mode: config.permission_mode,
        agent_keys: config.identity.legacy_keys().cloned(),
        agent_owner_pubkey: startup_owner
            .as_deref()
            .and_then(|hex| nostr::PublicKey::from_hex(hex).ok()),
        memory_enabled: config.memory_enabled,
        harness_name: crate::config::normalize_agent_command_identity(&config.agent_command),
        openclaw_agent_id: std::env::var("LUCA_OPENCLAW_AGENT_ID")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()),
        runtime_session_purpose_store:
            runtime_session_purpose::RuntimeSessionPurposeStore::from_environment()
                .map_err(anyhow::Error::msg)?,
        runtime_session_map: runtime_session_map::RuntimeSessionMap::from_environment(
            &config.relay_url,
        )
        .map_err(anyhow::Error::msg)?,
        managed_final_publisher,
    });

    let mut local_cognition_rx =
        local_cognition::inherited_receiver().map_err(anyhow::Error::msg)?;
    let mut pending_cognition: HashMap<
        String,
        tokio::sync::oneshot::Sender<local_cognition::CognitionReply>,
    > = HashMap::new();

    if !config.memory_enabled {
        tracing::info!(
            target: "engram::core",
            "NIP-AE core memory injection disabled (re-enable by removing --no-memory / BUZZ_ACP_NO_MEMORY)"
        );
    }

    let mut heartbeat = if config.heartbeat_interval_secs > 0 {
        let interval = Duration::from_secs(config.heartbeat_interval_secs);
        Some(tokio::time::interval_at(
            tokio::time::Instant::now() + interval,
            interval,
        ))
    } else {
        None
    };
    let mut heartbeat_in_flight = false;

    let mut presence_heartbeat = if config.presence_enabled {
        let interval = Duration::from_secs(60);
        Some(tokio::time::interval_at(
            tokio::time::Instant::now() + interval,
            interval,
        ))
    } else {
        None
    };

    let mut typing_refresh = if config.typing_enabled {
        let interval = Duration::from_secs(3);
        Some(tokio::time::interval_at(
            tokio::time::Instant::now() + interval,
            interval,
        ))
    } else {
        None
    };
    let mut typing_channels: HashMap<Uuid, ThreadTags> = HashMap::new();
    let mut presence_task: Option<tokio::task::JoinHandle<()>> = None;

    // Runs at the TOP of every loop iteration via Instant check — cannot be
    // starved by the biased select. Slot refill spawns background tasks so
    // spawn_and_init never blocks the main loop.
    let maintenance_interval = Duration::from_secs(30);
    let mut last_maintenance = std::time::Instant::now();

    // Channel for background respawn tasks to return completed agents.
    // Bounded to agent count — at most one respawn per slot in flight.
    let (respawn_tx, mut respawn_rx) = mpsc::channel::<RespawnResult>(config.agents as usize);
    // JoinSet for respawn tasks so shutdown can abort them.
    let mut respawn_tasks: tokio::task::JoinSet<()> = tokio::task::JoinSet::new();

    // Channel for non-cancelling steer ack watchers to forward outcomes back
    // to the main loop. Each `pool.send_steer(...) == Ok(())` spawns a
    // short-lived task that awaits the `SteerRequest.ack_tx` oneshot and
    // forwards a `SteerAckEvent`. Unbounded because:
    //   1. The producer count is bounded by in-flight goose turns
    //      (`agents` slots, capacity-1 `steer_tx` each), so the channel
    //      cannot legitimately back up under steady state.
    //   2. We must never drop a steer outcome — losing an ack would leak a
    //      withheld event in `EventQueue::withheld_native_steer` until
    //      `IN_FLIGHT_DEADLINE_SECS` expires.
    let (steer_ack_tx, mut steer_ack_rx) = mpsc::unbounded_channel::<SteerAckEvent>();

    // ── Step 7: Shutdown signal ───────────────────────────────────────────────
    let (shutdown_tx, mut shutdown_rx) = watch::channel(());

    let tx = shutdown_tx.clone();
    tokio::spawn(async move {
        tokio::signal::ctrl_c().await.ok();
        let _ = tx.send(());
    });

    #[cfg(unix)]
    {
        let tx = shutdown_tx.clone();
        tokio::spawn(async move {
            use tokio::signal::unix::{signal, SignalKind};
            let mut sigterm = signal(SignalKind::terminate()).expect("SIGTERM handler");
            sigterm.recv().await;
            let _ = tx.send(());
        });
    }

    // The app that started this runner is gone (a crash or a force quit).
    app_watch.stop_runner_when_gone(shutdown_tx.clone());

    // A managed resident whose signing channel has closed can neither reach
    // the relay nor post a reply, and the channel never reopens: every later
    // turn would spend a model call and then fail to post. Stop instead. The
    // app then shows the resident as stopped and starts a fresh one, on a
    // fresh channel, the next time its owner writes to it.
    if let config::IdentityConfig::Managed { broker, .. } = &config.identity {
        const WATCH_EVERY: Duration = Duration::from_millis(250);
        let broker = Arc::clone(broker);
        let tx = shutdown_tx.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(WATCH_EVERY);
            loop {
                tick.tick().await;
                if broker.is_closed_for_good() == Some(true) {
                    tracing::error!(
                        "signing channel to the app is closed for good; stopping so the next message starts a fresh session"
                    );
                    let _ = tx.send(());
                    return;
                }
            }
        });
    }

    // Track the newest membership notification timestamp per channel.
    // On reconnect the relay replays events newest-first, so the first event
    // per channel is authoritative. Any later event with ts < newest is stale.
    // Exact duplicates (same event ID) are caught by seen_membership_ids.
    //
    // Uses strict `<` (not `<=`) so that legitimate live events at the same
    // second are both processed. The seen_membership_ids set handles exact
    // replays that share the same timestamp.
    let mut membership_newest_ts: HashMap<Uuid, u64> = HashMap::new();
    let mut task_replay =
        task_replay::TaskReplay::new(subscribed_channel_ids.iter().copied(), startup_watermark);
    // Two-generation dedup for membership event replays (bounded, no amnesia).
    // Rotates at 1000 entries instead of clearing the entire set at 2000.
    let mut seen_membership_current: HashSet<String> = HashSet::new();
    let mut seen_membership_previous: HashSet<String> = HashSet::new();

    // Channels the agent has been removed from. When a checked-out agent is
    // returned to the pool, its sessions for these channels are stripped, and
    // failed/panicked batches for these channels are dropped instead of requeued.
    //
    // Cleared on re-add (KIND_MEMBER_ADDED_NOTIFICATION) so re-joined channels
    // regain session affinity.
    //
    // Known limitation: if a batch is in-flight when the channel is removed AND
    // re-added before the batch returns, the stale batch may be requeued. This
    // is acceptable because: (a) the agent is a member again and has access,
    // (b) the events are from the agent's authorized history, (c) the window
    // is extremely narrow (membership changes are rare, prompt turns are seconds),
    // and (d) fixing this would require per-channel epoch tracking on TaskMeta
    // and PromptResult — significant complexity for a benign edge case. If strict
    // causal invalidation is needed, add a monotonic epoch counter per channel
    // and capture it in TaskMeta at dispatch time.
    let mut removed_channels: HashSet<Uuid> = HashSet::new();

    //
    // One SlotCircuit per agent slot. crash_times entries are pruned to the last
    // CIRCUIT_BREAKER_WINDOW on each respawn attempt. The Vec is indexed by
    // agent slot index, so it must be sized to the configured pool capacity
    // (not the live count, which may be smaller after partial startup).
    let mut crash_history: Vec<SlotCircuit> = (0..config.agents as usize)
        .map(|_| SlotCircuit {
            crash_times: Vec::new(),
            open_until: None,
            respawn_in_flight: false,
        })
        .collect();

    //
    loop {
        if last_maintenance.elapsed() >= maintenance_interval {
            last_maintenance = std::time::Instant::now();
            queue.compact_expired_state();

            // Close any channel session idle past the warm-session timeout.
            // Only reaches into currently-idle workers — a worker mid-turn
            // is skipped and caught on a later tick once it's idle again.
            pool.evict_idle_channel_sessions().await;

            // Slot refill: spawn background tasks for empty slots whose
            // circuit breaker allows it. spawn_and_init runs off the main
            // loop so it never blocks event processing.
            for (idx, slot) in crash_history.iter_mut().enumerate() {
                if pool.slot_alive(idx) || slot.respawn_in_flight {
                    continue;
                }
                if !slot.can_refill() {
                    continue;
                }
                slot.respawn_in_flight = true;
                tracing::info!(agent = idx, "slot refill: spawning background respawn");
                let cmd = config.agent_command.clone();
                let args = config.agent_args.clone();
                let env = config.persona_env_vars.clone();
                let has_codex = config.has_generated_codex_config;
                let managed = config.identity.is_managed();
                let observer = observer.clone();
                let guard = RespawnGuard::new(idx, respawn_tx.clone());
                respawn_tasks.spawn(async move {
                    let result =
                        spawn_and_init(&cmd, &args, &env, has_codex, managed, idx, observer).await;
                    guard.send(result);
                });
            }

            // Flush requeued batches whose retry_after has expired. Without
            // this, a batch requeued during crash recovery can sit idle
            // indefinitely on quiet channels — dispatch_pending is only
            // called on relay events or pool results, neither of which
            // arrive when the channel is silent.
            if queue.has_flushable_work() {
                for (channel_id, thread_tags) in dispatch_pending(&mut pool, &mut queue, &ctx) {
                    typing_channels.insert(channel_id, thread_tags);
                }
            }
        }

        let mut respawn_collected = false;
        while let Ok(rr) = respawn_rx.try_recv() {
            respawn_collected |=
                collect_respawn_result(rr, &mut pool, &mut crash_history, config.model.as_deref());
        }
        // Flush requeued events that were waiting for a live agent. Without
        // this, batches requeued during crash recovery sit idle until the
        // next relay event arrives — which can be minutes on quiet channels.
        if respawn_collected {
            for (channel_id, thread_tags) in dispatch_pending(&mut pool, &mut queue, &ctx) {
                typing_channels.insert(channel_id, thread_tags);
            }
        }

        // Borrow result_rx and join_set simultaneously via split-borrow helper.
        let pool_event: Option<PoolEvent> = {
            let (result_rx, join_set) = pool.rx_and_join_set();
            tokio::select! {
                biased;
                // Refill retired workers even when the relay is quiet.
                _ = tokio::time::sleep_until((last_maintenance + maintenance_interval).into()) => None,
                completion = next_pool_completion(result_rx, join_set, &mut respawn_rx) => match completion {
                    Some(event) => Some(event),
                    None => {
                        tracing::info!("result channel closed — exiting main loop");
                        break;
                    }
                },
                // Goose-native steer ack from a watcher task. Outcomes drive
                // queue side-effects (drop / release withheld event) and
                // optionally the cancel+merge fallback signal. See the
                // `Some(PoolEvent::SteerAck(...))` match arm below for the
                // locked semantics (Eva + Max + Perci).
                Some(ack_event) = steer_ack_rx.recv() => {
                    Some(PoolEvent::SteerAck(ack_event))
                }
                Some(request) = async {
                    match local_cognition_rx.as_mut() {
                        Some(rx) => rx.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    let _ = result_rx;
                    Some(PoolEvent::Cognition(Box::new(request)))
                }
                head = async {
                    match relay_exchange_rx.as_mut() {
                        Some(rx) => rx.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    let _ = result_rx;
                    match head {
                        // Ingest validates the head itself — kind, signature,
                        // owner authorship, membership — and applies
                        // last-write-wins, so a Stop or a Go is in force before
                        // the next turn is judged.
                        Some(event) => {
                            if exchange_cache.ingest_head(&event) && config.identity.is_managed() {
                                let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
                                if let Some((channel, since)) = task_replay.observe_verified_head(&event, now) {
                                    if !removed_channels.contains(&channel) {
                                        if let Some(filter) = config::resolve_dynamic_channel_filter(&config, channel, &rules) {
                                            if let Err(error) = relay.subscribe_channel_from(channel, filter, Some(since)).await {
                                                tracing::warn!("task catch-up subscription failed: {error}");
                                            } else {
                                                subscribed_channel_ids.insert(channel);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        None => {
                            relay_exchange_rx = None;
                            tracing::warn!(
                                "exchange head channel closed — the gate falls back to \
                                 reading heads on demand"
                            );
                        }
                    }
                    None
                }
                control_event = async {
                    match relay_observer_control_rx.as_mut() {
                        Some(rx) => rx.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    let _ = result_rx;
                    match control_event {
                        Some(event) => {
                            if let Some(ref owner_hex) = owner_cache.pubkey {
                                if let Some(keys) = config.identity.legacy_keys() {
                                    handle_relay_observer_control_event(keys, event, &mut pool, observer.as_ref(), owner_hex);
                                } else {
                                    tracing::warn!("observer control is unavailable for managed identity");
                                }
                            } else {
                                tracing::warn!("observer control frame received but no owner resolved — dropping");
                            }
                        }
                        None => {
                            relay_observer_control_rx = None;
                            tracing::warn!("relay observer control channel closed");
                        }
                    }
                    None
                }
                // Remaining branches don't touch pool — evaluated when pool is idle.
                buzz_event = relay.next_event() => {
                    let _ = result_rx; // end split borrow before relay handling
                    match buzz_event {
                        Some(buzz_event) => {
                            let kind_u32 = buzz_event.event.kind.as_u16() as u32;
                            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
                            if kind_u32 == KIND_STREAM_MESSAGE && config.identity.is_managed()
                                && (removed_channels.contains(&buzz_event.channel_id)
                                    || !task_replay.admits(&buzz_event.event, buzz_event.channel_id, now)) {
                                continue;
                            }

                            if kind_u32 == KIND_STREAM_MESSAGE && exchange_wake.as_ref().is_some_and(|wake| {
                                !wake.admits(&buzz_event.event.id.to_hex(), buzz_event.event.created_at.as_secs())
                            }) && !task_replay.is_task(&buzz_event.event, buzz_event.channel_id, now) {
                                continue;
                            }

                            if kind_u32 == KIND_STREAM_MESSAGE {
                                preempt_private_cognition(&mut pool);
                            }

                            if kind_u32 == KIND_MEMBER_ADDED_NOTIFICATION
                                || kind_u32 == KIND_MEMBER_REMOVED_NOTIFICATION
                            {
                                let ch = buzz_event.channel_id;
                                let ts = buzz_event.event.created_at.as_secs();
                                let eid = buzz_event.event.id.to_hex();

                                // Two-layer membership dedup:
                                //
                                // 1. Exact duplicate rejection (seen_membership_ids):
                                //    Catches the same event replayed on reconnect.
                                //
                                // 2. Timestamp watermark (membership_newest_ts):
                                //    Uses strict `<` so that older events from reconnect
                                //    replay are dropped, but legitimate live events at the
                                //    same second are both processed. This is safe because
                                //    exact duplicates are already caught by layer 1.
                                //
                                // Why not `<=`? That would suppress legitimate live
                                // add→remove (or remove→add) sequences in the same second,
                                // leaving the harness in the wrong membership state.
                                // Two-generation dedup: check both sets before inserting.
                                if seen_membership_current.contains(&eid)
                                    || seen_membership_previous.contains(&eid)
                                {
                                    tracing::debug!(
                                        channel_id = %ch,
                                        kind = kind_u32,
                                        "skipping duplicate membership notification (same event_id)"
                                    );
                                    continue;
                                }
                                seen_membership_current.insert(eid);
                                // Rotate at 1000: current → previous, no amnesia window.
                                if seen_membership_current.len() >= 1000 {
                                    seen_membership_previous =
                                        std::mem::take(&mut seen_membership_current);
                                }
                                if let Some(&newest) = membership_newest_ts.get(&ch) {
                                    if ts < newest {
                                        tracing::debug!(
                                            channel_id = %ch,
                                            kind = kind_u32,
                                            ts,
                                            newest,
                                            "skipping stale membership notification (older than newest)"
                                        );
                                        continue;
                                    }
                                }
                                membership_newest_ts.insert(ch, ts);

                                if kind_u32 == KIND_MEMBER_ADDED_NOTIFICATION {
                                    // Clear removal tracking so sessions are not
                                    // stripped for a legitimately re-added channel.
                                    removed_channels.remove(&ch);
                                    let task_since = task_replay.joined(ch, ts);

                                    if subscribed_channel_ids.contains(&ch) {
                                        tracing::debug!(channel_id = %ch, "membership notification: channel already subscribed");
                                    } else if let Some(filter) = config::resolve_dynamic_channel_filter(&config, ch, &rules) {
                                        tracing::info!(channel_id = %ch, "membership notification: subscribing to new channel");
                                        if let Err(e) = relay.subscribe_channel_from(ch, filter, Some(task_since)).await {
                                            tracing::warn!("failed to subscribe to new channel {ch}: {e}");
                                        } else {
                                            subscribed_channel_ids.insert(ch);
                                            // Keep the dynamic-membership readiness boundary
                                            // identical to the startup-discovery path above.
                                            // Desktop onboarding waits for this durable marker
                                            // before it opens Luca's first conversation.
                                            tracing::info!("subscribed to channel {ch}");
                                        }
                                    } else {
                                        tracing::debug!(channel_id = %ch, "membership notification: no matching rules — skipping");
                                    }
                                } else {
                                    task_replay.left(ch);
                                    subscribed_channel_ids.remove(&ch);
                                    tracing::info!(channel_id = %ch, "membership notification: unsubscribing from channel");
                                    if let Err(e) = relay.unsubscribe_channel(ch).await {
                                        tracing::warn!("failed to unsubscribe from channel {ch}: {e}");
                                    }
                                    // Drain queued events and invalidate sessions for the
                                    // removed channel. Events already in-flight will
                                    // complete normally (the relay may reject actions if
                                    // the agent lost access).
                                    let drained_ids = queue.drain_channel(ch);
                                    if let Some(store) = &ctx.runtime_session_map {
                                        if let Err(error) = store.forget(&ch.to_string()) {
                                            tracing::warn!("could not forget removed channel's native session: {error}");
                                        }
                                    }
                                    let invalidated = pool.invalidate_channel_sessions(ch);
                                    // Track removed channels so checked-out agents get
                                    // their sessions stripped when they return to the pool.
                                    removed_channels.insert(ch);
                                    typing_channels.remove(&ch);
                                    // Best-effort: clean up 👀 on drained events.
                                    // Note: the relay revokes membership before
                                    // emitting the notification, so this DELETE may
                                    // 403 on non-open channels. Stale 👀 in that
                                    // case is a known limitation — fix belongs in
                                    // the relay (clean up bot reactions on removal).
                                    if !drained_ids.is_empty() {
                                        let rc = ctx.rest_client.clone();
                                        let ids = drained_ids.clone();
                                        tokio::spawn(async move {
                                            for eid in &ids {
                                                pool::reaction_remove(&rc, eid, "👀").await;
                                            }
                                        });
                                    }
                                    if !drained_ids.is_empty() || invalidated > 0 {
                                        tracing::info!(
                                            channel_id = %ch,
                                            drained = drained_ids.len(),
                                            invalidated,
                                            "cleaned up after membership removal"
                                        );
                                    }
                                }
                                continue;
                            }

                            if config.ignore_self && buzz_event.event.pubkey.to_hex() == pubkey_hex {
                                tracing::debug!(channel_id = %buzz_event.channel_id, "dropping self-authored event");
                                continue;
                            }

                            // Check: kind:9, content "!shutdown", from owner, mentions THIS agent.
                            let is_shutdown = is_owner_control_command(
                                &buzz_event.event,
                                kind_u32,
                                "!shutdown",
                                &pubkey_hex,
                            );
                            if is_shutdown {
                                let owner = owner_cache.get();
                                if let Some(owner) = owner {
                                    if buzz_event.event.pubkey.to_hex() == *owner {
                                        tracing::info!(
                                            channel_id = %buzz_event.channel_id,
                                            sender = %buzz_event.event.pubkey.to_hex(),
                                            "shutdown command from owner — exiting gracefully"
                                        );
                                        let _ = shutdown_tx.send(());
                                        continue;
                                    }
                                }
                                // Not from owner — fall through to normal prompt handling.
                                // Don't drop it — it's a regular message that happens to
                                // contain "!shutdown" from a non-owner.
                            }

                            // Mirrors !shutdown: kind:9, content "!cancel", from
                            // owner, mentions THIS agent. Must be BEFORE
                            // queue.push() — the event content is moved by push.
                            //
                            // Mode-independent: !cancel fires regardless of
                            // --multiple-event-handling. It is explicit user
                            // intent, not an automatic policy decision.
                            let is_cancel = is_owner_control_command(
                                &buzz_event.event,
                                kind_u32,
                                "!cancel",
                                &pubkey_hex,
                            );
                            if is_cancel {
                                if let Some(owner) = owner_cache.get() {
                                    if buzz_event.event.pubkey.to_hex() == *owner {
                                        let fired = signal_in_flight_task(
                                            &mut pool,
                                            buzz_event.channel_id,
                                            ControlSignal::Cancel,
                                        );
                                        if !fired {
                                            tracing::warn!(
                                                channel_id = %buzz_event.channel_id,
                                                "!cancel received but no in-flight task — no-op"
                                            );
                                        }
                                        continue; // consume event — do NOT push to queue
                                    }
                                }
                                // Not from owner — fall through to normal prompt handling.
                            }

                            // Mirrors !shutdown / !cancel: kind:9, content
                            // "!rotate", from owner, mentions THIS agent.
                            //
                            // Rotation is explicit owner intent to start the
                            // next turn in this channel with a fresh ACP
                            // session. It is consumed by the harness and never
                            // forwarded to the agent. If a turn is in-flight,
                            // cancel it, drop its triggering batch, and
                            // invalidate the channel session when the task
                            // returns. If idle, invalidate the cached channel
                            // session immediately. Queued future events remain
                            // queued and will create a fresh session on dispatch.
                            let is_rotate = is_owner_control_command(
                                &buzz_event.event,
                                kind_u32,
                                "!rotate",
                                &pubkey_hex,
                            );
                            if is_rotate {
                                if let Some(owner) = owner_cache.get() {
                                    if buzz_event.event.pubkey.to_hex() == *owner {
                                        if let Some(store) = &ctx.runtime_session_map {
                                            if let Err(error) = store.forget(&buzz_event.channel_id.to_string()) {
                                                tracing::error!("native session reset failed; saved conversation was not replaced: {error}");
                                                continue;
                                            }
                                        }
                                        let fired = signal_in_flight_task(
                                            &mut pool,
                                            buzz_event.channel_id,
                                            ControlSignal::Rotate,
                                        );
                                        if fired {
                                            tracing::info!(
                                                channel_id = %buzz_event.channel_id,
                                                "!rotate received — cancelling in-flight turn and rotating session"
                                            );
                                        } else {
                                            let invalidated = pool.invalidate_channel_sessions(buzz_event.channel_id);
                                            tracing::info!(
                                                channel_id = %buzz_event.channel_id,
                                                invalidated,
                                                "!rotate received — invalidated idle channel session(s)"
                                            );
                                        }
                                        continue; // consume event — do NOT push to queue
                                    }
                                }
                                // Not from owner — fall through to normal prompt handling.
                            }

                            // Coarse security policy: drop events from disallowed
                            // authors before they reach subscription rules or the
                            // agent. Must be AFTER !shutdown (owner can always
                            // shut down regardless of gate mode).
                            //
                            // Both OwnerOnly and Allowlist accept events from
                            // "siblings" — pubkeys whose agent_owner_pubkey
                            // matches this agent's owner (e.g. other bots
                            // launched by the same human). Allowlist adds the
                            // explicit pubkey list on top, for external people;
                            // it never revokes same-owner team bots.
                            let admission = {
                                let author = buzz_event.event.pubkey.to_hex();
                                // The owner's signed, currently open pair task
                                // is exact authority for this recipient's
                                // return. A profile lookup can time out while
                                // a send is in progress and cache false for the
                                // process lifetime. Never let that unrelated
                                // lookup silently discard an authorized reply.
                                // Nobody still means nobody; Sibling keeps the
                                // normal exchange gate and all later checks.
                                let admission = if let Some(admission) = classify_task_return(
                                        config.identity.is_managed(),
                                        &config.respond_to,
                                        &exchange_cache,
                                        &buzz_event.event,
                                        buzz_event.channel_id,
                                        unix_now_secs(),
                                    )
                                {
                                    admission
                                } else {
                                    classify_author(
                                        &config.respond_to,
                                        &config.respond_to_allowlist,
                                        &author,
                                        &owner_cache,
                                        &ctx.rest_client,
                                    )
                                    .await
                                };
                                if admission == AuthorAdmission::Denied {
                                    tracing::debug!(
                                        channel_id = %buzz_event.channel_id,
                                        author = %author,
                                        mode = %config.respond_to,
                                        "inbound author gate — dropping event"
                                    );
                                    continue;
                                }
                                admission
                            };

                            // The subscription rules run BEFORE the exchange
                            // gate on purpose: a message this resident was
                            // never addressed in is dropped here, so it never
                            // reaches the gate's bounded head fetch. Otherwise
                            // any sibling could make the main loop pay two
                            // seconds per message it wasn't even talking to us
                            // with.
                            let matched = filter::match_event(&buzz_event.event, buzz_event.channel_id, &rules, &pubkey_hex).await;
                            let prompt_tag = match matched {
                                Some(m) => m.prompt_tag,
                                None => {
                                    tracing::debug!(channel_id = %buzz_event.channel_id, kind = buzz_event.event.kind.as_u16(), "event matched no rule — dropping");
                                    continue;
                                }
                            };

                            // The exchange gate. Speech between residents of the
                            // same house is budgeted: a sibling's event fires a
                            // turn only when it carries a well-formed exchange
                            // turn tag whose owner-authored head still admits
                            // that turn. Anything else is refused with the
                            // sentence for its refusal — never a silent drop.
                            // The owner never needs a tag, and an external
                            // author is not in an exchange at all.
                            let admitted_exchange = if requires_exchange(admission) {
                                match exchange_cache
                                    .admit(
                                        &buzz_event.event,
                                        unix_now_secs(),
                                        Some(&ctx.rest_client),
                                    )
                                    .await
                                {
                                    Ok(admitted) => {
                                        tracing::debug!(
                                            channel_id = %buzz_event.channel_id,
                                            author = %buzz_event.event.pubkey.to_hex(),
                                            exchange_id = admitted.exchange_id.as_str(),
                                            turn = admitted.turn,
                                            bucket = admitted.bucket,
                                            "exchange turn admitted"
                                        );
                                        Some(admitted)
                                    }
                                    Err(refusal) => {
                                        tracing::debug!(
                                            channel_id = %buzz_event.channel_id,
                                            author = %buzz_event.event.pubkey.to_hex(),
                                            "{}",
                                            refusal.reason()
                                        );
                                        continue;
                                    }
                                }
                            } else {
                                None
                            };
                            // Capture author pubkey before queue.push() moves
                            // buzz_event.event (needed for mode gate below).
                            let author_hex = buzz_event.event.pubkey.to_hex();
                            let event_id_hex = buzz_event.event.id.to_hex();
                            // Clone for the non-cancelling steer fork, which
                            // needs the event to render the steer body. The
                            // clone is unconditional because we don't know
                            // yet whether the mode gate will demand a steer
                            // — checking `multiple_event_handling` here
                            // would couple the queueing path to the mode
                            // and break the existing invariant that every
                            // accepted event goes through `queue.push`
                            // first. `nostr::Event::clone` is cheap (Arc-
                            // backed payload) so the cost is negligible.
                            let event_for_steer = buzz_event.event.clone();
                            let prompt_tag_for_steer = prompt_tag.clone();
                            let exchange_for_steer = admitted_exchange.clone();
                            let accepted = queue.push(QueuedEvent {
                                channel_id: buzz_event.channel_id,
                                event: buzz_event.event,
                                received_at: std::time::Instant::now(),
                                prompt_tag,
                                exchange: admitted_exchange,
                            });
                            // 👀 — immediate "seen" reaction, only if the event
                            // was actually queued (not dropped by DedupMode::Drop).
                            // Fire-and-forget: on rare fast-failure paths the
                            // guard's cleanup may race with this add, leaving a
                            // cosmetic stale 👀. Acceptable — see ReactionGuard docs.
                            if accepted {
                                let rc = ctx.rest_client.clone();
                                let eid = event_id_hex.clone();
                                tokio::spawn(async move {
                                    pool::reaction_add(&rc, &eid, "👀").await;
                                });
                            }
                            // Event is already queued. If mode requires it AND
                            // the channel has an in-flight task, fire cancel —
                            // OR take the non-cancelling (ACP steer) fork for Steer signals.
                            if accepted && queue.is_channel_in_flight(buzz_event.channel_id) {
                                // Author eligibility (owner ∪ allowlist ∪ siblings)
                                // is already enforced by the inbound author gate
                                // above. A sibling's admitted turn still only
                                // ever queues — one resident does not cut
                                // another off mid-sentence.
                                let signal = mode_gate_signal(
                                    config.multiple_event_handling,
                                    admission,
                                    &author_hex,
                                    owner_cache.get(),
                                );
                                if let Some(signal) = signal {
                                    // Try-and-tolerate fork: when the mode
                                    // wants a Steer, attempt the non-cancelling
                                    // path first for any agent. On accept,
                                    // withhold the queued event and spawn an
                                    // ack watcher; the main loop's
                                    // `PoolEvent::SteerAck` arm decides
                                    // success/release/fallback. On reject
                                    // (including `-32601 method_not_found`
                                    // from agents that don't implement the
                                    // extension), fall through to the universal
                                    // cancel+merge `Steer` signal so the event
                                    // still reaches the agent.
                                    let native_attempted = matches!(signal, ControlSignal::Steer)
                                        && try_native_steer(
                                            &mut pool,
                                            &mut queue,
                                            buzz_event.channel_id,
                                            event_for_steer,
                                            prompt_tag_for_steer,
                                            exchange_for_steer,
                                            &steer_ack_tx,
                                        );
                                    if !native_attempted {
                                        signal_in_flight_task(
                                            &mut pool,
                                            buzz_event.channel_id,
                                            signal,
                                        );
                                    }
                                }
                            }
                            for (channel_id, thread_tags) in
                                dispatch_pending(&mut pool, &mut queue, &ctx)
                            {
                                typing_channels.insert(channel_id, thread_tags);
                            }
                        }
                        None => {
                            tracing::warn!("relay event stream ended — requesting reconnect");
                            if let Err(e) = relay.reconnect().await {
                                tracing::error!("relay background task is gone: {e} — exiting");
                                tokio::time::sleep(Duration::from_secs(1)).await;
                                break;
                            }
                        }
                    }
                    None
                }
                _ = async {
                    match heartbeat.as_mut() {
                        Some(hb) => hb.tick().await,
                        None => std::future::pending().await,
                    }
                } => {
                    let _ = result_rx;
                    if queue.has_flushable_work() {
                        tracing::debug!("heartbeat_skipped_events");
                        for (channel_id, thread_tags) in
                            dispatch_pending(&mut pool, &mut queue, &ctx)
                        {
                            typing_channels.insert(channel_id, thread_tags);
                        }
                    } else if pool.any_idle() {
                        dispatch_heartbeat(&mut pool, &ctx, &mut heartbeat_in_flight);
                    } else {
                        tracing::debug!("heartbeat_skipped_busy");
                    }
                    None
                }
                _ = async {
                    match presence_heartbeat.as_mut() {
                        Some(t) => t.tick().await,
                        None => std::future::pending().await,
                    }
                } => {
                    let _ = result_rx;
                    // Abort previous heartbeat if still in flight (prevents race on shutdown).
                    if let Some(h) = presence_task.take() {
                        h.abort();
                    }
                    let pp = presence_publisher.clone();
                    if let Some(pk) = presence_keys.clone() {
                        presence_task = Some(tokio::spawn(async move {
                            if let Err(e) = publish_presence(&pp, &pk, "online").await {
                                tracing::warn!("presence heartbeat failed: {e}");
                            }
                        }));
                    }
                    None
                }
                _ = async {
                    match typing_refresh.as_mut() {
                        Some(t) => t.tick().await,
                        None => std::future::pending().await,
                    }
                } => {
                    let _ = result_rx;
                    // Use try_publish (non-blocking) for typing indicators —
                    // they're ephemeral and must not block the main loop during
                    // relay reconnection (#35).
                    for (&ch, thread_tags) in &typing_channels {
                        if let Ok(event) = relay.build_typing_event(
                            ch,
                            thread_tags.root_event_id.as_deref(),
                            thread_tags.parent_event_id.as_deref(),
                        ) {
                            if let Err(e) = relay.try_publish_event(event) {
                                tracing::debug!("typing indicator dropped for {ch}: {e}");
                            }
                        }
                    }
                    None
                }
                _ = shutdown_rx.changed() => {
                    tracing::info!("shutting down");
                    break;
                }
            }
        };

        match pool_event {
            Some(PoolEvent::Result(result)) => {
                let mut result = *result;
                // Stop typing indicator for the completed channel.
                if let PromptSource::Channel(ch) = &result.source {
                    typing_channels.remove(ch);
                }
                resolve_private_cognition_result(
                    &mut pending_cognition,
                    &mut result,
                    ctx.managed_final_publisher.as_ref(),
                )
                .await;
                if handle_prompt_result(
                    &mut pool,
                    &mut queue,
                    &config,
                    config.identity.is_managed(),
                    result,
                    &mut heartbeat_in_flight,
                    &removed_channels,
                    &mut crash_history,
                    &respawn_tx,
                    &mut respawn_tasks,
                    observer.clone(),
                    Some(&ctx.rest_client),
                ) == LoopAction::Exit
                {
                    break;
                }
                if drain_ready_join_results(
                    &mut pool,
                    &mut queue,
                    &config,
                    &mut heartbeat_in_flight,
                    &removed_channels,
                    &mut typing_channels,
                    &mut crash_history,
                    &respawn_tx,
                    &mut respawn_tasks,
                    observer.clone(),
                ) == LoopAction::Exit
                {
                    break;
                }
                for (channel_id, thread_tags) in dispatch_pending(&mut pool, &mut queue, &ctx) {
                    typing_channels.insert(channel_id, thread_tags);
                }
                // A deliberately retired worker should be replaced immediately,
                // before private continuity or the next user turn needs it.
                if (0..config.agents as usize).any(|index| !pool.slot_alive(index)) {
                    last_maintenance = std::time::Instant::now() - maintenance_interval;
                }
            }
            Some(PoolEvent::Panic(join_error)) => {
                tracing::error!("agent task panicked: {join_error}");
                recover_panicked_agent(
                    &mut pool,
                    &mut queue,
                    &config,
                    join_error,
                    &mut heartbeat_in_flight,
                    &removed_channels,
                    &mut typing_channels,
                    &mut crash_history,
                    &respawn_tx,
                    &mut respawn_tasks,
                    observer.clone(),
                );
                if pool.live_count() == 0 && !any_respawn_in_flight(&crash_history) {
                    tracing::error!("all agents dead — exiting");
                    break;
                }
                for (channel_id, thread_tags) in dispatch_pending(&mut pool, &mut queue, &ctx) {
                    typing_channels.insert(channel_id, thread_tags);
                }
            }
            Some(PoolEvent::Respawn(rr)) => {
                if !collect_respawn_result(
                    *rr,
                    &mut pool,
                    &mut crash_history,
                    config.model.as_deref(),
                ) {
                    continue;
                }
                for (channel_id, thread_tags) in dispatch_pending(&mut pool, &mut queue, &ctx) {
                    typing_channels.insert(channel_id, thread_tags);
                }
            }
            Some(PoolEvent::SteerAck(SteerAckEvent {
                channel_id,
                event_id,
                ack,
            })) => {
                // Goose-native steer attempt resolved. Locked semantics
                // (Eva + Max + Perci, unanimous on Option X):
                //
                //   Success
                //     The agent received the steer via the non-cancelling
                //     path. Drop the withheld event so normal dispatch
                //     never redelivers it.
                //
                //   Err(_) where the write never landed (Transport /
                //   ExpectedRunIdMissing):
                //     Delivery state of the underlying message is "never
                //     attempted on the wire". Release withheld back to the
                //     queue front AND issue the cancel+merge fallback so
                //     the message still reaches the agent.
                //
                //   Err(AgentError { code: -32601, .. })
                //     The agent returned method_not_found — it does not
                //     implement the steer extension. Release withheld AND
                //     fire the cancel+merge fallback so the message still
                //     reaches the agent via the universal path.
                //
                //   Err(AgentError { code: other, .. })
                //     The write landed and the agent returned a JSON-RPC
                //     error at the application level (e.g. wrong run id).
                //     The agent's turn is still running (or just completed).
                //     Release withheld for normal dispatch; do NOT fire the
                //     fallback signal — the agent already saw the steer
                //     attempt. If the turn is still running, normal dispatch
                //     re-delivers when it completes. If the turn already
                //     ended, there is nothing to cancel.
                //
                //   PromptCompletedNeutral
                //     The read loop wrote the steer (or was preparing to)
                //     but the prompt completed before the response landed.
                //     Delivery state is unknown — but the prompt completing
                //     means there is no in-flight turn to signal anymore.
                //     Release withheld for normal dispatch; do NOT fire
                //     the fallback signal (it would target a turn that
                //     just ended; normal dispatch already handles
                //     redelivery via the released queue entry).
                //
                //   Err(PromptCompleted)
                //     `SteerError::PromptCompleted` is returned synchronously
                //     by `pool::send_steer` when no task is in flight (handled
                //     in `try_native_steer`'s Err branch, which falls through
                //     to cancel+merge). It is never routed through the ack
                //     channel, so this variant never appears in `SteerAckEvent`.
                //
                //   Watcher Err (oneshot dropped)
                //     Should not happen — the read loop drains
                //     pending_steer on every return path. If it does,
                //     treat as PromptCompletedNeutral to avoid leaking
                //     the withheld event in `withheld_native_steer`.
                let (release_withheld, drop_withheld, signal_fallback) = match &ack {
                    Ok(pool::SteerAck::Success) => (false, true, false),
                    // -32601 = method_not_found: agent does not implement the
                    // steer extension. Fire cancel+merge so the message still
                    // reaches the agent.
                    Ok(pool::SteerAck::Err(pool::SteerError::AgentError { code, .. }))
                        if *code == -32601 =>
                    {
                        (true, false, true)
                    }
                    // AgentError: write landed, agent rejected it at the
                    // application level (e.g. wrong run id). Release for
                    // normal dispatch; no fallback signal (the turn is still
                    // running or just ended — either way there is nothing to
                    // cancel).
                    Ok(pool::SteerAck::Err(pool::SteerError::AgentError { .. })) => {
                        (true, false, false)
                    }
                    // Transport / ExpectedRunIdMissing: write never landed.
                    // Release and fire the cancel+merge fallback so the
                    // message still reaches the agent.
                    Ok(pool::SteerAck::Err(_)) => (true, false, true),
                    Ok(pool::SteerAck::PromptCompletedNeutral) => (true, false, false),
                    Err(_recv_err) => (true, false, false),
                };
                tracing::info!(
                    channel = %channel_id,
                    event_id = %event_id,
                    ?ack,
                    release_withheld,
                    drop_withheld,
                    signal_fallback,
                    "non-cancelling steer ack received"
                );
                if matches!(ack, Ok(pool::SteerAck::Success)) {
                    queue.extend_in_flight_deadline(channel_id, config.max_turn_duration_secs);
                }
                if drop_withheld {
                    queue.remove_event(channel_id, &event_id);
                }
                if release_withheld {
                    queue.release_native_steer(channel_id, &event_id);
                }
                if signal_fallback {
                    // Universal cancel+merge fallback. Note: the
                    // queued event has already been released to the
                    // front of `queues[channel_id]`, so the cancel
                    // will pick it up as part of the merged batch and
                    // re-prompt the agent.
                    signal_in_flight_task(&mut pool, channel_id, ControlSignal::Steer);
                }
                // After releasing a withheld event, give dispatch a chance
                // to re-flush. If the prompt is still in flight, the
                // channel stays `in_flight_channels` and `flush_next`
                // skips it — but a Steer fallback signal sent above will
                // tear down the in-flight task; on its completion the
                // queue drains. We still try here in case the in-flight
                // task has already returned.
                for (channel_id, thread_tags) in dispatch_pending(&mut pool, &mut queue, &ctx) {
                    typing_channels.insert(channel_id, thread_tags);
                }
            }
            Some(PoolEvent::Cognition(envelope)) => {
                dispatch_private_cognition(
                    *envelope,
                    &mut pool,
                    &queue,
                    &ctx,
                    &config,
                    observer.clone(),
                    &mut pending_cognition,
                );
            }
            None => {} // relay/heartbeat/shutdown branches handled inline above
        }
    }

    tracing::info!("shutdown: waiting for in-flight prompts");
    // 30 s is generous for in-flight prompts to be cancelled; using
    // max_turn_duration here would cause Ctrl+C to hang for up to an hour.
    // None at all once the app that started this runner is gone (app_watch).
    let grace = app_watch.shutdown_grace(Duration::from_secs(30));
    // Best-effort drain of both join_set and result_rx during the grace period.
    // Tasks that finish normally send their OwnedAgent through result_rx — we
    // explicitly shut them down here to reap child processes. If the grace
    // period expires, remaining tasks are aborted and fall back to
    // AcpClient::Drop (start_kill + try_wait — best-effort, not guaranteed).
    let (rx_ref, js_ref) = pool.rx_and_join_set();
    let shutdown_result = tokio::time::timeout(grace, async {
        loop {
            tokio::select! {
                result = js_ref.join_next() => {
                    match result {
                        Some(Err(e)) => tracing::warn!("task error during shutdown: {e}"),
                        Some(Ok(())) => {}
                        None => break, // join_set empty
                    }
                }
                maybe_result = rx_ref.recv() => {
                    if let Some(mut pr) = maybe_result {
                        let idx = pr.agent.index;
                        pr.agent.acp.shutdown().await;
                        tracing::debug!(agent = idx, "reaped checked-out agent on shutdown");
                    }
                    // If None, channel closed — tasks are done.
                }
            }
        }
    })
    .await;
    if shutdown_result.is_err() {
        tracing::warn!("grace period expired, aborting remaining tasks");
        pool.join_set.shutdown().await;
    }
    // Drain any remaining results that arrived after join_set drained but
    // before tasks were aborted.
    while let Ok(mut pr) = pool.result_rx_try_recv() {
        let idx = pr.agent.index;
        pr.agent.acp.shutdown().await;
        tracing::debug!(agent = idx, "reaped late-arriving agent on shutdown");
    }
    // Explicitly shut down idle agents still sitting in their slots.
    for slot in pool.agents_mut().iter_mut() {
        if let Some(agent) = slot.take() {
            let idx = agent.index;
            let mut acp = agent.acp;
            acp.shutdown().await;
            tracing::debug!(agent = idx, "reaped idle agent on shutdown");
        }
    }
    drop(pool);

    // Abort any in-flight respawn tasks. They may be sleeping in backoff or
    // running spawn_and_init — either way, we don't want them spawning new
    // children after the main loop has exited. RespawnGuard::Drop sends a
    // failure result for aborted tasks, so respawn_in_flight is cleared.
    respawn_tasks.shutdown().await;

    // Drain any respawn results that completed before the abort. Explicitly
    // shut down returned agents instead of relying on AcpClient::Drop.
    while let Ok(rr) = respawn_rx.try_recv() {
        if let Ok((mut acp, _, _, _)) = rr.result {
            acp.shutdown().await;
            tracing::debug!(agent = rr.index, "reaped respawned agent on shutdown");
        }
    }

    // Cancel any in-flight presence heartbeat before sending offline.
    if let Some(h) = presence_task.take() {
        h.abort();
    }

    // Best-effort: set presence to offline before exiting.
    if config.presence_enabled && presence_keys.is_some() {
        let presence_keys = presence_keys.as_ref().ok_or_else(|| {
            anyhow::anyhow!("legacy presence was enabled without legacy identity")
        })?;
        match tokio::time::timeout(
            Duration::from_secs(2),
            publish_presence(&presence_publisher, presence_keys, "offline"),
        )
        .await
        {
            Ok(Ok(_)) => tracing::info!("presence set to offline"),
            Ok(Err(e)) => tracing::warn!("failed to set offline presence: {e}"),
            Err(_) => tracing::warn!("offline presence timed out"),
        }
    }

    if let Some(handle) = relay_observer_publisher_task.take() {
        handle.abort();
    }

    // Graceful relay shutdown — sends WebSocket close frame and waits up to 5s
    // for the background task to finish, rather than aborting immediately (#40).
    relay.shutdown().await;

    tracing::info!("buzz-acp stopped");
    Ok(())
}

/// The app that started this runner went while it was still starting: stop
/// the agents it has already started, as the start-up's own failure paths
/// do, and leave.
async fn leave_during_startup(slots: &mut [Option<OwnedAgent>]) -> Result<()> {
    for slot in slots.iter_mut() {
        if let Some(mut agent) = slot.take() {
            agent.acp.shutdown().await;
        }
    }
    tracing::info!("buzz-acp stopped");
    Ok(())
}

#[derive(PartialEq)]
enum LoopAction {
    Continue,
    Exit,
}

fn event_mentions_agent(event: &nostr::Event, agent_pubkey_hex: &str) -> bool {
    event.tags.iter().any(|t| {
        t.as_slice().first().map(|s| s.as_str()) == Some("p")
            && t.as_slice().get(1).map(|s| s.as_str()) == Some(agent_pubkey_hex)
    })
}

fn is_owner_control_command(
    event: &nostr::Event,
    kind_u32: u32,
    command: &str,
    agent_pubkey_hex: &str,
) -> bool {
    kind_u32 == KIND_STREAM_MESSAGE
        && event.content.trim() == command
        && event_mentions_agent(event, agent_pubkey_hex)
}

// ── signal_in_flight_task ─────────────────────────────────────────────────────

/// Decide which [`ControlSignal`] (if any) to send to an in-flight turn when a
/// new, already-author-gated event arrives for that channel.
///
/// Returns `None` to leave the in-flight turn untouched (the event waits in the
/// queue and is delivered when the turn completes). Author eligibility — owner
/// ∪ allowlist ∪ siblings — is enforced upstream by the inbound author gate.
///
/// A **sibling** never steers or interrupts, in any mode: another resident's
/// admitted turn always waits in the queue. Resident-to-resident speech is
/// budgeted and answered in order; only the owner (and, in upstream Buzz's open
/// modes, an external human) may cut a turn short. `OwnerInterrupt`
/// additionally re-checks authorship (owner-only) here.
///
/// `owner` is the resolved owner pubkey hex, if known.
fn mode_gate_signal(
    handling: MultipleEventHandling,
    admission: AuthorAdmission,
    author_hex: &str,
    owner: Option<&str>,
) -> Option<ControlSignal> {
    if admission == AuthorAdmission::Sibling {
        return None;
    }
    match handling {
        MultipleEventHandling::Queue => None,
        MultipleEventHandling::Steer => Some(ControlSignal::Steer),
        MultipleEventHandling::Interrupt => Some(ControlSignal::Interrupt),
        MultipleEventHandling::OwnerInterrupt => match owner {
            Some(o) if author_hex == o => Some(ControlSignal::Interrupt),
            _ => None,
        },
    }
}

/// Send a control signal to the in-flight task for `channel_id`.
/// Returns `true` if a signal was sent, `false` if no in-flight task was found.
fn signal_in_flight_task(
    pool: &mut AgentPool,
    channel_id: uuid::Uuid,
    mode: ControlSignal,
) -> bool {
    let entry = pool
        .task_map_mut()
        .values_mut()
        .find(|m| m.channel_id == Some(channel_id));

    if let Some(meta) = entry {
        if let Some(tx) = meta.control_tx.take() {
            tracing::info!(channel = %channel_id, ?mode, "control signal sent to in-flight task");
            let _ = tx.send(mode);
            return true;
        }
    }
    false
}

/// Attempt the non-cancelling (ACP) steer for a freshly-queued event.
///
/// Caller invariants:
/// - `event` has already been pushed into `EventQueue::queues[channel_id]`
///   via [`EventQueue::push`] — its `event.id` must still be locatable
///   there so [`EventQueue::mark_native_steer_pending`] can move it to the
///   side table.
/// - `multiple_event_handling` resolved to `ControlSignal::Steer`; this
///   function is the non-cancelling fork of that signal.
///
/// Returns `true` if the native attempt was accepted by the read loop
/// (capacity-1 mpsc `try_send` succeeded, event withheld synchronously,
/// ack watcher spawned). On `true` the caller MUST NOT issue the
/// universal cancel+merge `ControlSignal::Steer` fallback — the watcher
/// will issue it from the ack arm if the native attempt fails.
///
/// Returns `false` if `pool.send_steer` failed (no in-flight task,
/// `steer_tx` already full from a prior in-flight steer, or read loop
/// torn down). The caller MUST fall through to
/// `signal_in_flight_task(channel_id, ControlSignal::Steer)` so the
/// event still reaches the agent via the universal path.
///
/// The withheld event is NOT released here on `false` because no withhold
/// was established: `mark_native_steer_pending` only runs on `Ok(())`.
fn try_native_steer(
    pool: &mut AgentPool,
    queue: &mut EventQueue,
    channel_id: uuid::Uuid,
    event: nostr::Event,
    prompt_tag: String,
    exchange: Option<exchange_cache::AdmittedExchange>,
    steer_ack_tx: &mpsc::UnboundedSender<SteerAckEvent>,
) -> bool {
    // Build the steer body: framing strings come from
    // `queue::native_steer_framing()` (Eva's drift-proof requirement —
    // native and cancel+merge fallback share these so the agent gets the
    // same orientation regardless of transport). The single event block
    // is rendered by `queue::format_event_block`, the same function
    // `queue::format_prompt` uses internally for `[Buzz event: …]`
    // sections, so the rendering also cannot drift.
    //
    // Passing `None` for `channel_info` / `profile_lookup` is intentional:
    // native steer is a *delta* into a live turn — the agent already saw
    // channel context and the actor's profile in the original prompt,
    // duplicating it here would defeat the point of non-cancelling
    // steering (which is to inject only what's new).
    let (header, closing) = queue::native_steer_framing();
    let event_id_hex = event.id.to_hex();
    let be = queue::BatchEvent {
        event,
        prompt_tag: prompt_tag.clone(),
        received_at: std::time::Instant::now(),
        exchange,
    };
    let event_block = queue::format_event_block(channel_id, None, &be, None);
    let body = format!("{header}\n\n[Buzz event: {prompt_tag}]\n{event_block}\n\n{closing}");

    let (ack_tx, ack_rx) = tokio::sync::oneshot::channel::<pool::SteerAck>();
    let request = pool::SteerRequest {
        prompt_blocks: vec![body],
        ack_tx,
    };

    match pool.send_steer(channel_id, request) {
        Ok(()) => {
            // Withhold the queued event synchronously BEFORE spawning
            // the watcher: this closes the race where `mark_complete`
            // clears `in_flight_channels` and a stray `flush_next` could
            // re-deliver the event via normal dispatch. See
            // `EventQueue::mark_native_steer_pending` docs at queue.rs:606.
            let withheld = queue.mark_native_steer_pending(channel_id, &event_id_hex);
            if !withheld {
                // Race: the event was already drained out of the queue
                // before we got here (e.g. a concurrent flush picked it
                // up). The steer is on the wire; if it succeeds the
                // agent gets it via the native path AND normal
                // dispatch — duplicate delivery is benign (agent gets
                // the same message twice). Log so this is visible if it
                // ever happens in production.
                tracing::warn!(
                    channel = %channel_id,
                    event_id = %event_id_hex,
                    "native steer accepted by read loop but event was not in queue to withhold \
                     — possible duplicate delivery if steer succeeds"
                );
            }
            let ack_tx_clone = steer_ack_tx.clone();
            let event_id_for_watcher = event_id_hex.clone();
            tokio::spawn(async move {
                let ack = ack_rx.await;
                let _ = ack_tx_clone.send(SteerAckEvent {
                    channel_id,
                    event_id: event_id_for_watcher,
                    ack,
                });
            });
            true
        }
        Err(e) => {
            tracing::info!(
                channel = %channel_id,
                error = ?e,
                "non-cancelling steer not accepted — falling back to cancel+merge"
            );
            false
        }
    }
}

// ── dispatch_pending ──────────────────────────────────────────────────────────

/// Flush queued work to available agents.
fn dispatch_pending(
    pool: &mut AgentPool,
    queue: &mut EventQueue,
    ctx: &Arc<PromptContext>,
) -> Vec<(Uuid, ThreadTags)> {
    let mut dispatched_channels = Vec::new();
    loop {
        let batch = match queue.flush_next() {
            Some(b) => b,
            None => break,
        };
        let channel_id = batch.channel_id;
        let typing_scope = batch
            .events
            .last()
            .map(|event| queue::parse_thread_tags(&event.event))
            .unwrap_or_default();
        let affinity_hit = pool.has_session_for(channel_id);
        let mut agent = match pool.try_claim(Some(channel_id)) {
            Some(a) => a,
            None => {
                let pending = queue.pending_channels();
                tracing::debug!(pending_channels = pending, "pool_exhausted");
                queue.requeue_preserve_timestamps(batch);
                queue.mark_complete(channel_id);
                if pool.preempt_isolated_cognition_for_channel(channel_id) {
                    tracing::debug!(channel = %channel_id, "private cognition yielded to queued conversation");
                }
                break;
            }
        };
        tracing::debug!(agent = agent.index, channel = %channel_id, affinity_hit, "agent_claimed");

        let recoverable_batch = match ctx.dedup_mode {
            DedupMode::Queue => Some(batch.clone()),
            DedupMode::Drop => None,
        };

        let result_tx = pool.result_tx();
        let ctx_clone = Arc::clone(ctx);
        let agent_index = agent.index;

        // Goose-native non-cancelling steer seam: snapshot capability before
        // the agent moves into `run_prompt_task`, and install the per-turn
        // steer receiver on the read loop so the main loop's mode-gate fork
        // (see the `if accepted && queue.is_channel_in_flight(...)` block
        // in the relay event branch of the main `select!` loop) can drive
        // it via the matching sender stored in `TaskMeta.steer_tx`.
        // Install the steer channel for every prompt task — the supervisor
        // uses try-and-tolerate: it attempts the steer for any agent and
        // treats `-32601 method_not_found` as "fall back to cancel+merge".
        let (tx, rx) = tokio::sync::mpsc::channel::<pool::SteerRequest>(1);
        agent.acp.install_steer_rx(rx);
        let steer_tx = Some(tx);

        // Time this turn spends waiting on the person is not its time: the
        // read loop records it here, and the in-flight backstop stands still
        // for it (WP-82).
        let person_wait = person_wait::PersonWaitClock::new();
        queue.track_person_wait(channel_id, person_wait.clone());
        agent.acp.install_person_wait(person_wait);

        // Prompt text is now built inside run_prompt_task (needs async for
        // context fetching). Pass None for prompt_text; batch carries the data.
        let (control_tx, control_rx) = tokio::sync::oneshot::channel::<ControlSignal>();
        let turn_id = Uuid::new_v4().to_string();
        let task_turn_id = turn_id.clone();

        let abort_handle = pool.join_set.spawn(async move {
            pool::run_prompt_task(
                agent,
                PromptSource::Channel(channel_id),
                Some(batch),
                None,
                ctx_clone,
                result_tx,
                Some(control_rx),
                task_turn_id,
            )
            .await;
        });

        pool.task_map_mut().insert(
            abort_handle.id(),
            pool::TaskMeta {
                isolated_continuity: false,
                agent_index,
                channel_id: Some(channel_id),
                turn_id,
                recoverable_batch,
                control_tx: Some(control_tx),
                steer_tx,
            },
        );
        dispatched_channels.push((channel_id, typing_scope));
    }
    tracing::debug!(
        dispatched = dispatched_channels.len(),
        queue_depth = queue.pending_channels(),
        "dispatch_pending"
    );
    dispatched_channels
}

/// Spawn a task that posts a user-visible failure notice to the relay.
///
/// Shared by the hard-cap immediate dead-letter path and the retries-exhausted
/// dead-letter path so neither duplicates the tokio::spawn block.
fn spawn_failure_notice(
    rest_client: Option<&relay::RestClient>,
    batch: &FlushBatch,
    content: String,
) {
    if let Some(rest) = rest_client {
        let thread_tags = batch
            .events
            .last()
            .map(|be| queue::parse_thread_tags(&be.event))
            .unwrap_or_default();
        let rest = rest.clone();
        let channel_id = batch.channel_id;
        tokio::spawn(async move {
            pool::post_failure_notice(&rest, channel_id, &thread_tags, &content).await;
        });
    }
}

/// A managed presentation `failed` frame is a terminal owner-visible outcome.
/// Replaying its original batch would create a fresh hidden turn ID for the
/// same durable dispatch receipt, while the desktop presentation gate remains
/// tombstoned on the first turn. The owner's next signed send is therefore the
/// only retry authority for a failed managed channel turn.
fn managed_terminal_failure_requires_explicit_retry(
    managed_identity: bool,
    source: &PromptSource,
    outcome: &PromptOutcome,
) -> bool {
    managed_identity
        && matches!(source, PromptSource::Channel(_))
        && outcome.emits_failed_presentation()
}

#[allow(clippy::too_many_arguments)]
fn handle_prompt_result(
    pool: &mut AgentPool,
    queue: &mut EventQueue,
    config: &Config,
    managed_identity: bool,
    mut result: PromptResult,
    heartbeat_in_flight: &mut bool,
    removed_channels: &HashSet<Uuid>,
    crash_history: &mut [SlotCircuit],
    respawn_tx: &mpsc::Sender<RespawnResult>,
    respawn_tasks: &mut tokio::task::JoinSet<()>,
    observer: Option<observer::ObserverHandle>,
    rest_client: Option<&relay::RestClient>,
) -> LoopAction {
    let before = pool.task_map().len();
    let agent_index = result.agent.index;
    pool.task_map_mut()
        .retain(|_, meta| meta.agent_index != agent_index);
    debug_assert_eq!(before, pool.task_map().len() + 1);

    // The hard-timeout death_message (below) must describe the batch's
    // *actual* fate, not just the `recently_active` eligibility flag — a
    // recently-active batch that exhausts the retry budget in queue.requeue()
    // is dead-lettered same as an immediate one, and both differ from a
    // channel-removed drop or a heartbeat call with no batch at all. Each
    // branch below records what actually happened; only the hard-timeout
    // match arm in the death_message construction reads it.
    let mut hard_timeout_fate_suffix: Option<&'static str> = None;

    let explicit_retry_required = managed_terminal_failure_requires_explicit_retry(
        managed_identity,
        &result.source,
        &result.outcome,
    );

    // Requeue BEFORE mark_complete: requeue() sets retry_after with a future
    // deadline, and mark_complete() checks for it to decide whether to preserve
    // retry_counts. If mark_complete runs first, retry_counts is cleared and
    // every retry starts at attempt 1 — defeating exponential backoff and
    // dead-letter protection.
    if explicit_retry_required {
        if let Some(batch) = result.batch.take() {
            tracing::warn!(
                channel_id = %batch.channel_id,
                events = batch.events.len(),
                "dropping terminally failed managed batch; explicit owner retry required"
            );
            if matches!(
                result.outcome,
                PromptOutcome::Timeout(TimeoutKind::Hard { .. })
            ) {
                hard_timeout_fate_suffix = Some(" — not requeued; explicit owner retry required");
            }
        }
    } else if let Some(batch) = result.batch.take() {
        // Don't requeue batches for channels the agent was removed from —
        // those events are stale and should be silently dropped.
        if !removed_channels.contains(&batch.channel_id) {
            if matches!(
                result.outcome,
                PromptOutcome::Cancelled | PromptOutcome::CancelDrainTimeout(_)
            ) {
                // Cancel re-prompt: store as cancelled events so flush_next()
                // merges them into the next FlushBatch.cancelled_events,
                // enabling the annotated merged-prompt format. The batch's
                // cancel_reason (set by the pool task per the control signal)
                // selects steer vs interrupt framing. It is always set on this
                // path; if somehow unset, fall back to the gentler Steer framing
                // — consistent with MergeFraming::for_reason(None) and the
                // system default — rather than telling the agent to supersede.
                //
                // CancelDrainTimeout shares this path with Cancelled: a failed
                // 5s drain after a control-signal cancel is a cleanup-deadline
                // problem, not the deterministic hard-cap death below — the
                // original batch must survive with no retry/dead-letter
                // accounting, same as a clean cancel.
                let reason = batch.cancel_reason.unwrap_or(CancelReason::Steer);
                queue.requeue_as_cancelled(batch, reason);
            } else if matches!(
                result.outcome,
                PromptOutcome::Timeout(TimeoutKind::Hard {
                    recently_active: false
                })
            ) {
                tracing::error!(
                    channel_id = %batch.channel_id,
                    events = batch.events.len(),
                    "dead-lettering batch after hard-cap timeout (no recent activity) — discarding {} events",
                    batch.events.len(),
                );
                let content = format!(
                    "⚠️ I couldn't process the last request (the turn exceeded the maximum duration ({}s)). Please re-send if it's still needed.",
                    config.max_turn_duration_secs
                );
                spawn_failure_notice(rest_client, &batch, content);
                hard_timeout_fate_suffix = Some(" — dead-lettered (no recent activity)");
            } else if matches!(
                result.outcome,
                PromptOutcome::Timeout(TimeoutKind::Hard {
                    recently_active: true
                })
            ) {
                tracing::warn!(
                    channel_id = %batch.channel_id,
                    events = batch.events.len(),
                    "hard-cap timeout with recent activity — requeueing for retry"
                );
                if let Some(dead) = queue.requeue(batch) {
                    let content = format!(
                        "⚠️ I couldn't process the last request after multiple retries (the turn exceeded the maximum duration ({}s)). Please re-send if it's still needed.",
                        config.max_turn_duration_secs
                    );
                    spawn_failure_notice(rest_client, &dead, content);
                    hard_timeout_fate_suffix = Some(" — dead-lettered (retry budget exhausted)");
                } else {
                    hard_timeout_fate_suffix = Some(" — requeued for retry (recently active)");
                }
            } else if let Some(dead) = queue.requeue(batch) {
                let reason = match &result.outcome {
                    PromptOutcome::Timeout(TimeoutKind::Idle) => "the turn timed out".to_string(),
                    PromptOutcome::Timeout(TimeoutKind::Hard { .. }) => {
                        "the turn exceeded the maximum duration".to_string()
                    }
                    PromptOutcome::AgentExited => "the agent process exited".to_string(),
                    PromptOutcome::Error(e) => format!("{e}"),
                    _ => "repeated failures".to_string(),
                };
                let content = format!(
                    "⚠️ I couldn't process the last request after multiple retries ({reason}). Please re-send if it's still needed."
                );
                spawn_failure_notice(rest_client, &dead, content);
            }
        } else {
            tracing::debug!(
                channel_id = %batch.channel_id,
                events = batch.events.len(),
                "dropping failed batch for removed channel"
            );
            hard_timeout_fate_suffix = Some(" — batch dropped (channel removed)");
        }
    }

    match &result.source {
        PromptSource::Channel(ch) => queue.mark_complete(*ch),
        PromptSource::Heartbeat => *heartbeat_in_flight = false,
        PromptSource::Continuity(_) => {}
    }

    // Strip sessions for channels the agent was removed from while this
    // agent was checked out. This covers the gap where invalidate_channel_sessions
    // only touches idle agents.
    for ch in removed_channels {
        result.agent.state.invalidate_channel(ch);
    }

    let outcome_label = match &result.outcome {
        PromptOutcome::Ok(_) => "ok",
        PromptOutcome::Error(_) => "error",
        PromptOutcome::Timeout(TimeoutKind::Idle) => "idle_timeout",
        PromptOutcome::Timeout(TimeoutKind::Hard { .. }) => "hard_timeout",
        PromptOutcome::AgentExited => "exited",
        PromptOutcome::Cancelled => "cancelled",
        PromptOutcome::CancelDrainTimeout(_) => "cancel_drain_timeout",
    };
    let agent_index = result.agent.index;
    // Capture the spawn-time configured model and our PID before the agent is
    // moved into match arms below. `desired_model` reflects the config/persona
    // model at spawn time — it does NOT reflect `session/set_model` overrides,
    // which live in buzz-agent's session state and are what `llm: (model) …`
    // errors carry. The two can legitimately differ; `configured_model=` is
    // still valuable for identifying a stale orphan running an old model.
    let harness_configured_model = result
        .agent
        .desired_model
        .as_deref()
        .unwrap_or("<none>")
        .to_string();
    let harness_pid = std::process::id();

    let channel_id = match &result.source {
        PromptSource::Channel(ch) => Some(*ch),
        PromptSource::Heartbeat | PromptSource::Continuity(_) => None,
    };
    let turn_id = result.turn_id.clone();
    let emit_turn_error = |error_msg: &str, error_code: Option<i64>| {
        if let Some(ref observer) = observer {
            let mut payload = serde_json::json!({
                "outcome": outcome_label,
                "error": error_msg,
            });
            if let Some(code) = error_code {
                payload["code"] = serde_json::json!(code);
            }
            observer.emit(
                "turn_error",
                Some(agent_index),
                &observer::context_for(channel_id, None, Some(turn_id.clone())),
                payload,
            );
        }
    };

    match result.outcome {
        // Successful prompt — return agent to pool.
        PromptOutcome::Ok(_) => {
            tracing::debug!(
                agent = agent_index,
                outcome = outcome_label,
                "agent_returned"
            );
            pool.return_agent(result.agent);
        }
        // Fatal outcomes: the agent subprocess is dead or poisoned — respawn it.
        PromptOutcome::AgentExited | PromptOutcome::Timeout(_) => {
            tracing::warn!(
                agent = agent_index,
                outcome = outcome_label,
                configured_model = %harness_configured_model,
                pid = harness_pid,
                "agent_returned — respawning"
            );
            let death_message: String = match outcome_label {
                "exited" => "Agent process exited unexpectedly".to_string(),
                "hard_timeout" => {
                    // Neutral wording when no fate was recorded above: a
                    // heartbeat hard timeout carries no batch at all, so
                    // nothing was requeued or dead-lettered.
                    let suffix = hard_timeout_fate_suffix.unwrap_or(" (no batch to retry)");
                    format!(
                        "Agent turn exceeded the maximum duration ({}s){}",
                        config.max_turn_duration_secs, suffix
                    )
                }
                _ => "Agent session timed out due to inactivity".to_string(),
            };
            emit_turn_error(&death_message, None);

            let index = result.agent.index;
            let slot_history = &mut crash_history[index];
            if !spawn_respawn_task(
                result.agent,
                config,
                slot_history,
                respawn_tx,
                respawn_tasks,
                observer.clone(),
            ) {
                // Circuit open — slot stays empty until maintenance refill.
                if pool.live_count() == 0 && !any_respawn_in_flight(crash_history) {
                    tracing::error!("all agents dead — exiting");
                    return LoopAction::Exit;
                }
            }
        }
        // Cancel-drain expiry: a control-signal cancel (steer fallback,
        // interrupt, or explicit stop) did not drain within its bounded
        // grace window. The process is poisoned/uncertain like a hard
        // timeout — respawn it — but this is NOT the configured max-turn
        // cap, so the message must name the actual grace, not
        // `max_turn_duration_secs`. The triggering batch's fate (preserved
        // for Steer/Interrupt, dropped for explicit Cancel/Rotate or a
        // removed channel) is decided above — the message stays fate-neutral
        // since it must be true in every case.
        PromptOutcome::CancelDrainTimeout(grace) => {
            tracing::warn!(
                agent = agent_index,
                outcome = outcome_label,
                configured_model = %harness_configured_model,
                pid = harness_pid,
                grace = ?grace,
                "agent_returned — respawning (cancel-drain timeout)"
            );
            let death_message = format!(
                "Agent did not stop within {grace:?} after cancellation; the agent process is being replaced."
            );
            emit_turn_error(&death_message, None);

            let index = result.agent.index;
            let slot_history = &mut crash_history[index];
            if !spawn_respawn_task(
                result.agent,
                config,
                slot_history,
                respawn_tx,
                respawn_tasks,
                observer.clone(),
            ) {
                // Circuit open — slot stays empty until maintenance refill.
                if pool.live_count() == 0 && !any_respawn_in_flight(crash_history) {
                    tracing::error!("all agents dead — exiting");
                    return LoopAction::Exit;
                }
            }
        }
        // Errors fall into two categories:
        //
        // 1. Transport-class (Io, WriteTimeout, Timeout, Protocol): the stdio
        //    pipe may be corrupted or the agent desynchronized. These are fatal
        //    to the agent regardless of whether they occurred during session
        //    creation or an active prompt — respawn unconditionally.
        //
        // 2. Application-class (IdleTimeout, HardTimeout, Json): the pipe is
        //    intact but the prompt failed. Return the agent to the pool so it
        //    can be reused for the next event.

        // Intentional cancel — agent is healthy, return it to the pool.
        // No respawn, no retry penalty. The cancelled batch was already stored
        // via requeue_as_cancelled() above and will be merged into the next
        // FlushBatch by flush_next().
        PromptOutcome::Cancelled => {
            tracing::debug!(
                agent = agent_index,
                outcome = outcome_label,
                configured_model = %harness_configured_model,
                pid = harness_pid,
                "agent_returned (cancelled)"
            );
            pool.return_agent(result.agent);
        }
        PromptOutcome::Error(ref e) => {
            let is_transport_error = matches!(
                e,
                acp::AcpError::Io(_)
                    | acp::AcpError::WriteTimeout(_)
                    | acp::AcpError::Timeout(_)
                    | acp::AcpError::Protocol(_)
            );
            let error_code = match &e {
                acp::AcpError::AgentError { code, .. } => Some(*code),
                _ => None,
            };
            if is_transport_error {
                tracing::warn!(
                    agent = agent_index,
                    outcome = outcome_label,
                    configured_model = %harness_configured_model,
                    pid = harness_pid,
                    error = %e,
                    "transport/protocol error — respawning agent"
                );
                emit_turn_error(&e.to_string(), error_code);

                let index = result.agent.index;
                let slot_history = &mut crash_history[index];
                if !spawn_respawn_task(
                    result.agent,
                    config,
                    slot_history,
                    respawn_tx,
                    respawn_tasks,
                    observer,
                ) && pool.live_count() == 0
                    && !any_respawn_in_flight(crash_history)
                {
                    tracing::error!("all agents dead — exiting");
                    return LoopAction::Exit;
                }
            } else {
                tracing::warn!(
                    agent = agent_index,
                    outcome = outcome_label,
                    configured_model = %harness_configured_model,
                    pid = harness_pid,
                    error = %e,
                    "agent_returned (application error — pipe intact)"
                );
                emit_turn_error(&e.to_string(), error_code);
                pool.return_agent(result.agent);
            }
        }
    }
    LoopAction::Continue
}

#[allow(clippy::too_many_arguments)]
fn recover_panicked_agent(
    pool: &mut AgentPool,
    queue: &mut EventQueue,
    config: &Config,
    join_error: tokio::task::JoinError,
    heartbeat_in_flight: &mut bool,
    removed_channels: &HashSet<Uuid>,
    typing_channels: &mut HashMap<Uuid, ThreadTags>,
    crash_history: &mut [SlotCircuit],
    respawn_tx: &mpsc::Sender<RespawnResult>,
    respawn_tasks: &mut tokio::task::JoinSet<()>,
    observer: Option<observer::ObserverHandle>,
) {
    let task_id = join_error.id();
    if pool
        .task_map()
        .get(&task_id)
        .is_some_and(|meta| meta.isolated_continuity)
    {
        // The guard synchronously queued the untouched original before this
        // JoinError became ready. Keep its metadata for that result, including
        // when another completion's join-drain beats the result channel.
        tracing::debug!("isolated task stopped; original-worker return is queued");
        return;
    }
    let Some(meta) = pool.task_map_mut().remove(&task_id) else {
        if join_error.is_cancelled() {
            tracing::debug!("cancelled task {task_id:?} already returned its worker");
        } else {
            tracing::error!("panic for unknown task {task_id:?} — bug");
        }
        return;
    };
    let i = meta.agent_index;

    // Requeue BEFORE mark_complete (same rationale as handle_prompt_result).
    if let Some(batch) = meta.recoverable_batch {
        if let Some(ch) = meta.channel_id {
            if !removed_channels.contains(&ch) {
                // Dead-letter on exhaustion is logged inside requeue(); a
                // panic path has no outcome to report, so no notice here.
                let _ = queue.requeue(batch);
                tracing::warn!("requeued batch for panicked agent {i}");
            } else {
                tracing::debug!(
                    channel_id = %ch,
                    "dropping panicked batch for removed channel"
                );
            }
        }
    }

    if let Some(ch) = meta.channel_id {
        queue.mark_complete(ch);
        typing_channels.remove(&ch);
        tracing::warn!("cleared wedged in-flight channel {ch} from panicked agent {i}");
    } else {
        *heartbeat_in_flight = false;
        tracing::warn!("cleared wedged heartbeat_in_flight from panicked agent {i}");
    }

    if let Some(ref observer) = observer {
        observer.emit(
            "agent_panic",
            Some(i),
            &observer::context_for(meta.channel_id, None, Some(meta.turn_id)),
            serde_json::json!({
                "outcome": "panic",
                "error": format!("Agent task panicked: {join_error}"),
            }),
        );
    }

    // Panics count as crashes for the circuit breaker.
    // The panicked task already dropped the AcpClient, so we just need to
    // check the circuit and spawn a fresh agent in the background.
    let slot = &mut crash_history[i];

    let delay = match slot.record_crash() {
        CrashVerdict::CircuitOpen => {
            tracing::error!(agent = i, "circuit open after panic — not respawning");
            return;
        }
        CrashVerdict::HalfOpenProbe => {
            tracing::info!(agent = i, "circuit half-open — probe respawn after panic");
            Duration::ZERO
        }
        CrashVerdict::Respawn(d) => {
            tracing::info!(
                agent = i,
                delay_ms = d.as_millis(),
                "respawn backoff after panic"
            );
            d
        }
    };

    // Spawn respawn work off the main loop.
    slot.respawn_in_flight = true;
    let cmd = config.agent_command.clone();
    let args = config.agent_args.clone();
    let env = config.persona_env_vars.clone();
    let has_codex = config.has_generated_codex_config;
    let managed = config.identity.is_managed();
    let guard = RespawnGuard::new(i, respawn_tx.clone());
    respawn_tasks.spawn(async move {
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        let result = spawn_and_init(&cmd, &args, &env, has_codex, managed, i, observer).await;
        guard.send(result);
    });
}

#[allow(clippy::too_many_arguments)]
fn drain_ready_join_results(
    pool: &mut AgentPool,
    queue: &mut EventQueue,
    config: &Config,
    heartbeat_in_flight: &mut bool,
    removed_channels: &HashSet<Uuid>,
    typing_channels: &mut HashMap<Uuid, ThreadTags>,
    crash_history: &mut [SlotCircuit],
    respawn_tx: &mpsc::Sender<RespawnResult>,
    respawn_tasks: &mut tokio::task::JoinSet<()>,
    observer: Option<observer::ObserverHandle>,
) -> LoopAction {
    while let Some(Some(join_result)) = pool.join_set.join_next().now_or_never() {
        if let Err(join_error) = join_result {
            tracing::error!("agent task panicked: {join_error}");
            recover_panicked_agent(
                pool,
                queue,
                config,
                join_error,
                heartbeat_in_flight,
                removed_channels,
                typing_channels,
                crash_history,
                respawn_tx,
                respawn_tasks,
                observer.clone(),
            );
            if pool.live_count() == 0 && !any_respawn_in_flight(crash_history) {
                return LoopAction::Exit;
            }
        }
    }
    LoopAction::Continue
}

fn dispatch_heartbeat(
    pool: &mut AgentPool,
    ctx: &Arc<PromptContext>,
    heartbeat_in_flight: &mut bool,
) {
    if *heartbeat_in_flight {
        return;
    }
    let agent = match pool.try_claim(None) {
        Some(a) => a,
        None => return,
    };

    let prompt_text = ctx
        .heartbeat_prompt
        .clone()
        .unwrap_or_else(default_heartbeat_prompt);
    let result_tx = pool.result_tx();
    let ctx_clone = Arc::clone(ctx);
    let agent_index = agent.index;
    let turn_id = Uuid::new_v4().to_string();
    let task_turn_id = turn_id.clone();

    let abort_handle = pool.join_set.spawn(async move {
        pool::run_prompt_task(
            agent,
            PromptSource::Heartbeat,
            None,
            Some(prompt_text),
            ctx_clone,
            result_tx,
            None,
            task_turn_id,
        )
        .await;
    });

    pool.task_map_mut().insert(
        abort_handle.id(),
        pool::TaskMeta {
            isolated_continuity: false,
            agent_index,
            channel_id: None,
            turn_id,
            recoverable_batch: None,
            control_tx: None,
            steer_tx: None,
        },
    );
    *heartbeat_in_flight = true;
    tracing::info!(agent = agent_index, "heartbeat_fired");
}

#[cfg(test)]
mod agent_draft_prompt_tests {
    #[test]
    fn shared_base_prompt_teaches_portable_agent_drafts() {
        let prompt = include_str!("base_prompt.md");
        assert!(prompt.contains("buzz agents draft-create"));
        assert!(prompt.contains("ask for at most two things"));
        assert!(prompt.contains("what it should do day-to-day"));
        assert!(prompt.contains("owner saves it"));
        assert!(prompt.contains("Do not ask about runtime, provider, model, credentials"));
    }

    #[test]
    fn shared_base_prompt_teaches_real_newlines_for_multiline_messages() {
        let prompt = include_str!("base_prompt.md");
        assert!(prompt.contains("pass real newline bytes through stdin"));
        assert!(prompt.contains("single-quoted shell strings preserve `\\n` literally"));
        assert!(prompt.contains("buzz messages send ... --content -"));
    }

    #[test]
    fn managed_residents_use_available_tools_and_verified_outcomes() {
        let prompt = include_str!("luca_managed_prompt.md");
        let normalized = prompt.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(normalized.contains("message, ask, consult, reach out to, or bring in"));
        assert!(normalized.contains("prefer `send_agent_inbox_message` when advertised"));
        assert!(normalized.contains("Only when the send tool is not advertised"));
        assert!(
            normalized.contains("A delivered receipt proves publication, not a completed answer")
        );
        assert!(
            normalized.contains("never submit the same request again through an action mention")
        );
        assert!(normalized.contains("An `@Name` requests action in this turn"));
        assert!(normalized.contains("use its plain name without the `@`"));
        assert!(
            normalized.contains("the host starts its existing runtime for this bounded exchange")
        );
        assert!(normalized.contains("never claim delivery or a response before it arrives"));
        assert!(normalized.contains("Use only capabilities advertised in this session"));
        assert!(normalized.contains(
            "Exchange turns count messages between residents, not tool calls or work steps"
        ));
        assert!(normalized
            .contains("Do not stop after an acknowledgement or claim unavailable capabilities"));
        assert!(normalized.contains(
            "solely responsible for publishing one final signed message after a successful turn"
        ));
        for capability in [
            "polyphonic_status",
            "propose_resident",
            "propose_repository_connection",
            "propose_runtime_task",
            "read_runtime_task_result",
            "check_runtime_task_session",
            "send_agent_inbox_message",
            "read_agent_inbox",
            "read_agent_inbox_task",
            "reply_agent_inbox_task",
        ] {
            assert!(prompt.contains(capability));
        }
        assert!(!normalized.contains("They receive this conversation and answer here"));
        assert!(!normalized.contains("Do not say you cannot reach them"));
        assert!(!normalized.contains("I can't reach Vektor"));
        assert!(!normalized.contains("leave the next step to the owner"));
    }

    #[test]
    fn managed_residents_do_not_require_brain_for_requested_runtime_work() {
        let normalized = include_str!("luca_managed_prompt.md")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        for rule in [
            "Brain is an optional, owner-selected knowledge and memory layer, not a gateway",
            "Do not require a Brain connection, import, index, or grant",
            "explicitly requested work",
            "Do not silently import, index, or retain the material in Brain",
            "Declining Brain connection alone does not decline one-off work",
            "an explicit refusal to read a source still applies unless the owner changes it",
            "Respect native sandbox/approval policy",
            "not blanket machine-wide permission or permission to scan history",
            "list_runtime_task_sessions",
            "not a Brain import or a whole-history scan",
            "do not call a queue acknowledgement a completed task",
        ] {
            assert!(normalized.contains(rule), "missing access rule: {rule}");
        }
    }
}

fn dispatch_private_cognition(
    envelope: local_cognition::CognitionEnvelope,
    pool: &mut AgentPool,
    queue: &EventQueue,
    ctx: &Arc<PromptContext>,
    config: &Config,
    observer: Option<observer::ObserverHandle>,
    pending: &mut HashMap<String, tokio::sync::oneshot::Sender<local_cognition::CognitionReply>>,
) {
    let (request, reply_tx) = match envelope {
        local_cognition::CognitionEnvelope::Request { request, reply_tx } => (request, reply_tx),
        local_cognition::CognitionEnvelope::CancelInitiative { control } => {
            cancel_private_initiative(pool, pending, ctx, &control);
            return;
        }
    };
    let job_id = request.job_id().as_str().to_owned();
    let authorized = ctx.managed_final_publisher.as_ref().is_some_and(|managed| {
        request.owner_pubkey() == &managed.owner_pubkey
            && request.resident_pubkey() == &managed.resident_pubkey
            && match &request {
                luca_protocol::ResidentPrivateCognitionRequestV1::InitiativePlanning {
                    request,
                } => request.session_epoch == managed.session_epoch,
                luca_protocol::ResidentPrivateCognitionRequestV1::InitiativePursuit { request } => {
                    request.session_epoch == managed.session_epoch
                }
                _ => true,
            }
    });
    if !authorized || pending.contains_key(&job_id) {
        let _ = reply_tx.send(local_cognition::CognitionReply::Unavailable(
            "invalid_or_duplicate",
        ));
        return;
    }
    let runtime = config::normalize_agent_command_identity(&config.agent_command);
    let isolated_codex = config.identity.is_managed() && runtime == "codex-acp";
    let isolated_claude = config.identity.is_managed() && runtime == "claude-agent-acp";
    // Claude initiative is tool-free; managed Codex initiative instead routes
    // exclusively through its enforced, owned-workspace macOS lane. Never
    // infer tool-free authority from the legacy MCP/plugin overlay or denied
    // approvals. Legacy reflection/journal stays unchanged.
    if is_initiative_request(&request)
        && !initiative_runtime_scope_supported(&runtime, config.identity.is_managed())
    {
        let _ = reply_tx.send(local_cognition::CognitionReply::Unavailable(
            "tool_isolation_unsupported",
        ));
        return;
    }
    let isolated = isolated_codex || isolated_claude;
    let mut agent = match claim_private_cognition_worker(pool, queue, isolated) {
        Ok(agent) => agent,
        Err(code) => {
            let _ = reply_tx.send(local_cognition::CognitionReply::Unavailable(code));
            return;
        }
    };
    let (control_tx, control_rx) = tokio::sync::oneshot::channel::<ControlSignal>();
    let turn_id = private_cognition_turn_id(&request);
    let source = PromptSource::Continuity(Box::new(request));
    let task_turn_id = turn_id.clone();
    let result_tx = pool.result_tx();
    let ctx = Arc::clone(ctx);
    let agent_index = agent.index;
    let abort_handle = if isolated {
        let spawn = CodexContinuitySpawnSpec {
            command: config.agent_command.clone(),
            args: config.agent_args.clone(),
            extra_env: config.persona_env_vars.clone(),
            has_generated_codex_config: config.has_generated_codex_config,
            observer,
            cwd: ctx.cwd.clone(),
        };
        let binding = CodexContinuityWorkerBinding::from(&agent);
        // Construct outside the spawned future: even an abort before its first
        // poll must queue the original rather than drop its warm ACP client.
        let guard = IsolatedContinuityAgentGuard::new(
            agent,
            source.clone(),
            task_turn_id.clone(),
            result_tx,
        );
        pool.join_set.spawn(finish_isolated_continuity_task(
            guard,
            run_isolated_native_continuity_task(
                binding,
                source,
                ctx,
                control_rx,
                task_turn_id,
                spawn,
                isolated_claude,
            ),
        ))
    } else {
        agent.acp.clear_steer_rx();
        pool.join_set.spawn(async move {
            pool::run_prompt_task(
                agent,
                source,
                None,
                None,
                ctx,
                result_tx,
                Some(control_rx),
                task_turn_id,
            )
            .await;
        })
    };
    pool.task_map_mut().insert(
        abort_handle.id(),
        pool::TaskMeta {
            agent_index,
            channel_id: None,
            isolated_continuity: isolated,
            turn_id,
            recoverable_batch: None,
            control_tx: Some(control_tx),
            steer_tx: None,
        },
    );
    pending.insert(job_id, reply_tx);
}

fn cancel_private_initiative(
    pool: &mut AgentPool,
    pending: &HashMap<String, tokio::sync::oneshot::Sender<local_cognition::CognitionReply>>,
    ctx: &PromptContext,
    control: &luca_protocol::ResidentPrivateCognitionControlV1,
) {
    let luca_protocol::ResidentPrivateCognitionControlV1::CancelInitiative {
        job_id,
        resident_pubkey,
        session_epoch,
        ..
    } = control;
    if !pending.contains_key(job_id.as_str())
        || !ctx.managed_final_publisher.as_ref().is_some_and(|managed| {
            &managed.resident_pubkey == resident_pubkey && managed.session_epoch == *session_epoch
        })
    {
        return;
    }
    let turn_id = format!("initiative:{}", job_id.as_str());
    for task in pool.task_map_mut().values_mut() {
        cancel_exact_initiative_task(task, &turn_id);
    }
}

fn cancel_exact_initiative_task(task: &mut pool::TaskMeta, turn_id: &str) -> bool {
    if task.channel_id.is_some() || !task.isolated_continuity || task.turn_id != turn_id {
        return false;
    }
    task.control_tx
        .take()
        .is_some_and(|tx| tx.send(ControlSignal::Cancel).is_ok())
}

fn claim_private_cognition_worker(
    pool: &mut AgentPool,
    queue: &EventQueue,
    isolated: bool,
) -> Result<OwnedAgent, &'static str> {
    // User-visible work always wins. A separate managed native process
    // may reserve a warm worker; runtimes that prompt the claimed worker keep
    // the strict no-live-channel rule.
    if queue.pending_channels() > 0 {
        return Err("user_work_pending");
    }
    if isolated {
        pool.try_reserve_idle_worker_for_isolated_cognition()
    } else {
        pool.try_claim_idle_worker_with_no_live_channels()
    }
    .ok_or("runtime_busy")
}

fn private_cognition_turn_id(request: &luca_protocol::ResidentPrivateCognitionRequestV1) -> String {
    match request {
        luca_protocol::ResidentPrivateCognitionRequestV1::RuntimeTaskDelivery { request } => {
            if request.runtime_family=="companion_initiative" {format!("initiative:{}",request.delivery_id.as_str())} else {request.delivery_id.as_str().to_owned()}
        }
        luca_protocol::ResidentPrivateCognitionRequestV1::InitiativePlanning { request } => {
            format!("initiative:{}", request.job_id.as_str())
        }
        luca_protocol::ResidentPrivateCognitionRequestV1::InitiativePursuit { request } => {
            format!("initiative:{}", request.job_id.as_str())
        }
        _ => Uuid::new_v4().to_string(),
    }
}

fn is_initiative_request(request: &luca_protocol::ResidentPrivateCognitionRequestV1) -> bool {
    matches!(request,luca_protocol::ResidentPrivateCognitionRequestV1::RuntimeTaskDelivery {request} if request.runtime_family=="companion_initiative") || matches!(
        request,
        luca_protocol::ResidentPrivateCognitionRequestV1::InitiativePlanning { .. }
            | luca_protocol::ResidentPrivateCognitionRequestV1::InitiativePursuit { .. }
    )
}

fn initiative_runtime_scope_supported(runtime: &str, managed: bool) -> bool {
    managed
        && (runtime == "claude-agent-acp"
            || (cfg!(target_os = "macos") && runtime == "codex-acp"))
}

/// The disposable native ACP process used for a managed resident's private
/// continuity turn. The claimed resident worker is never given the turn, so
/// its public-session state, model binding, and native tools remain untouched.
#[derive(Clone)]
struct CodexContinuitySpawnSpec {
    command: String,
    args: Vec<String>,
    extra_env: Vec<(String, String)>,
    has_generated_codex_config: bool,
    observer: Option<observer::ObserverHandle>,
    cwd: String,
}

struct CodexContinuityWorkerBinding {
    index: usize,
    desired_model: Option<String>,
    desired_permission_mode: Option<config::PermissionMode>,
    model_overridden: bool,
}

impl From<&OwnedAgent> for CodexContinuityWorkerBinding {
    fn from(agent: &OwnedAgent) -> Self {
        Self {
            index: agent.index,
            desired_model: agent.desired_model.clone(),
            desired_permission_mode: agent.desired_permission_mode,
            model_overridden: agent.model_overridden,
        }
    }
}

fn isolated_continuity_failure() -> PromptOutcome {
    // Temporary transport health says nothing about the reserved warm worker.
    // Keep failure truthful and body-free without triggering its respawn.
    PromptOutcome::Error(AcpError::AgentError {
        code: -32603,
        message: "isolated private cognition failed".to_owned(),
    })
}

struct IsolatedContinuityAgentGuard {
    original: Option<OwnedAgent>,
    source: PromptSource,
    turn_id: String,
    result_tx: mpsc::UnboundedSender<PromptResult>,
}

impl IsolatedContinuityAgentGuard {
    fn new(
        original: OwnedAgent,
        source: PromptSource,
        turn_id: String,
        result_tx: mpsc::UnboundedSender<PromptResult>,
    ) -> Self {
        Self {
            original: Some(original),
            source,
            turn_id,
            result_tx,
        }
    }

    fn complete(mut self, outcome: PromptOutcome, private_output: Option<String>) {
        let healthy_original_outcome = match outcome {
            PromptOutcome::Ok(reason) => PromptOutcome::Ok(reason),
            PromptOutcome::Cancelled => PromptOutcome::Cancelled,
            _ => isolated_continuity_failure(),
        };
        let private_output = if matches!(healthy_original_outcome, PromptOutcome::Ok(_)) {
            private_output
        } else {
            None
        };
        self.send(healthy_original_outcome, private_output);
    }

    fn send(&mut self, outcome: PromptOutcome, private_output: Option<String>) {
        if let Some(agent) = self.original.take() {
            let _ = self.result_tx.send(PromptResult {
                agent,
                source: self.source.clone(),
                turn_id: self.turn_id.clone(),
                outcome,
                private_output,
                batch: None,
            });
        }
    }
}

impl Drop for IsolatedContinuityAgentGuard {
    fn drop(&mut self) {
        self.send(isolated_continuity_failure(), None);
    }
}

async fn finish_isolated_continuity_task(
    guard: IsolatedContinuityAgentGuard,
    core: impl std::future::Future<Output = (PromptOutcome, Option<String>)>,
) {
    let (outcome, output) = match std::panic::AssertUnwindSafe(core).catch_unwind().await {
        Ok(result) => result,
        Err(_) => (isolated_continuity_failure(), None),
    };
    guard.complete(outcome, output);
}

enum IsolatedContinuitySetupError {
    Cancelled,
    Failed,
}

async fn cancellable_continuity_setup<T>(
    setup: impl std::future::Future<Output = Result<T, String>>,
    control_rx: &mut tokio::sync::oneshot::Receiver<ControlSignal>,
) -> Result<T, IsolatedContinuitySetupError> {
    tokio::select! {
        biased;
        _ = control_rx => Err(IsolatedContinuitySetupError::Cancelled),
        result = setup => result.map_err(|_| IsolatedContinuitySetupError::Failed),
    }
}

async fn run_isolated_native_continuity_task(
    binding: CodexContinuityWorkerBinding,
    source: PromptSource,
    ctx: Arc<PromptContext>,
    mut control_rx: tokio::sync::oneshot::Receiver<ControlSignal>,
    turn_id: String,
    spawn: CodexContinuitySpawnSpec,
    isolated_claude: bool,
) -> (PromptOutcome, Option<String>) {
    if let PromptSource::Continuity(request) = &source {
        if let luca_protocol::ResidentPrivateCognitionRequestV1::RuntimeTaskDelivery { request } =
            request.as_ref()
        {
            let now_unix_ms =
                u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(u64::MAX);
            match request.fixed_draft(now_unix_ms) {
                Ok(Some(draft)) => {
                    if !matches!(
                        control_rx.try_recv(),
                        Err(tokio::sync::oneshot::error::TryRecvError::Empty)
                    ) {
                        return (PromptOutcome::Cancelled, None);
                    }
                    return (PromptOutcome::Ok(acp::StopReason::EndTurn), Some(draft));
                }
                Err(_) => return (isolated_continuity_failure(), None),
                Ok(None) => {}
            }
        }
    }
    if isolated_claude {
        run_isolated_claude_continuity_task(binding, source, ctx, control_rx, turn_id, spawn).await
    } else {
        run_isolated_codex_continuity_task(binding, source, ctx, control_rx, turn_id, spawn).await
    }
}

async fn run_isolated_claude_continuity_task(
    binding: CodexContinuityWorkerBinding,
    source: PromptSource,
    ctx: Arc<PromptContext>,
    mut control_rx: tokio::sync::oneshot::Receiver<ControlSignal>,
    turn_id: String,
    spawn: CodexContinuitySpawnSpec,
) -> (PromptOutcome, Option<String>) {
    let temporary_agent =
        match spawn_isolated_claude_continuity_agent(&spawn, &binding, &mut control_rx).await {
            Ok(agent) => agent,
            Err(IsolatedContinuitySetupError::Cancelled) => {
                return (PromptOutcome::Cancelled, None)
            }
            Err(IsolatedContinuitySetupError::Failed) => {
                return (isolated_continuity_failure(), None)
            }
        };
    // A fresh private worker has no public sessions. Existing session creation
    // enforces tools:[], strictMcpConfig, settingSources:[] and exact model.
    let (temporary_result_tx, mut temporary_result_rx) = mpsc::unbounded_channel();
    pool::run_prompt_task(
        temporary_agent,
        source,
        None,
        None,
        ctx,
        temporary_result_tx,
        Some(control_rx),
        turn_id,
    )
    .await;
    let Some(mut result) = temporary_result_rx.recv().await else {
        return (isolated_continuity_failure(), None);
    };
    result.agent.acp.shutdown().await;
    (result.outcome, result.private_output)
}

async fn spawn_isolated_claude_continuity_agent(
    spawn: &CodexContinuitySpawnSpec,
    binding: &CodexContinuityWorkerBinding,
    control_rx: &mut tokio::sync::oneshot::Receiver<ControlSignal>,
) -> Result<OwnedAgent, IsolatedContinuitySetupError> {
    let mut acp = cancellable_continuity_setup(
        async {
            AcpClient::spawn_managed(
                &spawn.command,
                &spawn.args,
                &spawn.extra_env,
                spawn.has_generated_codex_config,
            )
            .await
            .map_err(|_| "isolated Claude continuity spawn failed".to_owned())
        },
        control_rx,
    )
    .await?;
    acp.set_observer(spawn.observer.clone(), binding.index);
    let init = match cancellable_continuity_setup(
        async {
            acp.initialize()
                .await
                .map_err(|_| "isolated Claude continuity initialize failed".to_owned())
        },
        control_rx,
    )
    .await
    {
        Ok(init) => init,
        Err(error) => {
            acp.shutdown().await;
            return Err(error);
        }
    };
    let agent_name = normalized_agent_name(&init);
    if !matches!(
        agent_name.as_str(),
        "claude-agent-acp" | "@agentclientprotocol/claude-agent-acp"
    ) {
        acp.shutdown().await;
        return Err(IsolatedContinuitySetupError::Failed);
    }
    Ok(OwnedAgent {
        index: binding.index,
        acp,
        state: SessionState::default(),
        model_capabilities: None,
        desired_model: binding.desired_model.clone(),
        desired_permission_mode: binding.desired_permission_mode,
        model_overridden: binding.model_overridden,
        agent_name,
        goose_system_prompt_supported: None,
        protocol_version: init["protocolVersion"].as_u64().unwrap_or(1) as u32,
        additional_directories_supported: supports_additional_directories(&init),
    })
}

async fn run_isolated_codex_continuity_task(
    binding: CodexContinuityWorkerBinding,
    source: PromptSource,
    ctx: Arc<PromptContext>,
    mut control_rx: tokio::sync::oneshot::Receiver<ControlSignal>,
    turn_id: String,
    spawn: CodexContinuitySpawnSpec,
) -> (PromptOutcome, Option<String>) {
    if scoped_codex_initiative::is_scoped_request(&source) {
        return scoped_codex_initiative::run(&spawn, &binding, &source, &ctx, &mut control_rx).await;
    }
    let native_tools = match discover_codex_native_tools(&spawn, &mut control_rx).await {
        Ok(tools) => tools,
        Err(IsolatedContinuitySetupError::Cancelled) => return (PromptOutcome::Cancelled, None),
        Err(IsolatedContinuitySetupError::Failed) => return (isolated_continuity_failure(), None),
    };
    tracing::info!(
        mcp_server_count = native_tools.mcp_servers.len(),
        plugin_count = native_tools.plugins.len(),
        "starting isolated Codex continuity"
    );
    let policy = match continuity_runtime_policy::private_continuity_runtime_policy(
        continuity_runtime_policy::ContinuityRuntimeAdapter {
            package: "@agentclientprotocol/codex-acp",
            version: "installed",
        },
        None,
        &native_tools.mcp_servers,
    ) {
        Ok(policy) => policy,
        Err(_) => return (isolated_continuity_failure(), None),
    };
    let overlay = continuity_runtime_policy::codex_disabled_tool_overlay(
        &native_tools.mcp_servers,
        &native_tools.plugins,
    )
    .or(policy.codex_config_overlay)
    .unwrap_or_else(|| serde_json::json!({}));
    let temporary_agent =
        match spawn_isolated_codex_continuity_agent(&spawn, &binding, &overlay, &mut control_rx)
            .await
        {
            Ok(agent) => agent,
            Err(IsolatedContinuitySetupError::Cancelled) => {
                return (PromptOutcome::Cancelled, None);
            }
            Err(IsolatedContinuitySetupError::Failed) => {
                return (isolated_continuity_failure(), None);
            }
        };

    let (temporary_result_tx, mut temporary_result_rx) = mpsc::unbounded_channel();
    pool::run_prompt_task(
        temporary_agent,
        source,
        None,
        None,
        ctx,
        temporary_result_tx,
        Some(control_rx),
        turn_id.clone(),
    )
    .await;
    let Some(mut temporary_result) = temporary_result_rx.recv().await else {
        return (isolated_continuity_failure(), None);
    };
    temporary_result.agent.acp.shutdown().await;
    tracing::info!(
        mcp_server_count = native_tools.mcp_servers.len(),
        plugin_count = native_tools.plugins.len(),
        "completed isolated Codex continuity"
    );
    (temporary_result.outcome, temporary_result.private_output)
}

async fn spawn_isolated_codex_continuity_agent(
    spawn: &CodexContinuitySpawnSpec,
    binding: &CodexContinuityWorkerBinding,
    overlay: &serde_json::Value,
    control_rx: &mut tokio::sync::oneshot::Receiver<ControlSignal>,
) -> Result<OwnedAgent, IsolatedContinuitySetupError> {
    // The spawn future does not suspend after creating the owned child. Keep
    // initialization outside that future so cancellation can explicitly reap
    // the temporary process rather than relying on AcpClient's best-effort Drop.
    let mut acp = cancellable_continuity_setup(
        async {
            AcpClient::spawn_managed_with_final_codex_overlay(
                &spawn.command,
                &spawn.args,
                &spawn.extra_env,
                spawn.has_generated_codex_config,
                overlay,
            )
            .await
            .map_err(|_| "isolated Codex continuity spawn failed".to_owned())
        },
        control_rx,
    )
    .await?;
    acp.set_observer(spawn.observer.clone(), binding.index);
    let init = match cancellable_continuity_setup(
        async {
            acp.initialize()
                .await
                .map_err(|_| "isolated Codex continuity initialize failed".to_owned())
        },
        control_rx,
    )
    .await
    {
        Ok(init) => init,
        Err(error) => {
            acp.shutdown().await;
            return Err(error);
        }
    };
    Ok(OwnedAgent {
        index: binding.index,
        acp,
        state: SessionState::default(),
        model_capabilities: None,
        desired_model: binding.desired_model.clone(),
        desired_permission_mode: binding.desired_permission_mode,
        model_overridden: binding.model_overridden,
        agent_name: normalized_agent_name(&init),
        goose_system_prompt_supported: None,
        protocol_version: init["protocolVersion"].as_u64().unwrap_or(1) as u32,
        additional_directories_supported: supports_additional_directories(&init),
    })
}

struct CodexNativeTools {
    mcp_servers: Vec<String>,
    plugins: Vec<String>,
}

// Discovery is the one setup stage not owned by AcpClient. Its exact process
// group must also be stopped when preemption, task abort, or unwind drops it.
struct CodexDiscoveryProcessGuard {
    pid: Option<u32>,
}

impl CodexDiscoveryProcessGuard {
    fn stop(&mut self) {
        if let Some(pid) = self.pid.take() {
            #[cfg(unix)]
            let _ = acp::kill_process_group(pid);
            #[cfg(not(unix))]
            let _ = pid;
        }
    }
}

impl Drop for CodexDiscoveryProcessGuard {
    fn drop(&mut self) {
        self.stop();
    }
}

async fn discover_codex_native_tools(
    spawn: &CodexContinuitySpawnSpec,
    control_rx: &mut tokio::sync::oneshot::Receiver<ControlSignal>,
) -> Result<CodexNativeTools, IsolatedContinuitySetupError> {
    if !spawn.has_generated_codex_config {
        return Err(IsolatedContinuitySetupError::Failed);
    }
    let parent_config = std::env::var("CODEX_CONFIG").ok();
    let config = acp::build_codex_config_env(
        &spawn.extra_env,
        parent_config.as_deref(),
        spawn.has_generated_codex_config,
    )
    .map_err(|_| IsolatedContinuitySetupError::Failed)?
    .ok_or(IsolatedContinuitySetupError::Failed)?;
    let generated = serde_json::from_str::<serde_json::Value>(&config)
        .map_err(|_| IsolatedContinuitySetupError::Failed)?;
    let names_for = |value: &serde_json::Value, key: &str| {
        value
            .get(key)
            .and_then(serde_json::Value::as_object)
            .map(|entries| entries.keys().cloned().collect::<Vec<_>>())
            .unwrap_or_default()
    };
    let generated_mcp_servers = names_for(&generated, "mcp_servers");
    let generated_plugins = names_for(&generated, "plugins");
    use std::process::Stdio;
    use tokio::io::BufReader;
    let mut command = tokio::process::Command::new(&spawn.command);
    command
        .args(&spawn.args)
        .args(["cli", "app-server"])
        .current_dir(&spawn.cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .env("CODEX_CONFIG", config);
    #[cfg(unix)]
    command.process_group(0);
    // Match the adapter's native executable/provider environment for discovery.
    // Scrub after injection so persona values cannot restore broker credentials.
    for (key, value) in &spawn.extra_env {
        if key != "CODEX_CONFIG" && std::env::var_os(key).is_none() {
            command.env(key, value);
        }
    }
    acp::scrub_luca_descendant_environment(&mut command, true);
    let mut child = cancellable_continuity_setup(
        async {
            command
                .spawn()
                .map_err(|_| "Codex MCP discovery spawn failed".to_owned())
        },
        control_rx,
    )
    .await?;
    let mut process_guard = CodexDiscoveryProcessGuard { pid: child.id() };
    const MAX_DISCOVERY_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
    let result = cancellable_continuity_setup(
        async {
            tokio::time::timeout(Duration::from_secs(10), async {
                let mut stdin = child
                    .stdin
                    .take()
                    .ok_or_else(|| "Codex config discovery has no stdin".to_owned())?;
                let stdout = child
                    .stdout
                    .take()
                    .ok_or_else(|| "Codex config discovery has no stdout".to_owned())?;
                let mut reader = BufReader::new(stdout);
                write_app_server_request(
            &mut stdin,
            1,
            "initialize",
            serde_json::json!({
                "clientInfo": { "name": "luca-continuity", "title": "Luca", "version": "1" },
                "capabilities": null,
            }),
        )
        .await?;
                let mut remaining = MAX_DISCOVERY_OUTPUT_BYTES;
                read_app_server_response(&mut reader, 1, &mut remaining).await?;
                write_app_server_request(
                    &mut stdin,
                    2,
                    "config/read",
                    serde_json::json!({ "includeLayers": false, "cwd": spawn.cwd }),
                )
                .await?;
                let config_read = read_app_server_response(&mut reader, 2, &mut remaining).await?;
                drop(stdin);
                let status = child
                    .wait()
                    .await
                    .map_err(|error| format!("Codex config discovery wait failed: {error}"))?;
                Ok((status, config_read))
            })
            .await
            .map_err(|_| "Codex MCP discovery timed out".to_owned())?
        },
        control_rx,
    )
    .await;
    let (status, output) = match result {
        Ok(result) => {
            process_guard.pid = None;
            result
        }
        Err(error) => {
            process_guard.stop();
            #[cfg(not(unix))]
            let _ = child.start_kill();
            if !matches!(
                tokio::time::timeout(Duration::from_secs(5), child.wait()).await,
                Ok(Ok(_))
            ) {
                tracing::warn!("isolated Codex discovery cleanup did not finish within its bound");
            }
            return Err(error);
        }
    };
    if !status.success() {
        return Err(IsolatedContinuitySetupError::Failed);
    }
    let config = output
        .pointer("/config")
        .ok_or(IsolatedContinuitySetupError::Failed)?;
    let merged_names = |key: &str, generated: Vec<String>| {
        let mut names = names_for(config, key);
        names.extend(generated);
        names.sort();
        names.dedup();
        names
    };
    Ok(CodexNativeTools {
        mcp_servers: merged_names("mcp_servers", generated_mcp_servers),
        plugins: merged_names("plugins", generated_plugins),
    })
}

async fn write_app_server_request(
    stdin: &mut tokio::process::ChildStdin,
    id: u32,
    method: &str,
    params: serde_json::Value,
) -> Result<(), String> {
    let request = serde_json::json!({ "id": id, "method": method, "params": params });
    let mut line = serde_json::to_vec(&request)
        .map_err(|error| format!("Codex config discovery request failed: {error}"))?;
    line.push(b'\n');
    stdin
        .write_all(&line)
        .await
        .map_err(|error| format!("Codex config discovery write failed: {error}"))?;
    stdin
        .flush()
        .await
        .map_err(|error| format!("Codex config discovery flush failed: {error}"))
}

async fn read_app_server_response(
    reader: &mut tokio::io::BufReader<tokio::process::ChildStdout>,
    id: u32,
    remaining: &mut usize,
) -> Result<serde_json::Value, String> {
    loop {
        let mut line = Vec::new();
        let bytes = reader
            .take((*remaining as u64).saturating_add(1))
            .read_until(b'\n', &mut line)
            .await
            .map_err(|error| format!("Codex config discovery read failed: {error}"))?;
        if bytes == 0 {
            return Err("Codex config discovery ended before response".into());
        }
        if bytes > *remaining {
            return Err("Codex config discovery response exceeded limit".into());
        }
        *remaining -= bytes;
        let response: serde_json::Value = serde_json::from_slice(&line)
            .map_err(|_| "Codex config discovery returned invalid JSON".to_owned())?;
        if response.get("id").and_then(serde_json::Value::as_u64) == Some(id as u64) {
            if response.get("error").is_some() {
                return Err("Codex config discovery request failed".into());
            }
            return response
                .get("result")
                .cloned()
                .ok_or_else(|| "Codex config discovery response has no result".to_owned());
        }
    }
}

async fn resolve_private_cognition_result(
    pending: &mut HashMap<String, tokio::sync::oneshot::Sender<local_cognition::CognitionReply>>,
    result: &mut PromptResult,
    context: Option<&luca_final_publisher::ManagedFinalPublisherContext>,
) {
    let PromptSource::Continuity(request) = &result.source else {
        return;
    };
    let Some(reply_tx) = pending.remove(request.job_id().as_str()) else {
        return;
    };
    if let luca_protocol::ResidentPrivateCognitionRequestV1::RuntimeTaskDelivery { request } =
        request.as_ref()
    {
        let reply = resolve_runtime_task_delivery(
            request,
            &result.turn_id,
            result.private_output.take(),
            matches!(result.outcome, PromptOutcome::Ok(acp::StopReason::EndTurn)),
            context,
        )
        .await;
        let _ = reply_tx.send(reply);
        return;
    }
    if let luca_protocol::ResidentPrivateCognitionRequestV1::InitiativePlanning { request } =
        request.as_ref()
    {
        let now = u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(u64::MAX);
        let reply = parse_initiative_planning_result(
            request,
            result.private_output.take(),
            matches!(result.outcome, PromptOutcome::Ok(acp::StopReason::EndTurn)),
            now,
        )
        .map(|result| local_cognition::CognitionReply::Completed(Box::new(result)))
        .unwrap_or(local_cognition::CognitionReply::Unavailable(
            "invalid_result",
        ));
        let _ = reply_tx.send(reply);
        return;
    }
    if let luca_protocol::ResidentPrivateCognitionRequestV1::InitiativePursuit { request } =
        request.as_ref()
    {
        let now = u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(u64::MAX);
        let reply = parse_initiative_pursuit_result(
            request,
            result.private_output.take(),
            matches!(result.outcome, PromptOutcome::Ok(acp::StopReason::EndTurn)),
            now,
        )
        .map(|result| local_cognition::CognitionReply::Completed(Box::new(result)))
        .unwrap_or(local_cognition::CognitionReply::Unavailable(
            "invalid_result",
        ));
        let _ = reply_tx.send(reply);
        return;
    }
    let reply = if matches!(result.outcome, PromptOutcome::Ok(_)) {
        result
            .private_output
            .take()
            .filter(|output| output.len() <= request.max_result_bytes().get() as usize)
            .and_then(|output| match request.as_ref() {
                luca_protocol::ResidentPrivateCognitionRequestV1::Metabolism { request: _ } => {
                    serde_json::from_str::<luca_protocol::LocalContinuityCognitionResultV1>(&output)
                        .ok()
                        .map(
                            |result| luca_protocol::ResidentPrivateCognitionResultV1::Metabolism {
                                result,
                            },
                        )
                }
                luca_protocol::ResidentPrivateCognitionRequestV1::Journal { request: _ } => {
                    serde_json::from_str::<luca_protocol::CreateResidentJournalPageResultV1>(
                        &output,
                    )
                    .ok()
                    .map(|result| {
                        luca_protocol::ResidentPrivateCognitionResultV1::Journal { result }
                    })
                }
                luca_protocol::ResidentPrivateCognitionRequestV1::RuntimeTaskDelivery {
                    ..
                } => None,
                luca_protocol::ResidentPrivateCognitionRequestV1::InitiativePlanning { .. } => None,
                luca_protocol::ResidentPrivateCognitionRequestV1::InitiativePursuit { .. } => None,
            })
            .filter(|parsed| {
                parsed.validate_against(request).is_ok()
                    && luca_protocol::canonicalize(parsed)
                        .is_ok_and(|bytes| bytes.len() <= request.max_result_bytes().get() as usize)
            })
            .map(|result| local_cognition::CognitionReply::Completed(Box::new(result)))
            .unwrap_or(local_cognition::CognitionReply::Unavailable(
                "invalid_result",
            ))
    } else {
        local_cognition::CognitionReply::Unavailable("runtime_failed")
    };
    let _ = reply_tx.send(reply);
}

fn parse_initiative_planning_result(
    request: &luca_protocol::InitiativePlanningRequestV1,
    output: Option<String>,
    completed: bool,
    now_unix_ms: u64,
) -> Option<luca_protocol::ResidentPrivateCognitionResultV1> {
    if !completed {
        return None;
    }
    let output = output.filter(|output| output.len() <= request.max_result_bytes.get() as usize)?;
    let result: luca_protocol::InitiativePlanningResultV1 = serde_json::from_str(&output).ok()?;
    result.validate_against_at(request, now_unix_ms).ok()?;
    let envelope = luca_protocol::ResidentPrivateCognitionResultV1::InitiativePlanning { result };
    luca_protocol::canonicalize(&envelope)
        .ok()
        .filter(|bytes| bytes.len() <= request.max_result_bytes.get() as usize)?;
    Some(envelope)
}

fn parse_initiative_pursuit_result(
    request: &luca_protocol::InitiativePursuitRequestV1,
    output: Option<String>,
    completed: bool,
    now_unix_ms: u64,
) -> Option<luca_protocol::ResidentPrivateCognitionResultV1> {
    if !completed {
        return None;
    }
    let output = output.filter(|output| output.len() <= request.max_result_bytes.get() as usize)?;
    let result: luca_protocol::InitiativePursuitResultV1 = serde_json::from_str(&output).ok()?;
    result.validate_against_at(request, now_unix_ms).ok()?;
    let envelope = luca_protocol::ResidentPrivateCognitionResultV1::InitiativePursuit { result };
    luca_protocol::canonicalize(&envelope)
        .ok()
        .filter(|bytes| bytes.len() <= request.max_result_bytes.get() as usize)?;
    Some(envelope)
}

#[cfg(test)]
mod initiative_pursuit_result_tests {
    use super::*;
    use crate::pool::initiative_pursuit_tests::{request, result};

    #[test]
    fn authorship_requires_end_turn_current_correlation_and_original_deadline() {
        let request = request();
        let valid = result(&request);
        let now = crate::pool::initiative_planning_tests::admitted_ms();
        let output = serde_json::to_string(&valid).expect("private authored result");
        assert!(
            parse_initiative_pursuit_result(&request, Some(output.clone()), true, now).is_some()
        );
        assert!(
            parse_initiative_pursuit_result(&request, Some(output.clone()), false, now).is_none()
        );
        assert!(parse_initiative_pursuit_result(
            &request,
            Some(output),
            true,
            request.deadline_unix_ms.get()
        )
        .is_none());
        let mut stale = valid;
        stale.binding_ref = luca_protocol::Sha256Ref::parse(format!("sha256:{}", "d".repeat(64)))
            .expect("other binding");
        assert!(parse_initiative_pursuit_result(
            &request,
            Some(serde_json::to_string(&stale).expect("stale wire")),
            true,
            now
        )
        .is_none());
        for runtime in ["hermes", "openclaw", "unknown"] {
            assert!(!initiative_runtime_scope_supported(runtime, true));
        }
        assert_eq!(
            initiative_runtime_scope_supported("codex-acp", true),
            cfg!(target_os = "macos")
        );
        assert!(!initiative_runtime_scope_supported("codex-acp", false));
        assert!(initiative_runtime_scope_supported(
            "claude-agent-acp",
            true
        ));
        assert!(!initiative_runtime_scope_supported(
            "claude-agent-acp",
            false
        ));
    }

    #[test]
    fn exact_initiative_cancel_never_signals_public_legacy_or_other_owned_work() {
        fn task(
            turn: &str,
            channel: Option<Uuid>,
            isolated: bool,
        ) -> (
            pool::TaskMeta,
            tokio::sync::oneshot::Receiver<ControlSignal>,
        ) {
            let (tx, rx) = tokio::sync::oneshot::channel();
            (
                pool::TaskMeta {
                    agent_index: 0,
                    channel_id: channel,
                    isolated_continuity: isolated,
                    turn_id: turn.into(),
                    recoverable_batch: None,
                    control_tx: Some(tx),
                    steer_tx: None,
                },
                rx,
            )
        }
        let exact = "initiative:pursuit:owned";
        for (turn, channel, isolated) in [
            (exact, Some(Uuid::new_v4()), true),
            ("legacy:reflection", None, true),
            ("initiative:pursuit:other", None, true),
            (exact, None, false),
        ] {
            let (mut task, mut rx) = task(turn, channel, isolated);
            assert!(!cancel_exact_initiative_task(&mut task, exact));
            assert!(matches!(
                rx.try_recv(),
                Err(tokio::sync::oneshot::error::TryRecvError::Empty)
            ));
        }
        let (mut task, mut rx) = task(exact, None, true);
        assert!(cancel_exact_initiative_task(&mut task, exact));
        assert!(matches!(rx.try_recv(), Ok(ControlSignal::Cancel)));
        assert!(!cancel_exact_initiative_task(&mut task, exact));
    }
}

#[cfg(test)]
mod initiative_planning_result_tests {
    use super::*;
    use crate::pool::initiative_planning_tests::{admitted_ms, request, result};

    #[test]
    fn no_change_returns_only_a_correlated_private_choice() {
        let request = request();
        let output = serde_json::to_string(&result(&request)).expect("private choice JSON");
        let Some(luca_protocol::ResidentPrivateCognitionResultV1::InitiativePlanning { result }) =
            parse_initiative_planning_result(&request, Some(output), true, admitted_ms() + 1)
        else {
            panic!("expected a private planning choice")
        };
        assert_eq!(
            result.decision.result,
            luca_protocol::InitiativePlanningOutcomeV1::NoChange
        );
    }

    #[test]
    fn expired_partial_or_wrong_binding_output_cannot_be_admitted() {
        let request = request();
        let output = serde_json::to_string(&result(&request)).expect("private choice JSON");
        assert!(parse_initiative_planning_result(
            &request,
            Some(output.clone()),
            false,
            admitted_ms() + 1
        )
        .is_none());
        assert!(parse_initiative_planning_result(
            &request,
            Some(output),
            true,
            request.deadline_unix_ms.get()
        )
        .is_none());
        let mut wrong = result(&request);
        wrong.session_epoch = luca_protocol::SafeU53::new(4).expect("other epoch");
        assert!(parse_initiative_planning_result(
            &request,
            Some(serde_json::to_string(&wrong).expect("wrong epoch JSON")),
            true,
            admitted_ms() + 1
        )
        .is_none());
    }
}

fn runtime_task_delivery_draft(
    request: &luca_protocol::RuntimeTaskDeliveryRequestV1,
    turn_id: &str,
    output: Option<String>,
    completed: bool,
    now_unix_ms: u64,
) -> Result<String, &'static str> {
    if !completed {
        return Err("runtime_failed");
    }
    let expected=if request.runtime_family=="companion_initiative" {format!("initiative:{}",request.delivery_id.as_str())}else{request.delivery_id.as_str().to_owned()};
    if request.validate().is_err() || turn_id != expected {
        return Err("invalid_result");
    }
    if now_unix_ms >= request.deadline_unix_ms.get() {
        return Err("deadline_expired");
    }
    output
        .filter(|draft| {
            !draft.trim().is_empty() && draft.len() <= request.max_draft_bytes.get() as usize
        })
        .ok_or("invalid_result")
}

async fn resolve_runtime_task_delivery(
    request: &luca_protocol::RuntimeTaskDeliveryRequestV1,
    turn_id: &str,
    output: Option<String>,
    completed: bool,
    context: Option<&luca_final_publisher::ManagedFinalPublisherContext>,
) -> local_cognition::CognitionReply {
    let now_unix_ms = u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(u64::MAX);
    let draft = match runtime_task_delivery_draft(request, turn_id, output, completed, now_unix_ms)
    {
        Ok(draft) => draft,
        Err(code) => return local_cognition::CognitionReply::Unavailable(code),
    };
    let Some(context) = context else {
        return local_cognition::CognitionReply::Unavailable("binding_unavailable");
    };
    let turn = match luca_final_publisher::ManagedFinalTurn::from_runtime_task_delivery(
        context, request,
    ) {
        Ok(turn) => turn,
        Err(_) => return local_cognition::CognitionReply::Unavailable("invalid_result"),
    };
    // The broker remains the only signer and relay authority. Preserve the
    // durable receipt across retries; no owner event or direct relay write is
    // fabricated here, and raw draft/provider bodies never enter the reply.
    let handoff = turn.handoff(Arc::clone(&context.broker), draft, now_unix_ms);
    let remaining = request.deadline_unix_ms.get().saturating_sub(now_unix_ms);
    let publication = match tokio::time::timeout(Duration::from_millis(remaining), handoff).await {
        Ok(Ok(publication)) => publication,
        Ok(Err(_)) => {
            return local_cognition::CognitionReply::Unavailable("publication_unavailable")
        }
        Err(_) => return local_cognition::CognitionReply::Unavailable("deadline_expired"),
    };
    let result = luca_protocol::RuntimeTaskDeliveryResultV1 {
        protocol: luca_protocol::RUNTIME_TASK_DELIVERY_PROTOCOL.to_owned(),
        delivery_id: request.delivery_id.clone(),
        task_id: request.task_id.clone(),
        result_sha256: request.result_sha256.clone(),
        publication,
    };
    if result.validate_against(request).is_err() {
        return local_cognition::CognitionReply::Unavailable("invalid_result");
    }
    local_cognition::CognitionReply::Completed(Box::new(
        luca_protocol::ResidentPrivateCognitionResultV1::RuntimeTaskDelivery { result },
    ))
}

#[cfg(test)]
mod runtime_task_delivery_tests {
    use super::*;

    pub(super) fn request() -> luca_protocol::RuntimeTaskDeliveryRequestV1 {
        serde_json::from_value(serde_json::json!({
            "protocol": luca_protocol::RUNTIME_TASK_DELIVERY_PROTOCOL,
            "delivery_id": format!("task-result:{}", "d".repeat(64)),
            "task_id": "task:fixture",
            "owner_pubkey": "a".repeat(64),
            "resident_pubkey": "b".repeat(64),
            "conversation_id": "conversation:origin",
            "binding_ref": format!("sha256:{}", "c".repeat(64)),
            "result_sha256": format!("sha256:{}", "e".repeat(64)),
            "runtime_family": "claude",
            "summary": "PRIVATE_TASK_SUMMARY",
            "result_excerpt": "PRIVATE_RESULT_REFERENCE",
            "result_total_bytes": 128,
            "result_is_excerpt": true,
            "deadline_unix_ms": luca_protocol::JSON_SAFE_INTEGER_MAX,
            "max_draft_bytes": 32,
        }))
        .expect("synthetic delivery request")
    }

    #[test]
    fn companion_return_native_turn_and_final_draft_correlate_without_changing_broker_delivery_id()
    {
        let mut request = request();
        request.runtime_family = "companion_initiative".into();
        let envelope = luca_protocol::ResidentPrivateCognitionRequestV1::RuntimeTaskDelivery {
            request: request.clone(),
        };
        let turn = private_cognition_turn_id(&envelope);
        assert_eq!(turn, format!("initiative:{}", request.delivery_id.as_str()));
        assert!(is_initiative_request(&envelope));
        assert_eq!(runtime_task_delivery_draft(&request,&turn,Some("Useful result.".into()),true,4000),Ok("Useful result.".into()));
        assert_eq!(runtime_task_delivery_draft(&request,request.delivery_id.as_str(),Some("Useful result.".into()),true,4000),Err("invalid_result"));
    }

    #[test]
    fn private_task_turn_is_exact_delivery_id_across_dispatch_and_retry() {
        let request = request();
        let envelope = luca_protocol::ResidentPrivateCognitionRequestV1::RuntimeTaskDelivery {
            request: request.clone(),
        };
        assert_eq!(
            private_cognition_turn_id(&envelope),
            request.delivery_id.as_str()
        );
        assert_eq!(
            private_cognition_turn_id(&envelope),
            envelope.job_id().as_str()
        );
    }

    #[test]
    fn draft_requires_end_turn_same_identity_deadline_and_exact_utf8_bound() {
        let request = request();
        let turn = request.delivery_id.as_str();
        assert_eq!(
            runtime_task_delivery_draft(&request, turn, Some("λ".repeat(16)), true, 4_000),
            Ok("λ".repeat(16))
        );
        for output in [None, Some("  ".into()), Some("λ".repeat(17))] {
            assert_eq!(
                runtime_task_delivery_draft(&request, turn, output, true, 4_000),
                Err("invalid_result")
            );
        }
        assert_eq!(
            runtime_task_delivery_draft(
                &request,
                "random-private-turn",
                Some("PRIVATE_DRAFT".into()),
                true,
                4_000
            ),
            Err("invalid_result")
        );
        assert_eq!(
            runtime_task_delivery_draft(&request, turn, Some("PRIVATE_DRAFT".into()), false, 4_000),
            Err("runtime_failed")
        );
        assert_eq!(
            runtime_task_delivery_draft(
                &request,
                turn,
                Some("PRIVATE_DRAFT".into()),
                true,
                request.deadline_unix_ms.get()
            ),
            Err("deadline_expired")
        );
    }

    #[tokio::test]
    async fn unavailable_signing_binding_never_returns_private_draft_or_directly_publishes() {
        let request = request();
        let reply = resolve_runtime_task_delivery(
            &request,
            request.delivery_id.as_str(),
            Some("PRIVATE_DRAFT".into()),
            true,
            None,
        )
        .await;
        assert!(matches!(
            reply,
            local_cognition::CognitionReply::Unavailable("binding_unavailable")
        ));
        let debug = format!("{reply:?}");
        assert!(!debug.contains("PRIVATE_DRAFT"));
        assert!(!debug.contains("PRIVATE_RESULT_REFERENCE"));
    }
}

fn preempt_private_cognition(pool: &mut AgentPool) {
    for task in pool.task_map_mut().values_mut() {
        if task.channel_id.is_none() {
            if let Some(control_tx) = task.control_tx.take() {
                let _ = control_tx.send(ControlSignal::Cancel);
            }
        }
    }
}

fn default_heartbeat_prompt() -> String {
    let now = chrono::Utc::now().to_rfc3339();
    format!(
        "[System: Heartbeat]\nTime: {now}\n\n\
         You have been awakened for a routine heartbeat. You have NO incoming messages or\n\
         active channel context for this turn.\n\n\
         Your tasks:\n\
         1. Run `buzz feed get --types needs_action` to check for pending workflow approvals or\n\
            high-priority requests addressed to you.\n\
         2. Run `buzz feed get --types mentions` to check for unanswered @mentions.\n\
         3. If you find actionable items, address them using the appropriate CLI commands\n\
            (e.g., `buzz workflows approve --token <UUID>`, `buzz messages send`,\n\
            `buzz messages send --reply-to <event-id>`).\n\
         4. If there are no pending actions or mentions, end your turn immediately.\n\n\
         Do not run `buzz channels list` or `buzz messages search` unless you have a specific reason.\n\
         Do not invent work — only act on items surfaced by the feed commands."
    )
}

/// Spawn a background respawn task for a crashed agent slot.
///
/// Does the circuit breaker check synchronously (non-blocking), then spawns
/// the actual shutdown + backoff + spawn_and_init work into a background task.
/// The result comes back through `respawn_tx` so the main loop stays responsive.
///
/// Returns `true` if a respawn task was spawned, `false` if the circuit is open.
fn spawn_respawn_task(
    old_agent: OwnedAgent,
    config: &Config,
    slot: &mut SlotCircuit,
    respawn_tx: &mpsc::Sender<RespawnResult>,
    respawn_tasks: &mut tokio::task::JoinSet<()>,
    observer: Option<observer::ObserverHandle>,
) -> bool {
    let index = old_agent.index;

    // Circuit breaker: record crash, decide whether to respawn.
    let delay = match slot.record_crash() {
        CrashVerdict::CircuitOpen => {
            tracing::error!(agent = index, "circuit open — not respawning");
            return false;
        }
        CrashVerdict::HalfOpenProbe => {
            tracing::info!(agent = index, "circuit half-open — probe respawn");
            Duration::ZERO
        }
        CrashVerdict::Respawn(d) => {
            tracing::info!(agent = index, delay_ms = d.as_millis(), "respawn backoff");
            d
        }
    };

    slot.respawn_in_flight = true;

    // Spawn the actual work (shutdown + sleep + spawn + init) off the main loop.
    let cmd = config.agent_command.clone();
    let args = config.agent_args.clone();
    let env = config.persona_env_vars.clone();
    let has_codex = config.has_generated_codex_config;
    let managed = config.identity.is_managed();
    let guard = RespawnGuard::new(index, respawn_tx.clone());
    respawn_tasks.spawn(async move {
        // Shutdown old agent (reap child, prevent zombie).
        let mut agent = old_agent;
        agent.acp.shutdown().await;
        drop(agent);

        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }

        let result = spawn_and_init(&cmd, &args, &env, has_codex, managed, index, observer).await;
        guard.send(result);
    });

    true
}

fn normalized_agent_name(init_result: &serde_json::Value) -> String {
    init_result
        .get("agentInfo")
        .or_else(|| init_result.get("serverInfo"))
        .and_then(|info| info.get("name"))
        .and_then(|value| value.as_str())
        .unwrap_or("unknown")
        .trim()
        .to_ascii_lowercase()
}

fn supports_additional_directories(init_result: &serde_json::Value) -> bool {
    match init_result.pointer("/agentCapabilities/sessionCapabilities/additionalDirectories") {
        // ACP represents advertised session capabilities as objects. Keep accepting
        // the earlier boolean form for adapters that have not moved yet.
        Some(serde_json::Value::Object(_)) => true,
        Some(serde_json::Value::Bool(supported)) => *supported,
        _ => false,
    }
}

// ── spawn_and_init ────────────────────────────────────────────────────────────
/// Spawn an agent subprocess and run the MCP `initialize` handshake.
///
/// Takes owned args so it can run in a background `tokio::spawn` task without
/// borrowing `Config`. All respawn/refill paths use this.
async fn spawn_and_init(
    command: &str,
    args: &[String],
    extra_env: &[(String, String)],
    has_generated_codex_config: bool,
    managed_identity: bool,
    agent_index: usize,
    observer: Option<observer::ObserverHandle>,
) -> Result<(AcpClient, u32, String, bool)> {
    let mut acp = if managed_identity {
        AcpClient::spawn_managed(command, args, extra_env, has_generated_codex_config).await
    } else {
        AcpClient::spawn(command, args, extra_env, has_generated_codex_config).await
    }
    .map_err(|e| anyhow::anyhow!("failed to spawn agent: {e}"))?;
    acp.set_observer(observer, agent_index);

    match acp.initialize().await {
        Ok(init_result) => {
            tracing::info!("agent initialized: {init_result}");
            let protocol_version = init_result["protocolVersion"].as_u64().unwrap_or(1) as u32;
            acp.observe(
                "agent_initialized",
                serde_json::json!({
                    "agentIndex": agent_index,
                    "initializeResult": init_result,
                }),
            );
            let agent_name = normalized_agent_name(&init_result);
            let additional_directories_supported = supports_additional_directories(&init_result);
            Ok((
                acp,
                protocol_version,
                agent_name,
                additional_directories_supported,
            ))
        }
        Err(e) => {
            // Explicitly shut down the spawned child to prevent zombie/leak.
            // Drop only does start_kill + try_wait (best-effort); shutdown()
            // does start_kill + bounded wait (guaranteed reap).
            acp.shutdown().await;
            Err(anyhow::anyhow!("agent initialize failed: {e}"))
        }
    }
}

async fn spawn_auth_client(agent: &AuthAgentArgs) -> Result<AcpClient, acp::AcpError> {
    let agent_args = config::normalize_agent_args(&agent.agent_command, agent.agent_args.clone());
    AcpClient::spawn(&agent.agent_command, &agent_args, &[], false).await
}

fn extract_auth_methods(init_result: &serde_json::Value) -> Vec<serde_json::Value> {
    init_result
        .get("authMethods")
        .and_then(|methods| methods.as_array())
        .cloned()
        .unwrap_or_default()
}

/// `buzz-acp auth-methods` — spawn an adapter, initialize it, print authMethods.
async fn run_auth_methods(args: AuthMethodsArgs) -> Result<()> {
    let mut client = match spawn_auth_client(&args.agent).await {
        Ok(c) => c,
        Err(e) => {
            eprintln!("error: failed to spawn agent: {e}");
            std::process::exit(1);
        }
    };

    let init_result = match tokio::time::timeout(MODELS_TIMEOUT, client.initialize()).await {
        Ok(Ok(result)) => result,
        Ok(Err(e)) => {
            client.shutdown().await;
            eprintln!("error: agent initialize failed: {e}");
            std::process::exit(1);
        }
        Err(_) => {
            client.shutdown().await;
            eprintln!("error: agent timed out ({MODELS_TIMEOUT:?})");
            std::process::exit(1);
        }
    };

    let methods = extract_auth_methods(&init_result);
    client.shutdown().await;

    if args.json {
        let output = serde_json::json!({ "methods": methods });
        println!("{}", serde_json::to_string_pretty(&output)?);
    } else if methods.is_empty() {
        println!("No auth methods advertised.");
    } else {
        for method in methods {
            let id = method
                .get("id")
                .and_then(|value| value.as_str())
                .unwrap_or("unknown");
            let name = method
                .get("name")
                .and_then(|value| value.as_str())
                .unwrap_or(id);
            println!("{id}\t{name}");
        }
    }
    Ok(())
}

/// `buzz-acp authenticate` — invoke one adapter-owned auth method.
async fn run_authenticate(args: AuthenticateArgs) -> Result<()> {
    let mut client = match spawn_auth_client(&args.agent).await {
        Ok(c) => c,
        Err(e) => {
            eprintln!("error: failed to spawn agent: {e}");
            std::process::exit(1);
        }
    };

    let init_result = match tokio::time::timeout(MODELS_TIMEOUT, client.initialize()).await {
        Ok(Ok(result)) => result,
        Ok(Err(e)) => {
            client.shutdown().await;
            eprintln!("error: agent initialize failed: {e}");
            std::process::exit(1);
        }
        Err(_) => {
            client.shutdown().await;
            eprintln!("error: agent initialize timed out ({MODELS_TIMEOUT:?})");
            std::process::exit(1);
        }
    };

    let supports_method = extract_auth_methods(&init_result)
        .iter()
        .any(|method| method.get("id").and_then(|id| id.as_str()) == Some(args.method_id.as_str()));
    if !supports_method {
        client.shutdown().await;
        eprintln!(
            "error: auth method '{}' is not advertised by this adapter",
            args.method_id
        );
        std::process::exit(1);
    }

    let result =
        tokio::time::timeout(AUTHENTICATE_TIMEOUT, client.authenticate(&args.method_id)).await;

    match result {
        Ok(Ok(_)) => {
            client.shutdown().await;
            Ok(())
        }
        Ok(Err(e)) => {
            client.shutdown().await;
            eprintln!("error: authenticate failed: {e}");
            std::process::exit(1);
        }
        Err(_) => {
            client.shutdown().await;
            eprintln!("error: authenticate timed out ({AUTHENTICATE_TIMEOUT:?})");
            std::process::exit(1);
        }
    }
}

/// Flow: spawn → initialize → session/new → print models → shutdown.
/// No relay connection, no MCP servers, no subscriptions. ~2-5s total.
async fn run_models(args: ModelsArgs) -> Result<()> {
    use acp::{extract_model_config_options, extract_model_state};

    let agent_args = config::normalize_agent_args(&args.agent.agent_command, args.agent.agent_args);
    let cwd = std::env::current_dir()
        .unwrap_or_else(|_| std::path::PathBuf::from("/"))
        .to_string_lossy()
        .to_string();

    // Spawn outside the timeout so we always own the child for cleanup.
    // `models` subcommand doesn't use persona packs — no extra env, no codex config.
    let mut client =
        match AcpClient::spawn(&args.agent.agent_command, &agent_args, &[], false).await {
            Ok(c) => c,
            Err(e) => {
                eprintln!("error: failed to spawn agent: {e}");
                std::process::exit(1);
            }
        };

    // Initialize + session/new under a timeout. Client is owned above,
    // so shutdown() runs on all paths (success, error, timeout).
    let protocol_result = tokio::time::timeout(MODELS_TIMEOUT, async {
        let init = client.initialize().await?;
        let session = client.session_new_full(&cwd, vec![], None).await?;
        Ok::<_, acp::AcpError>((init, session))
    })
    .await;

    let (init_result, session_resp) = match protocol_result {
        Ok(Ok(tuple)) => tuple,
        Ok(Err(e)) => {
            client.shutdown().await;
            eprintln!("error: agent communication failed: {e}");
            std::process::exit(1);
        }
        Err(_) => {
            client.shutdown().await;
            eprintln!("error: agent timed out ({MODELS_TIMEOUT:?})");
            std::process::exit(1);
        }
    };

    // Extract agent info from initialize response.
    // ACP spec uses "serverInfo" (MCP heritage); some agents may use "agentInfo".
    let info_obj = init_result
        .get("serverInfo")
        .or_else(|| init_result.get("agentInfo"));
    let agent_name = info_obj
        .and_then(|ai| ai.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    let agent_version = info_obj
        .and_then(|ai| ai.get("version"))
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");

    // Extract model info from session/new response.
    let config_options = extract_model_config_options(&session_resp.raw);
    let model_state = extract_model_state(&session_resp.raw);

    if args.json {
        // Structured JSON output — consumed by Phase 3 `get_agent_models`.
        let output = serde_json::json!({
            "agent": {
                "name": agent_name,
                "version": agent_version,
            },
            "stable": {
                "configOptions": config_options,
            },
            "unstable": model_state.as_ref().map(|ms| serde_json::json!({
                "currentModelId": ms.get("currentModelId"),
                "availableModels": ms.get("availableModels"),
            })),
        });
        println!("{}", serde_json::to_string_pretty(&output)?);
    } else {
        // Human-readable output.
        println!("Agent: {} v{}", agent_name, agent_version);
        println!();

        let mut has_models = false;

        if !config_options.is_empty() {
            println!("Models (stable configOptions):");
            for opt in &config_options {
                let config_id = opt.get("configId").and_then(|v| v.as_str()).unwrap_or("?");
                let display = opt
                    .get("displayName")
                    .and_then(|v| v.as_str())
                    .unwrap_or(config_id);
                println!("  {display} (configId: {config_id})");
                if let Some(options) = opt.get("options").and_then(|v| v.as_array()) {
                    for o in options {
                        let val = o.get("value").and_then(|v| v.as_str()).unwrap_or("?");
                        let name = o.get("displayName").and_then(|v| v.as_str()).unwrap_or(val);
                        println!("    - {name} (value: {val})");
                    }
                }
            }
            has_models = true;
        }

        if let Some(ref ms) = model_state {
            let current = ms
                .get("currentModelId")
                .and_then(|v| v.as_str())
                .unwrap_or("(none)");
            println!("Models (unstable SessionModelState):");
            println!("  Current: {current}");
            if let Some(available) = ms.get("availableModels").and_then(|v| v.as_array()) {
                println!("  Available:");
                for m in available {
                    let id = m.get("modelId").and_then(|v| v.as_str()).unwrap_or("?");
                    let name = m.get("name").and_then(|v| v.as_str()).unwrap_or(id);
                    let desc = m.get("description").and_then(|v| v.as_str()).unwrap_or("");
                    if desc.is_empty() {
                        println!("    - {name} (id: {id})");
                    } else {
                        println!("    - {name} (id: {id}) — {desc}");
                    }
                }
            }
            has_models = true;
        }

        if !has_models {
            println!("No model information available from this agent.");
        }
    }

    client.shutdown().await;
    Ok(())
}

/// The MCP servers alone, as the tests read them; the runner itself takes
/// them with the linked memory from `build_managed_tools`.
#[cfg(test)]
fn build_mcp_servers(config: &Config) -> Vec<McpServer> {
    build_managed_tools(config).0
}

/// A managed resident's MCP servers and, when the owner linked one, the Mnemos
/// mind it remembers with. Both come from the one inherited bootstrap frame,
/// which can be read once per process.
fn build_managed_tools(config: &Config) -> (Vec<McpServer>, Option<mnemos_link::MnemosLink>) {
    if config.identity.is_managed() {
        let inherited = managed_mcp_provider::read_inherited().unwrap_or_else(|error| {
            tracing::warn!(target: "luca::mcp", code = error.code(), "managed MCP connections unavailable; continuing without tools");
            managed_mcp_provider::Inherited::default()
        });
        let mut servers = inherited.servers;
        if let Some(browser) = browser_isolation::designated_server(&config.agent_command) {
            if !servers.iter().any(|server| server.name == browser.name) {
                servers.push(browser);
            }
        }
        if inherited.memory.is_some() {
            tracing::info!(target: "luca::mcp", "resident remembers with a linked Mnemos mind");
        }
        return (servers, inherited.memory);
    }
    (legacy_mcp_servers(config), None)
}

fn legacy_mcp_servers(config: &Config) -> Vec<McpServer> {
    if config.mcp_command.is_empty() {
        return vec![];
    }
    let Some(keys) = config.identity.legacy_keys() else {
        return vec![];
    };
    vec![McpServer {
        name: std::path::Path::new(&config.mcp_command)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("mcp")
            .to_string(),
        command: config.mcp_command.clone(),
        args: vec![],
        env: {
            let mut env = vec![
                EnvVar {
                    name: "BUZZ_RELAY_URL".into(),
                    value: config.relay_url.clone(),
                },
                EnvVar {
                    name: "BUZZ_PRIVATE_KEY".into(),
                    // bech32 encoding of a valid secret key is infallible.
                    // Panic here is correct: injecting a bogus secret would cause
                    // delayed, hard-to-diagnose agent failures downstream.
                    value: keys
                        .secret_key()
                        .to_bech32()
                        .expect("secret key bech32 encoding should never fail"),
                },
            ];
            // Forward BUZZ_AUTH_TAG (NIP-OA owner attestation credential)
            // so the MCP server can attach it to every signed event.
            if let Ok(auth_tag) = std::env::var("BUZZ_AUTH_TAG") {
                if !auth_tag.is_empty() {
                    env.push(EnvVar {
                        name: "BUZZ_AUTH_TAG".into(),
                        value: auth_tag,
                    });
                }
            }
            env
        },
    }]
}

/// The resident's shell-and-files MCP for ordinary managed conversation turns.
///
/// This is Buzz's original CLI-backed MCP, but it carries **no relay
/// credential**: not the resident's key, not the owner attestation, not the
/// owner pubkey. A managed resident publishes through the host, and reaches a
/// sibling by saying `@Name` in its reply — the house opens the exchange. The
/// first live test showed a model, given a signing key here, explore the CLI,
/// open a DM on its own, get refused by the relay's exchange gate, and route
/// around it by deleting the `@`. Capability is the guard, not prose.
///
/// The desktop opts in via the boolean `direct_mcp_enabled` toggle
/// (`BUZZ_ACP_DIRECT_MCP_ENABLED=true`); no resident private key ever crosses
/// into `buzz-acp`, and the toggle only decides whether the read-only shell
/// exists, never what it may sign.
fn build_direct_buzz_mcp_server(config: &Config) -> Option<McpServer> {
    if !config.identity.is_managed() || !config.direct_mcp_enabled || config.mcp_command.is_empty()
    {
        return None;
    }
    Some(McpServer {
        name: "buzz".into(),
        command: config.mcp_command.clone(),
        args: vec![],
        env: direct_buzz_mcp_env(&config.relay_url),
    })
}

/// The whole environment the managed shell receives: the relay URL and nothing
/// that can sign. Kept as its own function so the test below can pin the
/// invariant without standing up a managed identity.
fn direct_buzz_mcp_env(relay_url: &str) -> Vec<EnvVar> {
    vec![EnvVar {
        name: "BUZZ_RELAY_URL".into(),
        value: relay_url.to_owned(),
    }]
}

#[cfg(test)]
mod direct_buzz_mcp_tests {
    use super::*;

    /// The shell a managed resident gets must never carry a relay credential:
    /// no resident key, no owner attestation, no owner pubkey. Only the relay
    /// URL, so unauthenticated reads keep working and signed writes cannot.
    #[test]
    fn the_managed_shell_carries_no_relay_credential() {
        std::env::set_var(
            "BUZZ_AUTH_TAG",
            "present-in-the-harness-but-never-forwarded",
        );
        let env = direct_buzz_mcp_env("ws://localhost:3000");
        let names: Vec<&str> = env.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["BUZZ_RELAY_URL"],
            "only the relay URL: {names:?}"
        );
        for forbidden in [
            "BUZZ_PRIVATE_KEY",
            "BUZZ_ACP_DIRECT_PRIVATE_KEY",
            "BUZZ_ACP_DIRECT_MCP_ENABLED",
            "BUZZ_AUTH_TAG",
            "BUZZ_ACP_AGENT_OWNER",
        ] {
            assert!(
                !names.contains(&forbidden),
                "{forbidden} must not reach the shell"
            );
        }
        std::env::remove_var("BUZZ_AUTH_TAG");
    }
}

#[cfg(test)]
mod heartbeat_base_prompt_tests {
    use super::*;

    // Pins the heartbeat dispatch path (dispatch_heartbeat, ~line 2359): a
    // legacy agent WITH a base_prompt must get [Base] prepended to the
    // heartbeat user message, composed as `[Base]\n{bp}\n\n{prompt}`. This is
    // the second half of the round-2 regression (the first being initial_message).

    #[test]
    fn test_heartbeat_legacy_agent_gets_base_prepended() {
        // protocol_version 1 + Some(base_prompt): heartbeat prompt is prefixed
        // with the [Base] section exactly as the legacy session/new path would.
        let prompt = "[System: Heartbeat]\nrun feed get";
        let composed = pool::prepend_base_for_legacy(1, Some("you are a helpful agent"), prompt);
        assert_eq!(
            composed,
            "[Base]\nyou are a helpful agent\n\n[System: Heartbeat]\nrun feed get"
        );
        assert!(composed.starts_with("[Base]\nyou are a helpful agent\n\n"));
    }

    #[test]
    fn test_heartbeat_modern_agent_omits_base() {
        // protocol_version 2 gets base_prompt via session/new; the heartbeat
        // prompt is sent verbatim.
        let prompt = "[System: Heartbeat]\nrun feed get";
        let composed = pool::prepend_base_for_legacy(2, Some("you are a helpful agent"), prompt);
        assert_eq!(composed, prompt);
    }
}

#[cfg(test)]
mod owner_control_command_tests {
    use super::*;
    use nostr::{EventBuilder, Keys, Kind, Tag};

    fn make_event(kind: u32, content: &str, p_hex: Option<&str>) -> nostr::Event {
        let keys = Keys::generate();
        let tags = match p_hex {
            Some(hex) => vec![Tag::parse(["p", hex]).expect("p tag")],
            None => vec![],
        };
        EventBuilder::new(Kind::Custom(kind as u16), content)
            .tags(tags)
            .sign_with_keys(&keys)
            .unwrap()
    }

    #[test]
    fn owner_control_command_requires_kind_content_and_agent_mention() {
        let agent = "ab".repeat(32);

        let event = make_event(KIND_STREAM_MESSAGE, " !rotate ", Some(&agent));
        assert!(is_owner_control_command(
            &event,
            KIND_STREAM_MESSAGE,
            "!rotate",
            &agent
        ));

        let wrong_kind = make_event(1, "!rotate", Some(&agent));
        assert!(!is_owner_control_command(&wrong_kind, 1, "!rotate", &agent));

        let wrong_content = make_event(KIND_STREAM_MESSAGE, "!cancel", Some(&agent));
        assert!(!is_owner_control_command(
            &wrong_content,
            KIND_STREAM_MESSAGE,
            "!rotate",
            &agent
        ));

        let no_mention = make_event(KIND_STREAM_MESSAGE, "!rotate", None);
        assert!(!is_owner_control_command(
            &no_mention,
            KIND_STREAM_MESSAGE,
            "!rotate",
            &agent
        ));
    }

    #[test]
    fn mode_gate_signal_maps_handling_to_control_signal() {
        let owner = "a".repeat(64);
        let other = "b".repeat(64);

        // Queue: never signals — events wait for the turn to finish.
        assert!(mode_gate_signal(
            MultipleEventHandling::Queue,
            AuthorAdmission::Owner,
            &owner,
            Some(&owner)
        )
        .is_none());

        // Steer: always steers (eligibility already enforced upstream).
        assert!(matches!(
            mode_gate_signal(
                MultipleEventHandling::Steer,
                AuthorAdmission::Allowlisted,
                &other,
                Some(&owner)
            ),
            Some(ControlSignal::Steer)
        ));
        // Steer even when owner is unknown — gate doesn't re-check authorship.
        assert!(matches!(
            mode_gate_signal(
                MultipleEventHandling::Steer,
                AuthorAdmission::Anyone,
                &other,
                None
            ),
            Some(ControlSignal::Steer)
        ));

        // Interrupt: always interrupts for any eligible author.
        assert!(matches!(
            mode_gate_signal(
                MultipleEventHandling::Interrupt,
                AuthorAdmission::Allowlisted,
                &other,
                Some(&owner)
            ),
            Some(ControlSignal::Interrupt)
        ));

        // OwnerInterrupt: interrupts only for the owner.
        assert!(matches!(
            mode_gate_signal(
                MultipleEventHandling::OwnerInterrupt,
                AuthorAdmission::Owner,
                &owner,
                Some(&owner)
            ),
            Some(ControlSignal::Interrupt)
        ));
        assert!(
            mode_gate_signal(
                MultipleEventHandling::OwnerInterrupt,
                AuthorAdmission::Allowlisted,
                &other,
                Some(&owner)
            )
            .is_none(),
            "owner-interrupt must not fire for a non-owner author"
        );
        assert!(
            mode_gate_signal(
                MultipleEventHandling::OwnerInterrupt,
                AuthorAdmission::Owner,
                &owner,
                None
            )
            .is_none(),
            "owner-interrupt must not fire when the owner is unknown"
        );
    }

    #[test]
    fn a_sibling_queues_under_every_handling_mode_while_the_owner_still_steers() {
        let owner = "a".repeat(64);
        let sibling = "b".repeat(64);

        for handling in [
            MultipleEventHandling::Queue,
            MultipleEventHandling::Steer,
            MultipleEventHandling::Interrupt,
            MultipleEventHandling::OwnerInterrupt,
        ] {
            assert!(
                mode_gate_signal(handling, AuthorAdmission::Sibling, &sibling, Some(&owner))
                    .is_none(),
                "a sibling must never cut a turn short under {handling:?}"
            );
        }

        // The owner's own reach into an in-flight turn is untouched.
        assert!(matches!(
            mode_gate_signal(
                MultipleEventHandling::Steer,
                AuthorAdmission::Owner,
                &owner,
                Some(&owner)
            ),
            Some(ControlSignal::Steer)
        ));
        assert!(matches!(
            mode_gate_signal(
                MultipleEventHandling::Interrupt,
                AuthorAdmission::Owner,
                &owner,
                Some(&owner)
            ),
            Some(ControlSignal::Interrupt)
        ));
        assert!(matches!(
            mode_gate_signal(
                MultipleEventHandling::OwnerInterrupt,
                AuthorAdmission::Owner,
                &owner,
                Some(&owner)
            ),
            Some(ControlSignal::Interrupt)
        ));
    }

    #[tokio::test]
    async fn signal_in_flight_task_sends_rotate_once() {
        let mut pool = AgentPool::from_slots(vec![]);
        let channel_id = Uuid::new_v4();
        let other_channel_id = Uuid::new_v4();
        let (control_tx, control_rx) = tokio::sync::oneshot::channel();

        let abort_handle = pool.join_set.spawn(async {});
        pool.task_map_mut().insert(
            abort_handle.id(),
            pool::TaskMeta {
                isolated_continuity: false,
                agent_index: 0,
                channel_id: Some(channel_id),
                turn_id: "test-turn-id".to_string(),
                recoverable_batch: None,
                control_tx: Some(control_tx),
                steer_tx: None,
            },
        );

        assert!(!signal_in_flight_task(
            &mut pool,
            other_channel_id,
            ControlSignal::Rotate
        ));
        assert!(signal_in_flight_task(
            &mut pool,
            channel_id,
            ControlSignal::Rotate
        ));
        assert_eq!(control_rx.await.unwrap(), ControlSignal::Rotate);
        assert!(!signal_in_flight_task(
            &mut pool,
            channel_id,
            ControlSignal::Rotate
        ));
    }
}

#[cfg(test)]
mod owner_cache_tests {
    use super::*;

    #[test]
    fn new_with_some_caches_immediately() {
        let cache = OwnerCache::new(Some("abcd".into()));
        assert_eq!(cache.get(), Some("abcd"));
    }

    #[test]
    fn new_with_none_returns_none() {
        let cache = OwnerCache::new(None);
        assert!(cache.get().is_none());
    }

    #[test]
    fn get_returns_cached_value() {
        let cache = OwnerCache::new(Some("ab".repeat(32)));
        assert_eq!(cache.get(), Some("ab".repeat(32)).as_deref());
    }
}

#[cfg(test)]
mod author_gate_tests {
    use super::*;

    /// A `RestClient` for tests. The author-gate decisions exercised here all
    /// resolve from the owner pubkey or sibling cache before any HTTP call, so
    /// this client is never actually used to make a request.
    fn dummy_rest_client() -> relay::RestClient {
        relay::RestClient {
            http: reqwest::Client::new(),
            base_url: "http://localhost:0".into(),
            identity: relay::RelayIdentity::Legacy {
                keys: Box::new(nostr::Keys::generate()),
                auth_tag: None,
            },
            auth_tag_json: None,
        }
    }

    const OWNER: &str = "00";
    const SIBLING: &str = "11";
    const EXTERNAL: &str = "22";
    const STRANGER: &str = "33";

    /// Owner + a known sibling, none of them on the explicit allowlist.
    fn cache_with_sibling() -> OwnerCache {
        let cache = OwnerCache::new(Some(OWNER.into()));
        cache.cache_sibling(SIBLING.into(), true);
        cache.cache_sibling(STRANGER.into(), false);
        cache
    }

    async fn classify(
        respond_to: RespondTo,
        allowlist: &HashSet<String>,
        author: &str,
        cache: &OwnerCache,
    ) -> AuthorAdmission {
        classify_author(&respond_to, allowlist, author, cache, &dummy_rest_client()).await
    }

    #[tokio::test]
    async fn test_allowlist_accepts_sibling_not_in_allowlist() {
        let cache = cache_with_sibling();
        let allowlist = HashSet::from([EXTERNAL.to_string()]);
        assert_eq!(
            classify(RespondTo::Allowlist, &allowlist, SIBLING, &cache).await,
            AuthorAdmission::Sibling,
            "a same-owner sibling must fire a turn under Allowlist even when not listed"
        );
    }

    #[tokio::test]
    async fn test_allowlist_accepts_explicit_external_pubkey() {
        let cache = cache_with_sibling();
        let allowlist = HashSet::from([EXTERNAL.to_string()]);
        assert_eq!(
            classify(RespondTo::Allowlist, &allowlist, EXTERNAL, &cache).await,
            AuthorAdmission::Allowlisted,
            "an explicitly allowlisted external pubkey must still be accepted"
        );
    }

    #[tokio::test]
    async fn test_allowlist_rejects_non_sibling_not_in_allowlist() {
        let cache = cache_with_sibling();
        let allowlist = HashSet::from([EXTERNAL.to_string()]);
        assert_eq!(
            classify(RespondTo::Allowlist, &allowlist, STRANGER, &cache).await,
            AuthorAdmission::Denied,
            "a non-sibling absent from the allowlist must be dropped"
        );
    }

    #[tokio::test]
    async fn test_allowlist_accepts_owner() {
        let cache = cache_with_sibling();
        assert_eq!(
            classify(RespondTo::Allowlist, &HashSet::new(), OWNER, &cache).await,
            AuthorAdmission::Owner,
            "the owner must always be accepted under Allowlist"
        );
    }

    #[tokio::test]
    async fn an_allowlisted_sibling_is_still_a_sibling() {
        let cache = cache_with_sibling();
        let allowlist = HashSet::from([SIBLING.to_string(), EXTERNAL.to_string()]);
        assert_eq!(
            classify(RespondTo::Allowlist, &allowlist, SIBLING, &cache).await,
            AuthorAdmission::Sibling,
            "a sibling that also sits on the allowlist must not escape the exchange gate"
        );
    }

    #[tokio::test]
    async fn anyone_admits_without_a_profile_lookup_but_still_knows_a_cached_sibling() {
        let cache = cache_with_sibling();
        // `dummy_rest_client` points at a dead port: any REST attempt here
        // would stall the test, which is the point — `Anyone` must not pay a
        // profile lookup per unknown author.
        assert_eq!(
            classify(RespondTo::Anyone, &HashSet::new(), STRANGER, &cache).await,
            AuthorAdmission::Anyone
        );
        assert_eq!(
            classify(RespondTo::Anyone, &HashSet::new(), SIBLING, &cache).await,
            AuthorAdmission::Sibling,
            "a sibling already proven by the cache stays budgeted even under Anyone"
        );
        assert_eq!(
            classify(RespondTo::Anyone, &HashSet::new(), OWNER, &cache).await,
            AuthorAdmission::Owner
        );
    }

    #[test]
    fn the_clock_the_gate_judges_against_is_an_option_never_a_defaulted_zero() {
        // On a working host the clock reads; what matters is that it is an
        // `Option`, so an unreadable clock reaches the gate as `None` and the
        // gate refuses (see `exchange_cache::tests::an_unreadable_clock_…`)
        // instead of comparing every deadline against zero and passing.
        let now = unix_now_secs().expect("host clock is readable");
        assert!(
            now > 1_700_000_000,
            "a plausible unix time, not a defaulted zero: {now}"
        );
    }

    #[test]
    fn only_a_sibling_has_to_arrive_inside_an_exchange() {
        assert!(requires_exchange(AuthorAdmission::Sibling));
        for admission in [
            AuthorAdmission::Owner,
            AuthorAdmission::Allowlisted,
            AuthorAdmission::Anyone,
        ] {
            assert!(
                !requires_exchange(admission),
                "{admission:?} must never be asked for a turn tag"
            );
        }
    }

    #[tokio::test]
    async fn nobody_denies_even_the_owner() {
        let cache = cache_with_sibling();
        for who in [OWNER, SIBLING, EXTERNAL, STRANGER] {
            assert_eq!(
                classify(RespondTo::Nobody, &HashSet::new(), who, &cache).await,
                AuthorAdmission::Denied
            );
        }
    }

    // The default `respond-to` is OwnerOnly. Under steering, "an ineligible
    // author must NOT steer" is enforced *here* — classify_author drops the
    // event before it reaches the mode gate — not in the gate itself. These
    // pin that invariant against the default mode.
    #[tokio::test]
    async fn test_owner_only_rejects_stranger_so_no_steer() {
        let cache = cache_with_sibling();
        assert_eq!(
            classify(RespondTo::OwnerOnly, &HashSet::new(), STRANGER, &cache).await,
            AuthorAdmission::Denied,
            "under the default OwnerOnly, a stranger must be dropped — so it can never reach the mode gate to steer"
        );
    }

    #[tokio::test]
    async fn test_owner_only_admits_owner_and_sibling_but_only_owner_steers() {
        let cache = cache_with_sibling();
        let owner_admission = classify(RespondTo::OwnerOnly, &HashSet::new(), OWNER, &cache).await;
        let sibling_admission =
            classify(RespondTo::OwnerOnly, &HashSet::new(), SIBLING, &cache).await;
        assert_eq!(owner_admission, AuthorAdmission::Owner);
        assert_eq!(
            sibling_admission,
            AuthorAdmission::Sibling,
            "a sibling is still admitted — its turn queues rather than being dropped"
        );

        // Admitted, but a sibling never cuts an in-flight turn short.
        for handling in [
            MultipleEventHandling::Steer,
            MultipleEventHandling::Interrupt,
            MultipleEventHandling::OwnerInterrupt,
        ] {
            assert!(
                mode_gate_signal(handling, sibling_admission, SIBLING, Some(OWNER)).is_none(),
                "the sibling must not steer or interrupt under {handling:?}"
            );
            assert!(
                mode_gate_signal(handling, owner_admission, OWNER, Some(OWNER)).is_some(),
                "the owner must still reach an in-flight turn under {handling:?}"
            );
        }
    }
}

#[cfg(test)]
mod observer_snapshot_race_tests {
    use super::*;
    use nostr::Keys;

    fn emit_marker(observer: &observer::ObserverHandle, marker: &str) {
        observer.emit(
            "test_event",
            None,
            &observer::context_for(None, None, None),
            serde_json::json!({ "marker": marker }),
        );
    }

    /// An event emitted between `subscribe()` and `snapshot()` lands in BOTH
    /// the snapshot and the live receiver; the seq high-water dedupe must
    /// deliver it exactly once — and never lose events on either side of it.
    #[tokio::test(start_paused = true)]
    async fn overlap_between_subscribe_and_snapshot_publishes_exactly_once() {
        let observer = observer::ObserverHandle::in_process();
        let agent_keys = Keys::generate();
        let owner_keys = Keys::generate();
        let (publisher, mut published_rx) = RelayEventPublisher::test_pair();

        // Before the publisher starts: replay-buffer only.
        emit_marker(&observer, "before");
        // The race window: emitted after subscribe() but before snapshot(),
        // so it is present in the snapshot AND queued on the receiver.
        let rx = observer.subscribe();
        emit_marker(&observer, "overlap");
        let snapshot = observer.snapshot();
        assert_eq!(snapshot.len(), 2, "overlap event must be in the snapshot");
        // After the snapshot: live receiver only.
        emit_marker(&observer, "after");
        // Close the broadcast channel so the run loop drains and exits.
        drop(observer);

        run_relay_observer_publisher(
            snapshot,
            rx,
            publisher,
            agent_keys.clone(),
            agent_keys.public_key().to_hex(),
            owner_keys.public_key().to_hex(),
            owner_keys.public_key(),
        )
        .await;

        // The run loop has exited, dropping the publisher; drain the forwarded
        // events until the channel closes (deterministic — no try_recv race
        // with the test_pair forwarding task).
        let mut markers = Vec::new();
        while let Some(event) = published_rx.recv().await {
            let payload: serde_json::Value =
                decrypt_observer_payload(&owner_keys, &event).expect("decrypt published frame");
            markers.push(payload["payload"]["marker"].as_str().unwrap().to_string());
        }
        assert_eq!(
            markers,
            ["before", "overlap", "after"],
            "each event must be published exactly once, in order"
        );
    }
}

#[cfg(test)]
mod observer_publish_pacer_tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn starts_without_a_burst_and_spaces_frames() {
        let started = tokio::time::Instant::now();
        let mut pacer = ObserverPublishPacer::new();

        pacer.wait().await;
        let first = tokio::time::Instant::now();
        pacer.wait().await;
        let second = tokio::time::Instant::now();

        assert_eq!(first.duration_since(started), OBSERVER_PUBLISH_INTERVAL);
        assert_eq!(second.duration_since(first), OBSERVER_PUBLISH_INTERVAL);
    }

    #[tokio::test(start_paused = true)]
    async fn limits_frames_in_each_rolling_minute() {
        let mut pacer = ObserverPublishPacer::new();
        pacer.wait().await;
        let first = tokio::time::Instant::now();
        for _ in 1..OBSERVER_PUBLISH_LIMIT_PER_MINUTE {
            pacer.wait().await;
        }

        pacer.wait().await;
        let ninety_first = tokio::time::Instant::now();

        assert_eq!(ninety_first.duration_since(first), Duration::from_secs(60));
    }
}

#[cfg(test)]
mod observer_chunk_coalescer_tests {
    use super::*;

    fn chunk_event(
        seq: u64,
        update_type: &str,
        message_id: &str,
        text: &str,
    ) -> observer::ObserverEvent {
        observer::ObserverEvent {
            seq,
            timestamp: format!("2026-04-29T04:00:0{seq}Z"),
            kind: "acp_read".to_string(),
            agent_index: Some(0),
            channel_id: Some("channel-1".to_string()),
            session_id: Some("session-1".to_string()),
            turn_id: Some("turn-1".to_string()),
            started_at: None,
            payload: serde_json::json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "session-1",
                    "update": {
                        "sessionUpdate": update_type,
                        "messageId": message_id,
                        "content": {
                            "type": "text",
                            "text": text,
                        },
                    },
                },
            }),
        }
    }

    fn non_chunk_event(seq: u64) -> observer::ObserverEvent {
        observer::ObserverEvent {
            seq,
            timestamp: format!("2026-04-29T04:00:0{seq}Z"),
            kind: "turn_started".to_string(),
            agent_index: Some(0),
            channel_id: Some("channel-1".to_string()),
            session_id: Some("session-1".to_string()),
            turn_id: Some("turn-1".to_string()),
            started_at: None,
            payload: serde_json::json!({ "type": "turn_started" }),
        }
    }

    fn chunk_text(event: &observer::ObserverEvent) -> &str {
        event.payload["params"]["update"]["content"]["text"]
            .as_str()
            .expect("chunk text")
    }

    #[test]
    fn coalesces_chunks_until_non_chunk_event() {
        let mut coalescer = ObserverChunkCoalescer::default();

        assert!(coalescer
            .ingest(chunk_event(1, "agent_message_chunk", "message-1", "hello "))
            .is_empty());
        assert!(coalescer
            .ingest(chunk_event(2, "agent_message_chunk", "message-1", "world"))
            .is_empty());

        let events = coalescer.ingest(non_chunk_event(3));
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].seq, 2);
        assert_eq!(chunk_text(&events[0]), "hello world");
        assert_eq!(events[1].kind, "turn_started");
    }

    #[test]
    fn keeps_independent_chunk_streams_separate() {
        let mut coalescer = ObserverChunkCoalescer::default();

        assert!(coalescer
            .ingest(chunk_event(1, "agent_message_chunk", "message-1", "answer"))
            .is_empty());
        assert!(coalescer
            .ingest(chunk_event(
                2,
                "agent_thought_chunk",
                "thought-1",
                "thinking"
            ))
            .is_empty());

        let events = coalescer.flush();
        assert_eq!(events.len(), 2);
        assert_eq!(chunk_text(&events[0]), "answer");
        assert_eq!(chunk_text(&events[1]), "thinking");
    }
}

#[cfg(test)]
mod build_mcp_servers_tests {
    use super::*;
    use std::sync::Mutex;

    /// Env-var-touching tests must run serially — env vars are process-global.
    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn test_config() -> Config {
        Config {
            identity: config::IdentityConfig::Legacy(nostr::Keys::generate()),
            direct_mcp_enabled: false,
            relay_url: "ws://localhost:3000".into(),
            agent_command: "goose".into(),
            agent_args: vec!["acp".into()],
            mcp_command: "test-mcp-server".into(),
            repository_mcp: None,
            communications_mcp: None,
            artifact_mcp: None,
            idle_timeout_secs: config::DEFAULT_IDLE_TIMEOUT_SECS,
            max_turn_duration_secs: config::DEFAULT_MAX_TURN_DURATION_SECS,
            agents: 1,
            heartbeat_interval_secs: 0,
            turn_liveness_secs: 10,
            heartbeat_prompt: None,
            system_prompt: None,
            team_instructions: None,
            initial_message: None,
            subscribe_mode: config::SubscribeMode::All,
            dedup_mode: config::DedupMode::Queue,
            multiple_event_handling: config::MultipleEventHandling::Queue,
            ignore_self: true,
            kinds_override: None,
            channels_override: None,
            no_mention_filter: false,
            config_path: std::path::PathBuf::from("./buzz-acp.toml"),
            context_message_limit: 12,
            max_turns_per_session: 0,
            presence_enabled: true,
            typing_enabled: true,
            memory_enabled: false,
            model: None,
            permission_mode: config::PermissionMode::BypassPermissions,
            respond_to: config::RespondTo::Anyone,
            respond_to_allowlist: std::collections::HashSet::new(),
            allowed_respond_to: vec![],
            persona_env_vars: vec![],
            has_generated_codex_config: false,
            codex_policy_overlay: None,
            relay_observer: false,
            agent_owner: None,
            no_base_prompt: false,
            base_prompt_content: None,
        }
    }

    #[test]
    fn session_new_mcp_server_has_required_fields() {
        let config = test_config();
        let servers = build_mcp_servers(&config);
        assert_eq!(servers.len(), 1);
        let server = &servers[0];
        assert_eq!(server.name, "test-mcp-server");

        let names: Vec<&str> = server.env.iter().map(|e| e.name.as_str()).collect();
        assert!(
            names.contains(&"BUZZ_RELAY_URL"),
            "missing BUZZ_RELAY_URL; got {names:?}"
        );
        assert!(
            names.contains(&"BUZZ_PRIVATE_KEY"),
            "missing BUZZ_PRIVATE_KEY; got {names:?}"
        );
    }

    #[test]
    fn session_new_mcp_server_forwards_buzz_auth_tag() {
        let _guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("BUZZ_AUTH_TAG", "test-attestation-tag");
        let config = test_config();
        let servers = build_mcp_servers(&config);
        std::env::remove_var("BUZZ_AUTH_TAG");

        let server = &servers[0];
        let auth_tag_env = server.env.iter().find(|e| e.name == "BUZZ_AUTH_TAG");
        assert!(
            auth_tag_env.is_some(),
            "BUZZ_AUTH_TAG should be forwarded when set"
        );
        assert_eq!(auth_tag_env.unwrap().value, "test-attestation-tag");
    }

    #[test]
    fn session_new_mcp_server_skips_empty_buzz_auth_tag() {
        let _guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("BUZZ_AUTH_TAG", "");
        let config = test_config();
        let servers = build_mcp_servers(&config);
        std::env::remove_var("BUZZ_AUTH_TAG");

        let server = &servers[0];
        let has_auth_tag = server.env.iter().any(|e| e.name == "BUZZ_AUTH_TAG");
        assert!(!has_auth_tag, "empty BUZZ_AUTH_TAG should not be forwarded");
    }

    #[test]
    fn empty_mcp_command_returns_no_servers() {
        let mut config = test_config();
        config.mcp_command = "".into();
        let servers = build_mcp_servers(&config);
        assert!(
            servers.is_empty(),
            "empty mcp_command should produce no MCP servers"
        );
    }

    #[test]
    fn absolute_path_mcp_command_uses_file_stem_as_name() {
        let mut config = test_config();
        config.mcp_command = "/opt/bin/my-mcp-server".into();
        let servers = build_mcp_servers(&config);
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0].name, "my-mcp-server");
    }

    #[test]
    fn mcp_command_with_no_stem_falls_back_to_mcp() {
        // Path::new("").file_stem() returns None — exercises the unwrap_or("mcp") path.
        let mut config = test_config();
        config.mcp_command = "".into();
        // Empty command returns no servers; test the stem logic directly.
        assert_eq!(
            std::path::Path::new("")
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("mcp"),
            "mcp"
        );

        // Confirm a non-empty command with no stem (e.g. just a dot) also falls back.
        config.mcp_command = ".".into();
        let servers = build_mcp_servers(&config);
        assert_eq!(servers.len(), 1);
        assert_eq!(
            servers[0].name, "mcp",
            "Path::new(\".\").file_stem() is None — should fall back to \"mcp\""
        );
    }
}

#[cfg(test)]
mod error_outcome_emission_tests {
    //! Pins the policy that error-class outcomes surface to the activity feed
    //! and never to the channel:
    //!
    //! - Channel silence is enforced *structurally* — `handle_prompt_result`
    //!   takes no relay handle, so it has no way to post a channel message. A
    //!   future re-introduction of channel notices would have to add the relay
    //!   parameter back, which these tests' construction would then refuse to
    //!   compile against.
    //! - Feed coverage is the regression-prone half and is asserted at runtime:
    //!   each error outcome must emit exactly one `turn_error` observer event.
    //!   If any branch drops its `emit_turn_error` call, the matching test goes
    //!   red.

    use super::*;
    use crate::acp::{AcpClient, AcpError};
    use crate::observer::ObserverHandle;
    use crate::pool::{
        AgentPool, OwnedAgent, PromptContext, PromptOutcome, PromptResult, PromptSource,
        TimeoutKind,
    };
    use crate::queue::{BatchEvent, EventQueue, FlushBatch, QueuedEvent};
    use nostr::{EventBuilder, Keys, Kind};
    use std::collections::HashSet;

    fn test_config() -> Config {
        Config {
            identity: config::IdentityConfig::Legacy(nostr::Keys::generate()),
            direct_mcp_enabled: false,
            relay_url: "ws://localhost:3000".into(),
            // `true` exits cleanly, so the async respawn fails fast and
            // harmlessly off the JoinSet — irrelevant to the synchronous
            // feed emission under test.
            agent_command: "true".into(),
            agent_args: vec![],
            mcp_command: "test-mcp-server".into(),
            repository_mcp: None,
            communications_mcp: None,
            artifact_mcp: None,
            idle_timeout_secs: config::DEFAULT_IDLE_TIMEOUT_SECS,
            max_turn_duration_secs: config::DEFAULT_MAX_TURN_DURATION_SECS,
            agents: 1,
            heartbeat_interval_secs: 0,
            turn_liveness_secs: 10,
            heartbeat_prompt: None,
            system_prompt: None,
            team_instructions: None,
            initial_message: None,
            subscribe_mode: config::SubscribeMode::All,
            dedup_mode: config::DedupMode::Queue,
            multiple_event_handling: config::MultipleEventHandling::Queue,
            ignore_self: true,
            kinds_override: None,
            channels_override: None,
            no_mention_filter: false,
            config_path: std::path::PathBuf::from("./buzz-acp.toml"),
            context_message_limit: 12,
            max_turns_per_session: 0,
            presence_enabled: true,
            typing_enabled: true,
            memory_enabled: false,
            model: None,
            permission_mode: config::PermissionMode::BypassPermissions,
            respond_to: config::RespondTo::Anyone,
            respond_to_allowlist: HashSet::new(),
            allowed_respond_to: vec![],
            persona_env_vars: vec![],
            has_generated_codex_config: false,
            codex_policy_overlay: None,
            relay_observer: false,
            agent_owner: None,
            no_base_prompt: false,
            base_prompt_content: None,
        }
    }

    #[test]
    fn normalizes_agent_name_from_initialize_result() {
        assert_eq!(
            normalized_agent_name(&serde_json::json!({
                "agentInfo": { "name": " Goose ", "version": "1.43.0" }
            })),
            "goose"
        );
        assert_eq!(
            normalized_agent_name(&serde_json::json!({
                "serverInfo": { "name": "buzz-agent" }
            })),
            "buzz-agent"
        );
    }

    #[test]
    fn additional_directory_support_is_capability_negotiated() {
        assert!(supports_additional_directories(&serde_json::json!({
            "agentCapabilities": {
                "sessionCapabilities": { "additionalDirectories": {} }
            }
        })));
        assert!(supports_additional_directories(&serde_json::json!({
            "agentCapabilities": {
                "sessionCapabilities": { "additionalDirectories": true }
            }
        })));
        assert!(!supports_additional_directories(&serde_json::json!({
            "agentCapabilities": {
                "sessionCapabilities": { "additionalDirectories": false }
            }
        })));
        assert!(!supports_additional_directories(&serde_json::json!({
            "agentCapabilities": {
                "sessionCapabilities": { "additionalDirectories": null }
            }
        })));
        assert!(!supports_additional_directories(&serde_json::json!({})));
    }

    /// Spawn a real but inert agent subprocess (`cat`) so the error paths have
    /// an `OwnedAgent` to move into respawn or return to the pool. The error
    /// branches never talk to the subprocess.
    async fn dummy_agent(index: usize) -> OwnedAgent {
        OwnedAgent {
            index,
            acp: AcpClient::spawn("cat", &[], &[], false)
                .await
                .expect("spawn cat as inert agent"),
            state: Default::default(),
            model_capabilities: None,
            desired_model: None,
            desired_permission_mode: None,
            model_overridden: false,
            agent_name: "unknown".into(),
            goose_system_prompt_supported: None,
            // Error branches under test never read this; 1 is the legacy
            // non-systemPrompt path, the simplest valid value.
            protocol_version: 1,
            additional_directories_supported: false,
        }
    }

    fn inert_prompt_context() -> Arc<PromptContext> {
        let keys = Keys::generate();
        Arc::new(PromptContext {
            mcp_servers: vec![],
            mnemos_link: None,
            direct_buzz_mcp: None,
            repository_mcp: None,
            communications_mcp: None,
            artifact_mcp: None,
            artifact_turn_gate: None,
            initial_message: None,
            idle_timeout: std::time::Duration::from_secs(60),
            max_turn_duration: std::time::Duration::from_secs(120),
            turn_liveness_interval: std::time::Duration::ZERO,
            dedup_mode: config::DedupMode::Queue,
            system_prompt: None,
            team_instructions: None,
            heartbeat_prompt: None,
            base_prompt: None,
            cwd: ".".into(),
            rest_client: crate::relay::RestClient {
                http: reqwest::Client::new(),
                base_url: "http://127.0.0.1:0".into(),
                identity: crate::relay::RelayIdentity::Legacy {
                    keys: Box::new(keys.clone()),
                    auth_tag: None,
                },
                auth_tag_json: None,
            },
            channel_info: std::collections::HashMap::new(),
            context_message_limit: 0,
            max_turns_per_session: 0,
            permission_mode: config::PermissionMode::Default,
            agent_keys: Some(keys),
            agent_owner_pubkey: None,
            memory_enabled: false,
            harness_name: "test".into(),
            openclaw_agent_id: None,
            runtime_session_purpose_store: None,
            runtime_session_map: None,
            managed_final_publisher: None,
        })
    }

    mod isolated_cognition_tests {
        use super::*;

        fn source() -> PromptSource {
            PromptSource::Continuity(Box::new(
                luca_protocol::ResidentPrivateCognitionRequestV1::RuntimeTaskDelivery {
                    request: crate::runtime_task_delivery_tests::request(),
                },
            ))
        }

        fn turn_id() -> String {
            crate::runtime_task_delivery_tests::request()
                .delivery_id
                .as_str()
                .to_owned()
        }

        async fn warm_agent(conversation: Uuid) -> OwnedAgent {
            let mut agent = dummy_agent(0).await;
            agent
                .state
                .sessions
                .insert(conversation, "unchanged-warm-session".into());
            agent.state.turn_counts.insert(conversation, 9);
            agent
                .state
                .native_context_refs
                .insert(conversation, "sha256:unchanged-root".into());
            agent
                .state
                .applied_model
                .insert(conversation, "unchanged-model".into());
            agent.state.heartbeat_session = Some("unchanged-heartbeat".into());
            agent.desired_model = Some("unchanged-model".into());
            agent.desired_permission_mode = Some(config::PermissionMode::Default);
            agent.model_overridden = true;
            let (_steer_tx, steer_rx) = mpsc::channel(1);
            agent.acp.install_steer_rx(steer_rx);
            agent
        }

        fn assert_warm_unchanged(agent: &OwnedAgent, conversation: Uuid) {
            assert_eq!(
                agent.state.sessions[&conversation],
                "unchanged-warm-session"
            );
            assert_eq!(agent.state.turn_counts[&conversation], 9);
            assert_eq!(
                agent.state.native_context_refs[&conversation],
                "sha256:unchanged-root"
            );
            assert_eq!(agent.state.applied_model[&conversation], "unchanged-model");
            assert_eq!(
                agent.state.heartbeat_session.as_deref(),
                Some("unchanged-heartbeat")
            );
            assert_eq!(agent.desired_model.as_deref(), Some("unchanged-model"));
            assert_eq!(
                agent.desired_permission_mode,
                Some(config::PermissionMode::Default)
            );
            assert!(agent.model_overridden);
            assert!(
                !agent.acp.steer_rx_is_none(),
                "isolated work must never clear the original steer state"
            );
        }

        fn register_isolated(
            pool: &mut AgentPool,
            id: tokio::task::Id,
            control_tx: Option<tokio::sync::oneshot::Sender<ControlSignal>>,
        ) {
            pool.task_map_mut().insert(
                id,
                pool::TaskMeta {
                    agent_index: 0,
                    channel_id: None,
                    isolated_continuity: true,
                    turn_id: turn_id(),
                    recoverable_batch: None,
                    control_tx,
                    steer_tx: None,
                },
            );
        }

        async fn receive_result(pool: &mut AgentPool) -> PromptResult {
            let (rx, _) = pool.rx_and_join_set();
            tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .unwrap()
                .unwrap()
        }

        async fn resolve_and_return(pool: &mut AgentPool, mut result: PromptResult) {
            let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
            let mut pending = HashMap::from([(turn_id(), reply_tx)]);
            resolve_private_cognition_result(&mut pending, &mut result, None).await;
            assert!(
                pending.is_empty(),
                "failure/preemption must release duplicate-job gating"
            );
            assert!(matches!(
                reply_rx.await.unwrap(),
                local_cognition::CognitionReply::Unavailable("runtime_failed")
            ));
            assert!(result.private_output.is_none());
            let mut queue = EventQueue::new(config::DedupMode::Queue);
            let config = test_config();
            let mut heartbeat_in_flight = false;
            let removed_channels = HashSet::new();
            let mut crash_history = vec![SlotCircuit {
                crash_times: Vec::new(),
                open_until: None,
                respawn_in_flight: false,
            }];
            let (respawn_tx, mut respawn_rx) = mpsc::channel(1);
            let mut respawn_tasks = tokio::task::JoinSet::new();
            handle_prompt_result(
                pool,
                &mut queue,
                &config,
                true,
                result,
                &mut heartbeat_in_flight,
                &removed_channels,
                &mut crash_history,
                &respawn_tx,
                &mut respawn_tasks,
                None,
                None,
            );
            assert!(pool.task_map().is_empty());
            assert!(crash_history[0].crash_times.is_empty());
            assert!(!crash_history[0].respawn_in_flight);
            assert!(
                respawn_tasks.is_empty(),
                "temporary health must not respawn the original"
            );
            assert!(respawn_rx.try_recv().is_err());
        }

        fn recover_guarded_join(pool: &mut AgentPool, error: tokio::task::JoinError) {
            let mut queue = EventQueue::new(config::DedupMode::Queue);
            let mut heartbeat_in_flight = false;
            let mut typing = HashMap::new();
            let mut crash_history = vec![SlotCircuit {
                crash_times: Vec::new(),
                open_until: None,
                respawn_in_flight: false,
            }];
            let (respawn_tx, _respawn_rx) = mpsc::channel(1);
            let mut respawn_tasks = tokio::task::JoinSet::new();
            recover_panicked_agent(
                pool,
                &mut queue,
                &test_config(),
                error,
                &mut heartbeat_in_flight,
                &HashSet::new(),
                &mut typing,
                &mut crash_history,
                &respawn_tx,
                &mut respawn_tasks,
                None,
            );
            assert!(crash_history[0].crash_times.is_empty());
            assert!(respawn_tasks.is_empty());
        }

        #[tokio::test]
        async fn warm_claim_is_isolated_only_and_user_work_always_wins() {
            let conversation = Uuid::new_v4();
            let mut pool = AgentPool::from_slots(vec![Some(warm_agent(conversation).await)]);
            let mut queue = EventQueue::new(config::DedupMode::Queue);
            assert!(matches!(
                claim_private_cognition_worker(&mut pool, &queue, false),
                Err("runtime_busy")
            ));
            let agent = claim_private_cognition_worker(&mut pool, &queue, true).unwrap();
            assert_warm_unchanged(&agent, conversation);
            assert!(
                matches!(
                    claim_private_cognition_worker(&mut pool, &queue, true),
                    Err("runtime_busy")
                ),
                "active/checked-out user work cannot be borrowed"
            );
            pool.return_agent(agent);
            assert!(queue.push(QueuedEvent {
                channel_id: conversation,
                event: EventBuilder::new(Kind::Custom(9), "synthetic user work")
                    .sign_with_keys(&Keys::generate())
                    .unwrap(),
                received_at: std::time::Instant::now(),
                prompt_tag: "isolated-scheduling-fixture".into(),
                exchange: None,
            }));
            for isolated in [false, true] {
                assert!(matches!(
                    claim_private_cognition_worker(&mut pool, &queue, isolated),
                    Err("user_work_pending")
                ));
            }
            let mut agent = pool.try_claim(Some(conversation)).unwrap();
            assert_warm_unchanged(&agent, conversation);
            agent.acp.shutdown().await;
        }

        #[tokio::test]
        async fn queued_conversation_preempts_private_reservation_without_losing_warm_session() {
            for new_conversation in [false, true] {
                let conversation = Uuid::new_v4();
                let target = if new_conversation {
                    Uuid::new_v4()
                } else {
                    conversation
                };
                let mut pool = AgentPool::from_slots(vec![Some(warm_agent(conversation).await)]);
                let agent = pool
                    .try_reserve_idle_worker_for_isolated_cognition()
                    .unwrap();
                let guard =
                    IsolatedContinuityAgentGuard::new(agent, source(), turn_id(), pool.result_tx());
                let (control_tx, control_rx) = tokio::sync::oneshot::channel();
                let handle =
                    pool.join_set
                        .spawn(finish_isolated_continuity_task(guard, async move {
                            assert!(matches!(control_rx.await, Ok(ControlSignal::Cancel)));
                            (PromptOutcome::Cancelled, None)
                        }));
                register_isolated(&mut pool, handle.id(), Some(control_tx));
                let event =
                    EventBuilder::new(Kind::Custom(9), "queued user after synthesis starts")
                        .sign_with_keys(&Keys::generate())
                        .unwrap();
                let mut queue = EventQueue::new(config::DedupMode::Queue);
                assert!(queue.push(QueuedEvent {
                    channel_id: target,
                    event: event.clone(),
                    received_at: std::time::Instant::now(),
                    prompt_tag: "isolated-preemption-fixture".into(),
                    exchange: None,
                }));
                assert!(
                    dispatch_pending(&mut pool, &mut queue, &inert_prompt_context()).is_empty()
                );
                assert_eq!(queue.pending_channels(), 1);
                assert!(pool.try_claim(Some(target)).is_none());
                assert!(
                    !pool.preempt_isolated_cognition_for_channel(target),
                    "preemption consumes its one-shot control exactly once"
                );
                let result = receive_result(&mut pool).await;
                assert!(matches!(result.outcome, PromptOutcome::Cancelled));
                assert_warm_unchanged(&result.agent, conversation);
                resolve_and_return(&mut pool, result).await;
                assert!(pool.join_set.join_next().await.unwrap().is_ok());
                assert!(pool.rx_and_join_set().0.try_recv().is_err());

                let batch = queue
                    .flush_next()
                    .expect("the same queued user work remains");
                assert_eq!(batch.channel_id, target);
                assert_eq!(batch.events.len(), 1);
                assert_eq!(batch.events[0].event.id, event.id);
                let mut original = pool.try_claim(Some(target)).unwrap();
                assert_eq!(original.index, 0);
                assert_warm_unchanged(&original, conversation);
                original.acp.shutdown().await;
            }
        }

        #[tokio::test]
        async fn temporary_transport_failures_do_not_retire_or_mutate_warm_original() {
            let outcomes = [
                PromptOutcome::AgentExited,
                PromptOutcome::Timeout(TimeoutKind::Idle),
                PromptOutcome::Timeout(TimeoutKind::Hard {
                    recently_active: false,
                }),
                PromptOutcome::CancelDrainTimeout(Duration::from_secs(5)),
                PromptOutcome::Error(AcpError::Protocol("PRIVATE_TRANSPORT_BODY".into())),
            ];
            for outcome in outcomes {
                let conversation = Uuid::new_v4();
                let mut pool = AgentPool::from_slots(vec![Some(warm_agent(conversation).await)]);
                let agent = pool
                    .try_reserve_idle_worker_for_isolated_cognition()
                    .unwrap();
                let guard =
                    IsolatedContinuityAgentGuard::new(agent, source(), turn_id(), pool.result_tx());
                let handle = pool
                    .join_set
                    .spawn(finish_isolated_continuity_task(guard, async move {
                        (outcome, Some("PRIVATE_TEMPORARY_OUTPUT".into()))
                    }));
                register_isolated(&mut pool, handle.id(), None);
                let result = receive_result(&mut pool).await;
                assert!(
                    matches!(&result.outcome, PromptOutcome::Error(AcpError::AgentError { code: -32603, message })
                    if message == "isolated private cognition failed")
                );
                assert_warm_unchanged(&result.agent, conversation);
                resolve_and_return(&mut pool, result).await;
                assert!(pool.join_set.join_next().await.unwrap().is_ok());
                assert!(
                    pool.rx_and_join_set().0.try_recv().is_err(),
                    "exactly one terminal result"
                );
                let mut original = pool.try_claim(Some(conversation)).unwrap();
                assert_warm_unchanged(&original, conversation);
                original.acp.shutdown().await;
            }
        }

        #[tokio::test]
        async fn isolated_inner_panic_clears_pending_and_returns_original_exactly_once() {
            let conversation = Uuid::new_v4();
            let mut pool = AgentPool::from_slots(vec![Some(warm_agent(conversation).await)]);
            let agent = pool
                .try_reserve_idle_worker_for_isolated_cognition()
                .unwrap();
            let guard =
                IsolatedContinuityAgentGuard::new(agent, source(), turn_id(), pool.result_tx());
            let handle = pool
                .join_set
                .spawn(finish_isolated_continuity_task(guard, async {
                    panic!("synthetic isolated core panic");
                }));
            register_isolated(&mut pool, handle.id(), None);
            let result = receive_result(&mut pool).await;
            assert_warm_unchanged(&result.agent, conversation);
            resolve_and_return(&mut pool, result).await;
            assert!(
                pool.join_set.join_next().await.unwrap().is_ok(),
                "inner unwind must not reach generic worker recovery"
            );
            assert!(pool.rx_and_join_set().0.try_recv().is_err());
            let mut original = pool.try_claim(Some(conversation)).unwrap();
            assert_warm_unchanged(&original, conversation);
            original.acp.shutdown().await;
        }

        #[tokio::test]
        async fn isolated_abort_returns_once_under_both_join_result_orderings() {
            for join_first in [true, false] {
                let conversation = Uuid::new_v4();
                let mut pool = AgentPool::from_slots(vec![Some(warm_agent(conversation).await)]);
                let agent = pool
                    .try_reserve_idle_worker_for_isolated_cognition()
                    .unwrap();
                let guard =
                    IsolatedContinuityAgentGuard::new(agent, source(), turn_id(), pool.result_tx());
                let handle = pool.join_set.spawn(finish_isolated_continuity_task(
                    guard,
                    std::future::pending(),
                ));
                register_isolated(&mut pool, handle.id(), None);
                handle.abort(); // The guard must exist even before the first poll.
                if join_first {
                    let error = pool.join_set.join_next().await.unwrap().unwrap_err();
                    recover_guarded_join(&mut pool, error);
                    assert_eq!(
                        pool.task_map().len(),
                        1,
                        "the queued return still needs its task metadata"
                    );
                }
                let result = receive_result(&mut pool).await;
                assert_warm_unchanged(&result.agent, conversation);
                resolve_and_return(&mut pool, result).await;
                if !join_first {
                    let error = pool.join_set.join_next().await.unwrap().unwrap_err();
                    recover_guarded_join(&mut pool, error);
                    assert!(pool.task_map().is_empty());
                }
                assert!(pool.rx_and_join_set().0.try_recv().is_err());
                let mut original = pool.try_claim(Some(conversation)).unwrap();
                assert_warm_unchanged(&original, conversation);
                original.acp.shutdown().await;
            }
        }

        #[tokio::test]
        async fn preempted_setup_is_not_polled_before_cancellation() {
            let (tx, mut rx) = tokio::sync::oneshot::channel();
            tx.send(ControlSignal::Cancel).unwrap();
            let polled = std::sync::atomic::AtomicBool::new(false);
            let setup = async {
                polled.store(true, std::sync::atomic::Ordering::Relaxed);
                Ok::<(), String>(())
            };
            assert!(matches!(
                cancellable_continuity_setup(setup, &mut rx).await,
                Err(IsolatedContinuitySetupError::Cancelled)
            ));
            assert!(!polled.load(std::sync::atomic::Ordering::Relaxed));
        }

        struct FixturePidFile(std::path::PathBuf);

        impl Drop for FixturePidFile {
            fn drop(&mut self) {
                let _ = std::fs::remove_file(&self.0);
            }
        }

        async fn fixture_pid(file: &std::path::Path) -> u32 {
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if let Ok(value) = std::fs::read_to_string(file) {
                        if let Ok(pid) = value.parse() {
                            break pid;
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("inert setup process started")
        }

        /// A sent message's fixed words (here a 500-character reply, quoted
        /// whole) post with no model; a 501-character reply starts the
        /// private model process, seen here by the fixture leaving a mark.
        #[cfg(unix)]
        #[tokio::test]
        async fn a_sent_messages_fixed_words_never_start_a_model_and_a_long_reply_does() {
            for (reply, fixed) in [("q".repeat(500), true), ("q".repeat(501), false)] {
                let conversation = Uuid::new_v4();
                let mut pool = AgentPool::from_slots(vec![Some(warm_agent(conversation).await)]);
                let agent = pool
                    .try_reserve_idle_worker_for_isolated_cognition()
                    .unwrap();
                let binding = CodexContinuityWorkerBinding::from(&agent);
                let request =
                    crate::pool::runtime_task_delivery_tests::sent_message_request(&reply, false);
                let turn = request.delivery_id.as_str().to_owned();
                let source = PromptSource::Continuity(Box::new(
                    luca_protocol::ResidentPrivateCognitionRequestV1::RuntimeTaskDelivery {
                        request,
                    },
                ));
                let mark = FixturePidFile(
                    std::env::temp_dir()
                        .join(format!("sent-message-model-{}.mark", Uuid::new_v4())),
                );
                let spawn = CodexContinuitySpawnSpec {
                    command: "/bin/bash".into(),
                    args: vec![
                        "-c".into(),
                        "printf started > \"$1\"; exit 1".into(),
                        "sent-message-fixture".into(),
                        mark.0.to_string_lossy().into_owned(),
                    ],
                    extra_env: Vec::new(),
                    has_generated_codex_config: false,
                    observer: None,
                    cwd: std::env::temp_dir().to_string_lossy().into_owned(),
                };
                let (_control_tx, control_rx) = tokio::sync::oneshot::channel();
                let (outcome, output) = tokio::time::timeout(
                    Duration::from_secs(20),
                    run_isolated_native_continuity_task(
                        binding,
                        source,
                        inert_prompt_context(),
                        control_rx,
                        turn,
                        spawn,
                        true,
                    ),
                )
                .await
                .unwrap();
                if fixed {
                    assert!(matches!(
                        outcome,
                        PromptOutcome::Ok(acp::StopReason::EndTurn)
                    ));
                    assert_eq!(
                        output,
                        Some(format!(
                            "**Claude Code finished in \u{201c}Made\u{2060}\\-\u{2060}up session\u{201d}:**\n\n{reply}"
                        ))
                    );
                    assert!(!mark.0.exists(), "no model process for fixed words");
                } else {
                    assert!(output.is_none());
                    assert!(mark.0.exists(), "a long reply goes to the one model call");
                }
                let mut agent = agent;
                agent.acp.shutdown().await;
            }
        }

        #[cfg(unix)]
        #[tokio::test]
        async fn setup_preemption_reaps_discovery_and_initialization_before_warm_return() {
            for discovery in [true, false] {
                let conversation = Uuid::new_v4();
                let mut pool = AgentPool::from_slots(vec![Some(warm_agent(conversation).await)]);
                let agent = pool
                    .try_reserve_idle_worker_for_isolated_cognition()
                    .unwrap();
                let binding = CodexContinuityWorkerBinding::from(&agent);
                let guard =
                    IsolatedContinuityAgentGuard::new(agent, source(), turn_id(), pool.result_tx());
                let pid_file = FixturePidFile(
                    std::env::temp_dir().join(format!("isolated-cognition-{}.pid", Uuid::new_v4())),
                );
                let spawn = CodexContinuitySpawnSpec {
                    command: "/bin/bash".into(),
                    args: vec![
                        "-c".into(),
                        "printf '%s' \"$$\" > \"$1\"; read -r INIT; read -r NEVER".into(),
                        "isolated-cognition-fixture".into(),
                        pid_file.0.to_string_lossy().into_owned(),
                    ],
                    extra_env: vec![("CODEX_CONFIG".into(), "{}".into())],
                    has_generated_codex_config: true,
                    observer: None,
                    cwd: std::env::temp_dir().to_string_lossy().into_owned(),
                };
                let (control_tx, mut control_rx) = tokio::sync::oneshot::channel();
                let core = async move {
                    let result = if discovery {
                        discover_codex_native_tools(&spawn, &mut control_rx)
                            .await
                            .map(|_| ())
                    } else {
                        spawn_isolated_codex_continuity_agent(
                            &spawn,
                            &binding,
                            &serde_json::json!({}),
                            &mut control_rx,
                        )
                        .await
                        .map(|_| ())
                    };
                    assert!(matches!(
                        result,
                        Err(IsolatedContinuitySetupError::Cancelled)
                    ));
                    (PromptOutcome::Cancelled, None)
                };
                let handle = pool
                    .join_set
                    .spawn(finish_isolated_continuity_task(guard, core));
                register_isolated(&mut pool, handle.id(), Some(control_tx));
                let pid = fixture_pid(&pid_file.0).await;
                assert!(pool.try_claim(Some(conversation)).is_none());
                preempt_private_cognition(&mut pool);
                let result = receive_result(&mut pool).await;
                assert!(matches!(result.outcome, PromptOutcome::Cancelled));
                let status = tokio::process::Command::new("/bin/kill")
                    .args(["-0", &pid.to_string()])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status()
                    .await
                    .unwrap();
                assert!(
                    !status.success(),
                    "owned fixture PID must already be reaped before warm return"
                );
                assert_warm_unchanged(&result.agent, conversation);
                resolve_and_return(&mut pool, result).await;
                assert!(pool.join_set.join_next().await.unwrap().is_ok());
                let mut original = pool.try_claim(Some(conversation)).unwrap();
                assert_warm_unchanged(&original, conversation);
                original.acp.shutdown().await;
            }
        }
    }

    #[tokio::test]
    async fn completed_respawn_wakes_quiet_loop_and_releases_queued_turn_once() {
        let channel_id = Uuid::new_v4();
        let queued_event = EventBuilder::new(Kind::Custom(9), "queued helper reply")
            .sign_with_keys(&Keys::generate())
            .unwrap();
        let mut queue = EventQueue::new(config::DedupMode::Queue);
        assert!(queue.push(QueuedEvent {
            channel_id,
            event: queued_event.clone(),
            received_at: std::time::Instant::now(),
            prompt_tag: "test".into(),
            exchange: None,
        }));

        let replacement = dummy_agent(0).await;
        let OwnedAgent {
            acp,
            protocol_version,
            agent_name,
            additional_directories_supported,
            ..
        } = replacement;
        let mut pool = AgentPool::from_slots(vec![None]);
        let mut crash_history = vec![SlotCircuit {
            crash_times: Vec::new(),
            open_until: None,
            respawn_in_flight: true,
        }];
        let (respawn_tx, mut respawn_rx) = mpsc::channel(1);

        let sender = tokio::spawn(async move {
            tokio::task::yield_now().await;
            respawn_tx
                .send(RespawnResult {
                    index: 0,
                    result: Ok((
                        acp,
                        protocol_version,
                        agent_name,
                        additional_directories_supported,
                    )),
                })
                .await
                .expect("quiet main loop still owns respawn receiver");
        });

        // Await the exact production selector with no result or join event.
        // No relay event is involved in this path; the delayed replacement is
        // the only wake source.
        let wake = {
            let (result_rx, join_set) = pool.rx_and_join_set();
            tokio::time::timeout(
                std::time::Duration::from_secs(1),
                next_pool_completion(result_rx, join_set, &mut respawn_rx),
            )
            .await
            .expect("respawn completion must wake a quiet loop")
            .expect("result channel remains open")
        };
        sender.await.expect("respawn sender task");
        let PoolEvent::Respawn(rr) = wake else {
            panic!("quiet production selector must yield the respawn event");
        };

        assert!(collect_respawn_result(
            *rr,
            &mut pool,
            &mut crash_history,
            Some("test-model"),
        ));
        assert!(!crash_history[0].respawn_in_flight);

        let dispatched = dispatch_pending(&mut pool, &mut queue, &inert_prompt_context());
        assert_eq!(dispatched.len(), 1);
        assert_eq!(dispatched[0].0, channel_id);
        assert_eq!(queue.pending_channels(), 0);
        assert_eq!(pool.task_map().len(), 1);
        let dispatched_batch = pool
            .task_map()
            .values()
            .next()
            .and_then(|meta| meta.recoverable_batch.as_ref())
            .expect("queue-mode dispatch retains its exact batch");
        assert_eq!(dispatched_batch.channel_id, channel_id);
        assert_eq!(dispatched_batch.events.len(), 1);
        assert_eq!(dispatched_batch.events[0].event.id, queued_event.id);
        assert!(
            dispatch_pending(&mut pool, &mut queue, &inert_prompt_context()).is_empty(),
            "queued turn dispatches exactly once"
        );
        assert!(matches!(
            respawn_rx.try_recv(),
            Err(tokio::sync::mpsc::error::TryRecvError::Disconnected)
        ));

        // The spawned task owns only the inert `cat` fixture. Abort it before
        // it can progress into any context or provider-facing operation.
        pool.join_set.shutdown().await;
        pool.task_map_mut().clear();
    }

    #[tokio::test]
    async fn failed_respawn_wake_clears_in_flight_and_reopens_circuit() {
        let mut pool = AgentPool::from_slots(vec![None]);
        let mut crash_history = vec![SlotCircuit {
            crash_times: Vec::new(),
            open_until: None,
            respawn_in_flight: true,
        }];

        assert!(!collect_respawn_result(
            RespawnResult {
                index: 0,
                result: Err(anyhow::anyhow!("synthetic respawn failure")),
            },
            &mut pool,
            &mut crash_history,
            None,
        ));
        assert!(!crash_history[0].respawn_in_flight);
        assert!(crash_history[0].open_until.is_some());
        assert!(!pool.any_idle());
    }

    /// Drive one error outcome through `handle_prompt_result` and return how
    /// many `turn_error` events it emitted to the observer feed.
    async fn turn_errors_emitted_for(outcome: PromptOutcome) -> usize {
        let agent = dummy_agent(0).await;
        let mut pool = AgentPool::from_slots(vec![None]);

        // `handle_prompt_result` asserts it removes exactly one in-flight task
        // for the completing agent (the slot was checked out, not idle). Mirror
        // the real dispatch path by registering a TaskMeta keyed on a genuine
        // `task::Id` — only obtainable from inside a spawned task.
        let task_id = pool.join_set.spawn(async {}).id();
        pool.task_map_mut().insert(
            task_id,
            crate::pool::TaskMeta {
                isolated_continuity: false,
                agent_index: 0,
                channel_id: None,
                turn_id: "test-turn-id".to_string(),
                recoverable_batch: None,
                control_tx: None,
                steer_tx: None,
            },
        );

        let mut queue = EventQueue::new(config::DedupMode::Queue);
        let config = test_config();
        let mut heartbeat_in_flight = false;
        let removed_channels = HashSet::new();
        let mut crash_history = vec![SlotCircuit {
            crash_times: Vec::new(),
            open_until: None,
            respawn_in_flight: false,
        }];
        let (respawn_tx, _respawn_rx) = mpsc::channel(8);
        let mut respawn_tasks = tokio::task::JoinSet::new();
        let observer = ObserverHandle::in_process();

        let result = PromptResult {
            agent,
            source: PromptSource::Channel(Uuid::new_v4()),
            turn_id: "test-turn-id".to_string(),
            outcome,
            private_output: None,
            batch: None,
        };

        handle_prompt_result(
            &mut pool,
            &mut queue,
            &config,
            config.identity.is_managed(),
            result,
            &mut heartbeat_in_flight,
            &removed_channels,
            &mut crash_history,
            &respawn_tx,
            &mut respawn_tasks,
            Some(observer.clone()),
            None,
        );

        let turn_errors: Vec<_> = observer
            .snapshot()
            .into_iter()
            .filter(|e| e.kind == "turn_error")
            .collect();
        assert!(
            turn_errors
                .iter()
                .all(|event| event.turn_id.as_deref() == Some("test-turn-id")),
            "turn_error must retain the completed turn id"
        );
        turn_errors.len()
    }

    async fn queue_after_application_error(
        managed_identity: bool,
        batch: FlushBatch,
    ) -> EventQueue {
        let channel_id = batch.channel_id;
        let agent = dummy_agent(0).await;
        let mut pool = AgentPool::from_slots(vec![None]);
        let task_id = pool.join_set.spawn(async {}).id();
        pool.task_map_mut().insert(
            task_id,
            crate::pool::TaskMeta {
                isolated_continuity: false,
                agent_index: 0,
                channel_id: Some(channel_id),
                turn_id: "retry-authority-turn".to_string(),
                recoverable_batch: None,
                control_tx: None,
                steer_tx: None,
            },
        );
        let mut queue = EventQueue::new(config::DedupMode::Queue);
        let config = test_config();
        let mut heartbeat_in_flight = false;
        let removed_channels = HashSet::new();
        let mut crash_history = vec![SlotCircuit {
            crash_times: Vec::new(),
            open_until: None,
            respawn_in_flight: false,
        }];
        let (respawn_tx, _respawn_rx) = mpsc::channel(8);
        let mut respawn_tasks = tokio::task::JoinSet::new();
        let result = PromptResult {
            agent,
            source: PromptSource::Channel(channel_id),
            turn_id: "retry-authority-turn".to_string(),
            outcome: PromptOutcome::Error(AcpError::AgentError {
                code: -32603,
                message: "provider overloaded".into(),
            }),
            private_output: None,
            batch: Some(batch),
        };

        handle_prompt_result(
            &mut pool,
            &mut queue,
            &config,
            managed_identity,
            result,
            &mut heartbeat_in_flight,
            &removed_channels,
            &mut crash_history,
            &respawn_tx,
            &mut respawn_tasks,
            None,
            None,
        );
        queue
    }

    #[tokio::test]
    async fn agent_exited_emits_exactly_one_feed_event() {
        assert_eq!(turn_errors_emitted_for(PromptOutcome::AgentExited).await, 1);
    }

    #[tokio::test]
    async fn panic_event_retains_task_turn_id() {
        let mut pool = AgentPool::from_slots(vec![]);
        let channel_id = Uuid::new_v4();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let abort_handle = pool.join_set.spawn(async move {
            let _ = started_tx.send(());
            std::future::pending::<()>().await;
        });
        let task_id = abort_handle.id();
        pool.task_map_mut().insert(
            task_id,
            crate::pool::TaskMeta {
                isolated_continuity: false,
                agent_index: 0,
                channel_id: Some(channel_id),
                turn_id: "panic-turn-id".to_string(),
                recoverable_batch: None,
                control_tx: None,
                steer_tx: None,
            },
        );
        started_rx.await.unwrap();
        abort_handle.abort();
        let join_error = pool.join_set.join_next().await.unwrap().unwrap_err();

        let mut queue = EventQueue::new(config::DedupMode::Queue);
        let config = test_config();
        let mut heartbeat_in_flight = false;
        let removed_channels = HashSet::new();
        let mut typing_channels = HashMap::new();
        let mut crash_history = vec![SlotCircuit {
            crash_times: Vec::new(),
            open_until: None,
            respawn_in_flight: false,
        }];
        let (respawn_tx, _respawn_rx) = mpsc::channel(8);
        let mut respawn_tasks = tokio::task::JoinSet::new();
        let observer = ObserverHandle::in_process();

        recover_panicked_agent(
            &mut pool,
            &mut queue,
            &config,
            join_error,
            &mut heartbeat_in_flight,
            &removed_channels,
            &mut typing_channels,
            &mut crash_history,
            &respawn_tx,
            &mut respawn_tasks,
            Some(observer.clone()),
        );

        let panic = observer
            .snapshot()
            .into_iter()
            .find(|event| event.kind == "agent_panic")
            .expect("panic recovery emits an observer event");
        assert_eq!(
            panic.channel_id.as_deref(),
            Some(channel_id.to_string().as_str())
        );
        assert_eq!(panic.turn_id.as_deref(), Some("panic-turn-id"));
    }

    #[tokio::test]
    async fn idle_timeout_emits_exactly_one_feed_event() {
        assert_eq!(
            turn_errors_emitted_for(PromptOutcome::Timeout(TimeoutKind::Idle)).await,
            1
        );
    }

    #[tokio::test]
    async fn hard_timeout_emits_exactly_one_feed_event() {
        assert_eq!(
            turn_errors_emitted_for(PromptOutcome::Timeout(TimeoutKind::Hard {
                recently_active: false
            }))
            .await,
            1
        );
    }

    #[tokio::test]
    async fn cancel_drain_timeout_emits_exactly_one_feed_event() {
        assert_eq!(
            turn_errors_emitted_for(PromptOutcome::CancelDrainTimeout(
                std::time::Duration::from_secs(5)
            ))
            .await,
            1
        );
    }

    #[test]
    fn only_failed_managed_channel_turns_require_explicit_owner_retry() {
        let channel = PromptSource::Channel(Uuid::new_v4());
        let failed_outcomes = [
            PromptOutcome::Error(AcpError::AgentError {
                code: -32603,
                message: "provider overloaded".into(),
            }),
            PromptOutcome::Error(AcpError::Io(std::io::Error::other("pipe broke"))),
            PromptOutcome::AgentExited,
            PromptOutcome::Timeout(TimeoutKind::Idle),
            PromptOutcome::Timeout(TimeoutKind::Hard {
                recently_active: true,
            }),
        ];

        for outcome in &failed_outcomes {
            assert_eq!(outcome.presentation_terminal_status(), "failed");
            assert!(managed_terminal_failure_requires_explicit_retry(
                true, &channel, outcome,
            ));
        }

        let cancelled = PromptOutcome::Cancelled;
        assert_eq!(cancelled.presentation_terminal_status(), "cancelled");
        assert!(
            !managed_terminal_failure_requires_explicit_retry(true, &channel, &cancelled),
            "intentional cancel/merge keeps its existing harness-owned continuation path"
        );
        let cancel_drain_timeout =
            PromptOutcome::CancelDrainTimeout(std::time::Duration::from_secs(5));
        assert_eq!(
            cancel_drain_timeout.presentation_terminal_status(),
            "cancelled"
        );
        assert!(
            !managed_terminal_failure_requires_explicit_retry(
                true,
                &channel,
                &cancel_drain_timeout,
            ),
            "cancel-drain recovery keeps the same intentional cancel/merge authority"
        );

        let legacy_error = PromptOutcome::Error(AcpError::AgentError {
            code: -32603,
            message: "provider overloaded".into(),
        });
        assert!(
            !managed_terminal_failure_requires_explicit_retry(false, &channel, &legacy_error),
            "legacy Queue mode keeps automatic retry authority"
        );
        assert!(
            !managed_terminal_failure_requires_explicit_retry(
                true,
                &PromptSource::Heartbeat,
                &legacy_error,
            ),
            "managed identity alone does not change non-channel work"
        );
    }

    #[tokio::test]
    async fn handle_prompt_result_gives_failed_managed_batch_only_owner_retry_authority() {
        let channel_id = Uuid::new_v4();
        let original_event = EventBuilder::new(Kind::Custom(9), "original request")
            .sign_with_keys(&Keys::generate())
            .unwrap();
        let batch = FlushBatch {
            channel_id,
            events: vec![BatchEvent {
                event: original_event.clone(),
                prompt_tag: "test".into(),
                exchange: None,
                received_at: std::time::Instant::now(),
            }],
            cancelled_events: vec![],
            cancel_reason: None,
        };

        let mut managed_queue = queue_after_application_error(true, batch.clone()).await;
        assert_eq!(managed_queue.pending_channels(), 0);
        assert_eq!(managed_queue.queued_event_count(&channel_id), 0);

        let fresh_event = EventBuilder::new(Kind::Custom(9), "explicit retry")
            .sign_with_keys(&Keys::generate())
            .unwrap();
        assert!(managed_queue.push(QueuedEvent {
            channel_id,
            event: fresh_event.clone(),
            received_at: std::time::Instant::now(),
            prompt_tag: "test".into(),
            exchange: None,
        }));
        let fresh_batch = managed_queue
            .flush_next()
            .expect("managed failure must leave no retry throttle on fresh owner traffic");
        assert_eq!(fresh_batch.events.len(), 1);
        assert_eq!(fresh_batch.events[0].event.id, fresh_event.id);

        let mut legacy_queue = queue_after_application_error(false, batch).await;
        assert_eq!(legacy_queue.pending_channels(), 1);
        assert_eq!(legacy_queue.queued_event_count(&channel_id), 1);
        assert!(
            legacy_queue.flush_next().is_none(),
            "legacy automatic retry must retain its backoff throttle"
        );
        assert_eq!(
            legacy_queue.drain_channel(channel_id),
            vec![original_event.id.to_hex()],
            "legacy Queue mode must preserve the exact original batch"
        );
    }

    /// idle_timeout outcome_label is "idle_timeout"; hard_timeout is "hard_timeout".
    #[tokio::test]
    async fn timeout_outcome_labels_differ() {
        let check_label = |outcome: PromptOutcome, expected_label: &'static str| async move {
            let agent = dummy_agent(0).await;
            let mut pool = AgentPool::from_slots(vec![None]);
            let task_id = pool.join_set.spawn(async {}).id();
            pool.task_map_mut().insert(
                task_id,
                crate::pool::TaskMeta {
                    isolated_continuity: false,
                    agent_index: 0,
                    channel_id: None,
                    turn_id: "test-turn-id".to_string(),
                    recoverable_batch: None,
                    control_tx: None,
                    steer_tx: None,
                },
            );
            let mut queue = EventQueue::new(config::DedupMode::Queue);
            let config = test_config();
            let mut heartbeat_in_flight = false;
            let removed_channels = HashSet::new();
            let mut crash_history = vec![SlotCircuit {
                crash_times: Vec::new(),
                open_until: None,
                respawn_in_flight: false,
            }];
            let (respawn_tx, _respawn_rx) = mpsc::channel(8);
            let mut respawn_tasks = tokio::task::JoinSet::new();
            let observer = ObserverHandle::in_process();
            let result = PromptResult {
                agent,
                source: PromptSource::Channel(Uuid::new_v4()),
                turn_id: "test-turn-id".to_string(),
                outcome,
                private_output: None,
                batch: None,
            };
            handle_prompt_result(
                &mut pool,
                &mut queue,
                &config,
                config.identity.is_managed(),
                result,
                &mut heartbeat_in_flight,
                &removed_channels,
                &mut crash_history,
                &respawn_tx,
                &mut respawn_tasks,
                Some(observer.clone()),
                None,
            );
            let events = observer.snapshot();
            let turn_error = events.iter().find(|e| e.kind == "turn_error").unwrap();
            assert_eq!(
                turn_error.payload["outcome"].as_str().unwrap(),
                expected_label
            );
        };
        check_label(PromptOutcome::Timeout(TimeoutKind::Idle), "idle_timeout").await;
        check_label(
            PromptOutcome::Timeout(TimeoutKind::Hard {
                recently_active: false,
            }),
            "hard_timeout",
        )
        .await;
        check_label(
            PromptOutcome::CancelDrainTimeout(std::time::Duration::from_secs(5)),
            "cancel_drain_timeout",
        )
        .await;
    }

    /// hard-cap timeout dead-letters immediately (no requeue); idle timeout is requeued.
    #[tokio::test]
    async fn hard_timeout_not_requeued_idle_timeout_is_requeued() {
        let make_batch = || {
            let keys = Keys::generate();
            let event = EventBuilder::new(Kind::Custom(9), "test")
                .sign_with_keys(&keys)
                .unwrap();
            FlushBatch {
                channel_id: Uuid::new_v4(),
                events: vec![BatchEvent {
                    event,
                    prompt_tag: "test".into(),
                    exchange: None,
                    received_at: std::time::Instant::now(),
                }],
                cancelled_events: vec![],
                cancel_reason: None,
            }
        };

        // Returns (pending_channels, queued_event_count_for_channel).
        let run = |outcome: PromptOutcome, batch: FlushBatch| async move {
            let channel_id = batch.channel_id;
            let agent = dummy_agent(0).await;
            let mut pool = AgentPool::from_slots(vec![None]);
            let task_id = pool.join_set.spawn(async {}).id();
            pool.task_map_mut().insert(
                task_id,
                crate::pool::TaskMeta {
                    isolated_continuity: false,
                    agent_index: 0,
                    channel_id: None,
                    turn_id: "test-turn-id".to_string(),
                    recoverable_batch: None,
                    control_tx: None,
                    steer_tx: None,
                },
            );
            let mut queue = EventQueue::new(config::DedupMode::Queue);
            let config = test_config();
            let mut heartbeat_in_flight = false;
            let removed_channels = HashSet::new();
            let mut crash_history = vec![SlotCircuit {
                crash_times: Vec::new(),
                open_until: None,
                respawn_in_flight: false,
            }];
            let (respawn_tx, _respawn_rx) = mpsc::channel(8);
            let mut respawn_tasks = tokio::task::JoinSet::new();
            let result = PromptResult {
                agent,
                source: PromptSource::Channel(channel_id),
                turn_id: "test-turn-id".to_string(),
                outcome,
                private_output: None,
                batch: Some(batch),
            };
            handle_prompt_result(
                &mut pool,
                &mut queue,
                &config,
                config.identity.is_managed(),
                result,
                &mut heartbeat_in_flight,
                &removed_channels,
                &mut crash_history,
                &respawn_tx,
                &mut respawn_tasks,
                None,
                None,
            );
            (
                queue.pending_channels(),
                queue.queued_event_count(&channel_id),
            )
        };

        // Hard timeout (not recently active): dead-lettered immediately.
        let hard_batch = make_batch();
        let (hard_channels, hard_events) = run(
            PromptOutcome::Timeout(TimeoutKind::Hard {
                recently_active: false,
            }),
            hard_batch,
        )
        .await;
        assert_eq!(
            hard_channels, 0,
            "hard-cap timeout (not recently active) must not requeue the batch"
        );
        assert_eq!(
            hard_events, 0,
            "hard-cap timeout (not recently active) must drop all events"
        );

        // Idle timeout: batch IS requeued (first attempt, not yet dead-lettered).
        let idle_batch = make_batch();
        let (idle_channels, idle_events) =
            run(PromptOutcome::Timeout(TimeoutKind::Idle), idle_batch).await;
        assert_eq!(
            idle_channels, 1,
            "idle timeout must requeue the batch for retry"
        );
        assert_eq!(
            idle_events, 1,
            "idle timeout must preserve the event for retry"
        );
    }

    #[tokio::test]
    async fn hard_timeout_recently_active_requeues_batch() {
        let channel_id = Uuid::new_v4();
        let make_batch = || {
            let keys = Keys::generate();
            let event = EventBuilder::new(Kind::Custom(9), "test")
                .sign_with_keys(&keys)
                .unwrap();
            FlushBatch {
                channel_id,
                events: vec![BatchEvent {
                    event,
                    prompt_tag: "test".into(),
                    exchange: None,
                    received_at: std::time::Instant::now(),
                }],
                cancelled_events: vec![],
                cancel_reason: None,
            }
        };

        let run = |outcome: PromptOutcome, batch: FlushBatch| async move {
            let channel_id = batch.channel_id;
            let agent = dummy_agent(0).await;
            let mut pool = AgentPool::from_slots(vec![None]);
            let task_id = pool.join_set.spawn(async {}).id();
            pool.task_map_mut().insert(
                task_id,
                crate::pool::TaskMeta {
                    isolated_continuity: false,
                    agent_index: 0,
                    channel_id: None,
                    turn_id: "test-turn-id".to_string(),
                    recoverable_batch: None,
                    control_tx: None,
                    steer_tx: None,
                },
            );
            let mut queue = EventQueue::new(config::DedupMode::Queue);
            let config = test_config();
            let mut heartbeat_in_flight = false;
            let removed_channels = HashSet::new();
            let mut crash_history = vec![SlotCircuit {
                crash_times: Vec::new(),
                open_until: None,
                respawn_in_flight: false,
            }];
            let (respawn_tx, _respawn_rx) = mpsc::channel(8);
            let mut respawn_tasks = tokio::task::JoinSet::new();
            let result = PromptResult {
                agent,
                source: PromptSource::Channel(channel_id),
                turn_id: "test-turn-id".to_string(),
                outcome,
                private_output: None,
                batch: Some(batch),
            };
            handle_prompt_result(
                &mut pool,
                &mut queue,
                &config,
                config.identity.is_managed(),
                result,
                &mut heartbeat_in_flight,
                &removed_channels,
                &mut crash_history,
                &respawn_tx,
                &mut respawn_tasks,
                None,
                None,
            );
            (
                queue.pending_channels(),
                queue.queued_event_count(&channel_id),
            )
        };

        let batch = make_batch();
        let (channels, events) = run(
            PromptOutcome::Timeout(TimeoutKind::Hard {
                recently_active: true,
            }),
            batch,
        )
        .await;
        assert_eq!(
            channels, 1,
            "hard-cap timeout with recent activity must requeue the batch"
        );
        assert_eq!(
            events, 1,
            "hard-cap timeout with recent activity must preserve the event"
        );
    }

    /// The hard-timeout `death_message` must report what actually happened to
    /// the batch, not just the `recently_active` eligibility flag: a
    /// recently-active batch within its retry budget is requeued, so the
    /// observer payload must say so.
    #[tokio::test]
    async fn hard_timeout_recently_active_requeue_success_reports_requeued_for_retry() {
        let channel_id = Uuid::new_v4();
        let agent = dummy_agent(0).await;
        let mut pool = AgentPool::from_slots(vec![None]);
        let task_id = pool.join_set.spawn(async {}).id();
        pool.task_map_mut().insert(
            task_id,
            crate::pool::TaskMeta {
                isolated_continuity: false,
                agent_index: 0,
                channel_id: None,
                turn_id: "test-turn-id".to_string(),
                recoverable_batch: None,
                control_tx: None,
                steer_tx: None,
            },
        );
        let mut queue = EventQueue::new(config::DedupMode::Queue);
        let config = test_config();
        let mut heartbeat_in_flight = false;
        let removed_channels = HashSet::new();
        let mut crash_history = vec![SlotCircuit {
            crash_times: Vec::new(),
            open_until: None,
            respawn_in_flight: false,
        }];
        let (respawn_tx, _respawn_rx) = mpsc::channel(8);
        let mut respawn_tasks = tokio::task::JoinSet::new();
        let observer = ObserverHandle::in_process();
        let batch = FlushBatch {
            channel_id,
            events: vec![BatchEvent {
                event: EventBuilder::new(Kind::Custom(9), "test")
                    .sign_with_keys(&Keys::generate())
                    .unwrap(),
                prompt_tag: "test".into(),
                exchange: None,
                received_at: std::time::Instant::now(),
            }],
            cancelled_events: vec![],
            cancel_reason: None,
        };
        let result = PromptResult {
            agent,
            source: PromptSource::Channel(channel_id),
            turn_id: "test-turn-id".to_string(),
            outcome: PromptOutcome::Timeout(TimeoutKind::Hard {
                recently_active: true,
            }),
            private_output: None,
            batch: Some(batch),
        };
        handle_prompt_result(
            &mut pool,
            &mut queue,
            &config,
            config.identity.is_managed(),
            result,
            &mut heartbeat_in_flight,
            &removed_channels,
            &mut crash_history,
            &respawn_tx,
            &mut respawn_tasks,
            Some(observer.clone()),
            None,
        );

        let events = observer.snapshot();
        let turn_error = events
            .iter()
            .find(|e| e.kind == "turn_error")
            .expect("exactly one turn_error event must be emitted");
        assert_eq!(
            turn_error.payload["error"].as_str().unwrap(),
            format!(
                "Agent turn exceeded the maximum duration ({}s) — requeued for retry (recently active)",
                config.max_turn_duration_secs
            ),
        );
        assert_eq!(
            queue.pending_channels(),
            1,
            "batch must be requeued, not dead-lettered, while within the retry budget"
        );
    }

    /// Same recently-active hard timeout, but the channel has already
    /// exhausted its retry budget ([`crate::queue::MAX_RETRIES`] prior
    /// attempts) — `queue.requeue()` dead-letters instead of requeueing, and
    /// the observer payload must report that fate, not the requeue wording
    /// above.
    #[tokio::test]
    async fn hard_timeout_recently_active_budget_exhausted_reports_dead_lettered() {
        let channel_id = Uuid::new_v4();
        let mut queue = EventQueue::new(config::DedupMode::Queue);
        // Simulate MAX_RETRIES prior failed attempts on this channel so the
        // upcoming requeue() call in handle_prompt_result crosses the
        // dead-letter threshold.
        queue.set_retry_count_for_test(channel_id, crate::queue::MAX_RETRIES);

        let agent = dummy_agent(0).await;
        let mut pool = AgentPool::from_slots(vec![None]);
        let task_id = pool.join_set.spawn(async {}).id();
        pool.task_map_mut().insert(
            task_id,
            crate::pool::TaskMeta {
                isolated_continuity: false,
                agent_index: 0,
                channel_id: None,
                turn_id: "test-turn-id".to_string(),
                recoverable_batch: None,
                control_tx: None,
                steer_tx: None,
            },
        );
        let config = test_config();
        let mut heartbeat_in_flight = false;
        let removed_channels = HashSet::new();
        let mut crash_history = vec![SlotCircuit {
            crash_times: Vec::new(),
            open_until: None,
            respawn_in_flight: false,
        }];
        let (respawn_tx, _respawn_rx) = mpsc::channel(8);
        let mut respawn_tasks = tokio::task::JoinSet::new();
        let observer = ObserverHandle::in_process();
        let batch = FlushBatch {
            channel_id,
            events: vec![BatchEvent {
                event: EventBuilder::new(Kind::Custom(9), "final-attempt")
                    .sign_with_keys(&Keys::generate())
                    .unwrap(),
                prompt_tag: "test".into(),
                exchange: None,
                received_at: std::time::Instant::now(),
            }],
            cancelled_events: vec![],
            cancel_reason: None,
        };
        let result = PromptResult {
            agent,
            source: PromptSource::Channel(channel_id),
            turn_id: "test-turn-id".to_string(),
            outcome: PromptOutcome::Timeout(TimeoutKind::Hard {
                recently_active: true,
            }),
            private_output: None,
            batch: Some(batch),
        };
        handle_prompt_result(
            &mut pool,
            &mut queue,
            &config,
            config.identity.is_managed(),
            result,
            &mut heartbeat_in_flight,
            &removed_channels,
            &mut crash_history,
            &respawn_tx,
            &mut respawn_tasks,
            Some(observer.clone()),
            None,
        );

        let events = observer.snapshot();
        let turn_error = events
            .iter()
            .find(|e| e.kind == "turn_error")
            .expect("exactly one turn_error event must be emitted");
        assert_eq!(
            turn_error.payload["error"].as_str().unwrap(),
            format!(
                "Agent turn exceeded the maximum duration ({}s) — dead-lettered (retry budget exhausted)",
                config.max_turn_duration_secs
            ),
        );
        assert_eq!(
            queue.queued_event_count(&channel_id),
            0,
            "batch with an exhausted retry budget must be dead-lettered, not requeued"
        );
    }

    /// Cancel-drain-timeout batches remain requeued as cancelled even for a
    /// managed turn (merge into the next flush, `CancelReason` preserved) —
    /// never dead-lettered like a real hard-cap. The agent itself is NOT
    /// returned to the idle pool: it is handed to `spawn_respawn_task` instead,
    /// mirroring a fatal `Timeout`.
    ///
    /// This reproduces the full steer-fallback incident, not just the
    /// original batch in isolation: the steer ack handler already released
    /// the new triggering event back to `queue` (`lib.rs`'s
    /// `ExpectedRunIdMissing` path) before the cancel-drain expiry fires. The
    /// next `flush_next()` must merge the surviving original event (via
    /// `cancelled_events`) with that already-queued new event (via `events`)
    /// exactly once each — proving no loss and no duplication.
    #[tokio::test]
    async fn cancel_drain_timeout_requeues_batch_and_does_not_return_agent() {
        let keys = Keys::generate();
        let original_event = EventBuilder::new(Kind::Custom(9), "original")
            .sign_with_keys(&keys)
            .unwrap();
        let new_event = EventBuilder::new(Kind::Custom(9), "new")
            .sign_with_keys(&keys)
            .unwrap();
        assert_ne!(
            original_event.id, new_event.id,
            "test fixture must use two distinct events"
        );
        let channel_id = Uuid::new_v4();
        let batch = FlushBatch {
            channel_id,
            events: vec![BatchEvent {
                event: original_event.clone(),
                prompt_tag: "test".into(),
                exchange: None,
                received_at: std::time::Instant::now(),
            }],
            cancelled_events: vec![],
            cancel_reason: Some(CancelReason::Steer),
        };

        let agent = dummy_agent(0).await;
        let mut pool = AgentPool::from_slots(vec![None]);
        let task_id = pool.join_set.spawn(async {}).id();
        pool.task_map_mut().insert(
            task_id,
            crate::pool::TaskMeta {
                isolated_continuity: false,
                agent_index: 0,
                channel_id: None,
                turn_id: "test-turn-id".to_string(),
                recoverable_batch: None,
                control_tx: None,
                steer_tx: None,
            },
        );
        let mut queue = EventQueue::new(config::DedupMode::Queue);
        // The steer ack handler releases the new event to the queue BEFORE
        // signaling the fallback ControlSignal::Steer that ultimately times
        // out on drain — so it is already queued by the time
        // handle_prompt_result runs.
        queue.push(QueuedEvent {
            channel_id,
            event: new_event.clone(),
            received_at: std::time::Instant::now(),
            prompt_tag: "test".into(),
            exchange: None,
        });
        let config = test_config();
        let mut heartbeat_in_flight = false;
        let removed_channels = HashSet::new();
        let mut crash_history = vec![SlotCircuit {
            crash_times: Vec::new(),
            open_until: None,
            respawn_in_flight: false,
        }];
        let (respawn_tx, _respawn_rx) = mpsc::channel(8);
        let mut respawn_tasks = tokio::task::JoinSet::new();
        let observer = ObserverHandle::in_process();
        let grace = std::time::Duration::from_secs(5);
        let result = PromptResult {
            agent,
            source: PromptSource::Channel(channel_id),
            turn_id: "test-turn-id".to_string(),
            outcome: PromptOutcome::CancelDrainTimeout(grace),
            private_output: None,
            batch: Some(batch),
        };

        handle_prompt_result(
            &mut pool,
            &mut queue,
            &config,
            true,
            result,
            &mut heartbeat_in_flight,
            &removed_channels,
            &mut crash_history,
            &respawn_tx,
            &mut respawn_tasks,
            Some(observer.clone()),
            None,
        );

        // Batch preserved as a cancelled merge, not dead-lettered — same
        // treatment as a normal `Cancelled` outcome. `handle_prompt_result`
        // already called `mark_complete` internally, releasing the channel.
        // `flush_next()` must merge the already-queued new event with the
        // preserved original: each exactly once, in the correct bucket.
        let requeued = queue.flush_next().expect("batch must be requeued");
        assert_eq!(
            requeued.events.len(),
            1,
            "exactly one new event must be in the regular events bucket"
        );
        assert_eq!(
            requeued.events[0].event.id, new_event.id,
            "the regular events bucket must hold the new (already-queued) event"
        );
        assert_eq!(
            requeued.cancelled_events.len(),
            1,
            "exactly one original event must be in the cancelled_events bucket"
        );
        assert_eq!(
            requeued.cancelled_events[0].event.id, original_event.id,
            "the cancelled_events bucket must hold the original (interrupted) event"
        );
        assert_ne!(
            requeued.events[0].event.id, requeued.cancelled_events[0].event.id,
            "the new and original events must not be the same event"
        );
        assert_eq!(
            requeued.cancel_reason,
            Some(CancelReason::Steer),
            "CancelReason must ride through to the requeued batch"
        );

        // Agent must NOT be back in the idle pool — it was handed to respawn.
        assert_eq!(
            pool.live_count(),
            0,
            "agent must not be returned to the pool after a cancel-drain timeout"
        );
        assert_eq!(
            respawn_tasks.len(),
            1,
            "a respawn task must be spawned for the poisoned agent"
        );

        // The observer payload must be fate-neutral: it names the grace and
        // the process replacement, and must NOT claim the batch was
        // preserved — that claim is false for explicit Stop/removed-channel
        // drops (see the sibling dropped-Stop test below), so the same
        // wording is used regardless of fate.
        let events = observer.snapshot();
        let turn_error = events
            .iter()
            .find(|e| e.kind == "turn_error")
            .expect("exactly one turn_error event must be emitted");
        assert_eq!(
            turn_error.payload["outcome"].as_str().unwrap(),
            "cancel_drain_timeout"
        );
        assert_eq!(
            turn_error.payload["error"].as_str().unwrap(),
            format!("Agent did not stop within {grace:?} after cancellation; the agent process is being replaced."),
            "observer message must name the actual grace and must not claim preservation"
        );
        assert_eq!(
            events.iter().filter(|e| e.kind == "turn_error").count(),
            1,
            "exactly one turn_error event must be emitted"
        );
    }

    /// Explicit Stop (`ControlSignal::Cancel`) on cancel-drain expiry drops
    /// the triggering batch — `requeue_cancelled_batch` returns `None` for
    /// `Cancel`/`Rotate`. The observer payload must be the SAME fate-neutral
    /// text as the preserved-Steer case above: it must never claim work was
    /// preserved when it was intentionally discarded. The poisoned agent is
    /// still respawned exactly as in the preserved case.
    #[tokio::test]
    async fn cancel_drain_timeout_dropped_stop_batch_none_same_neutral_payload() {
        let agent = dummy_agent(0).await;
        let mut pool = AgentPool::from_slots(vec![None]);
        let task_id = pool.join_set.spawn(async {}).id();
        pool.task_map_mut().insert(
            task_id,
            crate::pool::TaskMeta {
                isolated_continuity: false,
                agent_index: 0,
                channel_id: None,
                turn_id: "test-turn-id".to_string(),
                recoverable_batch: None,
                control_tx: None,
                steer_tx: None,
            },
        );
        let mut queue = EventQueue::new(config::DedupMode::Queue);
        let config = test_config();
        let mut heartbeat_in_flight = false;
        let removed_channels = HashSet::new();
        let mut crash_history = vec![SlotCircuit {
            crash_times: Vec::new(),
            open_until: None,
            respawn_in_flight: false,
        }];
        let (respawn_tx, _respawn_rx) = mpsc::channel(8);
        let mut respawn_tasks = tokio::task::JoinSet::new();
        let observer = ObserverHandle::in_process();
        let grace = std::time::Duration::from_secs(5);
        let result = PromptResult {
            agent,
            source: PromptSource::Channel(Uuid::new_v4()),
            turn_id: "test-turn-id".to_string(),
            outcome: PromptOutcome::CancelDrainTimeout(grace),
            private_output: None,
            // Explicit Stop already dropped the batch upstream in
            // `classify_control_cancel_failure` — `handle_prompt_result`
            // never sees one to requeue.
            batch: None,
        };

        handle_prompt_result(
            &mut pool,
            &mut queue,
            &config,
            config.identity.is_managed(),
            result,
            &mut heartbeat_in_flight,
            &removed_channels,
            &mut crash_history,
            &respawn_tx,
            &mut respawn_tasks,
            Some(observer.clone()),
            None,
        );

        // No batch to merge — the queue has nothing pending for any channel.
        assert_eq!(
            queue.pending_channels(),
            0,
            "a dropped Stop batch must not leave anything queued"
        );

        // Same respawn treatment as the preserved case: never returned idle.
        assert_eq!(
            pool.live_count(),
            0,
            "agent must not be returned to the pool after a cancel-drain timeout"
        );
        assert_eq!(
            respawn_tasks.len(),
            1,
            "a respawn task must be spawned for the poisoned agent"
        );

        // The observer payload is byte-identical to the preserved-Steer case:
        // fate-neutral, naming the grace, with no preservation claim.
        let events = observer.snapshot();
        let turn_error = events
            .iter()
            .find(|e| e.kind == "turn_error")
            .expect("exactly one turn_error event must be emitted");
        assert_eq!(
            turn_error.payload["outcome"].as_str().unwrap(),
            "cancel_drain_timeout"
        );
        assert_eq!(
            turn_error.payload["error"].as_str().unwrap(),
            format!("Agent did not stop within {grace:?} after cancellation; the agent process is being replaced."),
            "observer message must be fate-neutral even though the batch was dropped"
        );
        assert_eq!(
            events.iter().filter(|e| e.kind == "turn_error").count(),
            1,
            "exactly one turn_error event must be emitted"
        );
    }

    #[tokio::test]
    async fn transport_error_emits_exactly_one_feed_event() {
        let io = AcpError::Io(std::io::Error::other("pipe broke"));
        assert_eq!(turn_errors_emitted_for(PromptOutcome::Error(io)).await, 1);
    }

    #[tokio::test]
    async fn application_error_emits_exactly_one_feed_event() {
        let app = AcpError::IdleTimeout(std::time::Duration::from_secs(1));
        assert_eq!(turn_errors_emitted_for(PromptOutcome::Error(app)).await, 1);
    }
}

#[cfg(test)]
mod observer_payload_trim_tests {
    use super::*;

    fn event_with_payload(kind: &str, payload: serde_json::Value) -> observer::ObserverEvent {
        observer::ObserverEvent {
            seq: 1,
            timestamp: "2026-06-16T00:00:00Z".to_string(),
            kind: kind.to_string(),
            agent_index: Some(0),
            channel_id: Some("11111111-1111-1111-1111-111111111111".to_string()),
            session_id: Some("sess-1".to_string()),
            turn_id: Some("turn-1".to_string()),
            started_at: None,
            payload,
        }
    }

    fn serialized(event: &observer::ObserverEvent) -> String {
        serde_json::to_string(event).unwrap()
    }

    #[test]
    fn test_under_budget_frame_passes_through_byte_identical() {
        let mut event = event_with_payload("acp_read", serde_json::json!({ "body": "small" }));
        let before = serialized(&event);
        fit_observer_event_to_budget(&mut event);
        assert_eq!(
            serialized(&event),
            before,
            "under-budget frame must not be mutated"
        );
    }

    #[test]
    fn test_single_giant_leaf_is_elided_to_fit_with_envelope_intact() {
        let big = "x".repeat(100_000);
        let mut event = event_with_payload("acp_read", serde_json::json!({ "body": big }));
        fit_observer_event_to_budget(&mut event);

        assert!(
            serialized(&event).len() <= OBSERVER_MAX_PLAINTEXT_LEN,
            "frame must fit after trimming"
        );
        // Envelope intact.
        assert_eq!(event.kind, "acp_read");
        assert_eq!(event.turn_id.as_deref(), Some("turn-1"));
        assert_eq!(
            event.channel_id.as_deref(),
            Some("11111111-1111-1111-1111-111111111111")
        );
        assert_eq!(event.seq, 1);

        let leaf = event.payload["body"].as_str().unwrap();
        assert!(
            leaf.starts_with(&"x".repeat(OBSERVER_LEAF_RETAIN_BYTES)),
            "head retained"
        );
        assert!(
            leaf.ends_with(&"x".repeat(OBSERVER_LEAF_RETAIN_BYTES)),
            "tail retained"
        );
        // N in the marker is RAW bytes removed: original len minus retained len.
        let removed = 100_000 - leaf.chars().filter(|c| *c == 'x').count();
        assert!(
            leaf.contains(&format!("…[elided {removed} bytes]…")),
            "marker reports raw bytes removed"
        );
    }

    #[test]
    fn test_multi_block_prompt_retains_every_section_header_after_elision() {
        // The real session/prompt fix: format_prompt now emits one block per
        // section, so the observer payload is params.prompt = [{text: "[Base]…"},
        // {text: "[Agent Memory — core]…"}, … {text: "[Buzz event: …]…<huge>"}].
        // An oversized section is its own leaf, so eliding its body keeps the
        // leaf's head-3000 (which begins with the section's [Header] line) — every
        // header survives, so the desktop "Prompt context" panel counts them all.
        // This is the regression the single-fat-leaf shape caused (the trailing
        // [Buzz event] header fell into the elided middle and the count collapsed
        // to 1).
        let sections = [
            "[Base]\nyou are a helpful agent".to_string(),
            "[System]\npersona text".to_string(),
            "[Agent Memory — core]\nremember this".to_string(),
            "[Context]\nScope: thread".to_string(),
            // The triggering event body, oversized on its own.
            format!("[Buzz event: @mention]\nContent: {}", "E".repeat(90_000)),
        ];
        let block_refs: Vec<&str> = sections.iter().map(String::as_str).collect();
        // Mirror the wire shape build_prompt_params produces: each block is its
        // own {type:"text", text} leaf under params.prompt.
        let prompt_blocks: Vec<serde_json::Value> = block_refs
            .iter()
            .map(|text| serde_json::json!({ "type": "text", "text": text }))
            .collect();
        let mut event = event_with_payload(
            "acp_write",
            serde_json::json!({
                "method": "session/prompt",
                "params": { "sessionId": "sess-1", "prompt": prompt_blocks },
            }),
        );
        assert!(
            serialized(&event).len() > OBSERVER_MAX_PLAINTEXT_LEN,
            "precondition: oversized event body pushes the frame over the cap"
        );

        fit_observer_event_to_budget(&mut event);

        assert!(
            serialized(&event).len() <= OBSERVER_MAX_PLAINTEXT_LEN,
            "frame must fit after trimming"
        );
        let blocks = event.payload["params"]["prompt"]
            .as_array()
            .expect("prompt array survives");
        let texts: Vec<&str> = blocks.iter().map(|b| b["text"].as_str().unwrap()).collect();
        for header in [
            "[Base]",
            "[System]",
            "[Agent Memory — core]",
            "[Context]",
            "[Buzz event: @mention]",
        ] {
            assert!(
                texts.iter().any(|t| t.starts_with(header)),
                "section header {header} must survive at the head of its own block"
            );
        }
        // The oversized event body was elided in place (header kept, middle cut).
        let event_block = texts
            .iter()
            .find(|t| t.starts_with("[Buzz event: @mention]"))
            .unwrap();
        assert!(
            event_block.contains("…[elided"),
            "the oversized event body is elided, not dropped"
        );
    }

    #[test]
    fn test_multi_leaf_elides_largest_shrinkable_first_and_stops_when_it_fits() {
        // One leaf alone over the cap; a second smaller-but-still-large leaf.
        // Eliding the biggest should suffice, leaving the smaller intact.
        let mut event = event_with_payload(
            "acp_write",
            serde_json::json!({
                "huge": "a".repeat(90_000),
                "medium": "b".repeat(20_000),
            }),
        );
        fit_observer_event_to_budget(&mut event);

        assert!(serialized(&event).len() <= OBSERVER_MAX_PLAINTEXT_LEN);
        assert!(
            event.payload["huge"].as_str().unwrap().contains("…[elided"),
            "the largest leaf is elided"
        );
        assert_eq!(
            event.payload["medium"].as_str().unwrap().len(),
            20_000,
            "the smaller leaf is left untouched once the frame fits"
        );
    }

    #[test]
    fn test_coalesced_chunk_nested_leaf_is_reached_by_recursive_walk() {
        // The coalesced-chunk big leaf lives at params.update.content.text,
        // not a top-level field — the walk must recurse to reach it.
        let big = "z".repeat(80_000);
        let mut event = event_with_payload(
            "session_update",
            serde_json::json!({
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "text": big }
                    }
                }
            }),
        );
        fit_observer_event_to_budget(&mut event);

        assert!(serialized(&event).len() <= OBSERVER_MAX_PLAINTEXT_LEN);
        let text = event.payload["params"]["update"]["content"]["text"]
            .as_str()
            .unwrap();
        assert!(text.contains("…[elided"), "nested leaf was elided");
    }

    #[test]
    fn test_many_medium_leaves_terminate_via_stub() {
        // Many leaves each too small to shrink on their own (below 2x retain),
        // collectively over the cap. No leaf can strictly shrink, so the trimmer
        // must terminate via the stub rather than loop forever.
        let leaf = "m".repeat(OBSERVER_LEAF_RETAIN_BYTES); // shorter than head+tail → cannot shrink
        let items: Vec<serde_json::Value> = (0..40)
            .map(|_| serde_json::Value::String(leaf.clone()))
            .collect();
        let mut event = event_with_payload("acp_read", serde_json::json!({ "items": items }));
        assert!(
            serialized(&event).len() > OBSERVER_MAX_PLAINTEXT_LEN,
            "precondition: frame is over the cap"
        );

        fit_observer_event_to_budget(&mut event);

        assert!(serialized(&event).len() <= OBSERVER_MAX_PLAINTEXT_LEN);
        assert_eq!(
            event.payload["elided"].as_str().unwrap(),
            "acp_read payload too large",
            "fell back to the stub"
        );
        assert!(event.payload.get("originalBytes").is_some());
    }

    #[test]
    fn test_leaf_too_small_to_shrink_is_not_mutated() {
        // A frame already under budget whose only leaf is below the shrink floor:
        // nothing should change. (Under-budget short-circuits, and even if forced,
        // leaf_shrinks would reject it.)
        let short = "s".repeat(OBSERVER_LEAF_RETAIN_BYTES); // == head; cannot strictly shrink
        assert!(
            !leaf_shrinks(&short),
            "a leaf at the retain floor must not shrink"
        );
        let longer = "L".repeat(OBSERVER_LEAF_RETAIN_BYTES * 2 + 100);
        assert!(leaf_shrinks(&longer), "a clearly larger leaf must shrink");
    }

    #[test]
    fn test_utf8_multibyte_leaf_elides_on_char_boundary() {
        // A leaf of 3-byte chars (… = U+2026) — eliding must land on char
        // boundaries and never panic or produce invalid UTF-8.
        let big: String = "…".repeat(40_000); // 120_000 bytes
        let mut event = event_with_payload("acp_read", serde_json::json!({ "body": big }));
        fit_observer_event_to_budget(&mut event);

        assert!(serialized(&event).len() <= OBSERVER_MAX_PLAINTEXT_LEN);
        let leaf = event.payload["body"].as_str().unwrap();
        // Valid UTF-8 by construction (it's a &str); confirm head/tail are whole
        // multi-byte chars and the marker is present.
        assert!(leaf.starts_with('…'));
        assert!(leaf.ends_with('…'));
        assert!(leaf.contains("[elided"));
    }
}
