//! Luca-owned desktop authority components layered onto the Buzz application.

pub(crate) mod artifacts;

// These accepted G2 kernel modules intentionally retain dormant export,
// rotation, and relay APIs for the deferred long-range roadmap. Keep their
// dead-code allowance local instead of weakening the desktop crate lint gate.
pub(crate) mod activity_trace;
pub(crate) mod agent_inbox;
pub(crate) mod agent_inbox_actions;
pub(crate) mod agent_inbox_anchors;
pub(crate) mod agent_inbox_binding;
mod agent_inbox_continue;
mod agent_inbox_lineage;
pub(crate) mod agent_inbox_history;
pub(crate) mod agent_inbox_reads;
pub(crate) mod agent_inbox_send;
mod agent_inbox_send_store;
#[cfg(unix)]
pub(crate) mod artifact_backend;
#[cfg(unix)]
pub(crate) mod artifact_bridge;
pub(crate) mod codex_copies;
#[cfg(unix)]
pub(crate) mod communication_bridge;
pub(crate) mod communication_turn_registry;
pub(crate) mod companion_awareness;
pub(crate) mod companion_initiative;
pub(crate) mod connected_brain;
#[allow(dead_code)]
pub(crate) mod continuity_backup;
#[allow(dead_code)]
pub(crate) mod continuity_capsule;
#[allow(dead_code)]
pub(crate) mod continuity_capsule_relay;
pub(crate) mod continuity_context;
pub(crate) mod continuity_jobs;
#[allow(dead_code)]
pub(crate) mod continuity_key_custody;
pub(crate) mod continuity_key_derivation;
#[allow(dead_code)]
pub(crate) mod continuity_revision_authority;
#[allow(dead_code)]
pub(crate) mod continuity_rotation;
#[allow(dead_code)]
pub(crate) mod continuity_runtime;
#[allow(dead_code)]
pub(crate) mod continuity_store;
pub(crate) mod conversation_context;
pub(crate) mod exchange;
pub(crate) mod exchange_plan;
pub(crate) mod exchange_relay;
pub(crate) mod exchange_store;
pub(crate) mod first_meeting;
pub(crate) mod journal_jobs;
pub(crate) mod local_broker_session;
pub(crate) mod managed_cognition;
pub(crate) mod managed_continuity;
mod managed_dispatch_routing;
pub(crate) mod managed_dispatch_store;
pub(crate) mod managed_input;
#[cfg(unix)]
pub(crate) mod managed_mcp;
mod managed_message_event;
#[cfg(test)]
#[path = "managed_message_event_tests.rs"]
mod managed_message_event_tests;
pub(crate) mod managed_message_outbox;
mod managed_message_outbox_io;
pub(crate) mod managed_message_publisher;
pub(crate) mod managed_permission;
pub(crate) mod managed_presentation;
#[cfg(unix)]
mod managed_request_channel;
pub(crate) mod mcp_registry;
pub(crate) mod native_provisioning;
pub(crate) mod operator_forge;
pub(crate) mod owner_brain;
pub(crate) mod owner_brain_store;
pub(crate) mod owner_identity_recovery;
pub(crate) mod permission_ledger;
pub(crate) mod permission_tier;
#[cfg(test)]
mod reliability_f10;
#[cfg(unix)]
pub(crate) mod repository_bridge;
pub(crate) mod surface_control;
pub(crate) mod project_proposals;
pub(crate) mod repository_connection_proposals;
pub(crate) mod resident_capability_authority;
pub(crate) mod resident_documents;
pub(crate) mod resident_notebook;
pub(crate) mod resident_place;
pub(crate) mod resident_proposals;
pub(crate) mod resident_registry;
pub(crate) mod resident_session_capabilities;
pub(crate) mod runtime_capabilities;
pub(crate) mod runtime_session_purpose;
pub(crate) mod runtime_task_delivery;
pub(crate) mod runtime_tasks;
pub(crate) mod session_attachment;
pub(crate) mod signing_broker;
pub(crate) mod signing_transport;
pub(crate) mod visits;

pub(crate) mod quickchat;
pub(crate) mod quickchat_effort_store;
