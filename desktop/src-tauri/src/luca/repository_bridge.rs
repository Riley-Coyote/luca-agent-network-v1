//! Desktop-owned repository work broker for managed residents.
//!
//! The MCP process receives a conversation-scoped local capability, never an
//! owner key, resident key, absolute repository path, or durable approval.

use std::{
    collections::{BTreeSet, HashMap},
    fs,
    io::{BufRead, BufReader, Read, Write},
    os::unix::net::{UnixListener, UnixStream},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    thread::{self, JoinHandle},
    time::Duration,
};

use chrono::Utc;
use luca_protocol::{
    canonical_sha256, CanonicalTimestamp, CapabilityKind, CapabilityReceiptStatus,
    CapabilityReceiptV1, CapabilityResourceV1, CapabilityRisk, Hex64, ManagedPermissionRequestV2,
    OpaqueId, RepositoryToolOperationV1, RepositoryToolReceiptStatusV1, RepositoryToolReceiptV1,
    RepositoryToolRequestV1, ResidentAccessLevel, SafeU53, Sha256Ref, CAPABILITY_RECEIPT_PROTOCOL,
    MANAGED_PERMISSION_V2_PROTOCOL, REPOSITORY_WORK_PROTOCOL,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

mod operations;
mod resident_directory;
mod surface_navigation;
mod conversation_images;

const BROKER_PROTOCOL: &str = "luca.repository.broker.v1";
const MAX_BROKER_FRAME_BYTES: usize = 768 * 1024;
const MAX_REPOSITORY_RECEIPTS: usize = 256;

#[derive(Clone)]
struct BrokerContext {
    owner_pubkey: Hex64,
    resident_pubkey: Hex64,
    session_epoch: SafeU53,
    binding_ref: Sha256Ref,
    /// Endpoint guard only, never used as persistent correspondence identity.
    workspace_relay_url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RepositoryMcpBootstrapV1<'a> {
    protocol: &'static str,
    endpoint: &'a str,
    master_capability: &'a str,
    resident_pubkey: &'a str,
    session_epoch: u64,
    binding_ref: &'a str,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RepositoryBrokerFrameV1 {
    protocol: String,
    capability: String,
    conversation_id: OpaqueId,
    operation: RepositoryToolOperationV1,
    arguments: Value,
    #[serde(default)]
    host_turn: Option<luca_protocol::RuntimeTaskTurnProofV1>,
}

#[derive(Serialize)]
struct RepositoryBrokerResponseV1 {
    protocol: &'static str,
    ok: bool,
    content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    receipt: Option<RepositoryToolReceiptV1>,
}

struct RepositoryBrokerOwner {
    active: Arc<AtomicBool>,
    socket_path: PathBuf,
    handle: JoinHandle<()>,
    resident_pubkey: String,
    session_epoch: u64,
}

impl RepositoryBrokerOwner {
    fn shutdown(self) {
        self.active.store(false, Ordering::SeqCst);
        crate::luca::managed_permission::cancel_resident_session(
            &self.resident_pubkey,
            self.session_epoch,
        );
        let _ = UnixStream::connect(&self.socket_path);
        let _ = self.handle.join();
        let _ = fs::remove_file(&self.socket_path);
    }
}

pub(crate) struct RepositoryBrokerLease {
    owner: Option<RepositoryBrokerOwner>,
    bootstrap_json: String,
}

impl RepositoryBrokerLease {
    pub(crate) fn bootstrap_json(&self) -> &str {
        &self.bootstrap_json
    }

    pub(crate) fn commit(mut self) -> Result<(), String> {
        let owner = self
            .owner
            .take()
            .ok_or_else(|| "repository broker lease is unavailable".to_owned())?;
        let resident = owner.resident_pubkey.clone();
        let mut registry = brokers()
            .lock()
            .map_err(|_| "repository broker registry is unavailable".to_owned())?;
        if registry.contains_key(&resident) {
            drop(registry);
            owner.shutdown();
            return Err("repository broker already exists for resident".into());
        }
        registry.insert(resident, owner);
        Ok(())
    }
}

impl Drop for RepositoryBrokerLease {
    fn drop(&mut self) {
        if let Some(owner) = self.owner.take() {
            owner.shutdown();
        }
    }
}

fn brokers() -> &'static Mutex<HashMap<String, RepositoryBrokerOwner>> {
    static BROKERS: OnceLock<Mutex<HashMap<String, RepositoryBrokerOwner>>> = OnceLock::new();
    BROKERS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn create_broker_lease(
    app: &AppHandle,
    owner_pubkey: Hex64,
    resident_pubkey: Hex64,
    session_epoch: SafeU53,
    binding_ref: Sha256Ref,
) -> Result<RepositoryBrokerLease, String> {
    let directory = repository_broker_directory();
    fs::create_dir_all(&directory)
        .map_err(|_| "repository broker cache could not be prepared".to_owned())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))
            .map_err(|_| "repository broker cache could not be secured".to_owned())?;
    }
    let socket_path = repository_broker_socket_path(&directory, session_epoch.get());
    let listener = UnixListener::bind(&socket_path)
        .map_err(|_| "repository broker endpoint could not be created".to_owned())?;
    listener
        .set_nonblocking(true)
        .map_err(|_| "repository broker endpoint could not be bounded".to_owned())?;
    let master_capability = random_capability()?;
    let endpoint = socket_path
        .to_str()
        .ok_or_else(|| "repository broker endpoint is invalid".to_owned())?;
    let bootstrap_json = serde_json::to_string(&RepositoryMcpBootstrapV1 {
        protocol: BROKER_PROTOCOL,
        endpoint,
        master_capability: master_capability.as_str(),
        resident_pubkey: resident_pubkey.as_str(),
        session_epoch: session_epoch.get(),
        binding_ref: binding_ref.as_str(),
    })
    .map_err(|_| "repository broker bootstrap is invalid".to_owned())?;
    let active = Arc::new(AtomicBool::new(true));
    let context = BrokerContext {
        owner_pubkey,
        resident_pubkey: resident_pubkey.clone(),
        session_epoch,
        binding_ref,
        workspace_relay_url: crate::relay::relay_ws_url_with_override(
            &app.state::<crate::app_state::AppState>(),
        ),
    };
    let thread_active = Arc::clone(&active);
    let app = app.clone();
    let handle = thread::Builder::new()
        .name("luca-repository-broker".into())
        .spawn(move || serve(listener, thread_active, app, context, master_capability))
        .map_err(|_| "repository broker could not start".to_owned())?;
    Ok(RepositoryBrokerLease {
        owner: Some(RepositoryBrokerOwner {
            active,
            socket_path,
            handle,
            resident_pubkey: resident_pubkey.as_str().to_owned(),
            session_epoch: session_epoch.get(),
        }),
        bootstrap_json,
    })
}

