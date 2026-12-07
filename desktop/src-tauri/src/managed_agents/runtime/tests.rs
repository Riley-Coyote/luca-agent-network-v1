use crate::managed_agents::known_acp_runtime;

fn restart_receipt(
    dispatch: &str,
) -> crate::luca::managed_dispatch_store::RestartInterruptedArtifactReceiptBinding {
    crate::luca::managed_dispatch_store::RestartInterruptedArtifactReceiptBinding {
        owner_pubkey: "11".repeat(32),
        conversation_id: "conversation-1".into(),
        resident_pubkey: "22".repeat(32),
        dispatch_receipt_id: dispatch.into(),
    }
}

#[test]
fn restart_receipt_batch_continues_after_one_settlement_failure() {
    let receipts = vec![
        restart_receipt("dispatch-1"),
        restart_receipt("dispatch-2"),
        restart_receipt("dispatch-3"),
    ];
    let mut visited = Vec::new();
    let remaining = super::settle_restart_receipt_batch(&receipts, &mut |receipt| {
        visited.push(receipt.dispatch_receipt_id.clone());
        if receipt.dispatch_receipt_id == "dispatch-1" {
            Err("transient".into())
        } else {
            Ok(())
        }
    });

    assert_eq!(remaining, 1);
    assert_eq!(visited, vec!["dispatch-1", "dispatch-2", "dispatch-3"],);
}

#[test]
fn restart_receipt_retry_recovers_in_the_same_process_from_durable_rows() {
    let round = std::cell::Cell::new(0_usize);
    let waits = std::cell::Cell::new(0_usize);
    let remaining = super::bounded_restart_receipt_retry(
        || {
            round.set(round.get() + 1);
            Ok(vec![restart_receipt("dispatch-1")])
        },
        |receipt| {
            if receipt.dispatch_receipt_id == "dispatch-1" && round.get() == 1 {
                Err("artifact store temporarily unavailable".into())
            } else {
                Ok(())
            }
        },
        |_| waits.set(waits.get() + 1),
        3,
    );

    assert_eq!(remaining, 0);
    assert_eq!(round.get(), 2, "durable interrupted rows were reloaded");
    assert_eq!(waits.get(), 1, "retry occurred without a resident restart");
}

#[test]
fn restart_dispatch_terminalization_requires_fully_terminal_startup_proof() {
    let temp = tempfile::tempdir().expect("temp");
    let store = std::sync::Arc::new(std::sync::Mutex::new(
        crate::luca::managed_dispatch_store::ManagedDispatchStore::load(
            temp.path().join("dispatches.json"),
        )
        .expect("store"),
    ));

    assert_eq!(
        super::terminalize_restart_dispatches_if_proven(
            crate::luca::managed_message_outbox::StartupOutboxReconciliation::Deferred,
            &store,
            &"ab".repeat(32),
            7,
        )
        .expect("deferred proof"),
        None
    );
    assert_eq!(
        super::terminalize_restart_dispatches_if_proven(
            crate::luca::managed_message_outbox::StartupOutboxReconciliation::FullyTerminal,
            &store,
            &"ab".repeat(32),
            7,
        )
        .expect("complete proof"),
        Some(0)
    );
}

#[cfg(unix)]
#[test]
fn child_exit_before_turn_started_terminalizes_pending_dispatch() {
    let owner = nostr::Keys::parse(&"71".repeat(32)).expect("owner");
    let resident = nostr::Keys::parse(&"72".repeat(32)).expect("resident");
    let resident_pubkey = resident.public_key().to_hex();
    let conversation_id = "33333333-3333-4333-8333-333333333333";
    let trigger = nostr::EventBuilder::new(nostr::Kind::Custom(9), "start work")
        .tags(vec![
            nostr::Tag::parse(["h", conversation_id]).expect("h tag"),
            nostr::Tag::public_key(owner.public_key()),
            nostr::Tag::public_key(resident.public_key()),
        ])
        .custom_created_at(nostr::Timestamp::from(100))
        .sign_with_keys(&owner)
        .expect("sign owner event");
    let temp = tempfile::tempdir().expect("temp");
    let dispatch_store = std::sync::Arc::new(std::sync::Mutex::new(
        crate::luca::managed_dispatch_store::ManagedDispatchStore::load(
            temp.path().join("dispatches.json"),
        )
        .expect("store"),
    ));
    {
        let mut store = dispatch_store.lock().expect("store lock");
        store
            .stage_owner_event(&trigger, std::slice::from_ref(&resident_pubkey), 100)
            .expect("stage pending dispatch");
        store
            .activate_session(&resident_pubkey, 41)
            .expect("activate process epoch");
    }

    let mut child = std::process::Command::new("/bin/sh")
        .args(["-c", "exit 0"])
        .spawn()
        .expect("spawn exited child");
    let child_pid = child.id();
    child.wait().expect("wait for child exit");
    let mut record = fixture(RespondTo::Anyone, vec![], Some("tag".into()));
    record.pubkey = resident_pubkey.clone();
    record.runtime_pid = Some(child_pid);
    let mut records = vec![record];
    let mut runtimes = std::collections::HashMap::from([(
        resident_pubkey.clone(),
        crate::managed_agents::ManagedAgentProcess {
            child,
            log_path: temp.path().join("agent.log"),
            spawn_config_hash: 0,
            setup_mode: true,
            adapter_availability: None,
        },
    )]);
    let mut terminalized = 0;
    let mut deferred = Vec::new();

    let (changed, exited) = super::sync_managed_agent_processes_with_exit_handler(
        &mut records,
        &mut runtimes,
        "test-instance",
        |exited| {
            let cleanup = super::terminalize_unclaimed_dispatches_for_exited_processes(
                &dispatch_store,
                exited,
                100,
            )
            .expect("terminalize exited process dispatch");
            terminalized = cleanup.terminalized;
            deferred = cleanup.deferred;
        },
    );

    assert!(changed);
    assert_eq!(exited, vec![resident_pubkey.clone()]);
    assert!(runtimes.is_empty());
    assert_eq!(terminalized, 0);
    assert_eq!(deferred.len(), 1);
    assert!(
        dispatch_store
            .lock()
            .expect("store lock")
            .conversation_has_active_turn(conversation_id),
        "fresh replayable dispatch stays pending"
    );
    let cleanup = deferred.pop().expect("deferred exact cleanup");
    assert_eq!(cleanup.cleanup_at_unix_secs, 106);
    assert!(dispatch_store
        .lock()
        .expect("store lock")
        .recheck_deferred_process_exit_cleanup(&cleanup, cleanup.cleanup_at_unix_secs)
        .expect("post-grace cleanup"));
    let store = dispatch_store.lock().expect("store lock");
    assert!(!store.conversation_has_active_turn(conversation_id));
    assert!(matches!(
        store.authorize_continuity_turn(
            &trigger.id.to_hex(),
            &resident_pubkey,
            conversation_id,
            41,
            101,
        ),
        Err(crate::luca::managed_dispatch_store::DispatchAuthorizationError::Terminal)
    ));
}

