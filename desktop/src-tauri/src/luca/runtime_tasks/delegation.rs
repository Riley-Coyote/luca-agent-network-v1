//! Verified native dispatch lanes. Native app work stays externally owned.

use std::collections::HashSet;

use luca_protocol::{BrainGrantStateV1, Hex64, OpaqueId};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

use super::targets::{RuntimeTaskExistingTargetV1, RuntimeTaskTargetSourceV1};
use super::*;

const CONTROL_OUTPUT_BYTES: usize = 64 * 1024;
/// Why an open Claude Code session that waits on a question takes no message.
pub(super) const CLAUDE_WAITING: &str =
    "That session is waiting for an answer in Claude Code. Answer it there, then send again.";
/// Why an open Claude Code session that waits on a permission takes no message.
pub(super) const CLAUDE_WAITING_FOR_OK: &str =
    "That session is waiting for your OK in Claude Code. Give it there, then send again.";
/// Why an open Claude Code session that waits on something not proven to be a
/// question or a permission takes no message.
pub(super) const CLAUDE_SOMETHING_OPEN: &str =
    "That session has something open in Claude Code. Finish it there, then send again.";
const CONTROL_TIMEOUT: Duration = Duration::from_secs(20);

/// A send's rule for a Claude Code session's title: not blank, at most 160
/// bytes, no control characters, no square brackets. The list's "can send"
/// uses the same rule.
pub(super) fn claude_title_is_clean(name: &str) -> bool {
    !name.trim().is_empty()
        && name.len() <= 160
        && !name.chars().any(char::is_control)
        && !name.contains(['[', ']'])
}

/// A send's rule for a session and for a title: exactly one listed record
/// carries it. The list's "can send" uses the same rule.
pub(super) fn exactly_one_listed<T: PartialEq>(
    listed: impl IntoIterator<Item = T>,
    wanted: &T,
) -> bool {
    listed.into_iter().filter(|item| item == wanted).count() == 1
}

pub(super) fn owner(app: &AppHandle) -> Result<Hex64, String> {
    Hex64::parse(
        app.state::<crate::app_state::AppState>()
            .signing_keys()?
            .public_key()
            .to_hex(),
    )
    .map_err(|_| "active owner identity is invalid".into())
}

pub(super) fn authorized_source(
    app: &AppHandle,
    resident: &str,
    source_id: &OpaqueId,
) -> Result<RuntimeTaskTargetSourceV1, String> {
    dashboard::reject_resident_source(source_id.as_str())?;
    let owner = owner(app)?;
    let resident = Hex64::parse(resident.to_ascii_lowercase())
        .map_err(|_| "task resident identity is invalid".to_owned())?;
    let (binding, egress) =
        crate::managed_agents::current_owner_brain_runtime_authority(app, &resident)?;
    let state = app.state::<crate::app_state::AppState>();
    let (catalog, candidate) = state
        .try_read_connected_brain_catalog_and_candidate(&owner, source_id)
        .map_err(|_| "Connected session authority is unavailable.".to_owned())?
        .ok_or_else(|| "Connected session authority is busy; try again.".to_owned())?;
    let summary = catalog
        .sources
        .iter()
        .find(|entry| entry.source.source_id == *source_id && entry.source.owner_pubkey == owner)
        .ok_or_else(|| "The selected session source is not connected for this owner.".to_owned())?;
    let granted = catalog.recall_grants.iter().any(|entry| {
        entry.source_id == *source_id
            && entry.grant.owner_pubkey == owner
            && entry.grant.resident_pubkey == resident
            && super::super::owner_brain_store::effective_grant_state(
                &entry.grant,
                Some(&binding),
                Some(egress),
            ) == BrainGrantStateV1::Active
    });
    if !granted {
        return Err("This resident needs current access to the selected session source before proposing control.".into());
    }
    Ok(RuntimeTaskTargetSourceV1 {
        source_id: source_id.clone(),
        source_kind: candidate.source_kind,
        canonical_root: candidate.canonical_root,
        status: summary.source.status,
    })
}

pub(super) fn exclusions(app: &AppHandle, runtime: &str) -> Result<HashSet<String>, String> {
    let root = app
        .buzz_path()
        .app_data_dir()
        .map_err(|_| "Local session purpose storage is unavailable.".to_owned())?;
    super::super::runtime_session_purpose::exclusions_before(
        &root,
        runtime,
        Instant::now() + Duration::from_secs(2),
    )
}