fn repository_broker_directory() -> PathBuf {
    static DIRECTORY: OnceLock<PathBuf> = OnceLock::new();
    DIRECTORY
        .get_or_init(|| {
            // Darwin limits Unix-domain socket paths to 103 visible bytes. App
            // cache paths can already exceed that before the unique endpoint
            // name is appended, so keep only the capability-bearing transport
            // in a private, process-owned short directory.
            PathBuf::from("/tmp").join(format!("luca-rb-{}", uuid::Uuid::new_v4().simple()))
        })
        .clone()
}

fn repository_broker_socket_path(directory: &std::path::Path, session_epoch: u64) -> PathBuf {
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    directory.join(format!("e{session_epoch}-{}.sock", &nonce[..16]))
}

pub(crate) fn stop_repository_broker(resident_pubkey: &str) -> Result<(), String> {
    let owner = brokers()
        .lock()
        .map_err(|_| "repository broker registry is unavailable".to_owned())?
        .remove(resident_pubkey);
    if let Some(owner) = owner {
        owner.shutdown();
    }
    Ok(())
}

pub(crate) fn derive_conversation_capability(
    master_capability: &str,
    conversation_id: &str,
) -> String {
    let mut digest = Sha256::new();
    digest.update(b"luca.repository.conversation-capability.v1\0");
    digest.update(master_capability.as_bytes());
    digest.update(b"\0");
    digest.update(conversation_id.as_bytes());
    format!("sha256:{}", hex::encode(digest.finalize()))
}

fn serve(
    listener: UnixListener,
    active: Arc<AtomicBool>,
    app: AppHandle,
    context: BrokerContext,
    master_capability: Sha256Ref,
) {
    let approvals = Arc::new(Mutex::new(BTreeSet::new()));
    while active.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, _)) => {
                if !active.load(Ordering::SeqCst) {
                    break;
                }
                let active = Arc::clone(&active);
                let app = app.clone();
                let context = context.clone();
                let master_capability = master_capability.clone();
                let approvals = Arc::clone(&approvals);
                let _ = thread::Builder::new()
                    .name("luca-repository-request".into())
                    .spawn(move || {
                        serve_connection(
                            stream,
                            &active,
                            &app,
                            &context,
                            &master_capability,
                            &approvals,
                        );
                    });
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(25));
            }
            Err(_) => break,
        }
    }
}

// Darwin inherits O_NONBLOCK from the listener into accepted sockets. Merely
// setting timeouts does not clear it: a fragmented request can be rejected, or
// a larger catalogue response can stop midway with WouldBlock. Each request
// thread owns one bounded blocking stream; the listener remains nonblocking.
fn prepare_repository_connection(stream: &UnixStream) -> std::io::Result<()> {
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))
}

fn serve_connection(
    stream: UnixStream,
    active: &Arc<AtomicBool>,
    app: &AppHandle,
    context: &BrokerContext,
    master_capability: &Sha256Ref,
    approvals: &Arc<Mutex<BTreeSet<String>>>,
) {
    if let Err(error) = prepare_repository_connection(&stream) {
        luca_log!(
            warn,
            "repository broker connection setup failed: {:?}",
            error.kind()
        );
        return;
    }
    let writer = match stream.try_clone() {
        Ok(writer) => writer,
        Err(_) => return,
    };
    let mut reader = BufReader::new(stream).take((MAX_BROKER_FRAME_BYTES + 1) as u64);
    let mut bytes = Vec::new();
    let response = match reader.read_until(b'\n', &mut bytes) {
        Ok(read) if read > 0 && bytes.len() <= MAX_BROKER_FRAME_BYTES && bytes.ends_with(b"\n") => {
            serde_json::from_slice::<RepositoryBrokerFrameV1>(&bytes)
                .map_err(|_| "repository broker request is invalid".to_owned())
                .and_then(|frame| {
                    handle_frame(
                        active,
                        app,
                        context,
                        master_capability,
                        approvals,
                        frame,
                        &writer,
                    )
                })
                .unwrap_or_else(error_response)
        }
        _ => error_response("repository broker request is unavailable".into()),
    };
    if let Ok(bytes) = serde_json::to_vec(&response) {
        let mut writer = writer;
        if let Err(error) = writer
            .write_all(&bytes)
            .and_then(|_| writer.write_all(b"\n"))
            .and_then(|_| writer.flush())
        {
            // Static category and byte count only: never frame content,
            // capabilities, paths, questions, or provider output.
            luca_log!(
                warn,
                "repository broker response write failed: {:?}; bytes={}",
                error.kind(),
                bytes.len()
            );
        }
    }
}