#[test]
fn due_exit_cleanup_waits_for_replacement_activation_before_rechecking() {
    let owner = nostr::Keys::parse(&"73".repeat(32)).expect("owner");
    let resident = nostr::Keys::parse(&"74".repeat(32)).expect("resident");
    let resident_pubkey = resident.public_key().to_hex();
    let conversation_id = "44444444-4444-4444-8444-444444444444";
    let trigger = nostr::EventBuilder::new(nostr::Kind::Custom(9), "replace resident")
        .tags(vec![
            nostr::Tag::parse(["h", conversation_id]).expect("h tag"),
            nostr::Tag::public_key(owner.public_key()),
            nostr::Tag::public_key(resident.public_key()),
        ])
        .custom_created_at(nostr::Timestamp::from(100))
        .sign_with_keys(&owner)
        .expect("sign owner event");
    let temp = tempfile::tempdir().expect("temp");
    let dispatch_store = std::sync::Arc::new(std::sync::Mutex::new(
        crate::luca::managed_dispatch_store::ManagedDispatchStore::load(
            temp.path().join("dispatches.json"),
        )
        .expect("store"),
    ));
    let cleanup = {
        let mut store = dispatch_store.lock().expect("store lock");
        store
            .stage_owner_event(&trigger, std::slice::from_ref(&resident_pubkey), 100)
            .expect("stage pending dispatch");
        store
            .activate_session(&resident_pubkey, 51)
            .expect("activate exited epoch");
        let mut cleanup = store
            .terminalize_unclaimed_after_process_exit(&resident_pubkey, 100)
            .expect("defer replayable dispatch");
        assert_eq!(cleanup.terminalized, 0);
        assert_eq!(cleanup.deferred.len(), 1);
        cleanup.deferred.pop().expect("exact deferred cleanup")
    };
    assert_eq!(cleanup.cleanup_at_unix_secs, 106);

    let mut start_guard = super::ManagedResidentStartGuard::begin(&resident_pubkey)
        .expect("mark replacement start in progress");
    let cleanup_store = std::sync::Arc::clone(&dispatch_store);
    let cleanup_for_thread = cleanup.clone();
    let (due_tx, due_rx) = std::sync::mpsc::channel();
    let cleanup_thread = std::thread::spawn(move || {
        due_tx.send(()).expect("announce due cleanup");
        super::recheck_deferred_process_exit_after_resident_start(
            &cleanup_store,
            &cleanup_for_thread,
            || 106,
        )
    });
    due_rx.recv().expect("cleanup reached due point");

    start_guard
        .activate_session(std::sync::Arc::clone(&dispatch_store), 52)
        .expect("activate replacement epoch");
    start_guard.commit();
    assert!(!cleanup_thread
        .join()
        .expect("join cleanup thread")
        .expect("recheck deferred cleanup"));

    dispatch_store
        .lock()
        .expect("store lock")
        .bind_communication_turn_start(
            &trigger.id.to_hex(),
            &resident_pubkey,
            conversation_id,
            52,
            107,
        )
        .expect("replacement claims preserved dispatch");
}

#[test]
fn failed_replacement_start_restores_exit_epoch_for_deferred_cleanup() {
    let owner = nostr::Keys::parse(&"75".repeat(32)).expect("owner");
    let resident = nostr::Keys::parse(&"76".repeat(32)).expect("resident");
    let resident_pubkey = resident.public_key().to_hex();
    let conversation_id = "55555555-5555-4555-8555-555555555555";
    let trigger = nostr::EventBuilder::new(nostr::Kind::Custom(9), "failed replacement")
        .tags(vec![
            nostr::Tag::parse(["h", conversation_id]).expect("h tag"),
            nostr::Tag::public_key(owner.public_key()),
            nostr::Tag::public_key(resident.public_key()),
        ])
        .custom_created_at(nostr::Timestamp::from(100))
        .sign_with_keys(&owner)
        .expect("sign owner event");
    let temp = tempfile::tempdir().expect("temp");
    let dispatch_store = std::sync::Arc::new(std::sync::Mutex::new(
        crate::luca::managed_dispatch_store::ManagedDispatchStore::load(
            temp.path().join("dispatches.json"),
        )
        .expect("store"),
    ));
    let cleanup = {
        let mut store = dispatch_store.lock().expect("store lock");
        store
            .stage_owner_event(&trigger, std::slice::from_ref(&resident_pubkey), 100)
            .expect("stage pending dispatch");
        store
            .activate_session(&resident_pubkey, 61)
            .expect("activate exited epoch");
        store
            .terminalize_unclaimed_after_process_exit(&resident_pubkey, 100)
            .expect("defer replayable dispatch")
            .deferred
            .pop()
            .expect("exact deferred cleanup")
    };

    let mut failed_start = super::ManagedResidentStartGuard::begin(&resident_pubkey)
        .expect("mark failed replacement start");
    failed_start
        .activate_session(std::sync::Arc::clone(&dispatch_store), 62)
        .expect("activate provisional replacement epoch");
    drop(failed_start);

    assert!(super::recheck_deferred_process_exit_after_resident_start(
        &dispatch_store,
        &cleanup,
        || 106,
    )
    .expect("old exit cleanup terminalizes after rollback"));
    assert!(!dispatch_store
        .lock()
        .expect("store lock")
        .conversation_has_active_turn(conversation_id));
}

#[test]
fn exact_exit_recheck_holds_start_registry_against_replacement_activation() {
    let owner = nostr::Keys::parse(&"77".repeat(32)).expect("owner");
    let resident = nostr::Keys::parse(&"78".repeat(32)).expect("resident");
    let resident_pubkey = resident.public_key().to_hex();
    let conversation_id = "66666666-6666-4666-8666-666666666666";
    let trigger = nostr::EventBuilder::new(nostr::Kind::Custom(9), "atomic cleanup")
        .tags(vec![
            nostr::Tag::parse(["h", conversation_id]).expect("h tag"),
            nostr::Tag::public_key(owner.public_key()),
            nostr::Tag::public_key(resident.public_key()),
        ])
        .custom_created_at(nostr::Timestamp::from(100))
        .sign_with_keys(&owner)
        .expect("sign owner event");
    let temp = tempfile::tempdir().expect("temp");
    let dispatch_store = std::sync::Arc::new(std::sync::Mutex::new(
        crate::luca::managed_dispatch_store::ManagedDispatchStore::load(
            temp.path().join("dispatches.json"),
        )
        .expect("store"),
    ));
    let cleanup = {
        let mut store = dispatch_store.lock().expect("store lock");
        store
            .stage_owner_event(&trigger, std::slice::from_ref(&resident_pubkey), 100)
            .expect("stage pending dispatch");
        store
            .activate_session(&resident_pubkey, 71)
            .expect("activate exited epoch");
        store
            .terminalize_unclaimed_after_process_exit(&resident_pubkey, 100)
            .expect("defer replayable dispatch")
            .deferred
            .pop()
            .expect("exact deferred cleanup")
    };

    let store_lock = dispatch_store.lock().expect("hold dispatch store");
    let cleanup_store = std::sync::Arc::clone(&dispatch_store);
    let cleanup_for_thread = cleanup.clone();
    let (quiescent_tx, quiescent_rx) = std::sync::mpsc::channel();
    let cleanup_thread = std::thread::spawn(move || {
        super::recheck_deferred_process_exit_after_resident_start_with_observer(
            &cleanup_store,
            &cleanup_for_thread,
            || 106,
            || quiescent_tx.send(()).expect("announce registry quiescence"),
        )
    });
    quiescent_rx
        .recv()
        .expect("cleanup holds start registry before store recheck");
    assert!(matches!(
        super::managed_resident_starts().0.try_lock(),
        Err(std::sync::TryLockError::WouldBlock)
    ));

    let replacement_store = std::sync::Arc::clone(&dispatch_store);
    let replacement_pubkey = resident_pubkey.clone();
    let replacement_thread = std::thread::spawn(move || {
        let mut replacement = super::ManagedResidentStartGuard::begin(&replacement_pubkey)
            .expect("begin replacement after exact cleanup");
        replacement
            .activate_session(replacement_store, 72)
            .expect("activate replacement epoch");
        replacement.commit();
    });
    drop(store_lock);

    assert!(cleanup_thread
        .join()
        .expect("join cleanup thread")
        .expect("atomic exact cleanup"));
    replacement_thread.join().expect("join replacement thread");
    assert!(!dispatch_store
        .lock()
        .expect("store lock")
        .conversation_has_active_turn(conversation_id));
}