#[allow(clippy::too_many_arguments)] // Keep exact target and conversation authority explicit.
pub(super) fn resolve_target(
    app: &AppHandle,
    resident: &str,
    conversation: &str,
    runtime: &str,
    operation: RuntimeTaskOperationV1,
    source_id: Option<&str>,
    session_id: Option<&str>,
    folder: Option<&Path>,
) -> Result<RuntimeTaskExistingTargetV1, String> {
    let source_id = OpaqueId::parse(source_id.unwrap_or_default().to_owned()).map_err(|_| {
        "Choose an exact session source returned by native session lookup.".to_owned()
    })?;
    let session_id = OpaqueId::parse(session_id.unwrap_or_default().to_owned()).map_err(|_| {
        "Choose an exact session; titles or latest-session guesses cannot dispatch.".to_owned()
    })?;
    let source = if dashboard::is_dashboard_source(&source_id) {
        dashboard::resolve_source(
            app,
            resident,
            conversation,
            runtime,
            &source_id,
            &session_id,
        )?
    } else if native_sources::is_native_source(&source_id) {
        native_sources::resolve_source(app, resident, conversation, &source_id, &session_id)?
    } else {
        authorized_source(app, resident, &source_id)?
    };
    let target = targets::resolve_connected_session_target(
        &source,
        &session_id,
        runtime,
        folder,
        &exclusions(app, runtime)?,
    )?;
    validate_operation(&target, operation)?;
    validate_default_profile(&source, &target.runtime_family)?;
    validate_working_folder(&target.canonical_working_folder)?;
    Ok(target)
}

pub(super) fn revalidate_target(
    app: &AppHandle,
    resident: &str,
    conversation: &str,
    target: &RuntimeTaskExistingTargetV1,
    operation: RuntimeTaskOperationV1,
) -> Result<(), String> {
    let source = if dashboard::is_dashboard_source(&target.source_id) {
        dashboard::resolve_source(
            app,
            resident,
            conversation,
            &target.runtime_family,
            &target.source_id,
            &target.session_ref,
        )?
    } else if native_sources::is_native_source(&target.source_id) {
        native_sources::resolve_source(
            app,
            resident,
            conversation,
            &target.source_id,
            &target.session_ref,
        )?
    } else {
        authorized_source(app, resident, &target.source_id)?
    };
    let current = targets::revalidate_connected_session_target(
        &source,
        target,
        Some(&target.canonical_working_folder),
        &exclusions(app, &target.runtime_family)?,
    )?;
    validate_operation(&current, operation)?;
    validate_default_profile(&source, &target.runtime_family)
}

fn validate_operation(
    target: &RuntimeTaskExistingTargetV1,
    operation: RuntimeTaskOperationV1,
) -> Result<(), String> {
    match operation {
        RuntimeTaskOperationV1::SendMessage if target.runtime_family == "claude_code" => {
            target.require_saved_claude()
        }
        RuntimeTaskOperationV1::SendMessage => target.require_codex_app_queue(),
        RuntimeTaskOperationV1::ContinueSession if target.runtime_family == "claude_code" => {
            target.require_saved_claude()
        }
        RuntimeTaskOperationV1::ContinueSession => target.require_saved_codex_cli(),
        RuntimeTaskOperationV1::NewTask => {
            Err("An existing target cannot be used as a new task.".into())
        }
    }
}

fn validate_default_profile(
    source: &RuntimeTaskTargetSourceV1,
    runtime: &str,
) -> Result<(), String> {
    // Do not point the default CLI at an unrelated imported/backup profile.
    // Supporting another profile requires separately verified native routing.
    let expected = native_sources::current_profile_root(runtime)?;
    if source.canonical_root != expected {
        return Err("The selected source is not the CLI's current native profile; review it in the native app.".into());
    }
    Ok(())
}

fn scrub_resident_environment(command: &mut Command) {
    for (key, _) in std::env::vars_os() {
        if key.to_str().is_some_and(|value| {
            value.starts_with("LUCA_")
                || value.starts_with("BUZZ_")
                || matches!(
                    value,
                    "NOSTR_PRIVATE_KEY" | "CODEX_CONFIG" | "INITIAL_AGENT_MODE"
                )
        }) {
            command.env_remove(key);
        }
    }
}

async fn bounded_control(command: Command, app_name: &str) -> Result<(bool, String), String> {
    bounded_control_input(command, app_name, None, CONTROL_TIMEOUT, None, None).await
}