fn handle_frame(
    active: &Arc<AtomicBool>,
    app: &AppHandle,
    context: &BrokerContext,
    master_capability: &Sha256Ref,
    approvals: &Arc<Mutex<BTreeSet<String>>>,
    frame: RepositoryBrokerFrameV1,
    caller: &UnixStream,
) -> Result<RepositoryBrokerResponseV1, String> {
    if !active.load(Ordering::SeqCst)
        || frame.protocol != BROKER_PROTOCOL
        || frame.capability
            != derive_conversation_capability(
                master_capability.as_str(),
                frame.conversation_id.as_str(),
            )
    {
        return Err("repository broker capability is stale".into());
    }
    if frame.operation == RepositoryToolOperationV1::OperatorOpenSurface {
        return surface_navigation::request(app, context, &frame.conversation_id, frame.arguments, active, caller);
    }
    if matches!(frame.operation, RepositoryToolOperationV1::SendAgentInboxMessage | RepositoryToolOperationV1::ReplyAgentInboxTask) {
        let input: super::agent_inbox_actions::AgentMessageInput = serde_json::from_value(frame.arguments)
            .map_err(|_| "agent inbox message arguments are invalid")?;
        let is_reply = frame.operation == RepositoryToolOperationV1::ReplyAgentInboxTask;
        if is_reply != input.exchange_id.is_some() || is_reply != input.reply_event_id.is_some() {
            return Err("new requests have no task/reply target; replies require both exact task and message".into());
        }
        let content = super::agent_inbox_actions::send(app, &context.owner_pubkey, &context.resident_pubkey,
            context.session_epoch.get(), &frame.conversation_id, &context.workspace_relay_url, input)?.to_string();
        if !active.load(Ordering::SeqCst) {
            return Err("agent inbox publication may have been accepted, but its resident session ended; retry the same idempotency key only".into());
        }
        return Ok(RepositoryBrokerResponseV1 { protocol: BROKER_PROTOCOL, ok: true, content, receipt: None });
    }
    if matches!(frame.operation, RepositoryToolOperationV1::ReadAgentInbox | RepositoryToolOperationV1::ReadAgentInboxTask) {
        if crate::relay::relay_ws_url_with_override(&app.state::<crate::app_state::AppState>())
            != context.workspace_relay_url {
            return Err("inbox resident session belongs to another workspace".into());
        }
        let scope = tauri::async_runtime::block_on(super::agent_inbox::active_scope(app))?;
        if scope.owner_pubkey != context.owner_pubkey {
            return Err("inbox resident session belongs to another owner".into());
        }
        let content = if frame.operation == RepositoryToolOperationV1::ReadAgentInbox {
            let query = serde_json::from_value(frame.arguments)
                .map_err(|_| "inbox query arguments are invalid")?;
            let page = tauri::async_runtime::block_on(super::agent_inbox::query_for_actor(
                app, context.resident_pubkey.clone(), query,
            ))?;
            serde_json::to_string(&page).map_err(|_| "inbox page could not be encoded")?
        } else {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct TaskArgs { exchange_id: Hex64, cursor: Option<super::agent_inbox::InboxCursor> }
            let args: TaskArgs = serde_json::from_value(frame.arguments)
                .map_err(|_| "inbox task arguments are invalid")?;
            tauri::async_runtime::block_on(super::agent_inbox::read_task_page_for_actor(
                app, context.resident_pubkey.clone(), args.exchange_id, args.cursor,
            ))?.to_string()
        };
        let mut returned: serde_json::Value = serde_json::from_str(&content)
            .map_err(|_| "inbox response is invalid")?;
        let returned_scope: super::agent_inbox::InboxScope = serde_json::from_value(returned["scope"].clone())
            .map_err(|_| "inbox response scope is invalid")?;
        if !active.load(Ordering::SeqCst)
            || crate::relay::relay_ws_url_with_override(&app.state::<crate::app_state::AppState>()) != context.workspace_relay_url
            || returned_scope != scope
            || tauri::async_runtime::block_on(super::agent_inbox::active_scope(app))? != scope {
            return Err("inbox resident session ended during read".into());
        }
        super::agent_inbox::label_owner_controls_for_resident(&mut returned);
        return Ok(RepositoryBrokerResponseV1 { protocol: BROKER_PROTOCOL, ok: true, content: returned.to_string(), receipt: None });
    }
    if matches!(frame.operation, RepositoryToolOperationV1::ConfigureCompanion | RepositoryToolOperationV1::ReadConversationImage) {
        let mut probe = caller.try_clone().map_err(|_| "Companion caller unavailable.")?;
        probe.set_read_timeout(Some(Duration::from_millis(50))).map_err(|_| "Companion caller cannot be monitored.")?;
        let scope = crate::luca::resident_proposals::ResidentProposalScope {
            owner: context.owner_pubkey.clone(), resident: context.resident_pubkey.clone(),
            session_epoch: context.session_epoch, binding: context.binding_ref.clone(),
            conversation: frame.conversation_id, active: Arc::clone(active),
        };
        let content = if frame.operation == RepositoryToolOperationV1::ConfigureCompanion {
            crate::commands::companion_configuration::configure(app, scope, frame.arguments,
                || crate::luca::resident_proposals::caller_disconnected(&mut probe))?
        } else {
            conversation_images::read(app, &scope, frame.arguments)?
        };
        return Ok(RepositoryBrokerResponseV1 { protocol: BROKER_PROTOCOL, ok: true, content, receipt: None });
    }
    if frame.operation == RepositoryToolOperationV1::ListResidentRuntimes {
        return crate::luca::resident_proposals::consent::list_resident_runtimes(
            app,
            frame.arguments,
        )
        .map(|content| RepositoryBrokerResponseV1 {
            protocol: BROKER_PROTOCOL,
            ok: true,
            content,
            receipt: None,
        });
    }
    if frame.operation == RepositoryToolOperationV1::OperatorStatus {
        if frame
            .arguments
            .as_object()
            .is_none_or(|arguments| !arguments.is_empty())
        {
            return Err("operator status arguments are invalid".into());
        }
        return operator_status(app, context);
    }
    if matches!(
        frame.operation,
        RepositoryToolOperationV1::ProposeResident
            | RepositoryToolOperationV1::ProposeRepositoryConnection
            | RepositoryToolOperationV1::ProposeProject
    ) {
        let mut probe = caller
            .try_clone()
            .map_err(|_| "resident proposal caller is unavailable".to_owned())?;
        probe
            .set_read_timeout(Some(Duration::from_millis(50)))
            .map_err(|_| "resident proposal caller cannot be monitored".to_owned())?;
        let scope = crate::luca::resident_proposals::ResidentProposalScope {
            owner: context.owner_pubkey.clone(),
            resident: context.resident_pubkey.clone(),
            session_epoch: context.session_epoch,
            binding: context.binding_ref.clone(),
            conversation: frame.conversation_id,
            active: Arc::clone(active),
        };
        let cancelled = move || crate::luca::resident_proposals::caller_disconnected(&mut probe);
        let result = if frame.operation == RepositoryToolOperationV1::ProposeProject {
            crate::luca::project_proposals::propose_project(app, scope, frame.arguments, cancelled)
        } else if frame.operation == RepositoryToolOperationV1::ProposeRepositoryConnection {
            crate::luca::repository_connection_proposals::propose_repository_connection(
                app,
                scope,
                frame.arguments,
                cancelled,
            )
        } else {
            crate::luca::resident_proposals::propose_resident(
                app,
                scope,
                frame.arguments,
                cancelled,
            )
        };
        return result.map(|content| RepositoryBrokerResponseV1 {
            protocol: BROKER_PROTOCOL,
            ok: true,
            content,
            receipt: None,
        });
    }
    if frame.operation == RepositoryToolOperationV1::ListRuntimeTaskSessions {
        let mut probe = caller
            .try_clone()
            .map_err(|_| "Native session lookup caller is unavailable.".to_owned())?;
        probe
            .set_read_timeout(Some(Duration::from_millis(50)))
            .map_err(|_| "Native session lookup caller cannot be monitored.".to_owned())?;
        return crate::luca::runtime_tasks::list_runtime_task_sessions_for_resident(
            app,
            crate::luca::runtime_tasks::RuntimeTaskAccessScopeV1 {
                owner_pubkey: context.owner_pubkey.clone(),
                resident_pubkey: context.resident_pubkey.clone(),
                session_epoch: context.session_epoch,
                binding_ref: context.binding_ref.clone(),
                conversation_id: frame.conversation_id.clone(),
                active: Arc::clone(active),
            },
            frame.arguments,
            || {
                !active.load(Ordering::SeqCst)
                    || crate::luca::resident_proposals::caller_disconnected(&mut probe)
            },
        )
        .map(|content| RepositoryBrokerResponseV1 {
            protocol: BROKER_PROTOCOL,
            ok: true,
            content,
            receipt: None,
        });
    }
    if frame.operation == RepositoryToolOperationV1::ProposeRuntimeTask {
        // Only the harness-local exact-turn gate can mint this signature.
        // A stale supplied proof is an error, never a fallback to whichever
        // owner turn is currently active in the conversation.
        let host_trigger = if let Some(proof) = &frame.host_turn {
            let expected = luca_protocol::runtime_task_turn_signature(
                master_capability,
                &context.resident_pubkey,
                context.session_epoch,
                &context.binding_ref,
                &frame.conversation_id,
                proof,
                &frame.arguments,
            )?;
            if !luca_protocol::runtime_task_turn_signature_matches(&expected, &proof.signature) {
                return Err("Runtime task host turn proof is invalid.".into());
            }
            let store = super::managed_dispatch_store::global_dispatch_store(app)?;
            let guard = store
                .lock()
                .map_err(|_| "Runtime task turn authority is unavailable.")?;
            let dispatch = guard
                .recheck_communication_turn(
                    proof.trigger_event_id.as_str(),
                    context.resident_pubkey.as_str(),
                    frame.conversation_id.as_str(),
                    context.session_epoch.get(),
                    u64::try_from(Utc::now().timestamp())
                        .map_err(|_| "Runtime task clock is invalid.")?,
                )
                .map_err(|_| "Runtime task host turn is stale or stopped.")?;
            if dispatch.owner_pubkey != context.owner_pubkey.as_str()
                || dispatch.descendant_depth != 0
            {
                return Err("Runtime task requires an ordinary owner turn.".into());
            }
            Some(proof.trigger_event_id.clone())
        } else {
            None
        };
        let mut probe = caller
            .try_clone()
            .map_err(|_| "Runtime task caller is unavailable.".to_owned())?;
        probe
            .set_read_timeout(Some(Duration::from_millis(50)))
            .map_err(|_| "Runtime task caller cannot be monitored.".to_owned())?;
        return crate::luca::runtime_tasks::propose_runtime_task(
            app,
            crate::luca::runtime_tasks::RuntimeTaskAccessScopeV1 {
                owner_pubkey: context.owner_pubkey.clone(),
                resident_pubkey: context.resident_pubkey.clone(),
                session_epoch: context.session_epoch,
                binding_ref: context.binding_ref.clone(),
                conversation_id: frame.conversation_id.clone(),
                active: Arc::clone(active),
            },
            host_trigger,
            frame.arguments,
            || {
                !active.load(Ordering::SeqCst)
                    || crate::luca::resident_proposals::caller_disconnected(&mut probe)
            },
        )
        .map(|content| RepositoryBrokerResponseV1 {
            protocol: BROKER_PROTOCOL,
            ok: true,
            content,
            receipt: None,
        });
    }
    if frame.operation == RepositoryToolOperationV1::CheckRuntimeTaskSession {
        return crate::luca::runtime_tasks::check_runtime_task_session_for_resident(
            app,
            context.resident_pubkey.as_str(),
            frame.conversation_id.as_str(),
            frame.arguments,
        )
        .map(|content| RepositoryBrokerResponseV1 {
            protocol: BROKER_PROTOCOL,
            ok: true,
            content,
            receipt: None,
        });
    }
    if frame.operation == RepositoryToolOperationV1::ReadRuntimeTaskResult {
        return crate::luca::runtime_tasks::read_runtime_task_result_for_resident(
            app,
            context.resident_pubkey.as_str(),
            frame.conversation_id.as_str(),
            frame.arguments,
        )
        .map(|content| RepositoryBrokerResponseV1 {
            protocol: BROKER_PROTOCOL,
            ok: true,
            content,
            receipt: None,
        });
    }
    if frame.operation == RepositoryToolOperationV1::List {
        if frame
            .arguments
            .as_object()
            .is_none_or(|arguments| !arguments.is_empty())
        {
            return Err("repositories arguments are invalid".into());
        }
        if crate::luca::resident_capability_authority::effective_access(
            app,
            context.owner_pubkey.as_str(),
            context.resident_pubkey.as_str(),
        )? == ResidentAccessLevel::Restricted
            && !inventory_permission_granted(app, context, &frame.conversation_id)?
        {
            return Ok(RepositoryBrokerResponseV1 {
                protocol: BROKER_PROTOCOL,
                ok: false,
                content: "Repository inventory was not approved.".into(),
                receipt: None,
            });
        }
        return list_repositories(app, context);
    }

    let prepared = operations::prepare(frame.operation, &frame.arguments)?;
    let source_id = OpaqueId::parse(prepared.source_id)
        .map_err(|_| "repository source ID is invalid".to_owned())?;
    let fingerprint = operation_fingerprint(frame.operation, &source_id, &frame.arguments)?;
    let request = repository_request(
        context,
        frame.conversation_id,
        source_id.clone(),
        frame.operation,
        fingerprint.clone(),
        prepared.relative_paths,
        prepared.display_summary,
    )?;
    request
        .validate()
        .map_err(|_| "repository tool request is invalid".to_owned())?;
    let state = app.state::<crate::app_state::AppState>();
    state
        .authorized_repository_root(
            &context.owner_pubkey,
            &context.resident_pubkey,
            &context.binding_ref,
            &source_id,
        )
        .map_err(|error| error.code().to_owned())?;

    let access = crate::luca::resident_capability_authority::effective_access(
        app,
        context.owner_pubkey.as_str(),
        context.resident_pubkey.as_str(),
    )?;
    if (frame.operation.requires_permission() || access == ResidentAccessLevel::Restricted)
        && !permission_granted(
            app,
            context.owner_pubkey.as_str(),
            &request,
            approvals,
            active,
        )?
    {
        let receipt = receipt(&request, RepositoryToolReceiptStatusV1::Denied, 0)?;
        retain_receipt(&state, receipt.clone());
        record_capability_receipt(
            app,
            context.owner_pubkey.as_str(),
            &request,
            CapabilityReceiptStatus::Cancelled,
            "The repository operation was denied or cancelled.",
        )?;
        return Ok(RepositoryBrokerResponseV1 {
            protocol: BROKER_PROTOCOL,
            ok: false,
            content: "Repository operation was not approved.".into(),
            receipt: Some(receipt),
        });
    }
    if !active.load(Ordering::SeqCst) {
        return Err("repository broker capability is stale".into());
    }
    record_capability_receipt(
        app,
        context.owner_pubkey.as_str(),
        &request,
        CapabilityReceiptStatus::Approved,
        "The repository operation was approved for execution.",
    )?;
    let _operation_guard = state
        .repository_work_lock
        .lock()
        .map_err(|_| "repository work authority is unavailable".to_owned())?;
    let root = state
        .authorized_repository_root(
            &context.owner_pubkey,
            &context.resident_pubkey,
            &context.binding_ref,
            &source_id,
        )
        .map_err(|error| error.code().to_owned())?;
    match operations::execute(&root, frame.operation, &frame.arguments) {
        Ok(result) => {
            let receipt = receipt(
                &request,
                RepositoryToolReceiptStatusV1::Completed,
                result.changed_path_count,
            )?;
            retain_receipt(&state, receipt.clone());
            let receipt_persistence = record_capability_receipt(
                app,
                context.owner_pubkey.as_str(),
                &request,
                CapabilityReceiptStatus::Committed,
                "The repository operation completed and was validated.",
            );
            Ok(preserve_terminal_operation_truth(
                RepositoryBrokerResponseV1 {
                    protocol: BROKER_PROTOCOL,
                    ok: true,
                    content: result.content,
                    receipt: Some(receipt),
                },
                receipt_persistence,
                "committed",
            ))
        }
        Err(error) => {
            let receipt = receipt(&request, RepositoryToolReceiptStatusV1::Failed, 0)?;
            retain_receipt(&state, receipt.clone());
            let receipt_persistence = record_capability_receipt(
                app,
                context.owner_pubkey.as_str(),
                &request,
                CapabilityReceiptStatus::Failed,
                "The repository operation failed without a committed success.",
            );
            Ok(preserve_terminal_operation_truth(
                RepositoryBrokerResponseV1 {
                    protocol: BROKER_PROTOCOL,
                    ok: false,
                    content: error,
                    receipt: Some(receipt),
                },
                receipt_persistence,
                "failed",
            ))
        }
    }
}