#[cfg(unix)]
#[test]
fn managed_signing_registry_refuses_overlapping_outbox_owner() {
    let resident = format!("test-resident-{}", uuid::Uuid::new_v4());
    let (first_endpoint, first_child) =
        crate::luca::signing_transport::create_exclusive_acp_socketpair().expect("first pair");
    let (mut first_stream, first_shutdown) = first_endpoint.split_for_serve().expect("first split");
    let first = std::thread::spawn(move || {
        let mut byte = [0_u8; 1];
        let _ = std::io::Read::read(&mut first_stream, &mut byte);
    });
    super::register_managed_signing_broker(
        &resident,
        super::ManagedSigningBrokerOwner {
            owner_pubkey: "11".repeat(32),
            session_epoch: luca_protocol::SafeU53::new(1).expect("epoch"),
            shutdown: first_shutdown,
            handle: first,
        },
    )
    .expect("register first broker");

    let (second_endpoint, second_child) =
        crate::luca::signing_transport::create_exclusive_acp_socketpair().expect("second pair");
    let (mut second_stream, second_shutdown) =
        second_endpoint.split_for_serve().expect("second split");
    let overlapping = std::thread::spawn(move || {
        let mut byte = [0_u8; 1];
        let _ = std::io::Read::read(&mut second_stream, &mut byte);
    });
    let overlapping = super::register_managed_signing_broker(
        &resident,
        super::ManagedSigningBrokerOwner {
            owner_pubkey: "11".repeat(32),
            session_epoch: luca_protocol::SafeU53::new(2).expect("epoch"),
            shutdown: second_shutdown,
            handle: overlapping,
        },
    )
    .expect_err("overlapping broker must be refused");
    overlapping
        .shutdown
        .shutdown()
        .expect("shutdown refused broker");
    overlapping.handle.join().expect("join refused broker");

    super::join_managed_signing_broker(&resident).expect("join sole broker");
    super::join_managed_signing_broker(&resident).expect("repeated join is idempotent");
    drop(first_child);
    drop(second_child);
}

// ── buffer_contains_identifier tests ────────────────────────────────────

#[test]
fn identifier_prefix_does_not_match_longer_id() {
    // DMG identifier should NOT match inside a dev desktop's config JSON.
    let buf = br#""identifier":"xyz.block.buzz.app.dev""#;
    let id = b"xyz.block.buzz.app";
    assert!(!super::buffer_contains_identifier(buf, id));
}

#[test]
fn identifier_prefix_does_not_match_worktree_slug() {
    // Main dev identifier should NOT match inside a worktree desktop's buffer.
    let buf = br#""identifier":"xyz.block.buzz.app.dev.my-branch""#;
    let id = b"xyz.block.buzz.app.dev";
    assert!(!super::buffer_contains_identifier(buf, id));
}

#[test]
fn identifier_exact_match_with_quote_boundary() {
    // Exact match followed by closing quote — should match.
    let buf = br#""identifier":"xyz.block.buzz.app.dev""#;
    let id = b"xyz.block.buzz.app.dev";
    assert!(super::buffer_contains_identifier(buf, id));
}

#[test]
fn identifier_match_with_null_boundary() {
    // In KERN_PROCARGS2, entries are null-delimited.
    let mut buf = b"BUZZ_MANAGED_AGENT=xyz.block.buzz.app.dev".to_vec();
    buf.push(0);
    buf.extend_from_slice(b"OTHER_VAR=value");
    let id = b"xyz.block.buzz.app.dev";
    assert!(super::buffer_contains_identifier(&buf, id));
}

#[test]
fn identifier_exact_match_at_end_of_buffer() {
    // Exact match with end-of-buffer as the boundary — Thufir's case 1.
    let buf = b"xyz.block.buzz.app.dev";
    let id = b"xyz.block.buzz.app.dev";
    assert!(super::buffer_contains_identifier(buf, id));
}

