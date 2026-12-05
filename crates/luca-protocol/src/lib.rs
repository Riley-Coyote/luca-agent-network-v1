//! Shared, bounded Luca V1 wire contracts.
//!
//! This crate deliberately contains no key custody, signing capability,
//! routing, continuity, room, or persistence behavior. It gives the M1
//! authority components one strict representation for canonical JSON,
//! identifiers, managed final publication, owner recovery, diagnostics, and
//! body-safe continuity. Continuity contracts reject semantic invalidity while
//! deserializing and contain no storage or key-custody behavior.

#![forbid(unsafe_code)]

mod artifact;
mod awareness;
mod brain;
mod canonical;
mod capability;
mod communications;
mod connected_brain;
mod continuity;
mod diagnostic;
mod exchange;
mod frame;
mod ids;
mod initiative;
mod initiative_planning;
mod initiative_pursuit;
mod initiative_thread;
mod managed_audience;
mod managed_input;
mod managed_permission;
mod managed_presentation;
mod message_publish;
mod native_codex_policy;
mod notebook;
mod owner_identity;
mod permission_rule;
mod relay_auth;
mod runtime_task_delivery;
mod runtime_task_options;
mod runtime_task_turn;
mod task_history;
mod work_plan;

pub use artifact::*;
pub use awareness::*;
pub use brain::*;
pub use canonical::{
    canonical_sha256, canonicalize, parse_and_canonicalize_strict, parse_strict_json,
    CanonicalError,
};
pub use capability::*;
pub use communications::*;
pub use connected_brain::*;
pub use continuity::*;
pub use diagnostic::{SafeDiagnosticV1, SAFE_DIAGNOSTIC_PROTOCOL};
pub use exchange::{
    derive_exchange_id, ExchangeError, ExchangePhase, ExchangeRecordV1, ExchangeStateV1,
    ExchangeTurnTag, EXCHANGE_BUCKET_CEILING, EXCHANGE_DEFAULT_BUCKET, EXCHANGE_DEFAULT_TTL_SECS,
    EXCHANGE_GO_INCREMENT, EXCHANGE_MAX_DEPTH, EXCHANGE_MAX_MEMBERS, EXCHANGE_MIN_MEMBERS,
    EXCHANGE_PROTOCOL, EXCHANGE_TAG, EXCHANGE_TASK_RETURN_GRACE_SECS, EXCHANGE_TASK_WORK_TTL_SECS,
};
pub use frame::{
    decode_length_prefixed_frame, decode_length_prefixed_result_frame,
    encode_length_prefixed_frame, encode_length_prefixed_result_frame, BrokerOperationV1,
    FrameError, OperationV1, SigningFrameV1, SigningResultFrameV1, BROKER_FRAME_MAX_BYTES,
    SIGNING_FRAME_PROTOCOL,
};
pub use ids::{
    BundleId, CanonicalTimestamp, Hex64, OpaqueId, ProtocolValueError, SafeU53, Sha256Ref,
    JSON_SAFE_INTEGER_MAX,
};
pub use initiative::*;
pub use initiative_planning::*;
pub use initiative_pursuit::*;
pub use initiative_thread::*;
pub use managed_audience::{ManagedAudienceIntentV1, MAX_MANAGED_AUDIENCE_RESIDENTS};
pub use managed_input::{
    ManagedInputActionV1, ManagedInputDecisionV1, ManagedInputFieldV1, ManagedInputKindV1,
    ManagedInputOptionV1, ManagedInputRequestV1, ManagedInputValueV1, MANAGED_INPUT_PROTOCOL,
};
pub use managed_permission::{
    is_bare_command_token, is_command_argv_token, is_mcp_identifier, is_permission_domain,
    is_permission_path, CommandSegmentV1, ManagedPermissionDecisionV1,
    ManagedPermissionDispositionV1, ManagedPermissionError, ManagedPermissionOptionV1,
    ManagedPermissionRequestV1, ManagedRequestWithdrawalV1, MANAGED_PERMISSION_CLIENT_GRACE_SECS,
    MANAGED_PERMISSION_PROTOCOL, MANAGED_PERMISSION_TIMEOUT_SECS, MANAGED_WITHDRAWAL_PROTOCOL,
    MAX_ACP_REQUEST_ID_BYTES, MAX_PERMISSION_ARGV_TOKEN_BYTES, MAX_PERMISSION_COMMAND_ARGV_PREFIX,
    MAX_PERMISSION_COMMAND_SEGMENTS, MAX_PERMISSION_COMMAND_TOKEN_BYTES,
    MAX_PERMISSION_DOMAIN_BYTES, MAX_PERMISSION_MCP_IDENTIFIER_BYTES, MAX_PERMISSION_PATH_BYTES,
    MAX_PERMISSION_TOOL_KIND_BYTES, MAX_PERMISSION_TOOL_NAME_BYTES,
};
pub use managed_presentation::{
    ManagedPresentationActivityKindV1, ManagedPresentationActivityStatusV1,
    ManagedPresentationActivityV1, ManagedPresentationError, ManagedPresentationFailureV1,
    ManagedPresentationFrameV1, ManagedPresentationKindV1, ManagedPresentationPhaseV1,
    MANAGED_PRESENTATION_PROTOCOL, MAX_MANAGED_PRESENTATION_ACTIVITY_DETAIL_BYTES,
    MAX_MANAGED_PRESENTATION_ACTIVITY_LABEL_BYTES, MAX_MANAGED_PRESENTATION_CHUNK_BYTES,
    MAX_MANAGED_PRESENTATION_FRAME_BYTES,
};
pub use message_publish::{
    derive_message_publish_idempotency_key, ManagedFinalAttachmentV1,
    ManagedMessagePublishRequestV1, ManagedMessagePublishResultV1, ManagedResponseSurfaceV1,
    MessagePublishError, MANAGED_DISPATCH_RECEIPT_TAG, MAX_ATTACHMENT_BLURHASH_BYTES,
    MAX_ATTACHMENT_DIM_BYTES, MAX_ATTACHMENT_FILENAME_BYTES, MAX_ATTACHMENT_MIME_BYTES,
    MAX_ATTACHMENT_URL_BYTES, MAX_FINAL_ATTACHMENTS, MAX_FINAL_DRAFT_BYTES, MAX_RESOLVED_P_TAGS,
    MESSAGE_PUBLISH_PROTOCOL,
};
pub use native_codex_policy::*;
pub use notebook::*;
pub use owner_identity::{
    OwnerIdentityBundleV1, OwnerIdentityError, SecretNsec, OWNER_IDENTITY_CANONICALIZATION,
    OWNER_IDENTITY_FORMAT, OWNER_IDENTITY_VERSION,
};
pub use permission_rule::{
    is_secret_path, is_wrapper_command_token, mcp_server_family, PermissionEffectV1,
    PermissionMatcherV1, PermissionRuleScopeV1, PermissionRuleV1, DESTRUCTIVE_COMMAND_TOKENS,
    DOOR_SERVER_FAMILIES, MAX_PERMISSION_RULES_PER_OWNER, MAX_PERMISSION_RULE_DISPLAY_BYTES,
    PERMISSION_RULE_PROTOCOL, POLYPHONIC_BROKER_GUARDED_TOOLS, POLYPHONIC_DOOR_TOOLS,
    POLYPHONIC_PRE_ALLOWED_TOOLS, POLYPHONIC_PROJECT_WRITE_TOOLS, SECRET_FILENAME_PREFIXES,
    SECRET_FILENAME_SUFFIXES, SECRET_PATH_COMPONENT_SUBSTRINGS, SECRET_PATH_DIRECTORY_COMPONENTS,
    WRAPPER_COMMAND_TOKENS,
};
pub use relay_auth::{
    NipOaOwnerAttestationV1, RelayAuthError, RelayAuthPurposeV1, RelayAuthSignRequestV1,
    RelayAuthSignResultV1, RelayHttpMethodV1, MAX_NIP_OA_CONDITIONS_BYTES,
    MAX_RELAY_AUTH_CHALLENGE_BYTES, MAX_RELAY_AUTH_EVENT_BYTES, MAX_RELAY_AUTH_FRESHNESS_SECS,
    MAX_RELAY_AUTH_URL_BYTES, RELAY_AUTH_SIGN_PROTOCOL,
};
pub use runtime_task_delivery::*;
pub use runtime_task_options::*;
pub use runtime_task_turn::*;
pub use task_history::{TaskHistoryGrantV1, TaskHistoryState, TASK_HISTORY_PROTOCOL};
pub use work_plan::*;