fn preserve_terminal_operation_truth<T>(
    response: T,
    receipt_persistence: Result<(), String>,
    terminal_status: &'static str,
) -> T {
    if receipt_persistence.is_err() {
        luca_log!(warn,
            "buzz-desktop: capability receipt persistence failed after terminal repository operation ({terminal_status})"
        );
    }
    response
}

fn list_repositories(
    app: &AppHandle,
    context: &BrokerContext,
) -> Result<RepositoryBrokerResponseV1, String> {
    let state = app.state::<crate::app_state::AppState>();
    let repositories = state
        .authorized_repositories(
            &context.owner_pubkey,
            &context.resident_pubkey,
            &context.binding_ref,
        )
        .map_err(|error| error.code().to_owned())?
        .into_iter()
        .map(|repository| {
            serde_json::json!({
                "sourceId": repository.source_id.as_str(),
                "name": repository.display_name,
            })
        })
        .collect::<Vec<_>>();
    let content = serde_json::to_string(&serde_json::json!({"repositories": repositories}))
        .map_err(|_| "repository inventory response is invalid".to_owned())?;
    Ok(RepositoryBrokerResponseV1 {
        protocol: BROKER_PROTOCOL,
        ok: true,
        content,
        receipt: None,
    })
}

fn companion_return_status(
    work: &super::companion_initiative::InitiativePolicyV1,
    awareness_paused: bool,
) -> serde_json::Value {
    serde_json::json!({
        "consentPresent":work.return_consent.is_some(),
        "blockedByPause":awareness_paused || work.paused || !work.enabled,
        "maxPerRollingDay":work.max_outreach_per_24h,
        "quietHoursLocal":work.return_consent.as_ref().map(|consent| serde_json::json!({
            "startMinute":consent.quiet_start_minute,"endMinute":consent.quiet_end_minute
        })),
        "readiness":"Consent presence is not delivery readiness; source, identity, runtime, quiet hours and rate limits are checked again before delivery."
    })
}