#[test]
fn longer_id_matches_when_short_prefix_also_present() {
    // Searching for the longer ID finds it even when a shorter prefix token
    // appears earlier — Thufir's "longer-of-prefix must match" case.
    let mut buf = b"xyz.block.buzz.app".to_vec();
    buf.push(0);
    buf.extend_from_slice(br#""identifier":"xyz.block.buzz.app.dev""#);
    let id = b"xyz.block.buzz.app.dev";
    assert!(super::buffer_contains_identifier(&buf, id));
}

#[test]
fn identifier_empty_returns_false() {
    let buf = b"anything";
    assert!(!super::buffer_contains_identifier(buf, b""));
}

// ── marker_entry tests ──────────────────────────────────────────────────

#[test]
fn marker_entry_is_namespaced_by_instance_id() {
    // The spawn stamp and the sweep matcher must produce identical bytes;
    // both go through buzz_marker_entry, so this pins the on-the-wire
    // format and guards against a dev build (`...app.dev`) matching a
    // release build's (`...app`) agents.
    assert_eq!(
        super::buzz_marker_entry("xyz.block.buzz.app"),
        b"BUZZ_MANAGED_AGENT=xyz.block.buzz.app".to_vec()
    );
    assert_ne!(
        super::buzz_marker_entry("xyz.block.buzz.app"),
        super::buzz_marker_entry("xyz.block.buzz.app.dev")
    );
}

#[test]
fn buzz_agent_has_mcp_hooks() {
    let p = known_acp_runtime("buzz-agent").expect("should resolve");
    assert!(p.mcp_hooks);
    assert_eq!(p.mcp_command, Some("buzz-dev-mcp"));
}

#[test]
fn buzz_agent_resolved_via_path() {
    assert!(known_acp_runtime("/usr/local/bin/buzz-agent").is_some_and(|p| p.mcp_hooks));
}

#[test]
fn codex_has_mcp_command() {
    let p = known_acp_runtime("codex-acp").expect("should resolve");
    assert!(!p.mcp_hooks, "codex-acp does not handle MCP_HOOK_SERVERS");
    assert_eq!(p.mcp_command, Some("buzz-dev-mcp"));
}

#[test]
fn goose_has_no_mcp_hooks() {
    let p = known_acp_runtime("goose").expect("should resolve");
    assert!(!p.mcp_hooks);
    assert_eq!(p.mcp_command, None);
}

#[test]
fn unknown_command_returns_none() {
    assert!(known_acp_runtime("custom-agent").is_none());
}

#[test]
fn artifact_support_is_catalog_driven_and_unknowns_require_probe() {
    assert_eq!(
        super::artifact_mcp_support_for_spawn(None, "codex-acp"),
        crate::managed_agents::ArtifactMcpSupport::Supported
    );
    assert_eq!(
        super::artifact_mcp_support_for_spawn(None, "future-acp-adapter"),
        crate::managed_agents::ArtifactMcpSupport::ProbePending
    );
}

#[test]
fn artifact_probe_key_binds_binary_launcher_arguments_and_public_config() {
    let temp = tempfile::tempdir().expect("temp");
    let executable = temp.path().join("adapter");
    std::fs::write(&executable, b"adapter-v1").expect("write v1");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700))
            .expect("mark executable");
    }
    let behavior = std::collections::BTreeMap::from([
        ("ADAPTER_MODE".to_owned(), "stdio".to_owned()),
        ("PROVIDER_API_KEY".to_owned(), "first-secret".to_owned()),
    ]);
    let first = super::artifact_mcp_probe_key(
        executable.to_str().expect("utf8 path"),
        "node",
        &["adapter-a.js".to_owned()],
        &behavior,
        Some("adapter.toml"),
    )
    .expect("fingerprint v1");
    assert!(first.as_str().starts_with("sha256:"));
    assert!(!first.as_str().contains("adapter"));

    let different_args = super::artifact_mcp_probe_key(
        executable.to_str().expect("utf8 path"),
        "node",
        &["adapter-b.js".to_owned()],
        &behavior,
        Some("adapter.toml"),
    )
    .expect("fingerprint args");
    assert_ne!(
        first, different_args,
        "shared launchers must bind arguments"
    );

    let different_launcher = super::artifact_mcp_probe_key(
        executable.to_str().expect("utf8 path"),
        "multicall-agent",
        &["adapter-a.js".to_owned()],
        &behavior,
        Some("adapter.toml"),
    )
    .expect("fingerprint launcher identity");
    assert_ne!(first, different_launcher, "argv[0] behavior must be bound");

    let normalized_acp = super::artifact_mcp_probe_key(
        executable.to_str().expect("utf8 path"),
        "codex-acp",
        &["ACP".to_owned()],
        &behavior,
        Some("adapter.toml"),
    )
    .expect("fingerprint normalized args");
    let already_normalized = super::artifact_mcp_probe_key(
        executable.to_str().expect("utf8 path"),
        "codex-acp",
        &[],
        &behavior,
        Some("adapter.toml"),
    )
    .expect("fingerprint empty normalized args");
    assert_eq!(normalized_acp, already_normalized);

    let mut different_public_config = behavior.clone();
    different_public_config.insert("ADAPTER_MODE".to_owned(), "http".to_owned());
    let configured = super::artifact_mcp_probe_key(
        executable.to_str().expect("utf8 path"),
        "node",
        &["adapter-a.js".to_owned()],
        &different_public_config,
        Some("adapter.toml"),
    )
    .expect("fingerprint public config");
    assert_ne!(first, configured, "public behavior config must be bound");

    let mut rotated_secret = behavior.clone();
    rotated_secret.insert("PROVIDER_API_KEY".to_owned(), "second-secret".to_owned());
    let secret_rotated = super::artifact_mcp_probe_key(
        executable.to_str().expect("utf8 path"),
        "node",
        &["adapter-a.js".to_owned()],
        &rotated_secret,
        Some("adapter.toml"),
    )
    .expect("fingerprint secret presence");
    assert_eq!(
        first, secret_rotated,
        "credentials must never become probe-cache key material"
    );

    std::fs::write(&executable, b"adapter-v2").expect("write v2");
    let second = super::artifact_mcp_probe_key(
        executable.to_str().expect("utf8 path"),
        "node",
        &["adapter-a.js".to_owned()],
        &behavior,
        Some("adapter.toml"),
    )
    .expect("fingerprint v2");
    assert_ne!(first, second);
}

// ── build_respond_to_env tests ───────────────────────────────────────

use super::build_respond_to_env;
use crate::managed_agents::types::{ManagedAgentRecord, RespondTo};

/// Construct a minimal record fixture for env-building tests. Only the
/// fields read by `build_respond_to_env` matter here.
fn fixture(
    respond_to: RespondTo,
    allowlist: Vec<String>,
    auth_tag: Option<String>,
) -> ManagedAgentRecord {
    ManagedAgentRecord {
        pubkey: "p".into(),
        name: "n".into(),
        persona_id: None,
        private_key_nsec: "nsec1fake".into(),
        auth_tag,
        relay_url: "ws://localhost:3000".into(),
        avatar_url: None,
        acp_command: "buzz-acp".into(),
        agent_command: "goose".into(),
        agent_command_override: None,
        agent_args: vec![],
        mcp_command: String::new(),
        turn_timeout_seconds: 320,
        idle_timeout_seconds: None,
        max_turn_duration_seconds: None,
        parallelism: 1,
        system_prompt: None,
        model: None,
        provider: None,
        persona_source_version: None,
        env_vars: std::collections::BTreeMap::new(),
        start_on_app_launch: false,
        auto_restart_on_config_change: true,
        runtime_pid: None,
        backend: Default::default(),
        backend_agent_id: None,
        provider_binary_path: None,
        native_runtime_binding: None,
        team_id: None,
        persona_team_dir: None,
        persona_name_in_team: None,
        created_at: "now".into(),
        updated_at: "now".into(),
        last_started_at: None,
        last_stopped_at: None,
        last_exit_code: None,
        last_error: None,
        last_error_code: None,
        respond_to,
        respond_to_allowlist: allowlist,
        display_name: None,
        slug: None,
        runtime: None,
        name_pool: Vec::new(),
        is_builtin: false,
        is_active: true,
        source_team: None,
        source_team_persona_slug: None,
        definition_respond_to: None,
        definition_respond_to_allowlist: Vec::new(),
        definition_parallelism: None,
        relay_mesh: None,
        documents_dir: None,
        documents_hash: None,
    }
}

#[test]
fn build_env_owner_only_sets_mode_and_removes_others() {
    let rec = fixture(RespondTo::OwnerOnly, vec![], Some("tag".into()));
    let (set, remove) = build_respond_to_env(&rec, Some("owner")).unwrap();
    let set_map: std::collections::HashMap<_, _> = set.into_iter().collect();
    assert_eq!(
        set_map.get("BUZZ_ACP_RESPOND_TO").map(String::as_str),
        Some("owner-only")
    );
    assert!(!set_map.contains_key("BUZZ_ACP_RESPOND_TO_ALLOWLIST"));
    assert!(remove.contains(&"BUZZ_ACP_RESPOND_TO_ALLOWLIST"));
    // auth_tag is present → no AGENT_OWNER fallback fires.
    assert!(remove.contains(&"BUZZ_ACP_AGENT_OWNER"));
}

// select_untracked_bundle_harnesses tests live in runtime/sweep.rs (mod tests).