/// `app_name` is the app the command goes to, as its errors name it.
async fn bounded_control_input(
    mut command: Command,
    app_name: &str,
    input: Option<Vec<u8>>,
    timeout: Duration,
    scope: Option<(&AppHandle, &RuntimeTaskProjectionV1)>,
    permit: Option<&admission::Permit>,
) -> Result<(bool, String), String> {
    command
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    scrub_resident_environment(&mut command);
    let mut spawn = || {
        command
            .spawn()
            .map_err(|_| "Native runtime control could not start.".to_owned())
    };
    let mut child = match permit {
        Some(permit) => permit.with_effect(spawn),
        None => spawn(),
    }?;
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        stop_control_child(&mut child).await;
        return Err(format!("Native {app_name} control output is unavailable."));
    };
    let operation = async {
        if let Some(input) = input {
            let mut stdin = child
                .stdin
                .take()
                .ok_or("Native dispatch input is unavailable.")?;
            tokio::time::timeout(Duration::from_secs(10), async {
                stdin.write_all(&input).await?;
                stdin.shutdown().await
            })
            .await
            .map_err(|_| "Native dispatch input timed out.")?
            .map_err(|_| "Native dispatch input was interrupted.")?;
        }
        let stdout = async {
            let mut bytes = Vec::new();
            stdout
                .take((CONTROL_OUTPUT_BYTES + 1) as u64)
                .read_to_end(&mut bytes)
                .await?;
            Ok::<_, std::io::Error>(bytes)
        };
        let stderr = async {
            let mut bytes = Vec::new();
            stderr
                .take((CONTROL_OUTPUT_BYTES + 1) as u64)
                .read_to_end(&mut bytes)
                .await?;
            Ok::<_, std::io::Error>(bytes)
        };
        let (out, err) = tokio::try_join!(stdout, stderr)
            .map_err(|_| format!("Native {app_name} control output was lost."))?;
        if out.len() > CONTROL_OUTPUT_BYTES || err.len() > CONTROL_OUTPUT_BYTES {
            return Err(format!(
                "Native {app_name} control output exceeded its bound."
            ));
        }
        let status = child
            .wait()
            .await
            .map_err(|_| format!("Native {app_name} control acknowledgement was lost."))?;
        let out = String::from_utf8(out)
            .map_err(|_| format!("Native {app_name} control acknowledgement is invalid."))?;
        Ok((status.success(), out))
    };
    let mut timed = Box::pin(tokio::time::timeout(timeout, operation));
    let mut poll = tokio::time::interval(Duration::from_millis(100));
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let outcome = loop {
        tokio::select! {
            result = &mut timed => break match result {
                Ok(result) => result,
                Err(_) => Err("Native control timed out; delivery may be uncertain.".into()),
            },
            _ = poll.tick(), if scope.is_some() => {
                if let Some((app, projection)) = scope {
                    if delivery::ensure_current_scope(app, projection).is_err()
                        || app.state::<crate::app_state::AppState>().shutdown_started.load(std::sync::atomic::Ordering::Acquire)
                    {
                        break Err("Native dispatch authority changed; inspect the exact session before resending.".into());
                    }
                }
            }
        }
    };
    drop(timed);
    if outcome.is_err() {
        stop_control_child(&mut child).await;
    }
    outcome
}

async fn stop_control_child(child: &mut Child) {
    if let Some(pid) = child.id() {
        let _ = tauri::async_runtime::spawn_blocking(move || {
            crate::managed_agents::terminate_process(pid)
        })
        .await;
    }
    let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
}

async fn native_cli(
    family: &str,
    operation: RuntimeTaskOperationV1,
    folder: &Path,
) -> Result<PathBuf, String> {
    let runtime = crate::managed_agents::known_acp_runtime_exact(if family == "claude_code" {
        "claude"
    } else {
        "codex"
    })
    .ok_or_else(|| "Native runtime discovery is unavailable.".to_owned())?;
    let resolution = tauri::async_runtime::spawn_blocking(move || {
        crate::managed_agents::resolve_runtime_cli(runtime)
    })
    .await
    .map_err(|_| "Native runtime discovery is unavailable.".to_owned())?;
    let executable = resolution.path.ok_or_else(|| {
        "Install or update this native runtime CLI before dispatching.".to_owned()
    })?;
    let mut probe = Command::new(&executable);
    probe.current_dir(folder);
    let required = if family == "claude_code" {
        probe.args(["agents", "--help"]);
        &["--json"][..]
    } else if operation == RuntimeTaskOperationV1::SendMessage {
        probe.args(["queue", "--help"]);
        &["--thread", "--message"][..]
    } else {
        probe.args(["exec", "resume", "--help"]);
        &["SESSION_ID", "PROMPT", "--json"][..]
    };
    let (success, help) = bounded_control(probe, runtime_label(family)).await?;
    if !success || !required.iter().all(|flag| help.contains(flag)) {
        return Err(
            "This native runtime version does not expose the required verified operation.".into(),
        );
    }
    Ok(executable)
}

fn queue_acknowledgement(output: &str, target: Uuid) -> Result<String, String> {
    let mut acknowledgements = output
        .lines()
        .filter_map(|line| line.trim().strip_prefix("Queued message "));
    let value = acknowledgements
        .next()
        .ok_or_else(|| "Native queued-message acknowledgement is missing.".to_owned())?;
    if acknowledgements.next().is_some() {
        return Err("Native queue acknowledgement is ambiguous.".into());
    }
    // The verified public 0.160 CLI ends this acknowledgement with a period.
    // Also accept the earlier fixture shape, but never arbitrary suffix text.
    let value = value.strip_suffix('.').unwrap_or(value);
    let (message, thread) = value
        .split_once(" for thread ")
        .ok_or_else(|| "Native queue acknowledgement is invalid.".to_owned())?;
    let message = Uuid::parse_str(message)
        .map_err(|_| "Native queue acknowledgement is invalid.".to_owned())?;
    let thread = Uuid::parse_str(thread)
        .map_err(|_| "Native queue target acknowledgement is invalid.".to_owned())?;
    if message.is_nil() || thread != target {
        return Err("Native queue acknowledgement did not match the selected session.".into());
    }
    Ok(message.to_string())
}