fn companion_status(app: &AppHandle, state: &crate::app_state::AppState, context: &BrokerContext) -> serde_json::Value {
    (|| -> Option<serde_json::Value> {
        let awareness = state.companion_awareness.resident_state(&context.owner_pubkey, &context.resident_pubkey).ok()?;
        let grants = state.companion_awareness.list_grants(&context.owner_pubkey, &context.resident_pubkey, 64).ok()?;
        let profiles = state.companion_sources.list_profiles(&context.owner_pubkey, &context.resident_pubkey).ok()?;
        let now = crate::luca::continuity_jobs::current_canonical_timestamp().ok()?;
        let live = state.companion_sources.snapshot(&context.owner_pubkey, &context.resident_pubkey, &now).ok()?;
        let references = live.references();
        let sources = profiles.iter().map(|profile| {
            let key = profile.selection.grant_key();
            let grant = grants.entries.iter().find(|entry| entry.grant.source_id == key.source.source_id && entry.grant.device_id == key.source.device_id);
            let active = grant.is_some_and(|entry| entry.grant.state == luca_protocol::AwarenessGrantStateV1::Active);
            let observing = active && grant.is_some_and(|entry| entry.grant.choices.observe);
            let sharing = state.companion_awareness.recheck_native_history_choice(&context.owner_pubkey, key, &context.binding_ref).is_ok();
            let last = references.iter().filter(|r| r.source_id == key.source.source_id && r.device_id == key.source.device_id).map(|r| r.captured_at.as_str()).max();
            serde_json::json!({"harness": match profile.selection.kind() {
                crate::luca::companion_awareness::native_profile::NativeProfileKindV1::ClaudeProjects => "claude_code",
                crate::luca::companion_awareness::native_profile::NativeProfileKindV1::CodexSessions => "codex",
            }, "observationAllowed":observing,
                "followingNow":observing && !awareness.paused && live.collecting.contains(key),
                "keepNotesAllowed":state.companion_awareness.recheck_semantic_note_choice(&context.owner_pubkey, key, &context.binding_ref).is_ok(),
                "activityInChatAllowed":sharing,"resumeOnLaunch":profile.follow_on_launch,
                "latestAvailableObservationAt":last})
        }).collect::<Vec<_>>();
        let scope = crate::luca::companion_initiative::host_scope::home_scope(state, &context.owner_pubkey, &context.resident_pubkey).ok()?;
        let work = state.companion_initiative.with_control(&scope, |store| store.policy(&scope)).ok()?;
        Some(serde_json::json!({"availability":"ready","awarenessPaused":awareness.paused,
            "awarenessRevision":awareness.revision,"selectedGrantCount":grants.entries.len(),
            "sources":sources,"sourceListTruncated":grants.truncated,
            "backgroundEnabled":work.enabled,"backgroundPaused":work.paused,"backgroundRevision":work.revision,
            "proactiveReturns":companion_return_status(&work, awareness.paused),
            "pausePersistsAcrossLaunch":true,"resumeOnLaunchRequiresUnpaused":true,
            "memoryEnabled":crate::luca::continuity_jobs::continuity_mode(app, &context.owner_pubkey, &context.resident_pubkey).ok().map(|mode| mode == luca_protocol::ResidentContinuityModeV1::Enabled),
            "recentNoteReceipt":crate::commands::companion_notes::status(&context.owner_pubkey, &context.resident_pubkey),
            "activityInChatReady":crate::luca::managed_dispatch_store::ordinary_turn_awareness_consumers_ready(),
            "configurationTool":"configure_companion","reviewSurface":"companion",
            "reviewPurpose":"advanced_controls_only","effect":"status_only","observedBodiesIncluded":false,
            "statusExplanation":"observedBodiesIncluded=false means this status response contains no private excerpts, NOT that sharing is disabled. Use per-source activityInChatAllowed and followingNow. keepNotesAllowed is permission, not proof a note was created. No latestAvailableObservationAt means no unexpired sample is currently buffered, not necessarily a failed watcher."}))
    })().unwrap_or_else(||serde_json::json!({"availability":"unavailable","effect":"status_only","observedBodiesIncluded":false}))
}