#[test]
fn build_env_allowlist_sets_both_envs_and_joins() {
    let a = "a".repeat(64);
    let b = "b".repeat(64);
    let rec = fixture(
        RespondTo::Allowlist,
        vec![a.clone(), b.clone()],
        Some("tag".into()),
    );
    let (set, _remove) = build_respond_to_env(&rec, Some("owner")).unwrap();
    let set_map: std::collections::HashMap<_, _> = set.into_iter().collect();
    assert_eq!(
        set_map.get("BUZZ_ACP_RESPOND_TO").map(String::as_str),
        Some("allowlist")
    );
    assert_eq!(
        set_map
            .get("BUZZ_ACP_RESPOND_TO_ALLOWLIST")
            .map(String::as_str),
        Some(format!("{a},{b}").as_str()),
    );
}

#[test]
fn build_env_anyone_omits_allowlist_var() {
    let rec = fixture(RespondTo::Anyone, vec![], Some("tag".into()));
    let (set, remove) = build_respond_to_env(&rec, Some("owner")).unwrap();
    let set_map: std::collections::HashMap<_, _> = set.into_iter().collect();
    assert_eq!(
        set_map.get("BUZZ_ACP_RESPOND_TO").map(String::as_str),
        Some("anyone")
    );
    assert!(!set_map.contains_key("BUZZ_ACP_RESPOND_TO_ALLOWLIST"));
    assert!(remove.contains(&"BUZZ_ACP_RESPOND_TO_ALLOWLIST"));
}

#[test]
fn build_env_legacy_record_without_auth_tag_emits_agent_owner() {
    let rec = fixture(RespondTo::OwnerOnly, vec![], None);
    let (set, remove) = build_respond_to_env(&rec, Some("ownerhex")).unwrap();
    let set_map: std::collections::HashMap<_, _> = set.into_iter().collect();
    assert_eq!(
        set_map.get("BUZZ_ACP_AGENT_OWNER").map(String::as_str),
        Some("ownerhex")
    );
    assert!(!remove.contains(&"BUZZ_ACP_AGENT_OWNER"));
}

#[test]
fn build_env_legacy_record_without_owner_hex_removes_agent_owner() {
    // No owner available to forward → make sure we don't inherit a leaked
    // env var from the parent.
    let rec = fixture(RespondTo::OwnerOnly, vec![], None);
    let (_set, remove) = build_respond_to_env(&rec, None).unwrap();
    assert!(remove.contains(&"BUZZ_ACP_AGENT_OWNER"));
}

#[test]
fn build_env_rejects_corrupted_allowlist() {
    let rec = fixture(
        RespondTo::Allowlist,
        vec!["not-hex".into()],
        Some("tag".into()),
    );
    assert!(build_respond_to_env(&rec, Some("owner")).is_err());
}

#[test]
fn build_env_rejects_empty_allowlist_in_allowlist_mode() {
    let rec = fixture(RespondTo::Allowlist, vec![], Some("tag".into()));
    let err = build_respond_to_env(&rec, Some("owner")).unwrap_err();
    assert!(err.contains("at least one pubkey"));
}

// ── persona fixture helpers ─────────────────────────────────────────

fn persona_with_provider(
    id: &str,
    prompt: &str,
    model: Option<&str>,
    provider: Option<&str>,
) -> crate::managed_agents::AgentDefinition {
    crate::managed_agents::AgentDefinition {
        id: id.to_string(),
        display_name: id.to_string(),
        avatar_url: None,
        system_prompt: prompt.to_string(),
        runtime: None,
        model: model.map(str::to_string),
        provider: provider.map(str::to_string),
        name_pool: Vec::new(),
        is_builtin: false,
        is_active: true,
        source_team: None,
        source_team_persona_slug: None,
        env_vars: std::collections::BTreeMap::new(),
        respond_to: None,
        respond_to_allowlist: Vec::new(),
        parallelism: None,
        created_at: "2026-06-09T00:00:00Z".to_string(),
        updated_at: "2026-06-09T00:00:00Z".to_string(),
    }
}

// ── persona env refresh acceptance ──────────────────────────────────────
//
// The refresh lifecycle Wes decided: `record.env_vars` holds agent-level
// overrides only, the live persona env is merged underneath at read time
// (spawn / readiness / deploy), so persona env edits — like prompt/model/
// provider — reach the agent on the next spawn without delete+recreate.
// The merge assertions are load-bearing: they witness the credential refresh
// that the old create-time env baking silently blocked.

use crate::managed_agents::env_vars::{live_persona_env, merged_user_env};
use crate::managed_agents::persona_events::persona_snapshot;
use std::collections::BTreeMap;

/// Apply a persona snapshot onto a record, mirroring `create_managed_agent`:
/// snapshotted prompt/model/provider/source_version are pinned, with the
/// system_prompt unwrapped (the persona always carries one). `env_vars` is
/// deliberately NOT touched — it stays agent overrides only.
fn pin_persona(record: &mut ManagedAgentRecord, persona: &crate::managed_agents::AgentDefinition) {
    let snapshot = persona_snapshot(persona);
    record.persona_id = Some(persona.id.clone());
    record.system_prompt = snapshot.system_prompt;
    record.model = snapshot.model;
    record.provider = snapshot.provider;
    record.persona_source_version = Some(snapshot.source_version);
}

fn persona_v(
    id: &str,
    prompt: &str,
    env: &[(&str, &str)],
) -> crate::managed_agents::AgentDefinition {
    let mut p = persona_with_provider(id, prompt, Some("model-v"), Some("anthropic"));
    p.env_vars = env
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    p
}

/// The spawn-time user env for `record` under `personas` — the same
/// live-persona-under-overrides merge `spawn_agent_child` and
/// `resolve_effective_agent_env` perform.
fn spawn_user_env(
    record: &ManagedAgentRecord,
    personas: &[crate::managed_agents::AgentDefinition],
) -> BTreeMap<String, String> {
    merged_user_env(
        &live_persona_env(personas, record.persona_id.as_deref()),
        &record.env_vars,
    )
}

#[test]
fn create_keeps_env_vars_as_overrides_only() {
    let p0 = persona_v("p", "prompt-v0", &[("ANTHROPIC_API_KEY", "key-v0")]);
    let mut record = fixture(RespondTo::Anyone, vec![], Some("tag".into()));
    pin_persona(&mut record, &p0);

    assert_eq!(record.system_prompt.as_deref(), Some("prompt-v0"));
    assert_eq!(record.provider.as_deref(), Some("anthropic"));
    assert!(
        record.env_vars.is_empty(),
        "create must NOT bake persona env into the record — overrides only"
    );
    // The credential still reaches the spawned process via the live merge.
    assert_eq!(
        spawn_user_env(&record, std::slice::from_ref(&p0))
            .get("ANTHROPIC_API_KEY")
            .map(String::as_str),
        Some("key-v0"),
        "spawn env must carry the persona credential via the live merge"
    );
    assert!(record.persona_source_version.is_some());
}