fn claude_live_target(
    output: &str,
    target: &RuntimeTaskExistingTargetV1,
) -> Result<(u32, String), String> {
    let snapshot = claude_agents_snapshot(output)?;
    let rows = snapshot
        .as_array()
        .ok_or("Native Claude availability is unsupported.")?;
    let id = target.provider_session_id.to_string();
    fn session_of(row: &serde_json::Value) -> Option<&str> {
        row.get("sessionId").and_then(|v| v.as_str())
    }
    let row = rows
        .iter()
        .find(|row| session_of(row) == Some(id.as_str()))
        .filter(|_| exactly_one_listed(rows.iter().map(session_of), &Some(id.as_str())))
        .ok_or("The exact Claude session has no unique live controller, so it cannot take a message now. Propose again with operation continue_session; the owner confirms once more.")?;
    let pid = row
        .get("pid")
        .and_then(|v| v.as_u64())
        .and_then(|pid| u32::try_from(pid).ok())
        .filter(|pid| *pid > 0)
        .ok_or("Native Claude controller is unavailable.")?;
    let name = row
        .get("name")
        .and_then(|v| v.as_str())
        .filter(|name| claude_title_is_clean(name))
        .ok_or("Native Claude receiver name is unsupported.")?;
    let status = row.get("status").and_then(|v| v.as_str());
    if row.get("kind").and_then(|v| v.as_str()) != Some("interactive")
        || !matches!(status, Some("idle" | "busy" | "waiting"))
        || row
            .get("cwd")
            .and_then(|v| v.as_str())
            .and_then(|cwd| Path::new(cwd).canonicalize().ok())
            .as_deref()
            != Some(target.canonical_working_folder.as_path())
        || !exactly_one_listed(
            rows.iter()
                .map(|row| row.get("name").and_then(|v| v.as_str())),
            &Some(name),
        )
    {
        return Err("This Claude receiver is unavailable, renamed, ambiguous or in another working folder. Nothing was sent.".into());
    }
    // As strict as ever: a waiting session takes no message. It only gets its
    // own reason, in words the page can show, from the one status mapping.
    if let Some(reason) =
        session_activity::claude_status(status, row.get("waitingFor").and_then(|v| v.as_str()))
            .refuses
    {
        return Err(reason.into());
    }
    Ok((pid, name.into()))
}

fn claude_agents_snapshot(output: &str) -> Result<serde_json::Value, String> {
    let snapshot: serde_json::Value =
        serde_json::from_str(output).map_err(|_| "Native Claude availability is invalid.")?;
    let rows = snapshot
        .as_array()
        .filter(|rows| rows.len() <= 4096)
        .ok_or("Native Claude availability is unsupported.")?;
    if rows.iter().any(|row| {
        !row.is_object()
            || !matches!(
                row.get("kind").and_then(|v| v.as_str()),
                Some("interactive" | "background")
            )
    }) {
        return Err("Native Claude availability contains unsupported identities.".into());
    }
    Ok(snapshot)
}

fn dashboard_claude_executable(
    explicit_override: Option<&Path>,
    trusted_shim: Option<&Path>,
) -> Option<PathBuf> {
    // An explicit nonempty override never falls through to another executable,
    // even if it is invalid, relative, missing, or no longer executable.
    let selected = explicit_override
        .filter(|path| !path.as_os_str().is_empty())
        .or(trusted_shim)?;
    if !selected.is_absolute() {
        return None;
    }
    let canonical = selected.canonicalize().ok()?;
    let metadata = canonical.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        if metadata.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    Some(canonical)
}

/// A read-only, bounded local availability probe. No session is started or sent to.
pub(super) async fn dashboard_claude_snapshot(profile_root: PathBuf) -> Option<String> {
    // Full discovery may probe every CLI and spawn a login shell. Use the
    // explicit pin, or only the fixed shim published by trusted discovery.
    let explicit = std::env::var_os("CLAUDE_CODE_EXECUTABLE")
        .filter(|path| !path.is_empty())
        .or_else(|| std::env::var_os("BUZZ_CLAUDE_PATH").filter(|path| !path.is_empty()))
        .map(PathBuf::from);
    let shim = crate::managed_agents::runtime_shim_dir().map(|root| root.join("claude"));
    let executable = dashboard_claude_executable(explicit.as_deref(), shim.as_deref())?;
    let mut probe = Command::new(executable);
    probe.current_dir(profile_root).args(["agents", "--json"]);
    let (success, output) = bounded_control_input(
        probe,
        runtime_label("claude_code"),
        None,
        Duration::from_secs(2),
        None,
        None,
    )
    .await
    .ok()?;
    (success && claude_agents_snapshot(&output).is_ok()).then_some(output)
}