fn operator_status(
    app: &AppHandle,
    context: &BrokerContext,
) -> Result<RepositoryBrokerResponseV1, String> {
    let records = resident_directory::HydratedRecords::load(app)?;
    let record = records
        .iter()
        .find(|record| {
            record
                .pubkey
                .eq_ignore_ascii_case(context.resident_pubkey.as_str())
        })
        .ok_or_else(|| "managed resident is unavailable".to_string())?;
    let personas = crate::managed_agents::load_personas(app)?;
    let (directory, process_status) =
        resident_directory::snapshot(app, context, &records, &personas);
    let runtime = resident_directory::runtime_status(record, &personas, process_status);
    let discovery = crate::managed_agents::discover_native_resident_outcome();
    let hermes_candidates = discovery
        .runtimes
        .iter()
        .filter(|runtime| runtime.native_type == crate::managed_agents::NativeRuntimeKind::Hermes)
        .map(|runtime| runtime.candidates.len())
        .sum::<usize>();
    let openclaw_candidates = discovery
        .runtimes
        .iter()
        .filter(|runtime| runtime.native_type == crate::managed_agents::NativeRuntimeKind::Openclaw)
        .map(|runtime| runtime.candidates.len())
        .sum::<usize>();
    let state = app.state::<crate::app_state::AppState>();
    let brain = match state.read_owner_brain_catalog(&context.owner_pubkey) {
        Ok(catalog) => serde_json::json!({
            "state": "ready",
            "sourceCount": catalog.sources.len(),
            "residentGrantCount": catalog.grants.iter().filter(|entry| {
                entry.grant.resident_pubkey == context.resident_pubkey
            }).count(),
        }),
        Err(error) => serde_json::json!({
            "state": error.code(),
            "sourceCount": 0,
            "residentGrantCount": 0,
        }),
    };
    let access = crate::luca::resident_capability_authority::effective_access(
        app,
        context.owner_pubkey.as_str(),
        context.resident_pubkey.as_str(),
    )?;
    let onboarding = crate::luca::resident_capability_authority::onboarding_status(
        app,
        context.owner_pubkey.as_str(),
    )?;
    let capability_receipt_count = crate::luca::resident_capability_authority::receipt_count(
        app,
        context.owner_pubkey.as_str(),
    )?;
    let content = serde_json::to_string(&serde_json::json!({
        "schemaVersion": 1,
        "onboarding": {
            "state": onboarding.as_ref().map(|status| if status.completed { "complete" } else { "incomplete" }).unwrap_or("unknown"),
            "chapter": onboarding.as_ref().map(|status| status.chapter.as_str()),
            "resumeAction": "open_onboarding",
        },
        "ownerProfile": { "available": true },
        "runtime": runtime,
        "residentDirectory": directory,
        "nativeAgentCandidates": {
            "hermes": hermes_candidates,
            "openclaw": openclaw_candidates,
        },
        "brain": brain,
        "companion": companion_status(app, &state, context),
        "recoveryBackup": {
            "state": "not_observable",
            "reason": "Polyphonic does not retain exported-backup destinations or passphrases."
        },
        "accessLevel": access,
        "localCapabilityReceiptCount": capability_receipt_count,
        "capabilityCategories": [
            "filesystem_read", "filesystem_write", "process_execute", "network_access",
            "harness_manage", "package_install", "external_communication",
            "destructive_action", "credential_use"
        ],
        "ownerReviewSurfaces": [
            "open_onboarding", "review_native_agents", "create_or_update_agent",
            "review_brain", "open_profile", "open_recovery", "open_access_settings",
            "configure_runtime", "review_companion"
        ],
        "reviewNavigation": {
            "tool": if record.native_runtime_binding.is_some() { None } else { Some("polyphonic_open") },
            "existingWorkSurface": "brain",
            "companionSetupSurface": "companion",
            "effect": "owner_review_only",
            "connectsOrImports": false,
        },
        "directCompanionSettings": {
            "tool": "configure_companion",
            "actions": ["follow", "pause_awareness", "resume_awareness", "enable_background", "pause_background", "resume_background", "disable_background"],
            "followHarnesses": ["claude_code", "codex"],
            "effect": "host_approved_change_with_chat_receipt",
            "normalProfileSetupNeedsFolderPicker": false,
            "otherSettings": "Use existing supported typed tools; do not claim unsupported changes."
        },
    }))
    .map_err(|_| "operator status response is invalid".to_string())?;
    Ok(RepositoryBrokerResponseV1 {
        protocol: BROKER_PROTOCOL,
        ok: true,
        content,
        receipt: None,
    })
}