#[test]
fn restart_after_persona_edit_refreshes_credential() {
    // Create from P0.
    let p0 = persona_v("p", "prompt-v0", &[("ANTHROPIC_API_KEY", "key-v0")]);
    let mut record = fixture(RespondTo::Anyone, vec![], Some("tag".into()));
    pin_persona(&mut record, &p0);

    // Edit the persona to P1 (prompt + credential change). Restart reuses the
    // SAME record, but spawn merges the live persona env — so the edited
    // credential reaches the next spawn without delete+recreate.
    let p1 = persona_v("p", "prompt-v1", &[("ANTHROPIC_API_KEY", "key-v1")]);
    assert_eq!(
        spawn_user_env(&record, std::slice::from_ref(&p1))
            .get("ANTHROPIC_API_KEY")
            .map(String::as_str),
        Some("key-v1"),
        "restart must pick up the edited credential — the refresh Wes asked for"
    );

    // The badge flips: the record's snapshot lags the edited persona until the
    // spawn-path re-snapshot runs.
    let (out_of_date, orphaned) = super::persona_drift_state(&record, std::slice::from_ref(&p1));
    assert!(
        out_of_date,
        "edited persona must mark the instance out of date"
    );
    assert!(!orphaned);
}

#[test]
fn agent_env_overrides_win_over_persona_env_at_spawn() {
    // Agent-level env_vars layer over persona env on collision at read time
    // (persona env < agent env).
    let persona = persona_v("p", "prompt", &[("ANTHROPIC_API_KEY", "persona-key")]);
    let mut record = fixture(RespondTo::Anyone, vec![], Some("tag".into()));
    record.env_vars = BTreeMap::from([("ANTHROPIC_API_KEY".to_string(), "agent-key".to_string())]);
    pin_persona(&mut record, &persona);

    assert_eq!(
        spawn_user_env(&record, std::slice::from_ref(&persona))
            .get("ANTHROPIC_API_KEY")
            .map(String::as_str),
        Some("agent-key"),
        "agent override must win over persona env"
    );
}

#[test]
fn orphaned_agent_spawns_from_its_own_overrides() {
    // Persona deleted: the live merge degrades to the record's own overrides.
    let persona = persona_v("p", "prompt", &[("ANTHROPIC_API_KEY", "persona-key")]);
    let mut record = fixture(RespondTo::Anyone, vec![], Some("tag".into()));
    record.env_vars = BTreeMap::from([("EXTRA".to_string(), "agent-value".to_string())]);
    pin_persona(&mut record, &persona);

    let env = spawn_user_env(&record, &[]);
    assert_eq!(env.get("EXTRA").map(String::as_str), Some("agent-value"));
    assert_eq!(
        env.get("ANTHROPIC_API_KEY"),
        None,
        "a deleted persona's env must not linger"
    );
}

#[test]
fn self_heal_drops_overrides_equal_to_persona_value() {
    // Pre-refresh records baked persona env in as pseudo-overrides. The
    // spawn-path retain() treats an override equal to the persona's current
    // value as inherited, so later persona edits refresh it.
    let p0 = persona_v("p", "prompt", &[("ANTHROPIC_API_KEY", "key-v0")]);
    let mut record = fixture(RespondTo::Anyone, vec![], Some("tag".into()));
    record.env_vars = BTreeMap::from([
        ("ANTHROPIC_API_KEY".to_string(), "key-v0".to_string()), // baked-in persona value
        ("GENUINE".to_string(), "override".to_string()),         // real override
    ]);
    pin_persona(&mut record, &p0);

    // Mirror the start/restore self-heal.
    record.env_vars.retain(|k, v| p0.env_vars.get(k) != Some(v));

    assert_eq!(
        record.env_vars.get("ANTHROPIC_API_KEY"),
        None,
        "baked-in persona value must be reclassified as inherited"
    );
    assert_eq!(
        record.env_vars.get("GENUINE").map(String::as_str),
        Some("override"),
        "genuine overrides must survive the self-heal"
    );

    // After the persona edits the key, the healed record refreshes.
    let p1 = persona_v("p", "prompt", &[("ANTHROPIC_API_KEY", "key-v1")]);
    assert_eq!(
        spawn_user_env(&record, std::slice::from_ref(&p1))
            .get("ANTHROPIC_API_KEY")
            .map(String::as_str),
        Some("key-v1"),
        "healed record must inherit the edited persona credential"
    );
}

#[test]
fn deleted_persona_is_orphaned_not_out_of_date() {
    let p0 = persona_v("p", "prompt-v0", &[("KEY", "v0")]);
    let mut record = fixture(RespondTo::Anyone, vec![], Some("tag".into()));
    pin_persona(&mut record, &p0);

    // Persona no longer in the catalog → orphaned, never out of date (no
    // current persona to respawn into).
    let (out_of_date, orphaned) = super::persona_drift_state(&record, &[]);
    assert!(!out_of_date);
    assert!(orphaned);
}

#[test]
fn non_persona_agent_never_drifts() {
    // A hand-built agent (no persona_id) has nothing to drift from.
    let record = fixture(RespondTo::Anyone, vec![], Some("tag".into()));
    assert_eq!(record.persona_id, None);
    let (out_of_date, orphaned) = super::persona_drift_state(&record, &[]);
    assert!(!out_of_date);
    assert!(!orphaned);
}

use super::runtime_metadata_env_vars;

#[test]
fn native_runtime_env_policy_withholds_luca_env_and_scrubs_ambient_secrets() {
    let luca_user_env = std::collections::BTreeMap::from([
        (
            "ANTHROPIC_API_KEY".to_string(),
            "persona-secret".to_string(),
        ),
        ("CUSTOM_LUCA_SETTING".to_string(), "not-native".to_string()),
    ]);
    let policy = super::native_runtime_env_policy(
        luca_user_env,
        [
            "BUZZ_PRIVATE_KEY".to_string(),
            "NOSTR_PRIVATE_KEY".to_string(),
            "ANTHROPIC_API_KEY".to_string(),
            "OPENAI_API_KEY".to_string(),
            "DATABRICKS_TOKEN".to_string(),
            "AWS_SECRET_ACCESS_KEY".to_string(),
            "PATH".to_string(),
            "HERMES_API_KEY".to_string(),
            "OPENCLAW_GATEWAY_TOKEN".to_string(),
        ],
    );

    assert!(policy.user_env.is_empty());
    for forbidden in [
        "BUZZ_PRIVATE_KEY",
        "NOSTR_PRIVATE_KEY",
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
        "DATABRICKS_TOKEN",
        "AWS_SECRET_ACCESS_KEY",
    ] {
        assert!(policy.scrub_ambient.iter().any(|key| key == forbidden));
    }
    assert!(!policy.scrub_ambient.iter().any(|key| key == "PATH"));
    assert!(!policy
        .scrub_ambient
        .iter()
        .any(|key| key == "HERMES_API_KEY"));
    assert!(!policy
        .scrub_ambient
        .iter()
        .any(|key| key == "OPENCLAW_GATEWAY_TOKEN"));
}

#[test]
fn runtime_metadata_env_vars_injects_model_and_provider() {
    let vars = runtime_metadata_env_vars(
        Some("GOOSE_MODEL"),
        Some("GOOSE_PROVIDER"),
        false,
        Some("gpt-4o"),
        Some("openai"),
    );
    assert_eq!(
        vars,
        vec![("GOOSE_MODEL", "gpt-4o"), ("GOOSE_PROVIDER", "openai")]
    );
}

#[test]
fn runtime_metadata_env_vars_skips_provider_when_locked() {
    let vars = runtime_metadata_env_vars(
        None, // claude has no model_env_var
        None, // claude has no provider_env_var
        true, // provider_locked = true
        Some("claude-opus-4-7"),
        Some("anthropic"),
    );
    assert!(vars.is_empty());
}