/// The Claude Code sessions a bounded availability snapshot shows open right
/// now. Used only to keep a session out of the automated runs, never to act.
pub(super) fn dashboard_claude_open_sessions(output: Option<&str>) -> HashSet<Uuid> {
    output
        .and_then(|output| claude_agents_snapshot(output).ok())
        .and_then(|snapshot| snapshot.as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter(|row| row.get("kind").and_then(|v| v.as_str()) == Some("interactive"))
        .filter_map(|row| row.get("sessionId").and_then(|v| v.as_str()))
        .filter_map(|id| Uuid::parse_str(id).ok())
        .collect()
}

/// Only the same exact-controller validator as dispatch may establish live state.
pub(super) fn dashboard_claude_is_live(
    output: &str,
    target: &RuntimeTaskExistingTargetV1,
) -> Result<bool, String> {
    let snapshot = claude_agents_snapshot(output)?;
    if snapshot
        .as_array()
        .ok_or("Native Claude availability is unsupported.")?
        .iter()
        .any(|row| {
            row.get("sessionId")
                .and_then(|v| v.as_str())
                .and_then(|id| Uuid::parse_str(id).ok())
                .is_none()
        })
    {
        return Err("Native Claude availability contains unknown sessions.".into());
    }
    let id = target.provider_session_id.to_string();
    let present = snapshot
        .as_array()
        .ok_or("Native Claude availability is unsupported.")?
        .iter()
        .any(|row| row.get("sessionId").and_then(|v| v.as_str()) == Some(id.as_str()));
    if !present {
        return Ok(false);
    }
    claude_live_target(output, target).map(|_| true)
}

fn claude_acknowledgement(output: &str, target: Uuid) -> Result<String, String> {
    let mut frames = output.lines().filter(|line| !line.trim().is_empty());
    let frame: serde_json::Value =
        serde_json::from_str(frames.next().ok_or("Native acknowledgement is missing.")?)
            .map_err(|_| "Native acknowledgement is invalid.")?;
    if frames.next().is_some()
        || frame.get("protocol").and_then(|v| v.as_str()) != Some("polyphonic.runtime-task.v1")
        || frame.get("kind").and_then(|v| v.as_str()) != Some("native_ack")
        || frame.get("providerSessionId").and_then(|v| v.as_str())
            != Some(target.to_string().as_str())
    {
        return Err("Native acknowledgement does not match the selected Claude session.".into());
    }
    let ack = frame
        .get("nativeAcknowledgementId")
        .and_then(|v| v.as_str())
        .ok_or("Native acknowledgement is missing.")?;
    let parsed = Uuid::parse_str(ack).map_err(|_| "Native acknowledgement is invalid.")?;
    if parsed.is_nil() || parsed.hyphenated().to_string() != ack {
        return Err("Native acknowledgement is invalid.".into());
    }
    Ok(ack.into())
}

/// Prepare the exact native message without sending it. Discovery and validation failures
/// are known pre-dispatch failures: they must not create a permanently queued receipt.
async fn prepare_native_message(
    executable: &Path,
    target: &RuntimeTaskExistingTargetV1,
    projection: &RuntimeTaskProjectionV1,
    prompt: &str,
) -> Result<(Command, Option<Vec<u8>>, Duration), String> {
    if target.runtime_family == "claude_code" {
        let (host, adapter) = command_for("claude_code")?;
        let mut probe = Command::new(executable);
        probe
            .current_dir(&target.canonical_working_folder)
            .args(["agents", "--json"]);
        let (success, output) = bounded_control(probe, runtime_label("claude_code")).await?;
        if !success {
            return Err("Native Claude availability is unverified. Nothing was sent.".into());
        }
        let (pid, name) = claude_live_target(&output, target)?;
        let mut command = Command::new(host);
        command
            .current_dir(&target.canonical_working_folder)
            .arg("runtime-task")
            .arg("--agent-command")
            .arg(adapter)
            .args(["--agent-args", "", "--max-duration-secs", "180"])
            .env("CLAUDE_CODE_EXECUTABLE", executable);
        let encoded = serde_json::to_vec(&serde_json::json!({
            "taskId":projection.task_id,"conversationId":projection.conversation_id,"prompt":prompt,
            "workingFolder":projection.working_folder,"permissionMode":"normal","operation":"send_message",
            "runtimeFamily":"claude_code","providerSessionId":target.provider_session_id.to_string(),"nativeCli":executable,
            "nativePermissionMode":target.claude_permission_mode,"nativeTargetPid":pid,"nativeTargetName":name,
        })).map_err(|_| "Native message input is invalid.")?;
        Ok((command, Some(encoded), Duration::from_secs(210)))
    } else {
        let mut command = Command::new(executable);
        command
            .current_dir(&target.canonical_working_folder)
            .args(["queue", "--thread"])
            .arg(target.provider_session_id.to_string())
            .arg("--message")
            .arg(prompt);
        Ok((command, None, CONTROL_TIMEOUT))
    }
}

pub(super) async fn start_existing(
    app: AppHandle,
    input: StartRuntimeTaskInputV1,
    retry_of_task_id: Option<String>,
    permit: Option<admission::Permit>,
    confirmed_send: bool,
) -> Result<RuntimeTaskProjectionV1, String> {
    let dispatch_owner = owner(&app)?;
    if retry_of_task_id.is_some() || input.permission_mode != "normal" {
        return Err(
            "Existing native work preserves its permission policy and cannot be blindly retried."
                .into(),
        );
    }
    let target = resolve_target(
        &app,
        &input.resident_pubkey,
        &input.conversation_id,
        &input.runtime_family,
        input.operation,
        input.source_id.as_deref(),
        input.session_id.as_deref(),
        Some(Path::new(&input.working_folder)),
    )?;
    let executable = native_cli(
        &target.runtime_family,
        input.operation,
        &target.canonical_working_folder,
    )
    .await?;
    revalidate_target(
        &app,
        &input.resident_pubkey,
        &input.conversation_id,
        &target,
        input.operation,
    )?;
    if owner(&app)? != dispatch_owner {
        return Err("The active owner changed before dispatch. Nothing ran.".into());
    }
    let now = Utc::now().to_rfc3339();
    let mut projection = RuntimeTaskProjectionV1 {
        actual_cost_usd: None,
        budget_exceeded: None,
        options: Default::default(),
        task_id: permit
            .as_ref()
            .map_or_else(|| Uuid::new_v4().to_string(), |p| p.root.task_id.clone()),
        owner_pubkey: dispatch_owner.as_str().to_owned(),
        origin_relay_ref: Some(delivery::current_origin(&app)?.0),
        conversation_id: input.conversation_id.clone(),
        resident_pubkey: input.resident_pubkey.to_ascii_lowercase(),
        runtime_family: target.runtime_family.clone(),
        summary: bounded_single_line(&input.summary, 240, "task summary")?,
        working_folder: target
            .canonical_working_folder
            .to_string_lossy()
            .into_owned(),
        permission_mode: "normal".into(),
        operation: input.operation,
        control_owner: if input.operation == RuntimeTaskOperationV1::SendMessage {
            RuntimeTaskControlOwnerV1::NativeApp
        } else {
            RuntimeTaskControlOwnerV1::Polyphonic
        },
        target_label: Some(target.label.clone()),
        target_session_ref: Some(target.session_ref.as_str().to_owned()),
        target_source_ref: Some(target.source_id.as_str().to_owned()),
        native_acknowledgement_id: None,
        delivery_state: None,
        delivery_can_retry: false,
        state: RuntimeTaskStateV1::Queued,
        provider_session_id: Some(target.provider_session_id.to_string()),
        current_step: Some("Dispatching to the selected native session".into()),
        completed_steps: 0,
        plan: Default::default(),
        steps: Vec::new(),
        started_at: now.clone(),
        updated_at: now,
        completed_at: None,
        error: None,
        can_retry: false,
        retry_of_task_id: None,
        native_progress: None,
        // Only what the session reader needs to recognise this message later:
        // the courier's own form of its hash, and the session's file. Saved
        // in the receipt only; never in an event or a command answer.
        native_watch: (input.operation == RuntimeTaskOperationV1::SendMessage).then(|| {
            let session_file = target.session_file();
            session_activity::NativeWatchV1 {
                message_sha256: session_activity::message_sha256(&input.prompt),
                // Re-read just before delivery (below); this is the floor.
                session_file_length: std::fs::metadata(&session_file)
                    .map(|metadata| metadata.len())
                    .unwrap_or(0),
                session_file_identity: session_activity::NativeFileIdentityV1::of(&session_file),
                session_file: session_file.to_string_lossy().into_owned(),
            }
        }),
        native_follow_ended: None,
        native_reply: None,
        native_reply_joined: false,
    };
    // Resolve and encode everything before intent. A missing host or malformed
    // input must never leave a queued receipt for work that cannot dispatch.
    let claude_restore = input.operation == RuntimeTaskOperationV1::ContinueSession
        && target.runtime_family == "claude_code";
    let resident =
        Hex64::parse(projection.resident_pubkey.clone()).map_err(|_| "Task identity is invalid")?;
    let epoch = next_session_epoch()?;
    let permission_lease = claude_restore.then(|| {
        super::super::managed_permission::OwnedTaskPermissionLease::new(resident.clone(), epoch)
    });
    #[cfg(unix)]
    let permission_fd = permission_lease
        .as_ref()
        .map(|lease| {
            super::super::managed_permission::create_owned_task_endpoint(
                app.clone(),
                &lease.scope(),
                target.canonical_working_folder.clone(),
            )
        })
        .transpose()?;
    let owned_dispatch = if input.operation == RuntimeTaskOperationV1::ContinueSession {
        let host = crate::managed_agents::resolve_command("buzz-acp")
            .ok_or_else(|| "Polyphonic's native task host is unavailable.".to_owned())?;
        let mut process = Command::new(host);
        process
            .arg("runtime-task")
            .current_dir(&target.canonical_working_folder)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        scrub_resident_environment(&mut process);
        let adapter = if claude_restore {
            command_for("claude_code")?.1
        } else {
            executable.clone()
        };
        process
            .env("BUZZ_ACP_AGENT_COMMAND", &adapter)
            .env("BUZZ_ACP_AGENT_ARGS", "");
        if claude_restore {
            process.env("CLAUDE_CODE_EXECUTABLE", &executable);
            process.env("LUCA_MANAGED_RESIDENT_PUBKEY", resident.as_str());
            process.env("LUCA_MANAGED_SESSION_EPOCH", epoch.get().to_string());
            process.env("LUCA_MANAGED_PERMISSION_FD", "3");
            #[cfg(unix)]
            if let Some(fd) = permission_fd.as_ref() {
                install_owned_task_descriptors(&mut process, fd.raw_fd(), None);
            }
        }
        #[cfg(unix)]
        process.process_group(0);
        let mut wire_input = serde_json::json!({
            "taskId": projection.task_id, "conversationId": projection.conversation_id,
            "prompt": input.prompt, "workingFolder": projection.working_folder,
            "permissionMode": "normal", "operation": "continue_session",
            "providerSessionId": target.provider_session_id.to_string(),
        });
        if claude_restore {
            wire_input["runtimeFamily"] = serde_json::json!("claude_code");
            wire_input["nativeCli"] = serde_json::json!(executable);
            wire_input["nativePermissionMode"] = serde_json::json!(target.claude_permission_mode);
        } else {
            wire_input["nativeCodexPolicy"] = serde_json::json!(target.codex_policy);
        }
        let encoded = serde_json::to_vec(&wire_input)
            .map_err(|_| "Native task input could not be encoded.".to_owned())?;
        Some((process, encoded))
    } else {
        None
    };
    let prepared_message = if input.operation == RuntimeTaskOperationV1::SendMessage {
        let prepared =
            prepare_native_message(&executable, &target, &projection, &input.prompt).await?;
        // Discovery can take time. Recheck the exact target and private audience after it,
        // before writing the reservation. Stop/Forget are still fenced at actual spawn.
        revalidate_target(
            &app,
            &input.resident_pubkey,
            &input.conversation_id,
            &target,
            input.operation,
        )?;
        if let Some(p) = permit.clone() {
            let app = app.clone();
            let projection = projection.clone();
            tauri::async_runtime::spawn_blocking(move || {
                p.verify_destination(&app, &projection)?;
                p.check()
            })
            .await
            .map_err(|_| "The native destination could not be verified.")??;
        }
        Some(prepared)
    } else {
        None
    };
    // This is an in-app exclusion, not ownership over a native client's work.
    {
        let mut state = memory()
            .lock()
            .map_err(|_| "Runtime task state is unavailable.".to_owned())?;
        if state.owner_pubkey.as_deref() != Some(projection.owner_pubkey.as_str()) {
            return Err("The active owner changed before dispatch. Nothing ran.".into());
        }
        let now = Utc::now();
        if state.projections.values().any(|task| {
            task.owner_pubkey == projection.owner_pubkey
                && task.provider_session_id == projection.provider_session_id
                && task.runtime_family == projection.runtime_family
                && session_activity::blocks_new_send(task, now)
        }) {
            return Err("This exact session has active or uncertain Polyphonic work. Wait until that work has finished, then propose again; the owner confirms once more.".into());
        }
        delivery::ensure_current_scope(&app, &projection)?;
        if app
            .state::<crate::app_state::AppState>()
            .shutdown_started
            .load(std::sync::atomic::Ordering::Acquire)
        {
            return Err("The app is shutting down. Nothing ran.".into());
        }
        if input.operation == RuntimeTaskOperationV1::SendMessage {
            // Reading starts where the file ends now, just before delivery,
            // so a turn that began during discovery and the checks is read
            // as before the send, never as one our message started.
            if let Some(watch) = projection.native_watch.as_mut() {
                if let Ok(metadata) = std::fs::metadata(&watch.session_file) {
                    watch.session_file_length = metadata.len();
                    watch.session_file_identity =
                        session_activity::NativeFileIdentityV1::from_metadata(&metadata);
                }
            }
            persist_projection(&app, &projection)?;
            state
                .projections
                .insert(projection.task_id.clone(), projection.clone());
        }
    }
    // The owner's yes on this very send is its one ending note's authority,
    // stored before the message leaves. No authority means no note, nothing more.
    if confirmed_send
        && prepared_message.is_some()
        && super::ending::authorize(&app, &projection).is_err()
    {
        luca_log!(info, "luca-runtime-tasks: this send has no ending note");
    }
    if let Some((command, encoded, timeout)) = prepared_message {
        emit_projection_in_scope(&app, &projection);
        let outcome = bounded_control_input(
            command,
            runtime_label(&target.runtime_family),
            encoded,
            timeout,
            Some((&app, &projection)),
            permit.as_ref(),
        )
        .await
        .and_then(|(success, output)| {
            if !success {
                return Err("Native delivery was not acknowledged.".into());
            }
            if target.runtime_family == "claude_code" {
                claude_acknowledgement(&output, target.provider_session_id)
            } else {
                queue_acknowledgement(&output, target.provider_session_id)
            }
        });
        let native_name = runtime_label(&target.runtime_family);
        match outcome {
            Ok(ack) => {
                projection.state = RuntimeTaskStateV1::AwaitingNative;
                projection.native_acknowledgement_id = Some(ack);
                projection.current_step = Some(format!("Accepted by {native_name}'s native inbox; work is not complete. Progress, permission holds, questions and stopping remain in {native_name}."));
            }
            Err(_) => {
                projection.state = RuntimeTaskStateV1::Interrupted;
                projection.current_step = None;
                projection.error = Some(format!("Delivery could not be confirmed. Review the selected session in {native_name}; Polyphonic will not resend automatically."));
            }
        }
        projection.updated_at = Utc::now().to_rfc3339();
        update_projection(&app, &projection)?;
        return Ok(projection);
    }
    let (process, encoded) = owned_dispatch.ok_or_else(|| {
        "The requested native operation was not prepared. Nothing ran.".to_owned()
    })?;
    tauri::async_runtime::spawn_blocking(move || {
        execution::launch_owned_task(
            app,
            projection,
            process,
            encoded,
            None,
            permission_lease,
            permit.is_some(),
            None,
            permit.as_ref(),
        )
    })
    .await
    .map_err(|_| "Task admission could not finish. Check its existing receipt.".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn synthetic_dashboard_cli(root: &Path) -> PathBuf {
        use std::os::unix::fs::PermissionsExt as _;
        let executable = root.join("synthetic-claude");
        std::fs::write(&executable, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        executable
    }

    #[cfg(unix)]
    #[test]
    fn dashboard_claude_explicit_invalid_override_never_uses_valid_shim() {
        let root = tempfile::tempdir().unwrap();
        let executable = synthetic_dashboard_cli(root.path());
        let missing = root.path().join("missing-explicit-cli");
        for invalid in [Path::new("relative-claude"), missing.as_path(), root.path()] {
            assert!(dashboard_claude_executable(Some(invalid), Some(&executable)).is_none());
        }
        std::fs::set_permissions(&executable, {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::Permissions::from_mode(0o600)
        })
        .unwrap();
        assert!(
            dashboard_claude_executable(Some(&executable), Some(Path::new("/bin/sh"))).is_none()
        );
    }

    #[test]
    fn dashboard_claude_missing_discovery_shim_remains_unknown() {
        let root = tempfile::tempdir().unwrap();
        assert!(dashboard_claude_executable(None, None).is_none());
        assert!(dashboard_claude_executable(None, Some(&root.path().join("claude"))).is_none());
        assert!(dashboard_claude_executable(None, Some(root.path())).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn dashboard_claude_trusted_shim_is_canonicalized_without_discovery() {
        let root = tempfile::tempdir().unwrap();
        let executable = synthetic_dashboard_cli(root.path());
        let shim = root.path().join("claude");
        std::os::unix::fs::symlink(&executable, &shim).unwrap();
        let canonical = executable.canonicalize().unwrap();
        assert_eq!(
            dashboard_claude_executable(None, Some(&shim)),
            Some(canonical.clone())
        );
        assert_eq!(
            dashboard_claude_executable(Some(Path::new("")), Some(&shim)),
            Some(canonical.clone())
        );
        assert_eq!(
            dashboard_claude_executable(Some(&shim), None),
            Some(canonical)
        );
    }

    #[test]
    fn claude_ack_binds_exact_receiver_and_one_native_frame_not_prose() {
        let target = Uuid::new_v4();
        let ack = Uuid::new_v4();
        let frame = serde_json::json!({"protocol":"polyphonic.runtime-task.v1","kind":"native_ack","providerSessionId":target.to_string(),"nativeAcknowledgementId":ack.to_string()}).to_string();
        assert_eq!(
            claude_acknowledgement(&frame, target).unwrap(),
            ack.to_string()
        );
        assert!(claude_acknowledgement(&frame, Uuid::new_v4()).is_err());
        assert!(claude_acknowledgement(&format!("{frame}\n{frame}"), target).is_err());
        assert!(claude_acknowledgement("message delivered", target).is_err());
        for kind in ["result", "failed", "step"] {
            let mut value: serde_json::Value = serde_json::from_str(&frame).unwrap();
            value["kind"] = kind.into();
            assert!(claude_acknowledgement(&value.to_string(), target).is_err());
        }
    }

    #[test]
    fn claude_ack_rejects_nil_noncanonical_and_missing_message_ids() {
        let target = Uuid::new_v4();
        for ack in [
            serde_json::Value::Null,
            serde_json::json!(Uuid::nil().to_string()),
            serde_json::json!(Uuid::new_v4().simple().to_string()),
            serde_json::json!("--last"),
        ] {
            let frame = serde_json::json!({"protocol":"polyphonic.runtime-task.v1","kind":"native_ack","providerSessionId":target.to_string(),"nativeAcknowledgementId":ack}).to_string();
            assert!(claude_acknowledgement(&frame, target).is_err());
        }
    }

    #[test]
    fn queue_ack_is_correlated_and_never_implies_completion() {
        let target = Uuid::new_v4();
        let ack = Uuid::new_v4();
        let line = format!("Queued message {ack} for thread {target}\n");
        assert_eq!(
            queue_acknowledgement(&line, target).unwrap(),
            ack.to_string()
        );
        assert!(queue_acknowledgement(&line, Uuid::new_v4()).is_err());
        assert!(queue_acknowledgement("success", target).is_err());
        assert!(queue_acknowledgement(&format!("{line}{line}"), target).is_err());
        assert!(queue_acknowledgement(
            &format!("Queued message {} for thread {target}", Uuid::nil()),
            target
        )
        .is_err());
    }

    #[test]
    fn actual_native_queue_acknowledgement_keeps_the_exact_target() {
        let target = Uuid::parse_str("01a1082d-50c1-7d03-a5f4-ca00e0361a78").unwrap();
        let ack = "01a10929-2076-7320-bd6a-0286709cc5c7";
        let line = format!("Queued message {ack} for thread {target}.\n");
        assert_eq!(queue_acknowledgement(&line, target).unwrap(), ack);
        for suffix in ["..", ". extra", ",", "!"] {
            assert!(queue_acknowledgement(
                &format!("Queued message {ack} for thread {target}{suffix}"),
                target
            )
            .is_err());
        }
    }
}