fn current_managed_runtime_family(
    runtime_id: Option<&str>,
    command_override: Option<&str>,
    legacy_persona_runtime: Option<&str>,
) -> &'static str {
    if let Some(command) = command_override
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return match crate::managed_agents::known_acp_runtime(command).map(|runtime| runtime.id) {
            Some("claude") => "claude_code",
            Some("codex") => "codex",
            _ => "custom",
        };
    }
    let runtime = runtime_id
        .and_then(crate::managed_agents::known_acp_runtime_exact)
        .or_else(|| {
            legacy_persona_runtime.and_then(crate::managed_agents::known_acp_runtime_exact)
        });
    match runtime.map(|runtime| runtime.id) {
        Some("claude") => "claude_code",
        Some("codex") => "codex",
        _ => "custom",
    }
}

fn repository_request(
    context: &BrokerContext,
    conversation_id: OpaqueId,
    source_id: OpaqueId,
    operation: RepositoryToolOperationV1,
    operation_fingerprint: Sha256Ref,
    relative_paths: Vec<String>,
    display_summary: String,
) -> Result<RepositoryToolRequestV1, String> {
    Ok(RepositoryToolRequestV1 {
        protocol: REPOSITORY_WORK_PROTOCOL.into(),
        request_id: opaque_id("repository-request")?,
        resident_pubkey: context.resident_pubkey.clone(),
        session_epoch: context.session_epoch,
        turn_id: opaque_id("repository-turn")?,
        conversation_id,
        source_id,
        binding_ref: context.binding_ref.clone(),
        operation,
        operation_fingerprint,
        relative_paths,
        display_summary,
    })
}

fn permission_granted(
    app: &AppHandle,
    owner_pubkey: &str,
    request: &RepositoryToolRequestV1,
    _approvals: &Arc<Mutex<BTreeSet<String>>>,
    active: &Arc<AtomicBool>,
) -> Result<bool, String> {
    let capability = repository_capability(request.operation);
    let decision = crate::luca::managed_permission::await_capability_decision(
        app,
        owner_pubkey,
        ManagedPermissionRequestV2 {
            protocol: MANAGED_PERMISSION_V2_PROTOCOL.into(),
            resident_pubkey: request.resident_pubkey.clone(),
            session_epoch: request.session_epoch,
            turn_id: request.turn_id.clone(),
            conversation_id: request.conversation_id.clone(),
            request_id: request.request_id.clone(),
            capability,
            risk: repository_risk(request.operation),
            operation: request.display_summary.clone(),
            operation_fingerprint: request.operation_fingerprint.clone(),
            resource: CapabilityResourceV1 {
                kind: "repository".into(),
                resource_ref: request.source_id.as_str().to_owned(),
                display_name: "Connected repository".into(),
            },
        },
    );
    if !active.load(Ordering::SeqCst) {
        return Ok(false);
    }
    Ok(decision != crate::luca::managed_permission::CapabilityPermissionDecision::Deny)
}