#[test]
fn runtime_metadata_env_vars_injects_model_even_with_acp_model_switching() {
    // buzz-agent has supports_acp_model_switching=true but we still inject
    // the model env var because ACP model switching is post-bootstrap
    let vars = runtime_metadata_env_vars(
        Some("BUZZ_AGENT_MODEL"),
        Some("BUZZ_AGENT_PROVIDER"),
        false,
        Some("goose-claude-4-6-opus"),
        Some("databricks"),
    );
    assert_eq!(
        vars,
        vec![
            ("BUZZ_AGENT_MODEL", "goose-claude-4-6-opus"),
            ("BUZZ_AGENT_PROVIDER", "databricks"),
        ]
    );
}

// ── name_matches_known_binary / name_matches_interpreter tests ───────────

#[test]
fn name_matches_known_binary_rejects_node() {
    // `node` must NOT be in KNOWN_AGENT_BINARIES — adding it there would
    // sweep all node processes on the machine regardless of ownership.
    assert!(!super::name_matches_known_binary("node"));
}

#[test]
fn name_matches_known_binary_accepts_agy_without_prefix_false_positives() {
    assert!(super::name_matches_known_binary("agy"));
    assert!(!super::name_matches_known_binary("agency"));
}

#[test]
fn name_matches_interpreter_accepts_node() {
    // `node` IS a known script interpreter and must be recognized.
    assert!(super::name_matches_interpreter("node"));
}

#[test]
fn name_matches_interpreter_rejects_unknown() {
    // Interpreters not in KNOWN_SCRIPT_INTERPRETERS must not match.
    assert!(!super::name_matches_interpreter("python3"));
    assert!(!super::name_matches_interpreter("deno"));
    assert!(!super::name_matches_interpreter("bun"));
}

#[test]
fn name_matches_interpreter_rejects_node_prefix() {
    // A name that starts with "node" but is longer must not match —
    // exact equality is required to avoid false positives.
    assert!(!super::name_matches_interpreter("node_modules"));
    assert!(!super::name_matches_interpreter("nodejs"));
    assert!(!super::name_matches_interpreter("node-gyp"));
}

#[test]
fn claude_spawn_uses_the_probed_cli_executable() {
    let _guard = crate::managed_agents::lock_path_mutex();
    let temp = tempfile::tempdir().expect("temp dir");
    let cli = temp
        .path()
        .join(format!("claude{}", std::env::consts::EXE_SUFFIX));
    std::fs::write(&cli, "").expect("write fake cli");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755))
            .expect("make fake cli executable");
    }
    let original_override = std::env::var_os("BUZZ_CLAUDE_PATH");
    std::env::set_var("BUZZ_CLAUDE_PATH", &cli);

    let mut command = std::process::Command::new("buzz-acp");
    super::configure_runtime_cli(&mut command, super::known_acp_runtime("claude-agent-acp"))
        .expect("selected native cli");

    if let Some(path) = original_override {
        std::env::set_var("BUZZ_CLAUDE_PATH", path);
    } else {
        std::env::remove_var("BUZZ_CLAUDE_PATH");
    }
    let cli = std::fs::canonicalize(cli).expect("canonical fake cli");
    assert!(command
        .get_envs()
        .any(|(key, value)| { key == "CLAUDE_CODE_EXECUTABLE" && value == Some(cli.as_os_str()) }));
}

#[test]
fn codex_spawn_does_not_set_a_claude_executable() {
    let _guard = crate::managed_agents::lock_path_mutex();
    let temp = tempfile::tempdir().expect("temp dir");
    let cli = temp.path().join("codex");
    std::fs::write(&cli, "").expect("fake cli");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let original_override = std::env::var_os("BUZZ_CODEX_PATH");
    std::env::set_var("BUZZ_CODEX_PATH", &cli);
    let mut command = std::process::Command::new("buzz-acp");
    super::configure_runtime_cli(&mut command, super::known_acp_runtime("codex-acp"))
        .expect("selected native cli");
    if let Some(path) = original_override {
        std::env::set_var("BUZZ_CODEX_PATH", path);
    } else {
        std::env::remove_var("BUZZ_CODEX_PATH");
    }
    let cli = std::fs::canonicalize(cli).expect("canonical fake cli");
    assert!(command
        .get_envs()
        .any(|(key, value)| key == "CODEX_PATH" && value == Some(cli.as_os_str())));
    assert!(!command
        .get_envs()
        .any(|(key, _)| key == "CLAUDE_CODE_EXECUTABLE"));
}

// ── PGID-based orphan sweep tests ───────────────────────────────────────

/// Validates the kernel invariant that the orphan sweep PGID fix relies on:
/// a grandchild process inherits the PGID of the process group leader (the
/// harness), so checking PGID membership in `skip_pids` correctly identifies
/// live descendants even when their ppid is an intermediate process (e.g.
/// goose) rather than the harness itself.
#[cfg(unix)]
#[test]
fn grandchild_inherits_pgid_of_process_group_leader() {
    use std::os::unix::process::CommandExt;
    use std::process::Command;

    // Spawn a "harness" process in its own process group (mirrors
    // `command.process_group(0)` in the real spawn path). The harness
    // spawns an intermediate child which in turn spawns a grandchild.
    // This mirrors the real tree: buzz-acp → goose → buzz-dev-mcp.
    //
    // The intermediate `sh` backgrounds the grandchild and waits for it, so
    // the grandchild's ppid is the intermediate (not the harness). Absolute
    // shell paths keep this test isolated from other tests that temporarily
    // replace the process-wide PATH.
    let mut harness = {
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "/bin/sh -c 'sleep 10 & echo $!; wait $!' & wait $!"])
            .stdout(std::process::Stdio::piped())
            .process_group(0);
        cmd.spawn().expect("spawn harness")
    };

    // Read the grandchild PID from stdout.
    use std::io::BufRead;
    let stdout = harness.stdout.take().unwrap();
    let reader = std::io::BufReader::new(stdout);
    let grandchild_pid: i32 = reader
        .lines()
        .next()
        .expect("should get a line")
        .expect("should read line")
        .trim()
        .parse()
        .expect("should parse grandchild PID");

    let harness_pid = harness.id() as i32;

    // The harness is the process group leader (PGID == its own PID).
    let harness_pgid = unsafe { libc::getpgid(harness_pid) };
    assert_eq!(
        harness_pgid, harness_pid,
        "harness should be its own process group leader"
    );

    // The grandchild's PGID should equal the harness PID — this is the
    // invariant our orphan sweep fix relies on.
    let grandchild_pgid = unsafe { libc::getpgid(grandchild_pid) };
    assert_eq!(
        grandchild_pgid, harness_pid,
        "grandchild PGID should match harness PID (process group leader)"
    );

    // The grandchild's ppid is NOT the harness — it's the intermediate sh.
    // This proves the ppid-only check would miss it (the regression path).
    #[cfg(target_os = "macos")]
    {
        let mut info = std::mem::MaybeUninit::<super::BSDInfo>::zeroed();
        let ret = unsafe {
            super::proc_pidinfo(
                grandchild_pid,
                super::PROC_PIDTBSDINFO,
                0,
                info.as_mut_ptr() as *mut libc::c_void,
                std::mem::size_of::<super::BSDInfo>() as libc::c_int,
            )
        };
        assert!(ret > 0, "proc_pidinfo should succeed for grandchild");
        let info = unsafe { info.assume_init() };
        assert_ne!(
            info.pbi_ppid as i32, harness_pid,
            "grandchild ppid must NOT be the harness (it's the intermediate sh)"
        );
    }

    // With skip_pids containing the harness PID, the grandchild's PGID
    // is in skip_pids — so it would NOT be flagged as an orphan.
    let skip_pids: Vec<u32> = vec![harness_pid as u32];
    assert!(
        skip_pids.contains(&(grandchild_pgid as u32)),
        "grandchild's PGID should be found in skip_pids"
    );

    // Cleanup: kill the process group.
    unsafe { libc::kill(-harness_pid, libc::SIGTERM) };
    let _ = harness.wait();
}