fn repository_capability(operation: RepositoryToolOperationV1) -> CapabilityKind {
    match operation {
        RepositoryToolOperationV1::ApplyPatch => CapabilityKind::FilesystemWrite,
        RepositoryToolOperationV1::Run | RepositoryToolOperationV1::Commit => {
            CapabilityKind::ProcessExecute
        }
        RepositoryToolOperationV1::ProposeRuntimeTask => CapabilityKind::ProcessExecute,
        _ => CapabilityKind::FilesystemRead,
    }
}

fn repository_risk(operation: RepositoryToolOperationV1) -> CapabilityRisk {
    if operation == RepositoryToolOperationV1::Run {
        // The repository runner constrains cwd, environment, and a narrow
        // executable blocklist, but interpreters can still reach outside the
        // repository or the network. Until native containment exists, every
        // exact run is a non-durable, always-confirm operation.
        CapabilityRisk::HighImpact
    } else if operation.requires_permission() {
        CapabilityRisk::Elevated
    } else {
        CapabilityRisk::Routine
    }
}

fn inventory_permission_granted(
    app: &AppHandle,
    context: &BrokerContext,
    conversation_id: &OpaqueId,
) -> Result<bool, String> {
    let fingerprint = Sha256Ref::parse(format!(
        "sha256:{}",
        canonical_sha256(&serde_json::json!({
            "domain": "luca.repository.inventory.v1",
            "resident": context.resident_pubkey,
            "binding": context.binding_ref,
        }))
        .map_err(|_| "repository inventory fingerprint is invalid")?
    ))
    .map_err(|_| "repository inventory fingerprint is invalid".to_owned())?;
    let decision = crate::luca::managed_permission::await_capability_decision(
        app,
        context.owner_pubkey.as_str(),
        ManagedPermissionRequestV2 {
            protocol: MANAGED_PERMISSION_V2_PROTOCOL.into(),
            resident_pubkey: context.resident_pubkey.clone(),
            session_epoch: context.session_epoch,
            turn_id: opaque_id("repository-turn")?,
            conversation_id: conversation_id.clone(),
            request_id: opaque_id("repository-request")?,
            capability: CapabilityKind::FilesystemRead,
            risk: CapabilityRisk::Routine,
            operation: "Inspect connected repositories".into(),
            operation_fingerprint: fingerprint,
            resource: CapabilityResourceV1 {
                kind: "repository_inventory".into(),
                resource_ref: context.owner_pubkey.as_str().to_owned(),
                display_name: "Connected repositories".into(),
            },
        },
    );
    Ok(decision != crate::luca::managed_permission::CapabilityPermissionDecision::Deny)
}

fn operation_fingerprint(
    operation: RepositoryToolOperationV1,
    source_id: &OpaqueId,
    arguments: &Value,
) -> Result<Sha256Ref, String> {
    let digest = canonical_sha256(&serde_json::json!({
        "domain": "luca.repository.operation.v1",
        "operation": operation,
        "source_id": source_id,
        "arguments": arguments,
    }))
    .map_err(|_| "repository operation fingerprint is invalid".to_owned())?;
    Sha256Ref::parse(format!("sha256:{digest}"))
        .map_err(|_| "repository operation fingerprint is invalid".to_owned())
}

fn receipt(
    request: &RepositoryToolRequestV1,
    status: RepositoryToolReceiptStatusV1,
    changed_path_count: usize,
) -> Result<RepositoryToolReceiptV1, String> {
    let receipt = RepositoryToolReceiptV1 {
        protocol: REPOSITORY_WORK_PROTOCOL.into(),
        receipt_id: opaque_id("repository-receipt")?,
        request_id: request.request_id.clone(),
        resident_pubkey: request.resident_pubkey.clone(),
        source_id: request.source_id.clone(),
        operation: request.operation,
        status,
        changed_path_count: SafeU53::new(changed_path_count as u64)
            .map_err(|_| "repository receipt is invalid".to_owned())?,
        created_at: CanonicalTimestamp::parse(
            Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        )
        .map_err(|_| "repository receipt timestamp is invalid".to_owned())?,
    };
    receipt
        .validate()
        .map_err(|_| "repository receipt is invalid".to_owned())?;
    Ok(receipt)
}

fn record_capability_receipt(
    app: &AppHandle,
    owner_pubkey: &str,
    request: &RepositoryToolRequestV1,
    status: CapabilityReceiptStatus,
    summary: &str,
) -> Result<(), String> {
    crate::luca::resident_capability_authority::record_receipt(
        app,
        owner_pubkey,
        CapabilityReceiptV1 {
            protocol: CAPABILITY_RECEIPT_PROTOCOL.into(),
            receipt_id: opaque_id("capability-receipt")?,
            resident_pubkey: request.resident_pubkey.clone(),
            conversation_id: request.conversation_id.clone(),
            capability: repository_capability(request.operation),
            operation_fingerprint: request.operation_fingerprint.clone(),
            status,
            summary: summary.into(),
        },
    )
}

fn retain_receipt(state: &crate::app_state::AppState, receipt: RepositoryToolReceiptV1) {
    if let Ok(mut receipts) = state.repository_tool_receipts.lock() {
        receipts.push_back(receipt);
        while receipts.len() > MAX_REPOSITORY_RECEIPTS {
            receipts.pop_front();
        }
    }
}

fn error_response(content: String) -> RepositoryBrokerResponseV1 {
    RepositoryBrokerResponseV1 {
        protocol: BROKER_PROTOCOL,
        ok: false,
        content,
        receipt: None,
    }
}

fn random_capability() -> Result<Sha256Ref, String> {
    let mut digest = Sha256::new();
    digest.update(b"luca.repository.master-capability.v1\0");
    digest.update(uuid::Uuid::new_v4().as_bytes());
    digest.update(uuid::Uuid::new_v4().as_bytes());
    Sha256Ref::parse(format!("sha256:{}", hex::encode(digest.finalize())))
        .map_err(|_| "repository broker capability is invalid".to_owned())
}

fn opaque_id(prefix: &str) -> Result<OpaqueId, String> {
    OpaqueId::parse(format!("{prefix}-{}", uuid::Uuid::new_v4().simple()))
        .map_err(|_| "repository broker identifier is invalid".to_owned())
}

#[cfg(test)]
mod tests;