/// Validates that `walk_has_tracked_ancestor` catches the production case the
/// old PGID check missed: the intermediate process is in its OWN process group
/// (mirroring the node npm-shim wrapper that starts `codex-acp`). The
/// grandchild's PGID matches the intermediate's PID, not the harness's — so
/// `skip_pids.contains(&grandchild_pgid)` returns false. The ancestor walk
/// must still find the harness as an ancestor and return true.
#[cfg(unix)]
#[test]
fn own_group_grandchild_detected_by_ancestor_walk() {
    use std::os::unix::process::CommandExt;
    use std::process::Command;

    // The test process is the "harness". Spawn an intermediate with its own
    // process group (mirrors the node shim). It backgrounds a grandchild
    // (sleep 30) and prints the grandchild PID so we can inspect it.
    let mut intermediate = {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "sleep 30 & echo $!; wait"])
            .stdout(std::process::Stdio::piped())
            .process_group(0);
        cmd.spawn().expect("spawn intermediate")
    };

    use std::io::BufRead;
    let stdout = intermediate.stdout.take().unwrap();
    let reader = std::io::BufReader::new(stdout);
    let grandchild_pid: u32 = reader
        .lines()
        .next()
        .expect("should get a line")
        .expect("should read line")
        .trim()
        .parse()
        .expect("should parse grandchild PID");

    let intermediate_pid = intermediate.id();
    let harness_pid = std::process::id();

    // The intermediate is its own process group leader.
    let intermediate_pgid = unsafe { libc::getpgid(intermediate_pid as i32) };
    assert_eq!(
        intermediate_pgid, intermediate_pid as i32,
        "intermediate should be its own process group leader"
    );

    // The grandchild inherits the intermediate's group — NOT the harness's.
    let grandchild_pgid = unsafe { libc::getpgid(grandchild_pid as i32) };
    assert_eq!(
        grandchild_pgid, intermediate_pid as i32,
        "grandchild PGID should be the intermediate, not the harness"
    );
    assert_ne!(
        grandchild_pgid, harness_pid as i32,
        "grandchild PGID must not equal harness PID — this is the false-positive shape"
    );

    // The ancestor walk finds the harness even though PGID doesn't match it.
    let skip_pids = vec![harness_pid];
    let found =
        super::sweep::walk_has_tracked_ancestor(grandchild_pid, &skip_pids, super::sweep::ppid_of);
    assert!(
        found,
        "walk must detect grandchild as a live descendant of the tracked harness"
    );

    // Contrast: empty skip_pids → not a descendant of any tracked harness.
    let not_found =
        super::sweep::walk_has_tracked_ancestor(grandchild_pid, &[], super::sweep::ppid_of);
    assert!(
        !not_found,
        "walk with empty skip_pids must return false for a real orphan"
    );

    // Guard against PID reuse: verify the intermediate is still alive before
    // cleanup so a recycled PID can't corrupt the kill target.
    assert!(
        intermediate
            .try_wait()
            .expect("try_wait on intermediate")
            .is_none(),
        "intermediate exited before cleanup — its PID may have been recycled"
    );

    // Cleanup: SIGKILL the intermediate's process group (takes sleep 30 with it).
    unsafe { libc::kill(-(intermediate_pid as i32), libc::SIGKILL) };
    let _ = intermediate.wait();
}

// ── owner_is_live_foreign_desktop ────────────────────────────────────────
//
// WP-LOCAL2 decision 1. `BUZZ_MANAGED_AGENT` carries the compile-time Tauri
// identifier, so it cannot tell two live installs apart. The owner-PID stamp
// can, and these cases pin the decision table.

#[test]
fn agent_without_owner_stamp_is_not_claimed_by_a_foreign_desktop() {
    // Legacy agent: no stamp. Must fall through to the instance-id heuristics.
    assert!(!super::owner_is_live_foreign_desktop(None, 100, true, true));
}

#[test]
fn agent_owned_by_this_desktop_is_not_foreign() {
    assert!(!super::owner_is_live_foreign_desktop(
        Some(100),
        100,
        true,
        true
    ));
}

#[test]
fn agent_owned_by_another_live_desktop_is_foreign() {
    assert!(super::owner_is_live_foreign_desktop(
        Some(200),
        100,
        true,
        true
    ));
}

#[test]
fn agent_whose_owner_exited_is_reapable() {
    assert!(!super::owner_is_live_foreign_desktop(
        Some(200),
        100,
        false,
        false
    ));
}

#[test]
fn agent_whose_owner_pid_was_recycled_by_a_non_desktop_is_reapable() {
    // The owner PID is alive but now belongs to something that is not a Buzz
    // desktop — treat the agent as an orphan, not as someone else's.
    assert!(!super::owner_is_live_foreign_desktop(
        Some(200),
        100,
        true,
        false
    ));
}

#[test]
fn owner_pid_stamp_keeps_the_name_the_runner_reads() {
    // buzz-acp reads this variable by this exact name (its `app_watch`
    // module) to leave when the app that started it is gone. It cannot
    // import this constant, so a rename here would silently turn that off.
    assert_eq!(super::DESKTOP_OWNER_PID_ENV, "BUZZ_MANAGED_DESKTOP_PID");
}

#[test]
fn direct_mcp_env_sets_boolean_toggle_without_private_key() {
    let mut with_mcp = std::process::Command::new("buzz-acp");
    super::apply_direct_mcp_env(
        &mut with_mcp,
        Some(std::path::Path::new("/usr/local/bin/buzz-dev-mcp")),
        Some("tag"),
    );
    let envs: std::collections::BTreeMap<String, Option<String>> = with_mcp
        .get_envs()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.map(|val| val.to_string_lossy().into_owned()),
            )
        })
        .collect();
    assert_eq!(
        envs.get("BUZZ_ACP_DIRECT_MCP_ENABLED"),
        Some(&Some("true".to_owned()))
    );
    assert_eq!(envs.get("BUZZ_AUTH_TAG"), Some(&Some("tag".to_owned())));
    assert!(!envs.contains_key("BUZZ_ACP_DIRECT_PRIVATE_KEY"));
    assert!(!envs.contains_key("BUZZ_PRIVATE_KEY"));

    let mut without_mcp = std::process::Command::new("buzz-acp");
    super::apply_direct_mcp_env(&mut without_mcp, None, Some("tag"));
    assert_eq!(without_mcp.get_envs().count(), 0);
}
